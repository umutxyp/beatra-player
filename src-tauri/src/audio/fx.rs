//! The sound effects (8D, concert hall, wide stereo, vocals down, lo-fi radio,
//! party next door), after the EQ and before the limiter. The same formulas
//! as the web engine (src/player/dsp-fx.ts and engine.ts), so an effect
//! sounds the same whichever engine plays the song.
//!
//! The web engine plays the reverb through a ConvolverNode with Freeverb's
//! impulse response; here the same Freeverb runs live. "Off" leaves the
//! samples untouched (not even read), and a change of effect crossfades the
//! old one into the new one, so neither clicks.

use std::f64::consts::{FRAC_1_SQRT_2, PI, SQRT_2};

use super::dsp::{coefficients, BiquadState, Coefs, Kind, Param};

/// The effects, as the settings and the web view name them.
pub const FX_MODES: [&str; 7] = ["off", "8d", "hall", "wide", "karaoke", "lofi", "nextroom"];

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Mode {
    Off,
    EightD,
    Hall,
    Wide,
    Karaoke,
    Lofi,
    NextRoom,
}

impl Mode {
    /// In the order of FX_MODES.
    const ALL: [Mode; 7] = [Mode::Off, Mode::EightD, Mode::Hall, Mode::Wide, Mode::Karaoke, Mode::Lofi, Mode::NextRoom];

    /// One of FX_MODES (exactly), else None.
    pub fn parse(s: &str) -> Option<Mode> {
        FX_MODES.iter().position(|m| *m == s).map(|i| Mode::ALL[i])
    }
}

/// The amount glides like a Web Audio setTargetAtTime with this time constant.
const FX_TAU: f64 = 0.05;
/// Filter coefficients follow the gliding amount this often (frames).
const FX_STEP: usize = 64;
/// A change of effect crossfades over this many frames (≈ 43 ms at 48 kHz).
const FADE_FRAMES: usize = 2048;
/// Effects still fading out at once; a further switch inside one fade drops the quietest.
const MAX_FADING: usize = 4;
/// Butterworth: q = 1/√2 (−3.0103 dB in Web Audio's lowpass/highpass Q).
const BUTTERWORTH_Q: f64 = FRAC_1_SQRT_2;
/// 8D: how fast the sound goes from ear to ear and back (Hz).
const PAN_HZ: f64 = 0.15;
/// Turned down a little: a loud song pushed to one side stays clear of the limiter.
const PAN_LEVEL: f64 = 0.9;
/// 8D: the stereo is brought together this far, and stays so: an instrument
/// that sits on one side is still heard when the sound is at the other ear.
const PAN_SIDE: f64 = 0.5;
/// Concert hall: the reverb is fed from here up (Hz), so the bass stays firm.
const HALL_HP_HZ: f64 = 150.0;
/// Vocals down: the bass (on the middle) is kept below this (Hz).
const KARAOKE_LP_HZ: f64 = 200.0;
/// Values this small are flushed to zero, so a dying reverb never falls into
/// denormals (slow on some CPUs).
const TINY: f64 = 1e-30;

// ── Freeverb ─────────────────────────────────────────────────────────────────

/// A Freeverb setting: room size, damping and silence before the reverb (s).
#[derive(Debug, Clone, Copy)]
pub struct Preset {
    pub room: f64,
    pub damp: f64,
    pub pre_delay: f64,
}

#[cfg(test)]
pub const ROOM: Preset = Preset { room: 0.55, damp: 0.5, pre_delay: 0.0 };
pub const HALL: Preset = Preset { room: 0.88, damp: 0.35, pre_delay: 0.025 };
pub const SMALL: Preset = Preset { room: 0.5, damp: 0.7, pre_delay: 0.0 };

const COMBS: [usize; 8] = [1116, 1188, 1277, 1356, 1422, 1491, 1557, 1617];
const ALLPASSES: [usize; 4] = [556, 441, 341, 225];
/// The right side's delays are this much longer (at 44.1 kHz): the stereo spread.
const STEREO_SPREAD: usize = 23;

/// Freeverb's 44.1 kHz delays at another sample rate, rounded (as dsp-fx.ts `freeverbTunings`).
fn tuning(n: usize, rate: u32) -> usize {
    ((n as f64 * rate as f64 / 44100.0).round() as usize).max(1)
}

struct Comb {
    buf: Vec<f64>,
    pos: usize,
    store: f64,
}

impl Comb {
    fn new(len: usize) -> Self {
        Self { buf: vec![0.0; len], pos: 0, store: 0.0 }
    }

    #[inline]
    fn tick(&mut self, x: f64, feedback: f64, damp1: f64, damp2: f64) -> f64 {
        let out = self.buf[self.pos];
        self.store = out * damp2 + self.store * damp1;
        if self.store.abs() < TINY {
            self.store = 0.0;
        }
        self.buf[self.pos] = x + self.store * feedback;
        self.pos += 1;
        if self.pos == self.buf.len() {
            self.pos = 0;
        }
        out
    }

    fn clear(&mut self) {
        self.buf.iter_mut().for_each(|v| *v = 0.0);
        self.store = 0.0;
    }
}

struct Allpass {
    buf: Vec<f64>,
    pos: usize,
}

impl Allpass {
    fn new(len: usize) -> Self {
        Self { buf: vec![0.0; len], pos: 0 }
    }

    #[inline]
    fn tick(&mut self, x: f64) -> f64 {
        let b = self.buf[self.pos];
        let v = x + b * 0.5;
        self.buf[self.pos] = if v.abs() < TINY { 0.0 } else { v };
        self.pos += 1;
        if self.pos == self.buf.len() {
            self.pos = 0;
        }
        -x + b
    }

    fn clear(&mut self) {
        self.buf.iter_mut().for_each(|v| *v = 0.0);
    }
}

/// Jezar's Freeverb (public domain): eight damped combs in parallel, then
/// four allpasses in series, per side, at full width. Its buffers are made
/// here, once; `tick` never allocates.
pub struct Freeverb {
    comb_l: [Comb; 8],
    comb_r: [Comb; 8],
    ap_l: [Allpass; 4],
    ap_r: [Allpass; 4],
    pre: Vec<f64>,
    pre_pos: usize,
    feedback: f64,
    damp1: f64,
    damp2: f64,
}

impl Freeverb {
    pub fn new(rate: u32, p: Preset) -> Self {
        let pre = (p.pre_delay * rate as f64).round().max(0.0) as usize;
        let damp1 = p.damp * 0.4;
        Self {
            comb_l: std::array::from_fn(|i| Comb::new(tuning(COMBS[i], rate))),
            comb_r: std::array::from_fn(|i| Comb::new(tuning(COMBS[i] + STEREO_SPREAD, rate))),
            ap_l: std::array::from_fn(|i| Allpass::new(tuning(ALLPASSES[i], rate))),
            ap_r: std::array::from_fn(|i| Allpass::new(tuning(ALLPASSES[i] + STEREO_SPREAD, rate))),
            pre: vec![0.0; pre],
            pre_pos: 0,
            feedback: p.room * 0.28 + 0.7,
            damp1,
            damp2: 1.0 - damp1,
        }
    }

    /// One frame: the reverb (left, right) of the mono input m = (L + R) / 2,
    /// with Freeverb's input gain (0.03) and wet scale (3).
    #[inline]
    pub fn tick(&mut self, m: f64) -> (f64, f64) {
        let m = if self.pre.is_empty() {
            m
        } else {
            let delayed = self.pre[self.pre_pos];
            self.pre[self.pre_pos] = m;
            self.pre_pos += 1;
            if self.pre_pos == self.pre.len() {
                self.pre_pos = 0;
            }
            delayed
        };
        let input = m * 0.03;
        let (fb, d1, d2) = (self.feedback, self.damp1, self.damp2);
        let (mut l, mut r) = (0.0, 0.0);
        for c in self.comb_l.iter_mut() {
            l += c.tick(input, fb, d1, d2);
        }
        for c in self.comb_r.iter_mut() {
            r += c.tick(input, fb, d1, d2);
        }
        for a in self.ap_l.iter_mut() {
            l = a.tick(l);
        }
        for a in self.ap_r.iter_mut() {
            r = a.tick(r);
        }
        (3.0 * l, 3.0 * r)
    }

    fn clear(&mut self) {
        self.comb_l.iter_mut().chain(self.comb_r.iter_mut()).for_each(Comb::clear);
        self.ap_l.iter_mut().chain(self.ap_r.iter_mut()).for_each(Allpass::clear);
        self.pre.iter_mut().for_each(|v| *v = 0.0);
    }
}

// ── the effects ──────────────────────────────────────────────────────────────

/// 8D: how far to the sides the sound goes (1: all of it in one ear).
fn pan_depth(a: f64) -> f64 {
    0.6 + 0.35 * a
}

/// How loud each ear hears the sound at `p` (−1 left … 0 in the middle … 1
/// right): equal power, so it is as loud at the side as in the middle. Only
/// the two levels move; the sound itself is the same all the way round.
#[inline]
pub fn pan_gains(p: f64) -> (f64, f64) {
    let (sin, cos) = ((p.clamp(-1.0, 1.0) + 1.0) * PI / 4.0).sin_cos();
    (SQRT_2 * cos, SQRT_2 * sin)
}

/// Brings the two sides together: `side` 1 is the stereo as it was, 0 mono.
#[inline]
fn narrow(l: f64, r: f64, side: f64) -> (f64, f64) {
    let (m, s) = ((l + r) * 0.5, (l - r) * 0.5 * side);
    (m + s, m - s)
}

fn butterworth(kind: Kind, f0: f64, rate: f64) -> Coefs {
    coefficients(kind, f0, 0.0, BUTTERWORTH_Q, rate)
}

fn lofi_coefs(a: f64, rate: f64) -> (Coefs, Coefs) {
    (butterworth(Kind::HighPass, 120.0 + 280.0 * a, rate), butterworth(Kind::LowPass, 9000.0 - 6000.0 * a, rate))
}

fn nextroom_coefs(a: f64, rate: f64) -> Coefs {
    butterworth(Kind::LowPass, 1200.0 - 850.0 * a, rate)
}

/// A filter that ran away (it cannot, but a NaN must never stick) starts over.
fn sane(states: &mut [BiquadState]) {
    for s in states.iter_mut() {
        if !s.z1.is_finite() || !s.z2.is_finite() {
            *s = BiquadState::default();
        }
    }
}

/// One effect with its own state.
enum Proc {
    Off,
    EightD { phase: f64 },
    Hall { hp: Coefs, state: [BiquadState; 1], verb: Box<Freeverb> },
    Wide,
    Karaoke { lp: Coefs, state: [BiquadState; 1] },
    Lofi { applied: f32, hp: Coefs, lp: Coefs, state: [BiquadState; 4] },
    NextRoom { applied: f32, lp: Coefs, state: [BiquadState; 2], verb: Box<Freeverb> },
}

impl Proc {
    /// Allocates (the reverb's buffers): only from `set` and `with_rate`.
    fn new(mode: Mode, rate: u32, a: f32) -> Self {
        let r = rate as f64;
        let af = a as f64;
        match mode {
            Mode::Off => Proc::Off,
            Mode::EightD => Proc::EightD { phase: 0.0 },
            Mode::Hall => Proc::Hall { hp: butterworth(Kind::HighPass, HALL_HP_HZ, r), state: Default::default(), verb: Box::new(Freeverb::new(rate, HALL)) },
            Mode::Wide => Proc::Wide,
            Mode::Karaoke => Proc::Karaoke { lp: butterworth(Kind::LowPass, KARAOKE_LP_HZ, r), state: Default::default() },
            Mode::Lofi => {
                let (hp, lp) = lofi_coefs(af, r);
                Proc::Lofi { applied: a, hp, lp, state: Default::default() }
            }
            Mode::NextRoom => Proc::NextRoom {
                applied: a,
                lp: nextroom_coefs(af, r),
                state: Default::default(),
                verb: Box::new(Freeverb::new(rate, SMALL)),
            },
        }
    }

    /// The filters follow the amount (every FX_STEP frames).
    fn update(&mut self, a: f32, rate: f64) {
        match self {
            Proc::Hall { state, .. } | Proc::Karaoke { state, .. } => sane(state),
            Proc::Lofi { applied, hp, lp, state } => {
                if *applied != a {
                    (*hp, *lp) = lofi_coefs(a as f64, rate);
                    *applied = a;
                }
                sane(state);
            }
            Proc::NextRoom { applied, lp, state, .. } => {
                if *applied != a {
                    *lp = nextroom_coefs(a as f64, rate);
                    *applied = a;
                }
                sane(state);
            }
            _ => {}
        }
    }

    fn reset_state(&mut self) {
        match self {
            Proc::Hall { state, verb, .. } => {
                *state = Default::default();
                verb.clear();
            }
            Proc::Karaoke { state, .. } => *state = Default::default(),
            Proc::Lofi { state, .. } => *state = Default::default(),
            Proc::NextRoom { state, verb, .. } => {
                *state = Default::default();
                verb.clear();
            }
            // (8D goes on from where it is: a seek does not throw the sound to another ear.)
            Proc::Off | Proc::Wide | Proc::EightD { .. } => {}
        }
    }

    /// One frame (left, right) at amount `a` (0..1).
    #[inline]
    fn tick(&mut self, l: f64, r: f64, a: f64, rate: f64) -> (f64, f64) {
        match self {
            Proc::Off => (l, r),
            Proc::EightD { phase } => {
                let (gl, gr) = pan_gains(pan_depth(a) * (2.0 * PI * *phase).sin());
                *phase += PAN_HZ / rate;
                if *phase >= 1.0 {
                    *phase -= 1.0;
                }
                let (l, r) = narrow(l, r, PAN_SIDE);
                (PAN_LEVEL * gl * l, PAN_LEVEL * gr * r)
            }
            Proc::Hall { hp, state, verb } => {
                // The share of the hall grows, the loudness stays.
                let (dry, wet) = ((1.0 - 0.5 * a * a).sqrt(), 0.28 * a);
                let (vl, vr) = verb.tick(state[0].process(hp, (l + r) * 0.5));
                (l * dry + wet * vl, r * dry + wet * vr)
            }
            Proc::Wide => {
                let k = 1.0 + 1.2 * a;
                let c = 1.0 / (1.0 + 0.25 * (k - 1.0));
                let (m, s) = ((l + r) * 0.5, (l - r) * 0.5);
                (c * (m + k * s), c * (m - k * s))
            }
            Proc::Karaoke { lp, state } => {
                let (m, s) = ((l + r) * 0.5, (l - r) * 0.5);
                let low = state[0].process(lp, m);
                let wet = 1.4 * a;
                ((1.0 - a) * l + wet * (s + low), (1.0 - a) * r + wet * (low - s))
            }
            Proc::Lofi { hp, lp, state, .. } => {
                let d = 1.0 + 3.0 * a;
                // Driven harder it would only get louder: `out` takes that back.
                let (norm, out) = (d.tanh(), 0.9 / (1.0 + 0.85 * a));
                // An old radio has one speaker.
                let (l, r) = narrow(l, r, 1.0 - a);
                let shape = |x: f64, st: &mut [BiquadState]| {
                    let high = st[0].process(hp, x);
                    let y = st[1].process(lp, high).clamp(-1.0, 1.0);
                    (d * y).tanh() / norm * out
                };
                let (left, right) = state.split_at_mut(2);
                (shape(l, left), shape(r, right))
            }
            Proc::NextRoom { lp, state, verb, .. } => {
                // Through a wall the two speakers become nearly one.
                let (l, r) = narrow(l, r, 1.0 - 0.8 * a);
                let fl = state[0].process(lp, l);
                let fr = state[1].process(lp, r);
                let wet = 0.25 * a;
                let (vl, vr) = verb.tick((fl + fr) * 0.5);
                (fl + wet * vl, fr + wet * vr)
            }
        }
    }
}

/// The effect stage of the mixer, on interleaved stereo.
pub struct Effects {
    rate: u32,
    mode: Mode,
    /// a = amount / 100, smoothed.
    amount: Param,
    cur: Proc,
    /// Effects fading out, each with its weight when the fade began.
    fading: Vec<(Proc, f32)>,
    /// 0 → 1 over FADE_FRAMES after a change of effect: `cur` is weighted by
    /// it, the ones fading out by (1 − fade); equal gain, the weights always sum to 1.
    fade: f32,
}

impl Effects {
    pub fn new(rate: u32) -> Self {
        Self { rate: rate.max(1), mode: Mode::Off, amount: Param::new(0.6), cur: Proc::Off, fading: Vec::with_capacity(MAX_FADING + 1), fade: 1.0 }
    }

    /// The same effect at another sample rate (the device changed): a hard
    /// cut, so the reverb starts empty.
    pub fn with_rate(&self, rate: u32) -> Self {
        let mut fx = Self::new(rate);
        fx.mode = self.mode;
        fx.amount.set(self.amount.goal());
        fx.cur = Proc::new(self.mode, fx.rate, fx.amount.value());
        fx
    }

    /// `amount` is 0..100. A new effect fades in while the old one fades out;
    /// a new amount glides there. The reverb's buffers are made here.
    pub fn set(&mut self, mode: Mode, amount: f64, rate: u32) {
        let a = if amount.is_finite() { (amount.clamp(0.0, 100.0) / 100.0) as f32 } else { 0.6 };
        let rate = rate.max(1);
        if mode == self.mode {
            self.amount.target(a, FX_TAU, rate);
            return;
        }
        if self.passes_through() {
            // Nothing playing depends on the amount yet: the new effect starts at it.
            self.amount.set(a);
        } else {
            self.amount.target(a, FX_TAU, rate);
        }
        // What sounds now keeps its share and fades out from there.
        let t = self.fade;
        self.fading.retain_mut(|(_, w)| {
            *w *= 1.0 - t;
            *w > 1e-4
        });
        let old = std::mem::replace(&mut self.cur, Proc::new(mode, self.rate, self.amount.value()));
        if t > 1e-4 {
            self.fading.push((old, t));
        }
        while self.fading.len() > MAX_FADING {
            // Switched again and again within one fade: the quietest goes.
            if let Some(i) = self.fading.iter().enumerate().min_by(|x, y| x.1 .1.total_cmp(&y.1 .1)).map(|(i, _)| i) {
                self.fading.remove(i);
            }
        }
        self.fade = 0.0;
        self.mode = mode;
    }

    /// Off and no fade under way: the music goes through untouched, and is
    /// not even read.
    pub fn passes_through(&self) -> bool {
        self.mode == Mode::Off && self.fade >= 1.0
    }

    /// A hard cut (a seek, another song): no reverb of before rings on after.
    pub fn reset_state(&mut self) {
        self.cur.reset_state();
        for (p, _) in self.fading.iter_mut() {
            p.reset_state();
        }
    }

    /// In place, on interleaved stereo. Never allocates.
    pub fn process(&mut self, buf: &mut [f32]) {
        if self.passes_through() {
            return;
        }
        let rate = self.rate as f64;
        let step = 1.0 / FADE_FRAMES as f32;
        for block in buf.chunks_mut(FX_STEP * 2) {
            let now = self.amount.value();
            self.cur.update(now, rate);
            if self.fade < 1.0 {
                for (p, _) in self.fading.iter_mut() {
                    p.update(now, rate);
                }
            }
            for frame in block.chunks_exact_mut(2) {
                let a = self.amount.next(0) as f64;
                let (l, r) = (frame[0] as f64, frame[1] as f64);
                let (mut ol, mut or) = self.cur.tick(l, r, a, rate);
                if self.fade < 1.0 {
                    let t = self.fade as f64;
                    ol *= t;
                    or *= t;
                    for (p, w) in self.fading.iter_mut() {
                        let g = *w as f64 * (1.0 - t);
                        let (pl, pr) = p.tick(l, r, a, rate);
                        ol += g * pl;
                        or += g * pr;
                    }
                    self.fade = (self.fade + step).min(1.0);
                }
                // Runaway values never reach the output.
                frame[0] = if ol.is_finite() { ol as f32 } else { 0.0 };
                frame[1] = if or.is_finite() { or as f32 } else { 0.0 };
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const RATE: u32 = 48000;
    const MODES: [Mode; 7] = Mode::ALL;

    /// A cheap, repeatable noise in [−1, 1].
    fn noise(n: usize, seed: u32) -> Vec<f32> {
        let mut s = seed.wrapping_mul(2654435761).max(1);
        (0..n * 2)
            .map(|_| {
                s ^= s << 13;
                s ^= s >> 17;
                s ^= s << 5;
                (s as f64 / u32::MAX as f64 * 2.0 - 1.0) as f32
            })
            .collect()
    }

    fn sine(n: usize, hz: f64, amp: f64, right: f64) -> Vec<f32> {
        (0..n)
            .flat_map(|i| {
                let v = amp * (2.0 * PI * hz * i as f64 / RATE as f64).sin();
                [v as f32, (v * right) as f32]
            })
            .collect()
    }

    fn run(fx: &mut Effects, buf: &mut [f32]) {
        for block in buf.chunks_mut(512 * 2) {
            fx.process(block);
        }
    }

    #[test]
    fn the_names_are_the_settings_names() {
        let names = ["off", "8d", "hall", "wide", "karaoke", "lofi", "nextroom"];
        assert_eq!(FX_MODES, names);
        for (name, mode) in names.iter().zip([Mode::Off, Mode::EightD, Mode::Hall, Mode::Wide, Mode::Karaoke, Mode::Lofi, Mode::NextRoom]) {
            assert_eq!(Mode::parse(name), Some(mode));
        }
        assert_eq!(Mode::parse("8D"), None);
        assert_eq!(Mode::parse(""), None);
    }

    #[test]
    fn off_is_bit_exact() {
        let mut fx = Effects::new(RATE);
        assert!(fx.passes_through());
        let mut buf = noise(4800, 1);
        let original = buf.clone();
        run(&mut fx, &mut buf);
        assert_eq!(buf, original);
        // On, then off again: once the fade is over, untouched again.
        fx.set(Mode::Hall, 80.0, RATE);
        let mut on = noise(9600, 2);
        let before = on.clone();
        run(&mut fx, &mut on);
        assert!(on.iter().zip(&before).any(|(a, b)| (a - b).abs() > 0.01));
        fx.set(Mode::Off, 80.0, RATE);
        assert!(!fx.passes_through());
        let mut fade = noise(FADE_FRAMES, 3);
        run(&mut fx, &mut fade);
        assert!(fx.passes_through());
        let mut buf = noise(4800, 4);
        let original = buf.clone();
        run(&mut fx, &mut buf);
        assert_eq!(buf, original);
        // A change of amount alone while off changes nothing either.
        fx.set(Mode::Off, 10.0, RATE);
        assert!(fx.passes_through());
    }

    #[test]
    fn every_effect_stays_finite_and_bounded_on_loud_input() {
        for mode in MODES {
            for amount in [0.0, 60.0, 100.0] {
                let mut fx = Effects::new(RATE);
                fx.set(mode, amount, RATE);
                let mut loud = noise(RATE as usize, 7);
                loud.extend(sine(RATE as usize, 60.0, 1.0, -1.0));
                loud.extend(sine(RATE as usize / 2, 1000.0, 1.0, 1.0));
                run(&mut fx, &mut loud);
                let max = loud.iter().fold(0f32, |m, v| m.max(v.abs()));
                assert!(loud.iter().all(|v| v.is_finite()), "{mode:?} {amount}");
                assert!(max < 8.0, "{mode:?} {amount}: {max}");
                if amount < 100.0 {
                    continue;
                }
                // And it dies away to silence (no denormal hum, no runaway).
                let mut quiet = vec![0f32; RATE as usize * 8 * 2];
                run(&mut fx, &mut quiet);
                let tail = quiet[quiet.len() - 2048..].iter().fold(0f32, |m, v| m.max(v.abs()));
                assert!(tail < 1e-4, "{mode:?} {amount}: tail {tail}");
            }
        }
    }

    #[test]
    fn switching_effects_does_not_click() {
        // A low sine moves at most ~0.007 a sample; a switch must not add a step.
        let mut fx = Effects::new(RATE);
        let mut buf = sine(RATE as usize * 8, 110.0, 0.5, 0.8);
        let mut out = Vec::with_capacity(buf.len());
        let order = [Mode::EightD, Mode::Hall, Mode::Wide, Mode::Karaoke, Mode::Lofi, Mode::NextRoom, Mode::Off, Mode::Lofi, Mode::Hall, Mode::Off];
        for (i, block) in buf.chunks_mut(512 * 2).enumerate() {
            // Every 2 blocks (inside one fade, so fades pile up) and every 40.
            if i % 40 == 0 || (100..120).contains(&i) && i % 2 == 0 {
                fx.set(order[(i / 2) % order.len()], ((i * 37) % 101) as f64, RATE);
            }
            fx.process(block);
            out.extend_from_slice(block);
        }
        let mut worst = 0f32;
        for ch in 0..2 {
            for i in 1..out.len() / 2 {
                worst = worst.max((out[i * 2 + ch] - out[(i - 1) * 2 + ch]).abs());
            }
        }
        assert!(worst < 0.03, "a step of {worst}");
    }

    /// Music-like sound: pink, beating, mostly in the middle, about -14 dBFS.
    fn music(sec: usize) -> Vec<f32> {
        let raw = noise(sec * RATE as usize, 11);
        let (mut lp, mut out) = ([[0f64; 3]; 2], Vec::with_capacity(raw.len()));
        for (i, f) in raw.chunks_exact(2).enumerate() {
            let mut v = [0.0; 2];
            for ch in 0..2 {
                let w = f[ch] as f64;
                lp[ch][0] = 0.99765 * lp[ch][0] + w * 0.0990460;
                lp[ch][1] = 0.963 * lp[ch][1] + w * 0.2965164;
                lp[ch][2] = 0.57 * lp[ch][2] + w * 1.0526913;
                v[ch] = (lp[ch].iter().sum::<f64>() + w * 0.1848) * 0.12;
            }
            let beat = 0.35 + 0.65 * (-(i as f64 / RATE as f64 * 2.0).fract() * 4.0).exp();
            let (m, s) = (v[0] * beat, v[1] * 0.4 * beat);
            out.push((m + s) as f32);
            out.push((m - s) as f32);
        }
        out
    }

    /// Loudness as BS.1770 weighs it (48 kHz), in dB.
    fn loudness(buf: &[f32]) -> f64 {
        let shelf = Coefs { b0: 1.53512485958697, b1: -2.69169618940638, b2: 1.19839281085285, a1: -1.69065929318241, a2: 0.73248077421585 };
        let high = Coefs { b0: 1.0, b1: -2.0, b2: 1.0, a1: -1.99004745483398, a2: 0.99007225036621 };
        let mut st = [[BiquadState::default(); 2]; 2];
        let sum: f64 = buf.chunks_exact(2).map(|f| (0..2).map(|c| { let y = st[c][0].process(&shelf, f[c] as f64); st[c][1].process(&high, y).powi(2) }).sum::<f64>()).sum();
        10.0 * (sum / (buf.len() / 2) as f64).log10()
    }

    #[test]
    fn an_effect_changes_the_sound_not_the_loudness() {
        let song = music(17);
        let before = loudness(&song[RATE as usize..]);
        for mode in MODES {
            for amount in [30.0, 60.0, 100.0] {
                let mut fx = Effects::new(RATE);
                fx.set(mode, amount, RATE);
                let mut buf = song.clone();
                run(&mut fx, &mut buf);
                let d = loudness(&buf[RATE as usize..]) - before;
                // Through a wall is quieter, as it is.
                // Karaoke takes the singer out, so what it leaves is less.
                let range = match mode {
                    Mode::NextRoom => -9.0..=-3.0,
                    Mode::Karaoke => -5.0..=1.5,
                    _ => -2.5..=1.5,
                };
                assert!(range.contains(&d), "{mode:?} {amount}: {d:+.1} dB");
            }
        }
    }

    #[test]
    fn with_the_equalizer_at_its_most_every_effect_stays_clean() {
        use super::super::dsp::{Equalizer, Limiter};
        let song = music(4);
        for bands in [[12.0; 10], [12.0, 12.0, 12.0, 0.0, -12.0, -12.0, 0.0, 12.0, 12.0, 12.0]] {
            for mode in MODES {
                let (mut eq, mut fx, mut lim) = (Equalizer::new(RATE), Effects::new(RATE), Limiter::new(RATE));
                eq.set(true, &bands, RATE);
                fx.set(mode, 100.0, RATE);
                let mut buf = song.clone();
                let mut deepest = 1f32;
                for (i, block) in buf.chunks_mut(512 * 2).enumerate() {
                    // Both changed while they play, at the same moment.
                    if i % 90 == 45 {
                        eq.set(i % 180 == 45, &bands, RATE);
                        fx.set(mode, (i % 101) as f64, RATE);
                    }
                    eq.process(block);
                    fx.process(block);
                    lim.process(block, 1.0);
                    deepest = deepest.min(lim.reduction);
                }
                let max = buf.iter().fold(0f32, |m, v| m.max(v.abs()));
                assert!(buf.iter().all(|v| v.is_finite()) && max <= lim.ceiling() + 1e-6, "{mode:?}: {max}");
                assert!(20.0 * deepest.log10() > -4.0, "{mode:?}: the limiter works {:.1} dB", 20.0 * deepest.log10());
            }
        }
    }

    #[test]
    fn wide_at_zero_is_the_music_itself() {
        let mut fx = Effects::new(RATE);
        fx.set(Mode::Wide, 0.0, RATE);
        let mut buf = noise(9600, 5);
        let original = buf.clone();
        run(&mut fx, &mut buf);
        for (a, b) in buf.iter().zip(&original) {
            assert!((a - b).abs() < 1e-6);
        }
        // Wider: the side grows, the middle stays (scaled by c).
        let mut fx = Effects::new(RATE);
        fx.set(Mode::Wide, 100.0, RATE);
        let mut buf = [0.6f32, 0.2].repeat(4096);
        run(&mut fx, &mut buf);
        let (k, c) = (2.2f64, 1.0 / 1.3f64);
        let (l, r) = (buf[8190] as f64, buf[8191] as f64);
        assert!((l - c * (0.4 + k * 0.2)).abs() < 1e-5 && (r - c * (0.4 - k * 0.2)).abs() < 1e-5);
    }

    #[test]
    fn karaoke_removes_what_is_in_the_middle() {
        let mut fx = Effects::new(RATE);
        fx.set(Mode::Karaoke, 100.0, RATE);
        let mut buf = sine(RATE as usize, 1000.0, 0.5, 1.0);
        run(&mut fx, &mut buf);
        let rms = |s: &[f32]| (s.iter().map(|v| (*v as f64).powi(2)).sum::<f64>() / s.len() as f64).sqrt();
        let cut = |buf: &[f32]| 20.0 * (rms(&buf[RATE as usize..]) / (0.5 / 2f64.sqrt())).log10();
        // At 1 kHz what is left is the bass path (LP200 of the middle, ·1.4):
        // 1.4 / √(1 + (1000/200)⁴), −25 dB, as the formula has it.
        let want = 20.0 * (1.4 / (1.0 + 5f64.powi(4)).sqrt()).log10();
        assert!((cut(&buf) - want).abs() < 0.5, "{:.2} dB, want {want:.2}", cut(&buf));
        // From 2 kHz up, the middle is gone by more than 30 dB.
        let mut fx = Effects::new(RATE);
        fx.set(Mode::Karaoke, 100.0, RATE);
        let mut buf = sine(RATE as usize * 2, 2000.0, 0.5, 1.0);
        run(&mut fx, &mut buf);
        assert!(cut(&buf) < -30.0, "only {:.1} dB", cut(&buf));
        // A side-only (L = −R) tone stays.
        let mut fx = Effects::new(RATE);
        fx.set(Mode::Karaoke, 100.0, RATE);
        let mut side = sine(RATE as usize, 1000.0, 0.5, -1.0);
        run(&mut fx, &mut side);
        assert!(rms(&side[RATE as usize..]) > 0.3);
    }

    #[test]
    fn eight_d_goes_from_ear_to_ear_and_leaves_the_sound_alone() {
        for (amount, side_db) in [(0.0, 8.0), (60.0, 15.0), (100.0, 25.0)] {
            let mut fx = Effects::new(RATE);
            fx.set(Mode::EightD, amount, RATE);
            // Two rounds of a low and a high tone, each on its own side.
            let n = (RATE as f64 * 2.0 / PAN_HZ) as usize;
            let tone = |hz: f64, i: usize| 0.3 * (2.0 * PI * hz * i as f64 / RATE as f64).sin();
            let mut buf: Vec<f32> = (0..n).flat_map(|i| [(tone(200.0, i) + 0.2 * tone(8000.0, i)) as f32, (0.2 * tone(200.0, i) + tone(8000.0, i)) as f32]).collect();
            run(&mut fx, &mut buf);
            // How much of a tone an ear hears over 50 ms.
            let part = |at: usize, ch: usize, hz: f64| {
                let w = RATE as usize / 20;
                let (mut re, mut im) = (0.0, 0.0);
                for i in at..at + w {
                    let (s, c) = (2.0 * PI * hz * i as f64 / RATE as f64).sin_cos();
                    re += buf[i * 2 + ch] as f64 * c;
                    im += buf[i * 2 + ch] as f64 * s;
                }
                2.0 * re.hypot(im) / w as f64
            };
            let db = |v: f64| 20.0 * v.log10();
            let (mut most_right, mut most_left, mut loud) = (f64::MIN, f64::MIN, Vec::new());
            let mut tone_of = [Vec::new(), Vec::new()];
            for at in (RATE as usize / 2..n - RATE as usize / 20).step_by(RATE as usize / 10) {
                let low = [part(at, 0, 200.0), part(at, 1, 200.0)];
                let high = [part(at, 0, 8000.0), part(at, 1, 8000.0)];
                // Left and right as the ear compares them: both tones together.
                let ear = |c: usize| low[c].powi(2) + high[c].powi(2);
                most_right = most_right.max(10.0 * (ear(1) / ear(0)).log10());
                most_left = most_left.max(10.0 * (ear(0) / ear(1)).log10());
                loud.push(10.0 * (ear(0) + ear(1)).log10());
                for c in 0..2 {
                    tone_of[c].push(db(high[c] / low[c]));
                }
            }
            assert!(most_right > side_db && most_left > side_db, "{amount}: {most_left:.1} dB left, {most_right:.1} dB right");
            let spread = |v: &[f64]| v.iter().fold(f64::MIN, |a, b| a.max(*b)) - v.iter().fold(f64::MAX, |a, b| a.min(*b));
            // The highs against the lows never change in an ear, nor the loudness: nothing but where it comes from.
            assert!(spread(&tone_of[0]) < 0.2 && spread(&tone_of[1]) < 0.2, "{amount}: the tone moves {:.2} / {:.2} dB", spread(&tone_of[0]), spread(&tone_of[1]));
            assert!(spread(&loud) < 0.2, "{amount}: the loudness moves {:.2} dB", spread(&loud));
        }
        let (l, r) = pan_gains(0.0);
        assert!((l - 1.0).abs() < 1e-12 && (r - 1.0).abs() < 1e-12);
        let (l, r) = pan_gains(1.0);
        assert!(l.abs() < 1e-12 && (r - SQRT_2).abs() < 1e-12);
    }

    /// The first nonzero samples of the ROOM reverb's impulse response at
    /// 48 kHz (unit impulse on m; the 0.03 and ·3 included), for checking
    /// against dsp-fx.ts `freeverbImpulse`.
    const ROOM_48K: [(usize, f64, f64); 8] = [
        (1215, 0.09, 0.0),
        (1240, 0.0, 0.09),
        (1293, 0.09, 0.0),
        (1318, 0.0, 0.09),
        (1390, 0.09, 0.0),
        (1415, 0.0, 0.09),
        (1460, -0.09, 0.0),
        (1476, 0.09, 0.0),
    ];

    #[test]
    fn the_reverb_matches_freeverb() {
        assert_eq!(tuning(1116, 48000), 1215);
        assert_eq!(tuning(1116 + 23, 48000), 1240);
        assert_eq!(tuning(225, 44100), 225);
        let mut verb = Freeverb::new(48000, ROOM);
        let mut found = Vec::new();
        let mut energy = 0.0;
        for n in 0..48000 {
            let (l, r) = verb.tick(if n == 0 { 1.0 } else { 0.0 });
            energy += l * l + r * r;
            for (at, wl, wr) in ROOM_48K_LATER {
                if n == at {
                    assert!((l - wl).abs() < 1e-12 && (r - wr).abs() < 1e-12, "{n}: {l}, {r}");
                }
            }
            if (l != 0.0 || r != 0.0) && found.len() < 8 {
                found.push((n, l, r));
            }
        }
        for ((n, l, r), (wn, wl, wr)) in found.iter().zip(ROOM_48K) {
            assert_eq!(*n, wn);
            assert!((l - wl).abs() < 1e-12 && (r - wr).abs() < 1e-12, "{n}: {l}, {r}");
        }
        assert_eq!(found.len(), 8);
        // The tail as a whole (both sides, first second).
        assert!((energy - ROOM_48K_ENERGY).abs() < 1e-9, "{energy}");
        // HALL's pre-delay: nothing for 25 ms + the shortest comb.
        let mut hall = Freeverb::new(48000, HALL);
        let first = (0..4000).find(|n| hall.tick(if *n == 0 { 1.0 } else { 0.0 }) != (0.0, 0.0));
        assert_eq!(first, Some(1200 + 1215));
    }

    /// Σ (L² + R²) of the first 48000 samples of the ROOM impulse response at 48 kHz.
    const ROOM_48K_ENERGY: f64 = 8.181592920828155;
    /// Two points further into the tail (index, L, R), where feedback and damping show.
    const ROOM_48K_LATER: [(usize, f64, f64); 2] = [(4800, -0.01170566563119622, -0.008285937089890482), (24000, -0.0005004022526008777, -0.002737944291856814)];
}
