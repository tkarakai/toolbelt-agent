// Whisper's log-mel features in TypeScript, matching Hugging Face's WhisperFeatureExtractor
// (n_fft 400, hop 160, 80 Slaney mel bins up to 8 kHz, log10, max-8 dB floor, (x+4)/4).
// Smart Turn v3 runs on these, computed from the last 8 s of 16 kHz audio.

const N_FFT = 400;
const HOP = 160;
const BINS = N_FFT / 2 + 1; // 201
const RATE = 16000;

function hzToMel(f: number) {
	const logstep = 27 / Math.log(6.4);
	return f >= 1000 ? 15 + Math.log(f / 1000) * logstep : (3 * f) / 200;
}
function melToHz(m: number) {
	const logstep = Math.log(6.4) / 27;
	return m >= 15 ? 1000 * Math.exp(logstep * (m - 15)) : (200 * m) / 3;
}

/** Mel filter bank [mels][201], Slaney scale and normalization. */
export function melFilters(mels = 80, fmax = 8000): Float32Array[] {
	const melMin = hzToMel(0);
	const melMax = hzToMel(fmax);
	const filterFreqs = Array.from({ length: mels + 2 }, (_, i) => melToHz(melMin + ((melMax - melMin) * i) / (mels + 1)));
	const fftFreqs = Array.from({ length: BINS }, (_, i) => ((RATE / 2) * i) / (BINS - 1));
	const out: Float32Array[] = [];
	for (let m = 0; m < mels; m++) {
		const row = new Float32Array(BINS);
		const lo = filterFreqs[m]!, mid = filterFreqs[m + 1]!, hi = filterFreqs[m + 2]!;
		const enorm = 2 / (hi - lo);
		for (let k = 0; k < BINS; k++) {
			const f = fftFreqs[k]!;
			const down = (f - lo) / (mid - lo);
			const up = (hi - f) / (hi - mid);
			row[k] = Math.max(0, Math.min(down, up)) * enorm;
		}
		out.push(row);
	}
	return out;
}

// DFT tables for N = 400 (not a power of two). The direct real DFT is about 160k
// multiply-adds per frame; frames that are all padding are skipped.
const COS = new Float32Array(BINS * N_FFT);
const SIN = new Float32Array(BINS * N_FFT);
for (let k = 0; k < BINS; k++) {
	for (let n = 0; n < N_FFT; n++) {
		const a = (2 * Math.PI * k * n) / N_FFT;
		COS[k * N_FFT + n] = Math.cos(a);
		SIN[k * N_FFT + n] = Math.sin(a);
	}
}
const WINDOW = Float32Array.from({ length: N_FFT }, (_, n) => 0.5 - 0.5 * Math.cos((2 * Math.PI * n) / N_FFT)); // periodic Hann
const FILTERS = melFilters(80);
// Each filter's non-zero bin range, to skip zeros.
const FILTER_RANGE = FILTERS.map((row) => {
	let a = 0;
	while (a < BINS && row[a] === 0) a++;
	let b = BINS - 1;
	while (b > a && row[b] === 0) b--;
	return [a, b] as const;
});

/** Zero mean, unit variance over the real audio (HF's do_normalize=True). */
export function normalize(x: Float32Array): Float32Array {
	let mean = 0;
	for (const v of x) mean += v;
	mean /= x.length || 1;
	let varSum = 0;
	for (const v of x) varSum += (v - mean) * (v - mean);
	const std = Math.sqrt(varSum / (x.length || 1) + 1e-7);
	const out = new Float32Array(x.length);
	for (let i = 0; i < x.length; i++) out[i] = (x[i]! - mean) / std;
	return out;
}

/**
 * Features for Smart Turn: the last `seconds` of 16 kHz audio, normalized, zero-padded on the
 * right to `seconds`, as a [80 × frames] row-major Float32Array (frames = seconds × 100).
 */
export function whisperLogMel(audio16k: Float32Array, seconds = 8): { data: Float32Array; frames: number } {
	const max = seconds * RATE;
	const tail = audio16k.length > max ? audio16k.subarray(audio16k.length - max) : audio16k;
	const real = normalize(tail);
	const padded = new Float32Array(max);
	padded.set(real);
	// center=True: reflect-pad n_fft/2 on both sides.
	const pad = N_FFT / 2;
	const x = new Float32Array(max + 2 * pad);
	x.set(padded, pad);
	for (let i = 0; i < pad; i++) {
		x[pad - 1 - i] = padded[i + 1]!;
		x[pad + max + i] = padded[max - 2 - i]!;
	}
	const frames = 1 + Math.floor((x.length - N_FFT) / HOP) - 1; // drop the last frame, as Whisper does
	const mels = FILTERS.length;
	const out = new Float32Array(mels * frames);
	const power = new Float32Array(BINS);
	const frame = new Float32Array(N_FFT);
	const lastRealFrame = Math.ceil((real.length + pad) / HOP); // frames past this see only zeros
	const SILENT = Math.log10(1e-10);
	let maxLog = -Infinity;
	for (let t = 0; t < frames; t++) {
		if (t > lastRealFrame) {
			for (let m = 0; m < mels; m++) out[m * frames + t] = SILENT;
			continue;
		}
		const start = t * HOP;
		for (let n = 0; n < N_FFT; n++) frame[n] = x[start + n]! * WINDOW[n]!;
		for (let k = 0; k < BINS; k++) {
			let re = 0, im = 0;
			const base = k * N_FFT;
			for (let n = 0; n < N_FFT; n++) {
				const v = frame[n]!;
				re += v * COS[base + n]!;
				im -= v * SIN[base + n]!;
			}
			power[k] = re * re + im * im;
		}
		for (let m = 0; m < mels; m++) {
			const [a, b] = FILTER_RANGE[m]!;
			const row = FILTERS[m]!;
			let s = 0;
			for (let k = a; k <= b; k++) s += row[k]! * power[k]!;
			const l = Math.log10(Math.max(1e-10, s));
			out[m * frames + t] = l;
			if (l > maxLog) maxLog = l;
		}
	}
	const floor = maxLog - 8;
	for (let i = 0; i < out.length; i++) out[i] = (Math.max(out[i]!, floor) + 4) / 4;
	return { data: out, frames };
}
