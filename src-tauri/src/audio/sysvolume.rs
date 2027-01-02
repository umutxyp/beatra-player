//! How far the system's own volume is turned down, for the sound
//! enhancement's low-volume part (enhance.rs): most people leave the app at
//! full volume and turn the computer down. Only read, never changed, and only
//! while that part is on and something plays (output.rs asks).

use cpal::DeviceId;

/// The system's volume of one output device. Made and used on the device thread.
pub struct SystemVolume(imp::Reader);

impl SystemVolume {
    pub fn open(id: &DeviceId) -> Option<Self> {
        imp::Reader::open(id.id()).map(Self)
    }

    /// dB turned down (0: full); none when the device has no volume of its own.
    pub fn down_db(&mut self) -> Option<f64> {
        self.0.down_db().filter(|d| d.is_finite()).map(|d| d.clamp(0.0, 120.0))
    }
}

/// A slider's place (0..1) on the scale PulseAudio and PipeWire use (cubic), as dB turned down.
#[cfg(any(target_os = "linux", test))]
fn cubic_down_db(place: f64) -> f64 {
    if place <= 0.0 {
        120.0
    } else {
        -60.0 * place.min(1.0).log10()
    }
}

#[cfg(target_os = "macos")]
pub(super) mod imp {
    use std::ffi::c_void;
    use std::mem::size_of;
    use std::ptr::{null, NonNull};

    use objc2_core_audio::{
        kAudioDevicePropertyVolumeDecibels, kAudioDevicePropertyVolumeRangeDecibels, kAudioHardwarePropertyTranslateUIDToDevice,
        kAudioObjectPropertyElementMain, kAudioObjectPropertyScopeGlobal, kAudioObjectPropertyScopeOutput, kAudioObjectSystemObject,
        AudioObjectGetPropertyData, AudioObjectHasProperty, AudioObjectID, AudioObjectPropertyAddress,
    };
    use objc2_core_audio_types::AudioValueRange;
    use objc2_core_foundation::CFString;

    pub struct Reader {
        device: AudioObjectID,
        /// The main volume, or the left channel's on a device without one.
        element: u32,
        full: f64,
    }

    pub(in crate::audio) fn read<T: Copy>(object: AudioObjectID, selector: u32, scope: u32, element: u32, mut value: T) -> Option<T> {
        let address = AudioObjectPropertyAddress { mSelector: selector, mScope: scope, mElement: element };
        let mut size = size_of::<T>() as u32;
        // SAFETY: the property's value is a T (the callers' choice of selector),
        // and `size` says how much room there is.
        let status = unsafe {
            AudioObjectGetPropertyData(object, NonNull::from(&address), 0, null(), NonNull::from(&mut size), NonNull::from(&mut value).cast::<c_void>())
        };
        (status == 0 && size as usize == size_of::<T>()).then_some(value)
    }

    pub(in crate::audio) fn device_of(uid: &str) -> Option<AudioObjectID> {
        let uid = CFString::from_str(uid);
        let wanted: *const CFString = &*uid;
        let address = AudioObjectPropertyAddress {
            mSelector: kAudioHardwarePropertyTranslateUIDToDevice,
            mScope: kAudioObjectPropertyScopeGlobal,
            mElement: kAudioObjectPropertyElementMain,
        };
        let mut device: AudioObjectID = 0;
        let mut size = size_of::<AudioObjectID>() as u32;
        // SAFETY: the qualifier is a CFStringRef that outlives the call, the value an AudioObjectID.
        let status = unsafe {
            AudioObjectGetPropertyData(
                kAudioObjectSystemObject as AudioObjectID,
                NonNull::from(&address),
                size_of::<*const CFString>() as u32,
                (&wanted as *const *const CFString).cast::<c_void>(),
                NonNull::from(&mut size),
                NonNull::from(&mut device).cast::<c_void>(),
            )
        };
        (status == 0 && device != 0).then_some(device)
    }

    impl Reader {
        pub fn open(uid: &str) -> Option<Self> {
            let device = device_of(uid)?;
            let element = [kAudioObjectPropertyElementMain, 1].into_iter().find(|&element| {
                let address = AudioObjectPropertyAddress { mSelector: kAudioDevicePropertyVolumeDecibels, mScope: kAudioObjectPropertyScopeOutput, mElement: element };
                // SAFETY: only asks whether the property is there.
                unsafe { AudioObjectHasProperty(device, NonNull::from(&address)) }
            })?;
            let range = read(device, kAudioDevicePropertyVolumeRangeDecibels, kAudioObjectPropertyScopeOutput, element, AudioValueRange { mMinimum: 0.0, mMaximum: 0.0 });
            Some(Self { device, element, full: range.map_or(0.0, |r| r.mMaximum) })
        }

        pub fn down_db(&mut self) -> Option<f64> {
            read(self.device, kAudioDevicePropertyVolumeDecibels, kAudioObjectPropertyScopeOutput, self.element, 0f32).map(|v| self.full - f64::from(v))
        }
    }
}

#[cfg(windows)]
mod imp {
    use windows::core::HSTRING;
    use windows::Win32::Media::Audio::Endpoints::IAudioEndpointVolume;
    use windows::Win32::Media::Audio::{IMMDeviceEnumerator, MMDeviceEnumerator};
    use windows::Win32::System::Com::{CoCreateInstance, CoInitializeEx, CLSCTX_ALL, COINIT_APARTMENTTHREADED};

    pub struct Reader {
        volume: IAudioEndpointVolume,
        full: f64,
    }

    impl Reader {
        pub fn open(id: &str) -> Option<Self> {
            // SAFETY: plain COM calls. The thread has COM already (cpal, in the
            // same apartment); asking again only counts up, and the thread
            // lives as long as the app.
            unsafe {
                let _ = CoInitializeEx(None, COINIT_APARTMENTTHREADED);
                let devices: IMMDeviceEnumerator = CoCreateInstance(&MMDeviceEnumerator, None, CLSCTX_ALL).ok()?;
                let device = devices.GetDevice(&HSTRING::from(id)).ok()?;
                let volume: IAudioEndpointVolume = device.Activate(CLSCTX_ALL, None).ok()?;
                let (mut min, mut max, mut step) = (0f32, 0f32, 0f32);
                let full = volume.GetVolumeRange(&mut min, &mut max, &mut step).map_or(0.0, |()| f64::from(max));
                Some(Self { volume, full })
            }
        }

        pub fn down_db(&mut self) -> Option<f64> {
            // SAFETY: as above; a device that is gone answers with an error.
            unsafe { self.volume.GetMasterVolumeLevel() }.ok().map(|v| self.full - f64::from(v))
        }
    }
}

#[cfg(target_os = "linux")]
mod imp {
    use alsa::mixer::{Mixer, Selem, SelemChannelId, SelemId};

    /// The mixer that goes with a PCM: "hw:CARD=PCH,DEV=0" and its like are
    /// their card's; PipeWire's and PulseAudio's are theirs ("default", "pulse").
    pub(super) fn mixer_of(pcm: &str) -> String {
        match pcm.split_once("CARD=") {
            Some((_, rest)) => format!("hw:{}", rest.split(',').next().unwrap_or(rest)),
            None => pcm.split(':').next().unwrap_or(pcm).to_string(),
        }
    }

    pub struct Reader(Mixer);

    impl Reader {
        pub fn open(pcm: &str) -> Option<Self> {
            let reader = Self(Mixer::new(&mixer_of(pcm), true).ok()?);
            reader.element()?;
            Some(reader)
        }

        fn element(&self) -> Option<Selem<'_>> {
            self.0.find_selem(&SelemId::new("Master", 0)).filter(Selem::has_playback_volume).or_else(|| self.0.iter().filter_map(Selem::new).find(Selem::has_playback_volume))
        }

        pub fn down_db(&mut self) -> Option<f64> {
            // What changed since the last look is read in first.
            self.0.handle_events().ok()?;
            let element = self.element()?;
            let now = element.get_playback_volume(SelemChannelId::FrontLeft).ok()?;
            let (min, max) = element.get_playback_volume_range();
            if max <= min {
                return None;
            }
            // A sound card says its steps in dB; the sound servers only give the slider's place.
            match (element.ask_playback_vol_db(now), element.ask_playback_vol_db(max)) {
                (Ok(now), Ok(full)) if full.0 != now.0 || now.0 != 0 => Some(f64::from(full.to_db() - now.to_db())),
                _ => Some(super::cubic_down_db((now - min) as f64 / (max - min) as f64)),
            }
        }
    }
}

#[cfg(not(any(target_os = "macos", windows, target_os = "linux")))]
mod imp {
    pub struct Reader;
    impl Reader {
        pub fn open(_: &str) -> Option<Self> {
            None
        }
        pub fn down_db(&mut self) -> Option<f64> {
            None
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_sound_servers_scale() {
        assert_eq!(cubic_down_db(1.0), 0.0);
        assert!((cubic_down_db(0.5) - 18.06).abs() < 0.01);
        assert_eq!(cubic_down_db(0.0), 120.0);
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn the_mixer_of_a_device() {
        assert_eq!(imp::mixer_of("default"), "default");
        assert_eq!(imp::mixer_of("hw:CARD=PCH,DEV=0"), "hw:PCH");
        assert_eq!(imp::mixer_of("sysdefault:CARD=Audio"), "hw:Audio");
        assert_eq!(imp::mixer_of("pulse"), "pulse");
    }

    /// The machine's own output, when it has one: reading its volume and what
    /// it is (outputinfo.rs) neither fails badly nor says nonsense. One test
    /// for both: on Windows, cpal's devices end with the thread that first
    /// asked for one, and every test is a thread of its own.
    #[test]
    fn this_computers_output() {
        use cpal::traits::{DeviceTrait, HostTrait};
        let Some(device) = cpal::default_host().default_output_device() else { return };
        let info = crate::audio::outputinfo::of(&device);
        eprintln!("{info:?}");
        assert!(info.is_none_or(|i| !i.name.is_empty() && !i.id.is_empty()));
        let Ok(id) = device.id() else { return };
        let down = SystemVolume::open(&id).and_then(|mut v| v.down_db());
        eprintln!("{id}: {down:?} dB turned down");
        assert!(down.is_none_or(|d| (0.0..=120.0).contains(&d)));
    }
}
