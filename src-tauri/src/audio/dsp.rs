//! The arithmetic of the native mixer: the same curves, filters and limits as
//! the web engine (src/player/dsp.ts and engine.ts), so a song sounds the same
//! whichever engine plays it.

use std::f64::consts::{PI, SQRT_2};

/// dB → linear gain.
pub fn db(v: f64) -> f64 {
    10f64.powf(v / 20.0)
}

/// The EQ's band centres (Hz), each a peaking filter.
pub const EQ_FREQUENCIES: [f64; 10] = [32.0, 64.0, 125.0, 250.0, 500.0, 1000.0, 2000.0, 4000.0, 8000.0, 16000.0];
/// One octave between bands: Q = √2, a filter about an octave wide.
pub const EQ_Q: f64 = SQRT_2;
/// A band's gain is kept within ±12 dB.
pub const EQ_MAX_DB: f64 = 12.0;
/// The filters behind the sliders (`eq_design`) stay within this.
const EQ_FILTER_MAX_DB: f64 = 24.0;
const EQ_DESIGN_ROUNDS: usize = 24;

/// Equal-power crossfade curves (dsp.ts `fadeCurve`): the sum of both songs'
/// power stays constant.
pub fn fade_curve(fade_in: bool, from: f32, to: f32, points: usize) -> Vec<f32> {
    let points = points.max(2);
    (0..points)
        .map(|i| {
            let x = i as f64 / (points - 1) as f64;
            let (from, to) = (from as f64, to as f64);
            if fade_in {
                let shape = (x * PI / 2.0).sin();
                (from + (to - from) * shape) as f32
            } else {
                let shape = (x * PI / 2.0).cos();
                (to + (from - to) * shape) as f32
            }
        })
        .collect()
}

// ── automation ───────────────────────────────────────────────────────────────

/// How a gain moves, in rendered frames (the Web Audio AudioParam calls the web
/// engine uses for its gains: setValueAtTime, setTargetAtTime, setValueCurveAtTime).
#[derive(Debug, Clone)]
enum Ramp {
    None,
    /// Exponential approach: each frame moves `coef` of the way.
    Target { target: f32, coef: f32 },
    /// A value curve over `len` frames from `start`, linearly interpolated (Web Audio spec).
    Curve { points: Vec<f32>, start: u64, len: u64 },
}

#[derive(Debug, Clone)]
pub struct Param {
    value: f32,
    ramp: Ramp,
}

impl Param {
    pub fn new(value: f32) -> Self {
        Self { value, ramp: Ramp::None }
    }

    pub fn value(&self) -> f32 {
        self.value
    }

    /// The value it is heading for (the end of a ramp, or the value now).
    pub fn goal(&self) -> f32 {
        match &self.ramp {
            Ramp::None => self.value,
            Ramp::Target { target, .. } => *target,
            Ramp::Curve { points, .. } => points.last().copied().unwrap_or(self.value),
        }
    }

    pub fn moving(&self) -> bool {
        !matches!(self.ramp, Ramp::None)
    }

    pub fn set(&mut self, value: f32) {
        self.value = value;
        self.ramp = Ramp::None;
    }

    /// setTargetAtTime: approach `target` with time constant `tau_sec`.
    pub fn target(&mut self, target: f32, tau_sec: f64, rate: u32) {
        let frames = (tau_sec * rate as f64).max(1.0);
        let coef = (1.0 - (-1.0 / frames).exp()) as f32;
        self.ramp = Ramp::Target { target, coef };
    }

    pub fn curve(&mut self, points: Vec<f32>, start: u64, len: u64) {
        if let Some(first) = points.first() {
            self.value = *first;
        }
        self.ramp = Ramp::Curve { points, start, len: len.max(1) };
    }

    /// The value for rendered frame `frame` (call once per frame, in order).
    pub fn next(&mut self, frame: u64) -> f32 {
        match &mut self.ramp {
            Ramp::None => {}
            Ramp::Target { target, coef } => {
                let next = self.value + (*target - self.value) * *coef;
                // Arrived, or so close that a step no longer changes the f32
                // (a slow approach to 1.0 stalls some 1e-4 short, inaudible):
                // the value is the target and the ramp ends, rather than
                // running for ever.
                if (next - *target).abs() < 1e-6 || next == self.value {
                    self.value = *target;
                    self.ramp = Ramp::None;
                } else {
                    self.value = next;
                }
            }
            Ramp::Curve { points, start, len } => {
                let t = frame.saturating_sub(*start);
                if t >= *len || points.len() < 2 {
                    self.value = points.last().copied().unwrap_or(self.value);
                    self.ramp = Ramp::None;
                } else {
                    let n = points.len() - 1;
                    let x = (n as f64) * (t as f64) / (*len as f64);
                    let k = (x.floor() as usize).min(n - 1);
                    let frac = (x - k as f64) as f32;
                    self.value = points[k] + (points[k + 1] - points[k]) * frac;
                }
            }
        }
        self.value
    }
}

// ── EQ ───────────────────────────────────────────────────────────────────────

#[derive(Debug, Clone, Copy, PartialEq)]
pub enum Kind {
    Peaking,
    /// Second-order lowpass/highpass (the sound effects use them with
    /// q = 1/√2, Butterworth); `gain_db` plays no part.
    LowPass,
    HighPass,
    /// The sound enhancement's (enhance.rs). q = 1/√2 is the slope of Web
    /// Audio's shelves (S = 1).
    LowShelf,
    HighShelf,
}

/// Normalized biquad coefficients (a0 = 1): b0, b1, b2, a1, a2.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Coefs {
    pub b0: f64,
    pub b1: f64,
    pub b2: f64,
    pub a1: f64,
    pub a2: f64,
}

impl Coefs {
    pub const IDENTITY: Coefs = Coefs { b0: 1.0, b1: 0.0, b2: 0.0, a1: 0.0, a2: 0.0 };
}

/// The coefficients Web Audio uses for BiquadFilterNode (the Audio EQ
/// Cookbook; shelves with S = 1), as in dsp.ts `coefficients`.
pub fn coefficients(kind: Kind, f0: f64, gain_db: f64, q: f64, rate: f64) -> Coefs {
    // Web Audio clamps the frequency to [0, Nyquist].
    let f0 = f0.clamp(0.0, rate / 2.0);
    let a = 10f64.powf(gain_db / 40.0);
    let w0 = 2.0 * PI * f0 / rate;
    let (sin, cos) = w0.sin_cos();
    let (b0, b1, b2, a0, a1, a2) = match kind {
        Kind::Peaking => {
            let alpha = sin / (2.0 * q);
            (1.0 + alpha * a, -2.0 * cos, 1.0 - alpha * a, 1.0 + alpha / a, -2.0 * cos, 1.0 - alpha / a)
        }
        Kind::LowPass | Kind::HighPass => {
            let alpha = sin / (2.0 * q);
            let (b0, b1) = if kind == Kind::LowPass { ((1.0 - cos) / 2.0, 1.0 - cos) } else { ((1.0 + cos) / 2.0, -(1.0 + cos)) };
            (b0, b1, b0, 1.0 + alpha, -2.0 * cos, 1.0 - alpha)
        }
        Kind::LowShelf | Kind::HighShelf => {
            let s = 2.0 * a.sqrt() * sin / (2.0 * q);
            // The two mirror each other: the cosine's sign, and the odd terms'.
            let (c, odd) = if kind == Kind::LowShelf { (cos, 1.0) } else { (-cos, -1.0) };
            (
                a * (a + 1.0 - (a - 1.0) * c + s),
                odd * 2.0 * a * (a - 1.0 - (a + 1.0) * c),
                a * (a + 1.0 - (a - 1.0) * c - s),
                a + 1.0 + (a - 1.0) * c + s,
                odd * -2.0 * (a - 1.0 + (a + 1.0) * c),
                a + 1.0 + (a - 1.0) * c - s,
            )
        }
    };
    if !a0.is_finite() || a0.abs() < 1e-12 {
        return Coefs::IDENTITY;
    }
    Coefs { b0: b0 / a0, b1: b1 / a0, b2: b2 / a0, a1: a1 / a0, a2: a2 / a0 }
}

/// The filter's gain at frequency f, as a ratio.
pub fn magnitude(c: &Coefs, f: f64, rate: f64) -> f64 {
    let w = 2.0 * PI * f / rate;
    let (re_b, im_b) = (c.b0 + c.b1 * (-w).cos() + c.b2 * (-2.0 * w).cos(), c.b1 * (-w).sin() + c.b2 * (-2.0 * w).sin());
    let (re_a, im_a) = (1.0 + c.a1 * (-w).cos() + c.a2 * (-2.0 * w).cos(), c.a1 * (-w).sin() + c.a2 * (-2.0 * w).sin());
    re_b.hypot(im_b) / re_a.hypot(im_a)
}

/// Response in dB at frequency f of the ten filters at these gains (dsp.ts `chainDb`).
fn chain_db(gains: &[f64; 10], f: f64, rate: f64) -> f64 {
    let mut m = 1.0;
    for (f0, g) in EQ_FREQUENCIES.iter().zip(gains) {
        if *g != 0.0 {
            m *= magnitude(&coefficients(Kind::Peaking, *f0, *g, EQ_Q, rate), f, rate);
        }
    }
    20.0 * m.log10()
}

/// The sliders as numbers the filters can take: ten, finite, within ±12 dB.
fn eq_bands(bands: &[f64]) -> [f64; 10] {
    std::array::from_fn(|i| bands.get(i).copied().filter(|b| b.is_finite()).unwrap_or(0.0).clamp(-EQ_MAX_DB, EQ_MAX_DB))
}

/// The gains the ten filters need so that the whole equalizer is at each
/// slider's own value at that slider's frequency (dsp.ts `eqDesign`).
/// Neighbouring filters overlap, so a filter simply set to its slider's value
/// would leave the sum off by several dB; here what the neighbours add is
/// taken into account, round by round, until it fits.
pub fn eq_design(bands: &[f64], rate: f64) -> [f64; 10] {
    let want = eq_bands(bands);
    let mut gains = want;
    if want.iter().all(|b| *b == 0.0) {
        return gains;
    }
    for _ in 0..EQ_DESIGN_ROUNDS {
        let off: [f64; 10] = std::array::from_fn(|i| {
            // A band the device's rate cannot carry does nothing: nothing to fit.
            if EQ_FREQUENCIES[i] >= rate * 0.49 {
                0.0
            } else {
                want[i] - chain_db(&gains, EQ_FREQUENCIES[i], rate)
            }
        });
        for i in 0..10 {
            gains[i] = (gains[i] + 0.8 * off[i]).clamp(-EQ_FILTER_MAX_DB, EQ_FILTER_MAX_DB);
        }
    }
    gains
}

/// The highest point of the filters' response over 20 Hz – 20 kHz (dsp.ts `eqPeakDb`).
fn eq_peak_db(gains: &[f64; 10], rate: f64) -> f64 {
    (0..=400).map(|i| 20.0 * 1000f64.powf(i as f64 / 400.0)).filter(|f| *f < rate * 0.49).map(|f| chain_db(gains, f, rate)).fold(0.0, f64::max)
}

/// The preamp (dB) for the filters' gains (dsp.ts `eqPreampDb`): minus the
/// highest point of their response, so the EQ never adds level.
pub fn eq_preamp_db(gains: &[f64; 10], rate: f64) -> f64 {
    -eq_peak_db(gains, rate)
}

/// One biquad, transposed direct form II, one channel.
#[derive(Debug, Clone, Copy, Default)]
pub(super) struct BiquadState {
    pub(super) z1: f64,
    pub(super) z2: f64,
}

impl BiquadState {
    #[inline]
    pub(super) fn process(&mut self, c: &Coefs, x: f64) -> f64 {
        let y = c.b0 * x + self.z1;
        self.z1 = c.b1 * x - c.a1 * y + self.z2;
        self.z2 = c.b2 * x - c.a2 * y;
        y
    }
}

/// The 10-band EQ for a stereo signal, with smoothed band gains and preamp
/// (setTargetAtTime with 30 ms, as in engine.ts `applyEq`).
pub struct Equalizer {
    rate: f64,
    /// The sliders as last set (all 0 while off).
    bands: [f64; 10],
    gains: [Param; 10],
    preamp: Param,
    coefs: [Coefs; 10],
    applied: [f32; 10],
    state: [[BiquadState; 10]; 2],
    frame: u64,
}

/// Coefficients are recomputed this often (frames) while a gain moves.
const EQ_STEP: usize = 32;
const EQ_TAU: f64 = 0.03;

impl Equalizer {
    pub fn new(rate: u32) -> Self {
        let mut eq = Self {
            rate: rate as f64,
            bands: [0.0; 10],
            gains: std::array::from_fn(|_| Param::new(0.0)),
            preamp: Param::new(1.0),
            coefs: [Coefs::IDENTITY; 10],
            applied: [f32::NAN; 10],
            state: [[BiquadState::default(); 10]; 2],
            frame: 0,
        };
        eq.update_coefs();
        eq
    }

    /// The same settings at another sample rate (the device changed).
    pub fn with_rate(&self, rate: u32) -> Self {
        let mut eq = Self::new(rate);
        eq.bands = self.bands;
        let gains = eq_design(&eq.bands, eq.rate);
        for (param, g) in eq.gains.iter_mut().zip(gains) {
            param.set(g as f32);
        }
        eq.preamp.set(db(eq_preamp_db(&gains, eq.rate)) as f32);
        eq.update_coefs();
        eq
    }

    pub fn set(&mut self, enabled: bool, bands: &[f64], rate: u32) {
        self.bands = if enabled { eq_bands(bands) } else { [0.0; 10] };
        let gains = eq_design(&self.bands, self.rate);
        for (param, g) in self.gains.iter_mut().zip(gains) {
            param.target(g as f32, EQ_TAU, rate);
        }
        self.preamp.target(db(eq_preamp_db(&gains, self.rate)) as f32, EQ_TAU, rate);
    }

    fn update_coefs(&mut self) {
        for i in 0..10 {
            let g = self.gains[i].value();
            if g != self.applied[i] {
                self.coefs[i] = coefficients(Kind::Peaking, EQ_FREQUENCIES[i], g as f64, EQ_Q, self.rate);
                self.applied[i] = g;
            }
        }
    }

    /// Off (or every band at 0 dB), nothing moving and the filters at rest:
    /// the chain is a pass-through, and the twenty filters are not run at all
    /// (the usual case, most listeners leave the EQ off). What the filters
    /// still hold after the EQ was turned off dies away first, so the switch
    /// is seamless.
    fn passes_through(&mut self) -> bool {
        if self.preamp.moving() || self.preamp.value() != 1.0 || self.gains.iter().any(|g| g.moving() || g.value() != 0.0) {
            return false;
        }
        let at_rest = self.state.iter().flatten().all(|s| s.z1.abs() < 1e-9 && s.z2.abs() < 1e-9);
        if at_rest {
            self.state = [[BiquadState::default(); 10]; 2];
        }
        at_rest
    }

    /// A hard cut: the filters forget the music before it.
    pub fn reset_state(&mut self) {
        self.state = [[BiquadState::default(); 10]; 2];
    }

    /// Preamp and the ten bands, in place, on interleaved stereo.
    pub fn process(&mut self, buf: &mut [f32]) {
        for block in buf.chunks_mut(EQ_STEP * 2) {
            let frames = block.len() / 2;
            if self.passes_through() {
                // Nothing to do: the music goes through as it is.
                self.frame += frames as u64;
                continue;
            }
            if self.gains.iter().any(Param::moving) {
                // Advance the smoothed gains by this block, then use their values.
                for g in self.gains.iter_mut() {
                    for k in 0..frames as u64 {
                        g.next(self.frame + k);
                    }
                }
                self.update_coefs();
            }
            for frame in block.chunks_exact_mut(2) {
                let pre = self.preamp.next(self.frame) as f64;
                self.frame += 1;
                for (ch, sample) in frame.iter_mut().enumerate() {
                    let mut x = *sample as f64 * pre;
                    for (state, c) in self.state[ch].iter_mut().zip(self.coefs.iter()) {
                        x = state.process(c, x);
                    }
                    // Denormals and runaway values never reach the output.
                    *sample = if x.is_finite() { x as f32 } else { 0.0 };
                }
            }
            for ch in self.state.iter_mut() {
                for s in ch.iter_mut() {
                    if !s.z1.is_finite() || !s.z2.is_finite() {
                        *s = BiquadState::default();
                    }
                }
            }
        }
    }
}

// ── limiter ──────────────────────────────────────────────────────────────────

/// The safety limiter's threshold (dsp.ts LIMITER.thresholdDb).
pub const LIMITER_THRESHOLD_DB: f64 = -1.0;
const LIMITER_LOOKAHEAD_SEC: f64 = 0.005;
const LIMITER_ATTACK_SEC: f64 = 0.001;
/// dsp.ts LIMITER.releaseSec.
const LIMITER_RELEASE_SEC: f64 = 0.25;

/// A look-ahead peak limiter at the web engine's threshold. The web engine's
/// DynamicsCompressorNode (ratio 20, knee 0) adds a makeup gain that its trim
/// takes back; this one adds none, so it needs no trim and music below the
/// threshold passes unchanged, exactly as there.
///
/// The level is judged on the signal times the volume that will be applied
/// after it (the output callback applies the volume), so that, as in the web
/// graph (volume before the limiter), a turned-down song is not limited.
pub struct Limiter {
    ceiling: f32,
    delay: Vec<f32>,
    pos: usize,
    lookahead: usize,
    /// Required gains of the frames in the look-ahead window: a monotonic
    /// deque (index, gain) for the window minimum.
    mins: std::collections::VecDeque<(u64, f32)>,
    index: u64,
    gain: f32,
    attack: f32,
    release: f32,
    /// The gain applied just now (for diagnostics and tests).
    pub reduction: f32,
}

impl Limiter {
    pub fn new(rate: u32) -> Self {
        let lookahead = ((rate as f64 * LIMITER_LOOKAHEAD_SEC) as usize).max(1);
        let coef = |sec: f64| (1.0 - (-1.0 / (sec * rate as f64)).exp()) as f32;
        Self {
            ceiling: db(LIMITER_THRESHOLD_DB) as f32,
            delay: vec![0.0; lookahead * 2],
            pos: 0,
            lookahead,
            mins: std::collections::VecDeque::with_capacity(lookahead + 2),
            index: 0,
            gain: 1.0,
            attack: coef(LIMITER_ATTACK_SEC),
            release: coef(LIMITER_RELEASE_SEC),
            reduction: 1.0,
        }
    }

    #[cfg(test)]
    pub fn ceiling(&self) -> f32 {
        self.ceiling
    }

    /// Frames between a sample going in and coming out.
    pub fn latency(&self) -> usize {
        self.lookahead
    }

    /// A hard cut (a seek, another song): nothing of before comes out after.
    pub fn reset(&mut self) {
        self.delay.iter_mut().for_each(|v| *v = 0.0);
        self.mins.clear();
        self.gain = 1.0;
        self.pos = 0;
    }

    /// In place, on interleaved stereo. `detect_scale` is the volume the output will get.
    pub fn process(&mut self, buf: &mut [f32], detect_scale: f32) {
        let scale = if detect_scale.is_finite() { detect_scale.clamp(0.0, 1.0) } else { 1.0 };
        for frame in buf.chunks_exact_mut(2) {
            let (l, r) = (frame[0], frame[1]);
            let peak = l.abs().max(r.abs()) * scale;
            let need = if peak > self.ceiling { self.ceiling / peak } else { 1.0 };
            // Window minimum over the frames still in the delay line.
            while self.mins.back().is_some_and(|(_, g)| *g >= need) {
                self.mins.pop_back();
            }
            self.mins.push_back((self.index, need));
            while self.mins.front().is_some_and(|(i, _)| *i + (self.lookahead as u64) < self.index) {
                self.mins.pop_front();
            }
            let target = self.mins.front().map(|(_, g)| *g).unwrap_or(1.0);
            let coef = if target < self.gain { self.attack } else { self.release };
            self.gain += (target - self.gain) * coef;
            self.index += 1;

            // Out comes the frame from `lookahead` frames ago.
            let at = self.pos * 2;
            let (dl, dr) = (self.delay[at], self.delay[at + 1]);
            self.delay[at] = l;
            self.delay[at + 1] = r;
            self.pos = (self.pos + 1) % self.lookahead;
            self.reduction = self.gain;
            // The last word: a peak the smoothing has not caught is clipped at the ceiling.
            let limit = if scale > 0.0 { self.ceiling / scale } else { f32::MAX };
            frame[0] = (dl * self.gain).clamp(-limit, limit);
            frame[1] = (dr * self.gain).clamp(-limit, limit);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn close(a: f64, b: f64, eps: f64) -> bool {
        (a - b).abs() <= eps
    }

    #[test]
    fn biquads_follow_the_web_audio_formulas() {
        // A peaking filter has exactly its gain at its centre.
        for rate in [44100.0, 48000.0] {
            for g in [-12.0, -3.0, 4.5, 12.0] {
                let c = coefficients(Kind::Peaking, 1000.0, g, EQ_Q, rate);
                assert!(close(20.0 * magnitude(&c, 1000.0, rate).log10(), g, 1e-9));
            }
            // 0 dB is a pass-through.
            let c = coefficients(Kind::Peaking, 500.0, 0.0, EQ_Q, rate);
            assert!(close(c.b0, 1.0, 1e-12) && close(c.b1, c.a1, 1e-12) && close(c.b2, c.a2, 1e-12));
        }
        // Known values (RBJ cookbook / Web Audio): peaking, 1 kHz, +6 dB, Q √2, 48 kHz.
        let c = coefficients(Kind::Peaking, 1000.0, 6.0, EQ_Q, 48000.0);
        assert!(close(c.b0, 1.0314868027, 1e-9), "{c:?}");
        assert!(close(c.b1, -1.9201576605, 1e-9), "{c:?}");
        assert!(close(c.b2, 0.9052398226, 1e-9), "{c:?}");
        assert!(close(c.a1, -1.9201576605, 1e-9), "{c:?}");
        assert!(close(c.a2, 0.9367266253, 1e-9), "{c:?}");
    }

    #[test]
    fn shelves_reach_their_gain_at_their_end() {
        let q = std::f64::consts::FRAC_1_SQRT_2;
        for rate in [44100.0, 48000.0] {
            for g in [-12.0, -3.0, 4.5, 12.0] {
                let low = coefficients(Kind::LowShelf, 200.0, g, q, rate);
                let high = coefficients(Kind::HighShelf, 8000.0, g, q, rate);
                let at = |c: &Coefs, f: f64| 20.0 * magnitude(c, f, rate).log10();
                // All of it at their own end, half at their frequency, none at the other end.
                assert!(close(at(&low, 0.0), g, 1e-6) && close(at(&low, 200.0), g / 2.0, 1e-6) && close(at(&low, rate / 2.0), 0.0, 1e-6));
                assert!(close(at(&high, rate / 2.0), g, 1e-6) && close(at(&high, 8000.0), g / 2.0, 1e-6) && close(at(&high, 0.0), 0.0, 1e-6));
            }
        }
    }

    #[test]
    fn butterworth_lowpass_and_highpass() {
        let q = std::f64::consts::FRAC_1_SQRT_2;
        for rate in [44100.0, 48000.0] {
            let lp = coefficients(Kind::LowPass, 1000.0, 0.0, q, rate);
            let hp = coefficients(Kind::HighPass, 1000.0, 0.0, q, rate);
            // −3 dB at the corner, unity in the passband, nothing at the far end.
            assert!(close(20.0 * magnitude(&lp, 1000.0, rate).log10(), -3.0103, 1e-3));
            assert!(close(20.0 * magnitude(&hp, 1000.0, rate).log10(), -3.0103, 1e-3));
            assert!(close(magnitude(&lp, 0.0, rate), 1.0, 1e-12));
            assert!(close(magnitude(&hp, rate / 2.0, rate), 1.0, 1e-9));
            assert!(magnitude(&lp, rate / 2.0, rate) < 1e-9);
            assert!(magnitude(&hp, 0.0, rate) < 1e-12);
        }
    }

    const PRESETS: [[f64; 10]; 5] = [
        [6.0, 5.0, 4.0, 2.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0],
        [0.0, 0.0, 0.0, 0.0, 0.0, 0.0, 2.0, 4.0, 5.0, 6.0],
        [-2.0, -2.0, -1.0, 1.0, 3.0, 4.0, 3.0, 1.0, 0.0, -1.0],
        [5.0, 4.0, 1.0, 0.0, -2.0, 1.0, 0.0, 1.0, 4.0, 5.0],
        [4.0, 3.0, 2.0, 1.0, 1.0, 1.0, 2.0, 3.0, 3.0, 2.0],
    ];

    #[test]
    fn every_slider_is_what_the_equalizer_does_at_its_frequency() {
        let mut cases = PRESETS.to_vec();
        cases.push([6.0, -3.0, 4.0, 0.0, 2.0, -6.0, 3.0, 12.0, -12.0, 5.0]);
        cases.push([12.0; 10]);
        cases.push([-12.0; 10]);
        for i in 0..10 {
            cases.push(std::array::from_fn(|k| if k == i { 12.0 } else { 0.0 }));
        }
        // The hardest there is: every neighbour at the other end.
        cases.push(std::array::from_fn(|k| if k % 2 == 0 { 12.0 } else { -12.0 }));
        for bands in cases {
            for rate in [44100.0, 48000.0, 96000.0] {
                let gains = eq_design(&bands, rate);
                for (f, want) in EQ_FREQUENCIES.iter().zip(bands) {
                    let got = chain_db(&gains, *f, rate);
                    assert!(close(got, want, 0.1), "{bands:?} at {f} Hz, {rate}: {got}");
                }
                // With the preamp, no frequency comes out louder than it went in.
                let pre = eq_preamp_db(&gains, rate);
                assert!(eq_peak_db(&gains, rate) + pre < 1e-9);
                assert!(pre <= 0.0 && pre > -13.5, "{bands:?}: {pre}");
            }
        }
        assert_eq!(eq_design(&[0.0; 10], 48000.0), [0.0; 10]);
        assert_eq!(eq_preamp_db(&[0.0; 10], 48000.0), 0.0);
        // A headset at 16 kHz has no room for the top bands: they do nothing, and nothing breaks.
        assert!(eq_design(&[12.0; 10], 16000.0).iter().all(|g| g.is_finite()));
    }

    #[test]
    fn the_equalizer_measured_with_tones() {
        // Not the formulas: tones through the real thing.
        for bands in [PRESETS[0], PRESETS[2], [12.0, 0.0, 0.0, -6.0, 0.0, 6.0, 0.0, 0.0, 3.0, -9.0]] {
            for rate in [44100u32, 48000] {
                let gains = eq_design(&bands, rate as f64);
                let pre = eq_preamp_db(&gains, rate as f64);
                for (hz, want) in EQ_FREQUENCIES.iter().zip(bands) {
                    let mut eq = Equalizer::new(rate);
                    eq.set(true, &bands, rate);
                    let mut buf: Vec<f32> = (0..rate as usize * 2).flat_map(|i| [(0.2 * (2.0 * PI * hz * i as f64 / rate as f64).sin()) as f32; 2]).collect();
                    eq.process(&mut buf);
                    let tail = &buf[rate as usize * 2..];
                    let level = (tail.iter().map(|v| (*v as f64).powi(2)).sum::<f64>() / tail.len() as f64).sqrt();
                    let got = 20.0 * (level / (0.2 / SQRT_2)).log10() - pre;
                    assert!(close(got, want, 0.15), "{hz} Hz at {rate}: {got:.2} dB, the slider says {want}");
                }
            }
        }
    }

    #[test]
    fn the_design_matches_dsp_ts() {
        // Reference values from src/player/dsp.ts (tests/audio.test.ts checks the same ones).
        let bands = [6.0, -3.0, 4.0, 0.0, 2.0, -6.0, 3.0, 12.0, -12.0, 5.0];
        for (rate, gains, preamp, at_100, at_3000) in [
            (44100.0, [6.804772, -5.255444, 4.930353, -1.154507, 3.309040, -7.477224, 1.813693, 14.611267, -14.960141, 5.863835], -12.051271, 1.883131, 7.055257),
            (48000.0, [6.804775, -5.255460, 4.930368, -1.154684, 3.309474, -7.482210, 1.790922, 14.750075, -15.208554, 6.145994], -12.054395, 1.883142, 7.081437),
        ] {
            let got = eq_design(&bands, rate);
            assert!(got.iter().zip(gains).all(|(g, w)| close(*g, w, 1e-5)), "{rate}: {got:?}");
            assert!(close(eq_preamp_db(&got, rate), preamp, 1e-5));
            assert!(close(chain_db(&got, 100.0, rate), at_100, 1e-5));
            assert!(close(chain_db(&got, 3000.0, rate), at_3000, 1e-5));
        }
    }

    #[test]
    fn fade_curves_match_dsp_ts() {
        let out = fade_curve(false, 0.8, 0.0, 5);
        let want_out = [0.8, 0.7391036, 0.5656855, 0.3061467, 0.0];
        let inn = fade_curve(true, 0.0, 1.2, 5);
        let want_in = [0.0, 0.4592201, 0.8485281, 1.1086555, 1.2];
        for i in 0..5 {
            assert!(close(out[i] as f64, want_out[i], 1e-6));
            assert!(close(inn[i] as f64, want_in[i], 1e-6));
        }
        // Equal power: in² + out² stays constant through the whole fade.
        let (a, b) = (fade_curve(true, 0.0, 1.0, 64), fade_curve(false, 1.0, 0.0, 64));
        for i in 0..64 {
            assert!(close((a[i] * a[i] + b[i] * b[i]) as f64, 1.0, 1e-5));
        }
    }

    #[test]
    fn a_curve_param_interpolates_like_web_audio() {
        let mut p = Param::new(0.0);
        p.curve(vec![0.0, 1.0, 0.0], 100, 100);
        assert_eq!(p.next(100), 0.0);
        assert!(close(p.next(125) as f64, 0.5, 1e-6));
        assert!(close(p.next(150) as f64, 1.0, 1e-6));
        assert!(close(p.next(175) as f64, 0.5, 1e-6));
        assert_eq!(p.next(200), 0.0);
        assert!(!p.moving());
        let mut t = Param::new(0.0);
        t.target(1.0, 0.01, 1000);
        let mut v = 0.0;
        for f in 0..10 {
            v = t.next(f);
        }
        // One time constant: 63 % of the way.
        assert!(close(v as f64, 1.0 - (-1f64).exp(), 0.01));
        // A slow approach ends exactly on its target (an f32 step near 1.0
        // stops moving short of it), so the ramp does not run for ever.
        for (from, to) in [(0.3f32, 1.0f32), (0.0, 6.0), (12.0, 0.0), (1.0, 0.25)] {
            let mut p = Param::new(from);
            p.target(to, 0.03, 48000);
            let mut f = 0;
            while p.moving() && f < 48000 * 5 {
                p.next(f);
                f += 1;
            }
            assert!(!p.moving(), "{from} → {to} still moving at {}", p.value());
            assert_eq!(p.value(), to);
        }
    }

    #[test]
    fn a_flat_eq_passes_the_music_through_untouched() {
        let rate = 48000;
        let tone = |n: usize| -> Vec<f32> { (0..n).flat_map(|i| [0.5 * ((i as f32) * 0.031).sin(), 0.4 * ((i as f32) * 0.017).cos()]).collect() };
        // Off from the start: the very same samples.
        let mut eq = Equalizer::new(rate);
        let mut buf = tone(4800);
        let original = buf.clone();
        eq.process(&mut buf);
        assert_eq!(buf, original);
        // On: the music changes.
        let bands = [6.0, -3.0, 4.0, 0.0, 2.0, -6.0, 3.0, 12.0, -12.0, 5.0];
        eq.set(true, &bands, rate);
        let mut on = tone(48000);
        let before = on.clone();
        eq.process(&mut on);
        assert!(on.iter().zip(&before).any(|(a, b)| (a - b).abs() > 0.01));
        // Off again: once the gains have glided back and the filters died
        // away, the samples go through untouched again.
        eq.set(false, &bands, rate);
        let mut settle = tone(48000 * 3);
        eq.process(&mut settle);
        let mut buf = tone(4800);
        let original = buf.clone();
        eq.process(&mut buf);
        assert_eq!(buf, original);
    }

    #[test]
    fn the_limiter_never_exceeds_its_ceiling() {
        let rate = 48000;
        let mut lim = Limiter::new(rate);
        let ceiling = lim.ceiling();
        // Quiet music passes unchanged (only delayed).
        let mut quiet: Vec<f32> = (0..4800).flat_map(|i| {
            let v = 0.5 * ((i as f32) * 0.05).sin();
            [v, -v]
        }).collect();
        let original = quiet.clone();
        lim.process(&mut quiet, 1.0);
        let la = lim.lookahead;
        for i in la..4800 {
            assert!((quiet[i * 2] - original[(i - la) * 2]).abs() < 1e-6);
        }
        // A loud burst (+12 dB) and single spikes never get through above the ceiling.
        let mut loud: Vec<f32> = (0..48000).flat_map(|i| {
            let v = if i % 7919 == 0 { 8.0 } else if (10000..30000).contains(&i) { 4.0 * ((i as f32) * 0.02).sin() } else { 0.3 };
            [v, v * 0.5]
        }).collect();
        lim.process(&mut loud, 1.0);
        let max = loud.iter().fold(0f32, |m, v| m.max(v.abs()));
        assert!(max <= ceiling + 1e-6, "{max} > {ceiling}");
        // A turned-down song is judged at its output level: not limited.
        let mut lim = Limiter::new(rate);
        let mut boosted = vec![1.2f32; 9600];
        lim.process(&mut boosted, 0.5);
        assert!((boosted[9598] - 1.2).abs() < 1e-6);
        assert!(boosted.iter().all(|v| v * 0.5 <= ceiling + 1e-6));
    }
}
