// Kaldi-style log mel filterbank ("fbank") features, as speaker-recognition models expect them:
// 25 ms Povey windows every 10 ms, DC removed, pre-emphasis 0.97, 512-point power spectrum,
// 80 triangular mel bins from 20 Hz to Nyquist, natural log. Matches kaldi-native-fbank (what
// sherpa-onnx uses) with dither 0 and snip_edges true; test/fbank.test.ts checks it against
// tools/reference/fbank_reference.py.

const RATE = 16000;
const FRAME = 400; // 25 ms
const SHIFT = 160; // 10 ms
const NFFT = 512;
const PREEMPH = 0.97;
const EPS = 1.1920928955078125e-7; // FLT_EPSILON, Kaldi's log floor

const melScale = (f: number) => 1127 * Math.log(1 + f / 700);

let tables: { window: Float64Array; cos: Float64Array; sin: Float64Array; rev: Uint32Array; banks: { start: number; weights: Float64Array }[] } | null = null;

function build(bins: number) {
	const window = new Float64Array(FRAME);
	for (let i = 0; i < FRAME; i++) window[i] = Math.pow(0.5 - 0.5 * Math.cos((2 * Math.PI * i) / (FRAME - 1)), 0.85);
	// Radix-2 FFT twiddles and bit reversal.
	const cos = new Float64Array(NFFT / 2);
	const sin = new Float64Array(NFFT / 2);
	for (let i = 0; i < NFFT / 2; i++) {
		cos[i] = Math.cos((2 * Math.PI * i) / NFFT);
		sin[i] = -Math.sin((2 * Math.PI * i) / NFFT);
	}
	const rev = new Uint32Array(NFFT);
	const bitsN = Math.log2(NFFT);
	for (let i = 0; i < NFFT; i++) {
		let r = 0;
		for (let b = 0; b < bitsN; b++) r |= ((i >> b) & 1) << (bitsN - 1 - b);
		rev[i] = r;
	}
	// Mel banks over FFT bins 0..NFFT/2-1 (Kaldi leaves out the Nyquist bin).
	const lowMel = melScale(20);
	const highMel = melScale(RATE / 2);
	const delta = (highMel - lowMel) / (bins + 1);
	const binWidth = RATE / NFFT;
	const banks: { start: number; weights: Float64Array }[] = [];
	for (let b = 0; b < bins; b++) {
		const left = lowMel + b * delta;
		const center = left + delta;
		const right = center + delta;
		const w: number[] = [];
		let start = -1;
		for (let i = 0; i < NFFT / 2; i++) {
			const mel = melScale(binWidth * i);
			if (mel > left && mel < right) {
				if (start < 0) start = i;
				w[i - start] = mel <= center ? (mel - left) / (center - left) : (right - mel) / (right - center);
			}
		}
		banks.push({ start: Math.max(0, start), weights: Float64Array.from(w, (x) => x ?? 0) });
	}
	return { window, cos, sin, rev, banks };
}

function fftPower(re: Float64Array, im: Float64Array, t: NonNullable<typeof tables>, out: Float64Array) {
	for (let i = 0; i < NFFT; i++) {
		const j = t.rev[i]!;
		if (j > i) {
			[re[i], re[j]] = [re[j]!, re[i]!];
			[im[i], im[j]] = [im[j]!, im[i]!];
		}
	}
	for (let size = 2; size <= NFFT; size <<= 1) {
		const half = size >> 1;
		const step = NFFT / size;
		for (let s = 0; s < NFFT; s += size) {
			for (let k = 0; k < half; k++) {
				const c = t.cos[k * step]!;
				const sn = t.sin[k * step]!;
				const a = s + k;
				const b = a + half;
				const tr = re[b]! * c - im[b]! * sn;
				const ti = re[b]! * sn + im[b]! * c;
				re[b] = re[a]! - tr;
				im[b] = im[a]! - ti;
				re[a] = re[a]! + tr;
				im[a] = im[a]! + ti;
			}
		}
	}
	for (let i = 0; i <= NFFT / 2; i++) out[i] = re[i]! * re[i]! + im[i]! * im[i]!;
}

/**
 * Log mel filterbank of 16 kHz audio: rows are 10 ms frames, `bins` values each, flattened
 * row-major. `scale` multiplies samples first (32768 gives Kaldi's int16 convention).
 */
export function fbank(audio: Float32Array, { bins = 80, scale = 1 } = {}): { data: Float32Array; frames: number; bins: number } {
	tables ??= build(bins);
	const t = tables;
	const frames = audio.length < FRAME ? 0 : 1 + Math.floor((audio.length - FRAME) / SHIFT);
	const data = new Float32Array(frames * bins);
	const frame = new Float64Array(FRAME);
	const re = new Float64Array(NFFT);
	const im = new Float64Array(NFFT);
	const power = new Float64Array(NFFT / 2 + 1);
	for (let f = 0; f < frames; f++) {
		const off = f * SHIFT;
		let mean = 0;
		for (let i = 0; i < FRAME; i++) mean += (frame[i] = audio[off + i]! * scale);
		mean /= FRAME;
		for (let i = 0; i < FRAME; i++) frame[i]! -= mean;
		for (let i = FRAME - 1; i > 0; i--) frame[i]! -= PREEMPH * frame[i - 1]!;
		frame[0]! -= PREEMPH * frame[0]!;
		re.fill(0);
		im.fill(0);
		for (let i = 0; i < FRAME; i++) re[i] = frame[i]! * t.window[i]!;
		fftPower(re, im, t, power);
		for (let b = 0; b < bins; b++) {
			const bank = t.banks[b]!;
			let e = 0;
			for (let k = 0; k < bank.weights.length; k++) e += bank.weights[k]! * power[bank.start + k]!;
			data[f * bins + b] = Math.log(Math.max(e, EPS));
		}
	}
	return { data, frames, bins };
}

/** Subtracts each bin's mean over time (cepstral mean normalization). */
export function subtractMean(feat: { data: Float32Array; frames: number; bins: number }) {
	const { data, frames, bins } = feat;
	for (let b = 0; b < bins; b++) {
		let m = 0;
		for (let f = 0; f < frames; f++) m += data[f * bins + b]!;
		m /= frames || 1;
		for (let f = 0; f < frames; f++) data[f * bins + b]! -= m;
	}
	return feat;
}
