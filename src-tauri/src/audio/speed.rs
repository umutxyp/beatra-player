//! Playback speed, 0.5× to 2×, between the mix and the EQ. Two stages, one
//! after the other, each with a speed of its own:
//!
//! - `Tempo` changes how fast the music goes and keeps its pitch (WSOLA: short
//!   overlapping pieces, each taken from where it fits the one before best);
//! - `Varispeed` plays it like a tape or a record at another speed, the pitch
//!   going along (band-limited interpolation, no aliasing when faster).
//!
//! Only one of them does the work once a change has settled; a switch between
//! the two glides, and neither ever clicks. At 1× both step aside: the samples
//! go through untouched and with no delay. Everything before this stage (the
//! decks, the crossfade, the tempo analysis) runs in the song's own time, and
//! everything after it (EQ, effects, limiter) in the listener's.

use std::f64::consts::PI;

pub const SPEED_MIN: f64 = 0.5;
pub const SPEED_MAX: f64 = 2.0;

// ── Varispeed ────────────────────────────────────────────────────────────────

/// Zero crossings of the interpolation kernel on each side.
const HALF: usize = 24;
/// Kernel samples per zero crossing (interpolated linearly in between).
const OVERSAMPLE: usize = 512;
const KAISER_BETA: f64 = 9.0;
/// The speed glides like a hand on the record.
const GLIDE_TAU_SEC: f64 = 0.12;
/// Back at 1×, the read position slides onto a whole frame at this pace (inaudible).
const ALIGN_STEP: f64 = 0.0005;
/// Frames kept before the read position (the kernel at the highest speed).
const HISTORY: usize = HALF * SPEED_MAX as usize + 2;

fn bessel_i0(x: f64) -> f64 {
    let (mut sum, mut term, mut k) = (1.0, 1.0, 1.0);
    while term > 1e-12 * sum {
        term *= (x / (2.0 * k)).powi(2);
        sum += term;
        k += 1.0;
    }
    sum
}

/// One side of a Kaiser-windowed sinc; exactly 1 at 0 and 0 at the other whole numbers.
fn kernel() -> Vec<f32> {
    let n = HALF * OVERSAMPLE;
    let norm = bessel_i0(KAISER_BETA);
    let mut table: Vec<f32> = (0..=n + 1)
        .map(|i| {
            let x = i as f64 / OVERSAMPLE as f64;
            if i >= n || i % OVERSAMPLE == 0 {
                return if i == 0 { 1.0 } else { 0.0 };
            }
            let w = bessel_i0(KAISER_BETA * (1.0 - (x / HALF as f64).powi(2)).max(0.0).sqrt()) / norm;
            ((PI * x).sin() / (PI * x) * w) as f32
        })
        .collect();
    table.push(0.0);
    table
}

struct Varispeed {
    rate: f64,
    kernel: Vec<f32>,
    /// Interleaved input, from HISTORY frames before the read position on.
    buf: Vec<f32>,
    /// The read position in `buf`, in frames.
    pos: f64,
    step: f64,
    target: f64,
}

impl Varispeed {
    fn new(rate: u32) -> Self {
        let mut v = Self { rate: rate.max(1) as f64, kernel: kernel(), buf: Vec::with_capacity(rate as usize), pos: 0.0, step: 1.0, target: 1.0 };
        v.reset();
        v
    }

    fn reset(&mut self) {
        self.buf.clear();
        self.buf.resize(HISTORY * 2, 0.0);
        self.pos = HISTORY as f64;
        self.step = self.target;
    }

    /// Input frames taken but not yet played out.
    fn held(&self) -> f64 {
        (self.buf.len() / 2) as f64 - self.pos
    }

    /// At 1×, on a whole frame: what comes in goes straight out.
    fn idle(&self) -> bool {
        self.step == 1.0 && self.target == 1.0 && self.pos.fract() == 0.0
    }

    fn trim(&mut self) {
        let from = (self.pos as usize).saturating_sub(HISTORY);
        if from > 0 {
            self.buf.drain(..from * 2);
            self.pos -= from as f64;
        }
    }

    fn sample(&self) -> (f32, f32) {
        // Faster than 1×, what would fold back above half the rate is filtered out.
        let cut = if self.step > 1.0 { 1.0 / self.step } else { 1.0 };
        let half = HALF as f64 / cut;
        let first = ((self.pos - half).ceil().max(0.0)) as usize;
        let last = ((self.pos + half).floor() as usize).min(self.buf.len() / 2 - 1);
        let (mut l, mut r, mut sum) = (0f32, 0f32, 0f32);
        for i in first..=last {
            let x = (i as f64 - self.pos).abs() * cut * OVERSAMPLE as f64;
            let k = (x as usize).min(HALF * OVERSAMPLE);
            let frac = (x - k as f64) as f32;
            let w = self.kernel[k] + (self.kernel[k + 1] - self.kernel[k]) * frac;
            l += self.buf[i * 2] * w;
            r += self.buf[i * 2 + 1] * w;
            sum += w;
        }
        if sum.abs() > 0.1 {
            (l / sum, r / sum)
        } else {
            (0.0, 0.0)
        }
    }

    fn process(&mut self, input: &[f32], out: &mut Vec<f32>) {
        self.buf.extend_from_slice(input);
        self.render(out);
        self.trim();
    }

    fn render(&mut self, out: &mut Vec<f32>) {
        let glide = 1.0 - (-1.0 / (GLIDE_TAU_SEC * self.rate)).exp();
        loop {
            if self.idle() {
                let at = self.pos as usize * 2;
                out.extend_from_slice(&self.buf[at..]);
                self.pos = (self.buf.len() / 2) as f64;
                return;
            }
            let half = HALF as f64 * self.step.max(self.target).max(1.0) + 1.0;
            if self.pos + half >= (self.buf.len() / 2) as f64 {
                return;
            }
            let (l, r) = self.sample();
            out.push(l);
            out.push(r);
            if self.step != self.target {
                self.step += (self.target - self.step) * glide;
                if (self.step - self.target).abs() < 1e-5 {
                    self.step = self.target;
                }
                self.pos += self.step;
            } else if self.step == 1.0 {
                // Onto the next whole frame, then out of the way.
                let left = self.pos.ceil() - self.pos;
                self.pos = if left <= ALIGN_STEP { self.pos.ceil() + 1.0 } else { self.pos + 1.0 + ALIGN_STEP };
            } else {
                self.pos += self.step;
            }
        }
    }

    /// The end of the song: what is still held comes out.
    fn finish(&mut self, out: &mut Vec<f32>) {
        let end = self.held();
        if end > 0.0 && !self.idle() {
            let most = (end / self.step.min(self.target)).ceil() as usize;
            let from = out.len();
            self.buf.resize(self.buf.len() + (HISTORY + 2) * 2, 0.0);
            self.render(out);
            out.truncate(from + most * 2);
        }
        self.reset();
    }
}

// ── Tempo ────────────────────────────────────────────────────────────────────

/// Each step makes this much sound (half a piece: the pieces overlap by half).
const HOP_SEC: f64 = 0.03;
/// How far from its place a piece may be taken (a whole period down to 40 Hz).
const SEEK_SEC: f64 = 0.0125;
/// The search looks at every eighth frame first (averaged), then closely around the best.
const COARSE: usize = 8;

struct Tempo {
    hop: usize,
    seek: usize,
    /// Interleaved input not needed any more is dropped from the front.
    buf: Vec<f32>,
    /// Where the piece before carries on by itself: everything before it has been played.
    next: usize,
    /// Where the next piece belongs, by the speed alone (it is taken from near there).
    ideal: f64,
    tempo: f64,
    target: f64,
    rise: Vec<f32>,
    coarse_ref: Vec<f32>,
    coarse_in: Vec<f32>,
}

impl Tempo {
    fn new(rate: u32) -> Self {
        let r = rate.max(8000) as f64;
        let hop = (r * HOP_SEC) as usize / COARSE * COARSE;
        let seek = (r * SEEK_SEC) as usize / COARSE * COARSE;
        Self {
            hop,
            seek,
            buf: Vec::with_capacity(rate as usize),
            next: 0,
            ideal: 0.0,
            tempo: 1.0,
            target: 1.0,
            rise: (0..hop).map(|i| ((i as f64 + 0.5) / hop as f64 * PI / 2.0).sin().powi(2) as f32).collect(),
            coarse_ref: Vec::with_capacity(hop / COARSE * 2),
            coarse_in: Vec::with_capacity((hop + 2 * seek) / COARSE * 2 + 2),
        }
    }

    fn reset(&mut self) {
        self.buf.clear();
        self.next = 0;
        self.ideal = 0.0;
        self.tempo = self.target;
    }

    fn held(&self) -> f64 {
        (self.buf.len() / 2 - self.next) as f64
    }

    fn idle(&self) -> bool {
        self.tempo == 1.0 && self.target == 1.0
    }

    /// Everything held as it is: the piece before simply carries on.
    fn pour(&mut self, out: &mut Vec<f32>) {
        out.extend_from_slice(&self.buf[self.next * 2..]);
        self.buf.clear();
        self.next = 0;
        self.ideal = 0.0;
    }

    fn averaged(src: &[f32], out: &mut Vec<f32>) {
        out.clear();
        for c in src.chunks_exact(COARSE * 2) {
            let (mut l, mut r) = (0.0, 0.0);
            for f in c.chunks_exact(2) {
                l += f[0];
                r += f[1];
            }
            out.push(l);
            out.push(r);
        }
    }

    /// How well `b` carries on for `a`: their correlation, with `b` at any level.
    fn likeness(a: &[f32], b: &[f32]) -> f32 {
        let (mut dot, mut energy) = (0f32, 1e-9f32);
        for (x, y) in a.iter().zip(b) {
            dot += x * y;
            energy += y * y;
        }
        dot / energy.sqrt()
    }

    /// The best place near `at` for a piece that follows on from `next`.
    fn find(&mut self, at: usize) -> usize {
        let (hop, seek) = (self.hop, self.seek);
        let from = at.saturating_sub(seek);
        let to = at + seek;
        // The natural continuation, when it is within reach: no seam at all.
        if self.next >= from && self.next <= to && (self.next as f64 - self.ideal).abs() <= 1.0 {
            return self.next;
        }
        let reference = &self.buf[self.next * 2..(self.next + hop) * 2];
        Self::averaged(reference, &mut self.coarse_ref);
        Self::averaged(&self.buf[from * 2..(to + hop) * 2], &mut self.coarse_in);
        let n = self.coarse_ref.len();
        let steps = (self.coarse_in.len() - n) / 2;
        // Slightly in favour of the middle, so quiet and noise don't wander.
        let near = |k: usize| 1.0 - 0.05 * ((k as f32 - at as f32) / seek as f32).powi(2);
        let mut best = (f32::MIN, at);
        for s in 0..=steps {
            let k = from + s * COARSE;
            let score = Self::likeness(&self.coarse_ref, &self.coarse_in[s * 2..s * 2 + n]);
            let score = if score > 0.0 { score * near(k) } else { score };
            if score > best.0 {
                best = (score, k);
            }
        }
        if self.coarse_ref.iter().all(|v| v.abs() < 1e-6) {
            return at;
        }
        let around = best.1;
        let mut best = (f32::MIN, around);
        for k in around.saturating_sub(COARSE).max(from)..=(around + COARSE).min(to) {
            let score = Self::likeness(reference, &self.buf[k * 2..(k + hop) * 2]);
            if score > best.0 {
                best = (score, k);
            }
        }
        best.1
    }

    fn process(&mut self, input: &[f32], out: &mut Vec<f32>) {
        if self.idle() && self.held() == 0.0 {
            out.extend_from_slice(input);
            return;
        }
        self.buf.extend_from_slice(input);
        loop {
            if self.tempo != self.target {
                self.tempo = self.target;
            }
            if self.idle() {
                self.pour(out);
                return;
            }
            let at = self.ideal.round().max(0.0) as usize;
            let need = (at + self.seek).max(self.next) + self.hop;
            if need > self.buf.len() / 2 {
                break;
            }
            let k = self.find(at);
            for i in 0..self.hop {
                let w = self.rise[i];
                for ch in 0..2 {
                    let (a, b) = (self.buf[(self.next + i) * 2 + ch], self.buf[(k + i) * 2 + ch]);
                    out.push(a + (b - a) * w);
                }
            }
            self.next = k + self.hop;
            self.ideal += self.hop as f64 * self.tempo;
            // What neither the last piece nor the search needs any more.
            let drop = self.next.min((self.ideal as usize).saturating_sub(self.seek + 1));
            self.buf.drain(..drop * 2);
            self.next -= drop;
            self.ideal -= drop as f64;
        }
    }
}

// ── the stage ────────────────────────────────────────────────────────────────

pub struct Speed {
    tempo: Tempo,
    vari: Varispeed,
    between: Vec<f32>,
}

impl Speed {
    pub fn new(rate: u32) -> Self {
        Self { tempo: Tempo::new(rate), vari: Varispeed::new(rate), between: Vec::with_capacity(rate as usize) }
    }

    /// The same speed at another sample rate (the device changed).
    pub fn with_rate(&self, rate: u32) -> Self {
        let mut s = Self::new(rate);
        s.tempo.target = self.tempo.target;
        s.vari.target = self.vari.target;
        s.reset();
        s
    }

    /// 1 is the song as it is. `keep_pitch`: only the tempo changes; else the
    /// pitch goes along, as on a tape. The sound glides there.
    pub fn set(&mut self, speed: f64, keep_pitch: bool) {
        let speed = if speed.is_finite() { speed.clamp(SPEED_MIN, SPEED_MAX) } else { 1.0 };
        let speed = if (speed - 1.0).abs() < 0.005 { 1.0 } else { speed };
        (self.tempo.target, self.vari.target) = if keep_pitch { (speed, 1.0) } else { (1.0, speed) };
    }

    /// 1× and settled: the samples go through untouched.
    pub fn passes_through(&self) -> bool {
        self.tempo.idle() && self.vari.idle()
    }

    /// Frames of the song taken in but not yet handed on.
    pub fn held(&self) -> f64 {
        self.tempo.held() + self.vari.held() * self.tempo.tempo
    }

    /// A hard cut (a seek, another song): nothing of before is left, and the
    /// speed asked for holds from the first sample.
    pub fn reset(&mut self) {
        self.tempo.reset();
        self.vari.reset();
    }

    /// Takes `input` (interleaved stereo) and appends what is ready to `out`:
    /// more or fewer frames than came in, by the speed.
    pub fn process(&mut self, input: &[f32], out: &mut Vec<f32>) {
        self.between.clear();
        self.tempo.process(input, &mut self.between);
        self.vari.process(&self.between, out);
    }

    /// The end of the song: everything still held comes out.
    pub fn finish(&mut self, out: &mut Vec<f32>) {
        self.between.clear();
        self.tempo.pour(&mut self.between);
        self.vari.process(&self.between, out);
        self.vari.finish(out);
        self.tempo.reset();
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const RATE: u32 = 48000;

    fn tone(frames: usize, hz: f64, amp: f64) -> Vec<f32> {
        (0..frames).flat_map(|i| { let v = amp * (2.0 * PI * hz * i as f64 / RATE as f64).sin(); [v as f32, (v * 0.6) as f32] }).collect()
    }

    fn run(s: &mut Speed, input: &[f32]) -> Vec<f32> {
        let mut out = Vec::new();
        for b in input.chunks(512 * 2) {
            s.process(b, &mut out);
        }
        out
    }

    /// The strength of `hz` in the left channel (amplitude).
    fn at(buf: &[f32], hz: f64) -> f64 {
        let n = buf.len() / 2;
        let (mut re, mut im, mut sum) = (0.0, 0.0, 0.0);
        for i in 0..n {
            let w = 0.5 - 0.5 * (2.0 * PI * i as f64 / n as f64).cos();
            let p = 2.0 * PI * hz * i as f64 / RATE as f64;
            re += w * buf[i * 2] as f64 * p.cos();
            im += w * buf[i * 2] as f64 * p.sin();
            sum += w;
        }
        2.0 * re.hypot(im) / sum
    }

    /// The level left in the left channel once the best-fitting `hz` is taken out.
    fn without(b: &[f32], hz: f64) -> f64 {
        let n = b.len() / 2;
        let wave = |i: usize| (2.0 * PI * hz * i as f64 / RATE as f64).sin_cos();
        let (mut ss, mut cc, mut sc, mut xs, mut xc) = (0.0, 0.0, 0.0, 0.0, 0.0);
        for i in 0..n {
            let ((s, c), x) = (wave(i), b[i * 2] as f64);
            ss += s * s;
            cc += c * c;
            sc += s * c;
            xs += x * s;
            xc += x * c;
        }
        let det = ss * cc - sc * sc;
        let (a, d) = ((xs * cc - xc * sc) / det, (xc * ss - xs * sc) / det);
        ((0..n).map(|i| { let (s, c) = wave(i); (b[i * 2] as f64 - a * s - d * c).powi(2) }).sum::<f64>() / n as f64).sqrt()
    }

    fn rms(b: &[f32]) -> f64 {
        (b.iter().step_by(2).map(|v| (*v as f64).powi(2)).sum::<f64>() / (b.len() / 2) as f64).sqrt()
    }

    fn biggest_step(b: &[f32]) -> f32 {
        (1..b.len() / 2).map(|i| (b[i * 2] - b[i * 2 - 2]).abs()).fold(0.0, f32::max)
    }

    #[test]
    fn at_one_the_samples_are_untouched() {
        let mut s = Speed::new(RATE);
        let x = tone(20000, 440.0, 0.5);
        assert!(s.passes_through());
        assert_eq!(run(&mut s, &x), x);
        assert_eq!(s.held(), 0.0);
        // Changed and changed back: once settled, untouched again, with nothing held.
        for keep in [true, false] {
            s.set(1.3, keep);
            assert!(!s.passes_through());
            run(&mut s, &x);
            s.set(1.0, keep);
            for _ in 0..4 {
                run(&mut s, &x);
            }
            assert!(s.passes_through(), "{keep}");
            assert_eq!(s.held(), 0.0);
            assert_eq!(run(&mut s, &x), x);
        }
    }

    #[test]
    fn the_length_follows_the_speed_and_nothing_is_lost() {
        let x = tone(RATE as usize * 6, 330.0, 0.4);
        for keep in [true, false] {
            for speed in [0.5, 0.8, 0.95, 1.05, 1.25, 1.5, 2.0] {
                let mut s = Speed::new(RATE);
                s.set(speed, keep);
                s.reset();
                let mut out = run(&mut s, &x);
                let got = out.len() as f64 / 2.0;
                let used = (x.len() / 2) as f64 - s.held();
                // (Within one piece: 30 ms of sound, up to twice that of the song.)
                assert!((got * speed - used).abs() < RATE as f64 * 0.05, "{keep} {speed}: {got} frames from {used}");
                s.finish(&mut out);
                let want = 6.0 / speed;
                let sec = out.len() as f64 / 2.0 / RATE as f64;
                assert!((sec - want).abs() < 0.12, "{keep} {speed}: {sec} s, want {want}");
                assert_eq!(s.held(), 0.0);
                assert!(out.iter().all(|v| v.is_finite() && v.abs() < 0.45));
            }
        }
    }

    #[test]
    fn the_pitch_stays_or_goes_along() {
        let x = tone(RATE as usize * 5, 440.0, 0.5);
        for speed in [0.5, 0.75, 0.85, 1.25, 1.5, 2.0] {
            for keep in [true, false] {
                let mut s = Speed::new(RATE);
                s.set(speed, keep);
                s.reset();
                let out = run(&mut s, &x);
                let mid = &out[RATE as usize / 2 * 2..RATE as usize * 2 * 2];
                let hz = if keep { 440.0 } else { 440.0 * speed };
                let level = at(mid, hz);
                assert!((level - 0.5).abs() < 0.01, "{keep} {speed}: {level} at {hz} Hz");
                // Nothing but the tone, looked at 50 ms at a time: what is left without it is far below.
                let rest = mid.chunks_exact(4800).map(|b| without(b, hz)).fold(0.0, f64::max);
                let floor = 20.0 * (rest / 0.3536).max(1e-9).log10();
                assert!(floor < if keep { -26.0 } else { -45.0 }, "{keep} {speed}: {floor:.0} dB of other sound");
            }
        }
    }

    #[test]
    fn faster_does_not_fold_the_highs_back() {
        // 18 kHz at 2× would be 36 kHz: it must vanish, not come back as 12 kHz.
        let x = tone(RATE as usize * 2, 18000.0, 0.5);
        let mut s = Speed::new(RATE);
        s.set(2.0, false);
        s.reset();
        let out = run(&mut s, &x);
        let level = rms(&out[4000..]);
        assert!(20.0 * (level / 0.35).log10() < -70.0, "{level}");
        // And 9 kHz becomes 18 kHz at full level.
        let x = tone(RATE as usize * 2, 9000.0, 0.5);
        let mut s = Speed::new(RATE);
        s.set(2.0, false);
        s.reset();
        let out = run(&mut s, &x);
        assert!((at(&out[4000..], 18000.0) - 0.5).abs() < 0.02);
    }

    #[test]
    fn changing_the_speed_never_clicks() {
        let x = tone(RATE as usize * 12, 110.0, 0.5);
        let mut s = Speed::new(RATE);
        let mut out = Vec::new();
        let plan = [(0.8, false), (0.8, true), (1.0, true), (1.4, true), (1.4, false), (1.0, false), (0.5, true), (2.0, false), (1.0, true), (0.7, false), (2.0, true)];
        for (i, b) in x.chunks(512 * 2).enumerate() {
            if i % 60 == 0 {
                let (v, k) = plan[(i / 60) % plan.len()];
                s.set(v, k);
            }
            s.process(b, &mut out);
        }
        // The tone moves 0.0072 a sample, twice that at 2×.
        let worst = biggest_step(&out);
        assert!(worst < 0.022, "a step of {worst}");
        // Nor does its level dip: a seam that cancels would show here.
        for w in out[4800..].chunks_exact(4800 * 2) {
            assert!((rms(w) - 0.3536).abs() < 0.05, "{}", rms(w));
        }
    }

    #[test]
    fn silence_stays_silent_and_odd_speeds_are_kept_in_range() {
        let mut s = Speed::new(RATE);
        s.set(0.7, true);
        assert!(run(&mut s, &vec![0.0; 48000]).iter().all(|v| *v == 0.0));
        for (given, kept) in [(f64::NAN, 1.0), (0.0, 0.5), (9.0, 2.0), (1.001, 1.0)] {
            s.set(given, false);
            assert_eq!(s.vari.target, kept);
        }
    }

    #[test]
    fn it_works_at_every_device_rate() {
        for rate in [8000, 16000, 44100, 96000, 192000] {
            let mut s = Speed::new(48000).with_rate(rate);
            for (v, k) in [(0.6, true), (1.7, true), (0.6, false), (1.7, false)] {
                s.set(v, k);
                let out = run(&mut s, &vec![0.25; rate as usize * 2]);
                assert!(out[out.len() / 2..].iter().all(|x| (x - 0.25).abs() < 1e-3), "{rate} {v} {k}");
            }
        }
    }
}
