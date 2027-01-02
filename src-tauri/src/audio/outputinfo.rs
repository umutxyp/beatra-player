//! What an output is, as far as the system says: its name, whether it is
//! speakers or headphones, and the model of Apple's and Beats' headphones. The
//! page looks the name up in its list of headphones (src/lib/headphones.ts),
//! so their correction (enhance.rs) can come on by itself.

use cpal::traits::{DeviceTrait, HostTrait};
use cpal::{DeviceDescription, DeviceId, DeviceType, InterfaceType};
use serde::Serialize;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Kind {
    Speakers,
    Headphones,
    /// The system does not say, or is known to be wrong about it (a USB headset often counts as speakers).
    Unknown,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OutputInfo {
    /// cpal's id, as the settings keep one.
    pub id: String,
    pub name: String,
    pub kind: Kind,
    /// Apple's own number for the model ("200e": AirPods Pro), on macOS.
    pub apple_model: Option<String>,
}

/// The longest name passed on.
const MAX_NAME: usize = 160;

pub fn look(id: &str) -> Option<OutputInfo> {
    let parsed = id.parse::<DeviceId>().ok()?;
    let device = cpal::default_host().device_by_id(&parsed)?;
    let about = device.description().ok()?;
    let (kind, apple_model) = system_says(parsed.id()).unwrap_or((kind_of(&about), None));
    Some(OutputInfo { id: id.to_string(), name: about.name().trim().chars().take(MAX_NAME).collect(), kind, apple_model })
}

/// From cpal's description (Windows says the most).
fn kind_of(about: &DeviceDescription) -> Kind {
    match (about.device_type(), about.interface_type()) {
        (DeviceType::Headphones | DeviceType::Headset, _) => Kind::Headphones,
        (_, InterfaceType::Hdmi | InterfaceType::DisplayPort | InterfaceType::Spdif | InterfaceType::Network) => Kind::Speakers,
        (DeviceType::Speaker, InterfaceType::BuiltIn | InterfaceType::Pci) => Kind::Speakers,
        _ => Kind::Unknown,
    }
}

const fn code(c: &[u8; 4]) -> u32 {
    u32::from_be_bytes(*c)
}

/// From how the output is connected (kAudioDevicePropertyTransportType) and,
/// for the computer's own, what it leads to (kAudioDevicePropertyDataSource).
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
fn mac_kind(transport: u32, source: Option<u32>, uid: &str) -> Kind {
    const BUILT_IN: u32 = code(b"bltn");
    const HDMI: u32 = code(b"hdmi");
    const DISPLAY_PORT: u32 = code(b"dprt");
    const AIRPLAY: u32 = code(b"airp");
    const THUNDERBOLT: u32 = code(b"thun");
    match transport {
        BUILT_IN if source == Some(code(b"hdpn")) || uid.contains("Headphone") => Kind::Headphones,
        BUILT_IN | HDMI | DISPLAY_PORT | AIRPLAY | THUNDERBOLT => Kind::Speakers,
        _ => Kind::Unknown,
    }
}

/// The product number in a Bluetooth output's model ("200e 4c": the product,
/// then the maker, 4c being Apple).
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
fn apple_product(model_uid: &str) -> Option<String> {
    let mut parts = model_uid.split_whitespace();
    let (product, maker) = (parts.next()?, parts.next()?);
    let hex = |s: &str| (1..=4).contains(&s.len()).then(|| u32::from_str_radix(s, 16).ok()).flatten();
    (parts.next().is_none() && hex(maker)? == 0x4c).then(|| hex(product).map(|p| format!("{p:04x}"))).flatten()
}

#[cfg(target_os = "macos")]
fn system_says(uid: &str) -> Option<(Kind, Option<String>)> {
    use objc2_core_audio::{kAudioObjectPropertyElementMain as MAIN, kAudioObjectPropertyScopeGlobal as GLOBAL, kAudioObjectPropertyScopeOutput as OUTPUT};
    use objc2_core_foundation::{CFRetained, CFString};
    use std::ptr::NonNull;

    use super::sysvolume::imp::{device_of, read};

    let device = device_of(uid)?;
    let transport = read(device, code(b"tran"), GLOBAL, MAIN, 0u32)?;
    let source = read(device, code(b"ssrc"), OUTPUT, MAIN, 0u32);
    let model = read(device, code(b"muid"), GLOBAL, MAIN, std::ptr::null_mut::<CFString>())
        .and_then(NonNull::new)
        // SAFETY: kAudioDevicePropertyModelUID gives a CFString the caller releases.
        .map(|s| unsafe { CFRetained::from_raw(s) }.to_string());
    Some((mac_kind(transport, source, uid), model.as_deref().and_then(apple_product)))
}

#[cfg(not(target_os = "macos"))]
fn system_says(_: &str) -> Option<(Kind, Option<String>)> {
    None
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn apples_models() {
        assert_eq!(apple_product("200e 4c").as_deref(), Some("200e"));
        assert_eq!(apple_product("2014 004C").as_deref(), Some("2014"));
        for other in ["", "200e", "200e 5d", "MacBook Air Speakers", "200e 4c 1", "xyz 4c", "AppleHDAEngineOutput:1B,0,1,2:0"] {
            assert_eq!(apple_product(other), None, "{other}");
        }
    }

    #[test]
    fn speakers_or_headphones() {
        assert_eq!(mac_kind(code(b"bltn"), Some(code(b"ispk")), "BuiltInSpeakerDevice"), Kind::Speakers);
        assert_eq!(mac_kind(code(b"bltn"), Some(code(b"hdpn")), "AppleHDA"), Kind::Headphones);
        assert_eq!(mac_kind(code(b"bltn"), None, "BuiltInHeadphoneOutputDevice"), Kind::Headphones);
        assert_eq!(mac_kind(code(b"hdmi"), None, "x"), Kind::Speakers);
        assert_eq!(mac_kind(code(b"blue"), None, "x"), Kind::Unknown);
        assert_eq!(mac_kind(code(b"usb "), None, "x"), Kind::Unknown);
    }

    /// The machine's own output, when it has one.
    #[test]
    fn this_computers_output() {
        let Some(id) = cpal::default_host().default_output_device().and_then(|d| d.id().ok()) else { return };
        let info = look(&id.to_string());
        eprintln!("{info:?}");
        assert!(info.is_some_and(|i| !i.name.is_empty()));
        assert_eq!(look("nonsense"), None);
    }
}
