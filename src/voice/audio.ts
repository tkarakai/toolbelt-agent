// PCM helpers: WAV in and out, resampling, levels. Audio is Float32Array in -1..1, mono.

export type Pcm = { samples: Float32Array; rate: number };

/** Reads a WAV file's bytes (PCM 8/16/24/32-bit or float32, any channel count) as mono. */
export function decodeWav(bytes: Uint8Array): Pcm {
	const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
	const tag = (o: number) => String.fromCharCode(bytes[o]!, bytes[o + 1]!, bytes[o + 2]!, bytes[o + 3]!);
	if (tag(0) !== "RIFF" || tag(8) !== "WAVE") throw new Error("not a WAV file");
	let fmt: { format: number; channels: number; rate: number; bits: number } | null = null;
	let offset = 12;
	while (offset + 8 <= bytes.length) {
		const id = tag(offset);
		let size = view.getUint32(offset + 4, true);
		const body = offset + 8;
		if (id === "fmt ") {
			let format = view.getUint16(body, true);
			if (format === 0xfffe) format = view.getUint16(body + 24, true); // WAVE_FORMAT_EXTENSIBLE
			fmt = { format, channels: view.getUint16(body + 2, true), rate: view.getUint32(body + 4, true), bits: view.getUint16(body + 14, true) };
		} else if (id === "data") {
			if (!fmt) throw new Error("WAV data before fmt");
			// Streaming WAVs (oMLX's streamed TTS) carry a placeholder size: read to the end.
			if (size === 0 || size === 0xffffffff || body + size > bytes.length) size = bytes.length - body;
			return { samples: toMono(bytes.subarray(body, body + size), fmt), rate: fmt.rate };
		}
		offset = body + size + (size & 1);
	}
	throw new Error("WAV without data chunk");
}

function toMono(data: Uint8Array, f: { format: number; channels: number; bits: number }): Float32Array {
	const bytesPer = f.bits / 8;
	const frames = Math.floor(data.length / (bytesPer * f.channels));
	const out = new Float32Array(frames);
	const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
	for (let i = 0; i < frames; i++) {
		let sum = 0;
		for (let c = 0; c < f.channels; c++) {
			const o = (i * f.channels + c) * bytesPer;
			let v: number;
			if (f.format === 3) v = f.bits === 64 ? view.getFloat64(o, true) : view.getFloat32(o, true);
			else if (f.bits === 16) v = view.getInt16(o, true) / 32768;
			else if (f.bits === 8) v = (view.getUint8(o) - 128) / 128;
			else if (f.bits === 24) v = ((view.getUint8(o) | (view.getUint8(o + 1) << 8) | (view.getInt8(o + 2) << 16)) / 8388608);
			else v = view.getInt32(o, true) / 2147483648;
			sum += v;
		}
		out[i] = sum / f.channels;
	}
	return out;
}

/** A 16-bit PCM WAV file. */
export function encodeWav(samples: Float32Array, rate: number): Uint8Array {
	const pcm = floatToPcm16(samples);
	const out = new Uint8Array(44 + pcm.byteLength);
	const v = new DataView(out.buffer);
	const str = (o: number, s: string) => [...s].forEach((ch, i) => v.setUint8(o + i, ch.charCodeAt(0)));
	str(0, "RIFF");
	v.setUint32(4, 36 + pcm.byteLength, true);
	str(8, "WAVE");
	str(12, "fmt ");
	v.setUint32(16, 16, true);
	v.setUint16(20, 1, true);
	v.setUint16(22, 1, true);
	v.setUint32(24, rate, true);
	v.setUint32(28, rate * 2, true);
	v.setUint16(32, 2, true);
	v.setUint16(34, 16, true);
	str(36, "data");
	v.setUint32(40, pcm.byteLength, true);
	out.set(new Uint8Array(pcm.buffer, pcm.byteOffset, pcm.byteLength), 44);
	return out;
}

export function floatToPcm16(samples: Float32Array): Int16Array {
	const out = new Int16Array(samples.length);
	for (let i = 0; i < samples.length; i++) {
		const s = Math.max(-1, Math.min(1, samples[i]!));
		out[i] = s < 0 ? s * 32768 : s * 32767;
	}
	return out;
}

export function pcm16ToFloat(pcm: Int16Array): Float32Array {
	const out = new Float32Array(pcm.length);
	for (let i = 0; i < pcm.length; i++) out[i] = pcm[i]! / 32768;
	return out;
}

/** Int16 little-endian bytes (as sent over sockets) to float samples. */
export function bytesToFloat(bytes: Uint8Array): Float32Array {
	const even = bytes.byteLength & ~1;
	const copy = bytes.byteOffset % 2 === 0 ? bytes.subarray(0, even) : bytes.slice(0, even);
	return pcm16ToFloat(new Int16Array(copy.buffer, copy.byteOffset, even / 2));
}

export function floatToBytes(samples: Float32Array): Uint8Array {
	const pcm = floatToPcm16(samples);
	return new Uint8Array(pcm.buffer, pcm.byteOffset, pcm.byteLength);
}

/**
 * Band-limited resampling: a windowed-sinc low-pass at the lower Nyquist, then interpolation.
 * Good enough for speech models (16 kHz) from 24/44.1/48 kHz sources.
 */
export function resample(samples: Float32Array, from: number, to: number): Float32Array {
	if (from === to) return samples;
	const ratio = to / from;
	const cutoff = Math.min(1, ratio) * 0.95; // fraction of the source Nyquist
	const half = 16; // taps on each side, in source samples scaled by the cutoff
	const width = Math.ceil(half / cutoff);
	const outLen = Math.floor(samples.length * ratio);
	const out = new Float32Array(outLen);
	for (let i = 0; i < outLen; i++) {
		const center = i / ratio;
		const start = Math.max(0, Math.ceil(center - width));
		const end = Math.min(samples.length - 1, Math.floor(center + width));
		let acc = 0;
		let norm = 0;
		for (let j = start; j <= end; j++) {
			const x = (j - center) * cutoff;
			const sinc = x === 0 ? 1 : Math.sin(Math.PI * x) / (Math.PI * x);
			const t = (j - center) / width;
			const win = 0.5 + 0.5 * Math.cos(Math.PI * t); // Hann
			const w = sinc * win;
			acc += samples[j]! * w;
			norm += w;
		}
		out[i] = norm ? acc / norm : 0;
	}
	return out;
}

export function rms(samples: Float32Array, start = 0, end = samples.length): number {
	let sum = 0;
	for (let i = start; i < end; i++) sum += samples[i]! * samples[i]!;
	return Math.sqrt(sum / Math.max(1, end - start));
}

export const dbfs = (r: number) => (r > 0 ? 20 * Math.log10(r) : -120);

export function concat(parts: Float32Array[]): Float32Array {
	const out = new Float32Array(parts.reduce((n, p) => n + p.length, 0));
	let o = 0;
	for (const p of parts) {
		out.set(p, o);
		o += p.length;
	}
	return out;
}

export const silence = (seconds: number, rate: number) => new Float32Array(Math.round(seconds * rate));

export async function readWav(path: string, rate?: number): Promise<Pcm> {
	const pcm = decodeWav(new Uint8Array(await Bun.file(path).arrayBuffer()));
	return rate && pcm.rate !== rate ? { samples: resample(pcm.samples, pcm.rate, rate), rate } : pcm;
}

export const durationOf = (p: Pcm) => p.samples.length / p.rate;
