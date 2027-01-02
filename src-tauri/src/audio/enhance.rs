//! Sound enhancement (Settings → Audio), before the equalizer. Three parts,
//! none of which invents anything: they make up for what gets lost between the
//! song and the ear. The web engine does the same sums (src/player/enhance.ts).
//!
//! - Low volume: the ear hears low and very high notes less well the quieter
//!   it gets. What it loses is given back, by how far the sound is turned
//!   down: the app's own volume and the system's together (sysvolume.rs).
//!   At an ordinary volume nothing changes.
//! - Headphones: every model colours the sound. Its measured response is
//!   evened out with up to ten filters (src/data/headphones.txt, from AutoEq).
//! - Stage: over headphones each ear hears only its own channel, which no pair
//!   of speakers does. Some of the low end is let across, a little later, as
//!   a room would. What both channels share (voices, bass) is not touched.
//!
//! The last two are for headphones: they play only on the output they were
//! set for, so the sound is not bent when it moves to the speakers.

use std::f64::consts::{FRAC_1_SQRT_2, PI};

use serde::{Deserialize, Serialize};

use super::dsp::{coefficients, db, magnitude, BiquadState, Coefs, Kind, Param};

/// The most filters one headphone model has.
pub const MAX_FILTERS: usize = 10;
pub const FILTER_MAX_DB: f64 = 12.0;

/// One filter of a headphone's correction, as the settings keep it.
#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
pub struct Filter {
    /// "p" (peaking), "l" (low shelf) or "h" (high shelf).
    pub kind: FilterKind,
    pub hz: f64,
    /// dB
    pub gain: f64,
    /// Of a peaking filter; the shelves have the one slope Web Audio's have.
    pub q: f64,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum FilterKind {
    #[serde(rename = "p")]
    Peaking,
    #[serde(rename = "l")]
    LowShelf,
    #[serde(rename = "h")]
    HighShelf,
}

impl Filter {
    pub fn valid(&self) -> bool {
        self.hz.is_finite()
            && (10.0..=24_000.0).contains(&self.hz)
            && self.gain.is_finite()
            && self.gain.abs() <= FILTER_MAX_DB
            && self.q.is_finite()
            && (0.1..=20.0).contains(&self.q)
    }

    fn coefs(&self, rate: f64) -> Coefs {
        // A frequency the output cannot carry: nothing to correct there.
        if self.hz >= rate * 0.49 {
            return Coefs::IDENTITY;
        }
        match self.kind {
            FilterKind::Peaking => coefficients(Kind::Peaking, self.hz, self.gain, self.q, rate),
            FilterKind::LowShelf => coefficients(Kind::LowShelf, self.hz, self.gain, FRAC_1_SQRT_2, rate),
            FilterKind::HighShelf => coefficients(Kind::HighShelf, self.hz, self.gain, FRAC_1_SQRT_2, rate),
        }
    }
}

/// What the listener switched on.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct Enhance {
    pub low_volume: bool,
    pub stage: bool,
    pub filters: Vec<Filter>,
    /// The output (cpal's id) the headphones' parts are for; none: any.
    pub device: Option<String>,
    /// How far (dB) notes may come up before the level is taken back: songs
    /// brought to the common level have that much room, and the limiter keeps
    /// the rest. 0 for a song at its own level.
    pub room_db: f64,
}

/// The most room asked for.
pub const ROOM_MAX_DB: f64 = 6.0;

// ── low volume ───────────────────────────────────────────────────────────────

/// Turned down by this much (dB), nothing changes yet.
const LOUD_FROM_DB: f64 = 10.0;
/// Turned down further than this beyond it, no more is added.
const LOUD_RANGE_DB: f64 = 28.0;
/// Of what the ear loses, this much is given back: all of it sounds overdone.
const LOUD_SHARE: f64 = 0.6;
/// Three shelves whose sum follows the equal-loudness contours (ISO 226:2003,
/// 80 → 60 phon, relative to 1 kHz) within 0.4 dB: frequency, dB per dB turned down.
const LOUD_SHELVES: [(FilterKind, f64, f64); 3] =
    [(FilterKind::LowShelf, 80.0, 0.22), (FilterKind::LowShelf, 320.0, 0.236), (FilterKind::HighShelf, 11_000.0, 0.214)];

/// The app's volume (the slider, 0..1, squared on the way out) as dB turned down.
fn slider_db(volume: f64) -> f64 {
    if volume <= 0.001 {
        120.0
    } else {
        -40.0 * volume.min(1.0).log10()
    }
}

/// The shelves' gains (dB) with the sound turned down by `down_db` in all.
pub fn loud_gains(down_db: f64) -> [f64; 3] {
    let d = if down_db.is_finite() { (down_db - LOUD_FROM_DB).clamp(0.0, LOUD_RANGE_DB) } else { 0.0 };
    LOUD_SHELVES.map(|(_, _, per_db)| per_db * LOUD_SHARE * d)
}

fn loud_coefs(i: usize, gain: f64, rate: f64) -> Coefs {
    let (kind, hz, _) = LOUD_SHELVES[i];
    Filter { kind, hz, gain, q: FRAC_1_SQRT_2 }.coefs(rate)
}

// ── stage ────────────────────────────────────────────────────────────────────

/// The difference between the channels is turned down to this below…
const STAGE_SIDE: f64 = 0.43;
/// …this frequency (Hz): one ear then hears the other channel's low end 8 dB
/// quieter and about a quarter of a millisecond later, as with speakers.
const STAGE_HZ: f64 = 700.0;

/// The one-pole low-pass's step at a rate.
fn stage_step(rate: f64) -> f64 {
    1.0 - (-2.0 * PI * STAGE_HZ / rate).exp()
}

// ── the headphones' part ─────────────────────────────────────────────────────

/// Where a response is looked at: 20 Hz – 20 kHz in 1/40 decades.
const GRID: usize = 121;

fn grid_hz(i: usize) -> f64 {
    20.0 * 1000f64.powf(i as f64 / (GRID - 1) as f64)
}

fn response_db(coefs: &[Coefs], rate: f64) -> [f64; GRID] {
    std::array::from_fn(|i| {
        let f = grid_hz(i);
        if f >= rate * 0.49 {
            return 0.0;
        }
        coefs.iter().map(|c| 20.0 * magnitude(c, f, rate).log10()).sum()
    })
}

/// A headphone's correction and the stage, ready to run at one rate.
struct Headphones {
    coefs: Vec<Coefs>,
    /// Takes back the correction's highest point, so it never adds level…
    pre: f64,
    /// …which is this (dB, never below 0). `loud_goal` gives back what there is room for.
    peak: f64,
    /// The correction's response with `pre`: never above 0 dB.
    response: [f64; GRID],
    stage: bool,
    step: f64,
    state: [[BiquadState; MAX_FILTERS]; 2],
    low: f64,
}

impl Headphones {
    fn new(filters: &[Filter], stage: bool, rate: f64) -> Self {
        let coefs: Vec<Coefs> = filters.iter().filter(|f| f.valid()).take(MAX_FILTERS).map(|f| f.coefs(rate)).collect();
        let mut response = response_db(&coefs, rate);
        let peak = response.iter().copied().fold(0.0, f64::max);
        response.iter_mut().for_each(|r| *r -= peak);
        Self { coefs, pre: db(-peak), peak, response, stage, step: stage_step(rate), state: Default::default(), low: 0.0 }
    }

    fn idle(&self) -> bool {
        self.coefs.is_empty() && !self.stage
    }

    #[inline]
    fn tick(&mut self, l: f64, r: f64) -> (f64, f64) {
        let (mut l, mut r) = (l * self.pre, r * self.pre);
        for (i, c) in self.coefs.iter().enumerate() {
            l = self.state[0][i].process(c, l);
            r = self.state[1][i].process(c, r);
        }
        if self.stage {
            let side = (l - r) * 0.5;
            self.low += self.step * (side - self.low);
            let take = (1.0 - STAGE_SIDE) * self.low;
            l -= take;
            r += take;
        }
        (l, r)
    }

    fn reset(&mut self) {
        self.state = Default::default();
        self.low = 0.0;
    }

    fn keep_sane(&mut self) {
        if !self.low.is_finite() || self.state.iter().flatten().any(|s| !s.z1.is_finite() || !s.z2.is_finite()) {
            self.reset();
        }
    }
}

// ── the stage of the mixer ───────────────────────────────────────────────────

/// Another model, or on and off: the two fade into each other over this.
const FADE_SEC: f64 = 0.06;
/// The low-volume shelves glide with this time constant.
const LOUD_TAU: f64 = 0.1;
/// The shelves are computed again this often (frames) while they move.
const STEP: usize = 32;

pub struct Enhancer {
    rate: u32,
    want: Enhance,
    /// The output playing now (cpal's id).
    device: Option<String>,
    volume: f64,
    /// The system's own volume, as dB turned down (0 while unknown).
    system_db: f64,
    now: Headphones,
    /// What `now` takes over from, and how far that is (0..1).
    old: Option<Headphones>,
    fade: f64,
    /// Asked for while a fade was under way: next.
    next: Option<Headphones>,
    gains: [Param; 3],
    pre: Param,
    coefs: [Coefs; 3],
    applied: [f32; 3],
    state: [[BiquadState; 3]; 2],
}

impl Enhancer {
    pub fn new(rate: u32) -> Self {
        let rate = rate.max(1);
        Self {
            rate,
            want: Enhance::default(),
            device: None,
            volume: 1.0,
            system_db: 0.0,
            now: Headphones::new(&[], false, rate as f64),
            old: None,
            fade: 1.0,
            next: None,
            gains: std::array::from_fn(|_| Param::new(0.0)),
            pre: Param::new(1.0),
            coefs: [Coefs::IDENTITY; 3],
            applied: [0.0; 3],
            state: Default::default(),
        }
    }

    /// The same at another rate (the device changed): at once, nothing glides.
    pub fn with_rate(&self, rate: u32) -> Self {
        let mut e = Self::new(rate);
        e.want = self.want.clone();
        e.device = self.device.clone();
        e.volume = self.volume;
        e.system_db = self.system_db;
        e.now = e.headphones();
        let (gains, pre) = e.loud_goal();
        for (p, g) in e.gains.iter_mut().zip(gains) {
            p.set(g as f32);
        }
        e.pre.set(pre as f32);
        e.update_coefs();
        e
    }

    pub fn set(&mut self, want: Enhance) {
        if want == self.want {
            return;
        }
        let before = self.headphones_wanted();
        self.want = want;
        self.headphones_changed(before);
        self.follow();
    }

    /// The music moved to another output.
    pub fn set_device(&mut self, id: Option<String>) {
        let before = self.headphones_wanted();
        self.device = id;
        self.headphones_changed(before);
        self.follow();
    }

    pub fn set_volume(&mut self, volume: f64) {
        self.volume = volume;
        self.follow();
    }

    /// How far the system's own volume is turned down (dB); none: it has none, or does not say.
    pub fn set_system_volume(&mut self, down_db: Option<f64>) {
        self.system_db = down_db.filter(|d| d.is_finite()).unwrap_or(0.0).clamp(0.0, 120.0);
        self.follow();
    }

    /// The low-volume part needs the system's volume.
    pub fn wants_system_volume(&self) -> bool {
        self.want.low_volume
    }

    /// The headphones' parts as they apply on this output.
    fn headphones_wanted(&self) -> (Vec<Filter>, bool) {
        let here = match (&self.want.device, &self.device) {
            (Some(want), Some(now)) => want == now,
            _ => true,
        };
        if here {
            (self.want.filters.clone(), self.want.stage)
        } else {
            (Vec::new(), false)
        }
    }

    fn headphones(&self) -> Headphones {
        let (filters, stage) = self.headphones_wanted();
        Headphones::new(&filters, stage, self.rate as f64)
    }

    fn headphones_changed(&mut self, before: (Vec<Filter>, bool)) {
        if before == self.headphones_wanted() {
            return;
        }
        let new = self.headphones();
        if self.old.is_some() {
            self.next = Some(new);
        } else {
            self.old = Some(std::mem::replace(&mut self.now, new));
            self.fade = 0.0;
        }
    }

    /// The shelves' gains, and the level for them and the headphone's correction together.
    fn loud_goal(&self) -> ([f64; 3], f64) {
        let own = slider_db(self.volume);
        let gains = if self.want.low_volume { loud_gains(own + self.system_db) } else { [0.0; 3] };
        let headphones = self.next.as_ref().unwrap_or(&self.now);
        if headphones.peak == 0.0 && gains.iter().all(|g| *g == 0.0) {
            return (gains, 1.0);
        }
        let rate = self.rate as f64;
        let coefs: [Coefs; 3] = std::array::from_fn(|i| loud_coefs(i, gains[i], rate));
        let peak = response_db(&coefs, rate).iter().zip(&headphones.response).map(|(a, b)| a + b + headphones.peak).fold(0.0, f64::max);
        // The app's own volume is applied after the limiter: what it takes off
        // is room for what is added here, and so is `room_db`. Only the rest is
        // taken back (the correction has already taken all of its own).
        let room = own + self.want.room_db.clamp(0.0, ROOM_MAX_DB);
        (gains, db(headphones.peak - (peak - room).max(0.0)))
    }

    fn follow(&mut self) {
        let (gains, pre) = self.loud_goal();
        for (p, g) in self.gains.iter_mut().zip(gains) {
            p.target(g as f32, LOUD_TAU, self.rate);
        }
        self.pre.target(pre as f32, LOUD_TAU, self.rate);
    }

    fn update_coefs(&mut self) {
        for i in 0..3 {
            let g = self.gains[i].value();
            if g != self.applied[i] {
                self.coefs[i] = loud_coefs(i, g as f64, self.rate as f64);
                self.applied[i] = g;
            }
        }
    }

    fn loud_rests(&mut self) -> bool {
        if self.pre.moving() || self.pre.value() != 1.0 || self.gains.iter().any(|g| g.moving() || g.value() != 0.0) {
            return false;
        }
        let rest = self.state.iter().flatten().all(|s| s.z1.abs() < 1e-9 && s.z2.abs() < 1e-9);
        if rest {
            self.state = Default::default();
        }
        rest
    }

    /// Nothing switched on (or nothing to do now): the music goes through untouched.
    pub fn passes_through(&mut self) -> bool {
        self.old.is_none() && self.now.idle() && self.loud_rests()
    }

    /// A hard cut: the filters forget the music before it.
    pub fn reset_state(&mut self) {
        self.now.reset();
        if let Some(old) = self.old.as_mut() {
            old.reset();
        }
        self.state = Default::default();
    }

    /// In place, on interleaved stereo.
    pub fn process(&mut self, buf: &mut [f32]) {
        if self.passes_through() {
            return;
        }
        let fade_step = 1.0 / (FADE_SEC * self.rate as f64);
        for block in buf.chunks_mut(STEP * 2) {
            let frames = block.len() / 2;
            if self.gains.iter().any(Param::moving) {
                for g in self.gains.iter_mut() {
                    for _ in 0..frames {
                        g.next(0);
                    }
                }
                self.update_coefs();
            }
            for frame in block.chunks_exact_mut(2) {
                let (l, r) = (frame[0] as f64, frame[1] as f64);
                let (mut ol, mut or) = self.now.tick(l, r);
                if let Some(old) = self.old.as_mut() {
                    let (pl, pr) = old.tick(l, r);
                    ol = pl + (ol - pl) * self.fade;
                    or = pr + (or - pr) * self.fade;
                    self.fade += fade_step;
                    if self.fade >= 1.0 {
                        self.fade = 1.0;
                        self.old = self.next.take().map(|next| {
                            self.fade = 0.0;
                            std::mem::replace(&mut self.now, next)
                        });
                    }
                }
                let pre = self.pre.next(0) as f64;
                for (ch, (out, mut x)) in frame.iter_mut().zip([ol * pre, or * pre]).enumerate() {
                    for (state, c) in self.state[ch].iter_mut().zip(&self.coefs) {
                        x = state.process(c, x);
                    }
                    // Runaway values never reach the output.
                    *out = if x.is_finite() { x as f32 } else { 0.0 };
                }
            }
            self.now.keep_sane();
            for s in self.state.iter_mut().flatten() {
                if !s.z1.is_finite() || !s.z2.is_finite() {
                    *s = BiquadState::default();
                }
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const RATE: u32 = 48000;

    fn filter(kind: FilterKind, hz: f64, gain: f64, q: f64) -> Filter {
        Filter { kind, hz, gain, q }
    }

    /// Sennheiser HD 650, as in src/data/headphones.txt.
    fn hd650() -> Vec<Filter> {
        use FilterKind::*;
        vec![
            filter(LowShelf, 105.0, 6.4, 0.7),
            filter(Peaking, 8800.0, 5.1, 1.42),
            filter(Peaking, 118.0, -3.1, 0.5),
            filter(Peaking, 37.0, 0.7, 3.96),
            filter(Peaking, 3169.0, -1.7, 3.89),
            filter(HighShelf, 10000.0, -2.1, 0.7),
            filter(Peaking, 1227.0, -1.2, 2.53),
            filter(Peaking, 2055.0, 1.2, 3.23),
            filter(Peaking, 587.0, 0.4, 1.19),
            filter(Peaking, 5332.0, -1.1, 5.75),
        ]
    }

    fn tone(hz: f64, left: f64, right: f64, sec: f64) -> Vec<f32> {
        (0..(RATE as f64 * sec) as usize)
            .flat_map(|i| {
                let v = 0.1 * (2.0 * PI * hz * i as f64 / RATE as f64).sin();
                [(v * left) as f32, (v * right) as f32]
            })
            .collect()
    }

    fn run(e: &mut Enhancer, buf: &mut [f32]) {
        for block in buf.chunks_mut(512 * 2) {
            e.process(block);
        }
    }

    /// Each ear's level (dB, against the 0.1 that went in) once it has settled.
    fn levels(e: &mut Enhancer, hz: f64, left: f64, right: f64) -> (f64, f64) {
        let mut buf = tone(hz, left, right, 1.5);
        run(e, &mut buf);
        let tail = &buf[buf.len() - RATE as usize..];
        let rms = |ch: usize| (tail.iter().skip(ch).step_by(2).map(|v| (*v as f64).powi(2)).sum::<f64>() / (tail.len() / 2) as f64).sqrt();
        let dbs = |v: f64| 20.0 * (v.max(1e-12) / (0.1 * FRAC_1_SQRT_2)).log10();
        (dbs(rms(0)), dbs(rms(1)))
    }

    fn settled(want: Enhance, volume: f64, system: Option<f64>) -> Enhancer {
        let mut e = Enhancer::new(RATE);
        e.set(want);
        e.set_volume(volume);
        e.set_system_volume(system);
        let mut quiet = vec![0.0; RATE as usize * 4];
        run(&mut e, &mut quiet);
        e
    }

    #[test]
    fn off_or_loud_it_is_bit_exact() {
        let song = tone(440.0, 1.0, 0.5, 0.5);
        for (want, volume, system) in [
            (Enhance::default(), 0.1, Some(40.0)),
            (Enhance { low_volume: true, ..Default::default() }, 1.0, None),
            (Enhance { low_volume: true, ..Default::default() }, 0.6, Some(0.5)),
        ] {
            let mut e = settled(want, volume, system);
            assert!(e.passes_through());
            let mut buf = song.clone();
            run(&mut e, &mut buf);
            assert_eq!(buf, song);
        }
        // On and off again: untouched again.
        let mut e = settled(Enhance { low_volume: true, stage: true, filters: hd650(), ..Default::default() }, 0.2, Some(10.0));
        assert!(!e.passes_through());
        e.set(Enhance::default());
        run(&mut e, &mut vec![0.0; RATE as usize * 6]);
        assert!(e.passes_through());
    }

    #[test]
    fn what_low_volume_takes_from_the_ear_comes_back() {
        // ISO 226: from 80 to 60 phon the ear loses this much against 1 kHz (dB).
        for (hz, lost) in [(40.0, 8.9), (63.0, 7.6), (100.0, 6.2), (200.0, 3.9), (400.0, 1.8), (1000.0, 0.0), (12500.0, 3.2)] {
            let coefs: [Coefs; 3] = std::array::from_fn(|i| loud_coefs(i, loud_gains(LOUD_FROM_DB + 20.0)[i], 48000.0));
            let got: f64 = coefs.iter().map(|c| 20.0 * magnitude(c, hz, 48000.0).log10()).sum();
            assert!((got - LOUD_SHARE * lost).abs() < 0.6, "{hz} Hz: {got:.2} dB, the ear lost {lost}");
        }
        // The app's slider and the system's volume count together, and there is an end to it.
        assert_eq!(loud_gains(10.0), [0.0; 3]);
        assert_eq!(loud_gains(38.0), loud_gains(90.0));
        assert!(loud_gains(38.0).iter().sum::<f64>() < 12.0);
        assert!((slider_db(0.5) - 12.04).abs() < 0.01 && slider_db(1.0) == 0.0);
    }

    #[test]
    fn low_volume_never_drives_the_limiter() {
        let on = Enhance { low_volume: true, ..Default::default() };
        // Turned down in the app: the middle keeps its level, the low end comes up
        // by less than the volume took.
        let mut e = settled(on.clone(), 0.25, None);
        let (mid, _) = levels(&mut e, 1000.0, 1.0, 1.0);
        let (bass, _) = levels(&mut e, 40.0, 1.0, 1.0);
        assert!(mid.abs() < 0.3, "{mid}");
        assert!(bass > 2.5 && bass < slider_db(0.25), "{bass}");
        // Turned down in the system: no note comes out louder than it went in.
        let mut e = settled(on, 1.0, Some(30.0));
        for hz in [30.0, 60.0, 200.0, 1000.0, 5000.0, 12000.0, 16000.0] {
            let (l, _) = levels(&mut e, hz, 1.0, 1.0);
            assert!(l < 0.05, "{hz} Hz: {l}");
        }
        let (bass, mid) = (levels(&mut e, 40.0, 1.0, 1.0).0, levels(&mut e, 1000.0, 1.0, 1.0).0);
        assert!(bass - mid > 4.0, "{bass} {mid}");
    }

    #[test]
    fn a_headphone_is_evened_out_and_never_louder() {
        let mut e = settled(Enhance { filters: hd650(), ..Default::default() }, 1.0, None);
        let coefs: Vec<Coefs> = hd650().iter().map(|f| f.coefs(48000.0)).collect();
        let peak = response_db(&coefs, 48000.0).iter().copied().fold(0.0, f64::max);
        // AutoEq's own preamp for it is -6.1 dB.
        assert!((peak - 6.0).abs() < 0.4, "{peak}");
        for hz in [30.0, 105.0, 587.0, 1000.0, 3169.0, 8800.0, 15000.0] {
            let want: f64 = coefs.iter().map(|c| 20.0 * magnitude(c, hz, 48000.0).log10()).sum::<f64>() - peak;
            let (l, r) = levels(&mut e, hz, 1.0, 1.0);
            assert!((l - want).abs() < 0.1 && (r - want).abs() < 0.1, "{hz} Hz: {l:.2} {r:.2}, wanted {want:.2}");
            assert!(l < 0.05);
        }
    }

    /// With room, the middle keeps its level: as much is taken back as there is no room for.
    #[test]
    fn what_there_is_room_for_is_not_taken_back() {
        let flat = |want: Enhance, volume, system| levels(&mut settled(want, volume, system), 1000.0, 1.0, 1.0).0;
        let low = Enhance { low_volume: true, ..Default::default() };
        // The system turned down by 24 dB: bass up by some 4 dB, all of it in the room there is.
        let (without, with) = (flat(low.clone(), 1.0, Some(24.0)), flat(Enhance { room_db: 4.0, ..low.clone() }, 1.0, Some(24.0)));
        assert!(without < -3.0 && with.abs() < 0.6, "{without} {with}");
        // A headphone's correction alone: 6 dB at the most, 4 of them have room.
        let hp = Enhance { filters: hd650(), ..Default::default() };
        let (without, with) = (flat(hp.clone(), 1.0, None), flat(Enhance { room_db: 4.0, ..hp.clone() }, 1.0, None));
        assert!((with - without - 4.0).abs() < 0.05, "{without} {with}");
        // The app turned down gives the same room, and there is never more than was taken.
        assert!((flat(hp.clone(), 0.5, None) - (without + 6.0)).abs() < 0.4);
        assert!((flat(Enhance { room_db: 99.0, ..hp }, 0.3, None) - flat(Enhance { filters: hd650(), ..Default::default() }, 0.3, None)).abs() < 0.01);
        // No note goes past the room: that is all the limiter is ever given.
        let mut e = settled(Enhance { room_db: 4.0, filters: hd650(), ..low }, 1.0, Some(30.0));
        for hz in [30.0, 60.0, 200.0, 1000.0, 5000.0, 8800.0, 12000.0, 16000.0] {
            let (l, _) = levels(&mut e, hz, 1.0, 1.0);
            assert!(l < 4.05, "{hz} Hz: {l}");
        }
    }

    /// The same numbers stand in the web engine's tests (tests/enhance.test.ts).
    #[test]
    fn the_filters_do_what_the_web_engines_do() {
        let coefs: Vec<Coefs> = hd650().iter().map(|f| f.coefs(48000.0)).collect();
        for (hz, want) in [(30.0, 5.825), (60.0, 3.768), (105.0, 0.158), (400.0, -0.689), (1227.0, -1.121), (3169.0, -1.33), (5332.0, 0.02), (8800.0, 4.352), (16000.0, -1.566)] {
            let got: f64 = coefs.iter().map(|c| 20.0 * magnitude(c, hz, 48000.0).log10()).sum();
            assert!((got - want).abs() < 0.01, "{hz} Hz: {got}");
        }
    }

    #[test]
    fn the_stage_lets_the_low_end_across_and_leaves_the_middle_alone() {
        let mut e = settled(Enhance { stage: true, ..Default::default() }, 1.0, None);
        // The same on both sides: untouched at every frequency.
        for hz in [60.0, 700.0, 4000.0] {
            let (l, r) = levels(&mut e, hz, 1.0, 1.0);
            assert!(l.abs() < 0.01 && r.abs() < 0.01, "{hz} Hz: {l} {r}");
        }
        // One side only: the other ear hears the low end 8 dB quieter, the top hardly.
        let (l, r) = levels(&mut e, 60.0, 1.0, 0.0);
        assert!((l - r - 8.0).abs() < 0.3, "{l} {r}");
        let (l, r) = levels(&mut e, 8000.0, 1.0, 0.0);
        assert!(l - r > 20.0 && l.abs() < 0.3, "{l} {r}");
    }

    #[test]
    fn headphone_parts_play_only_on_their_output() {
        let want = Enhance { low_volume: false, stage: true, filters: hd650(), device: Some("coreaudio:headphones".into()), ..Default::default() };
        let mut e = settled(want, 1.0, None);
        // The output is not known yet: they play.
        assert!(!e.passes_through());
        e.set_device(Some("coreaudio:speakers".into()));
        run(&mut e, &mut vec![0.0; RATE as usize]);
        assert!(e.passes_through());
        e.set_device(Some("coreaudio:headphones".into()));
        run(&mut e, &mut vec![0.0; RATE as usize]);
        assert!(!e.passes_through());
        // Another rate (another output): the same settings, at once.
        let mut f = e.with_rate(44100);
        assert!(!f.passes_through());
        f.set_device(Some("coreaudio:speakers".into()));
        run(&mut f, &mut vec![0.0; RATE as usize]);
        assert!(f.passes_through());
    }

    #[test]
    fn changes_do_not_click() {
        // A 110 Hz tone at 0.1 moves at most 0.0015 a sample.
        let mut e = Enhancer::new(RATE);
        let mut buf = tone(110.0, 1.0, 0.6, 6.0);
        let all = Enhance { low_volume: true, stage: true, filters: hd650(), ..Default::default() };
        for (i, block) in buf.chunks_mut(512 * 2).enumerate() {
            match i {
                20 => e.set(all.clone()),
                // Within the fade: the change waits for its end.
                22 => e.set(Enhance { filters: hd650()[..3].to_vec(), ..all.clone() }),
                23 => e.set(Enhance { stage: false, ..all.clone() }),
                80 => e.set_volume(0.1),
                140 => e.set_system_volume(Some(30.0)),
                200 => e.set_volume(1.0),
                260 => e.set(Enhance::default()),
                _ => {}
            }
            e.process(block);
        }
        let step = buf.windows(3).step_by(2).map(|w| (w[2] - w[0]).abs()).fold(0f32, f32::max);
        assert!(step < 0.004, "a step of {step}");
        assert!(buf.iter().all(|v| v.is_finite()));
        assert!(e.passes_through());
    }

    #[test]
    fn broken_filters_are_left_out() {
        for bad in [filter(FilterKind::Peaking, f64::NAN, 1.0, 1.0), filter(FilterKind::Peaking, 100.0, 40.0, 1.0), filter(FilterKind::Peaking, 100.0, 1.0, 0.0), filter(FilterKind::LowShelf, 1.0, 1.0, 1.0)] {
            assert!(!bad.valid());
            assert!(Headphones::new(&[bad], false, 48000.0).idle());
        }
        assert!(hd650().iter().all(Filter::valid));
        // Settings keep them short: {"kind":"p","hz":…}.
        let text = serde_json::to_string(&hd650()[1]).unwrap();
        assert_eq!(text, r#"{"kind":"p","hz":8800.0,"gain":5.1,"q":1.42}"#);
        // Above what the output can carry: nothing is done.
        assert_eq!(filter(FilterKind::Peaking, 20000.0, 6.0, 1.0).coefs(32000.0), Coefs::IDENTITY);
    }
}
