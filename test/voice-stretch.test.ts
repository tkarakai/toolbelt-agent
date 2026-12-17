import { expect, test } from "bun:test";
import { TimeStretch } from "../src/voice/stretch";

const RATE = 24000;

/** A voiced sound: a 180 Hz tone with harmonics, its loudness swelling like syllables. */
function voiced(seconds: number, f0 = 180): Float32Array {
	const out = new Float32Array(Math.round(seconds * RATE));
	for (let i = 0; i < out.length; i++) {
		const t = i / RATE;
		const tone = Math.sin(2 * Math.PI * f0 * t) + 0.5 * Math.sin(2 * Math.PI * 2 * f0 * t) + 0.25 * Math.sin(2 * Math.PI * 3 * f0 * t);
		out[i] = 0.3 * tone * (0.6 + 0.4 * Math.sin(2 * Math.PI * 4 * t));
	}
	return out;
}

function stretch(input: Float32Array, speed: number, chunk = 4800): Float32Array {
	const s = new TimeStretch(speed, RATE);
	const parts: Float32Array[] = [];
	for (let i = 0; i < input.length; i += chunk) parts.push(s.push(input.subarray(i, i + chunk)));
	parts.push(s.flush());
	const out = new Float32Array(parts.reduce((n, p) => n + p.length, 0));
	let o = 0;
	for (const p of parts) {
		out.set(p, o);
		o += p.length;
	}
	return out;
}

/** The fundamental by autocorrelation over 60–400 Hz, in the middle of the signal. */
function pitch(x: Float32Array): number {
	const mid = x.subarray(Math.floor(x.length / 2) - 2400, Math.floor(x.length / 2) + 2400);
	let best = 0;
	let bestLag = 0;
	for (let lag = Math.floor(RATE / 400); lag <= Math.ceil(RATE / 60); lag++) {
		let sum = 0;
		for (let i = 0; i + lag < mid.length; i++) sum += mid[i]! * mid[i + lag]!;
		if (sum > best) {
			best = sum;
			bestLag = lag;
		}
	}
	return RATE / bestLag;
}

test("faster or slower by the speed: the output is the input's length over it", () => {
	const input = voiced(3);
	for (const speed of [0.8, 1.2, 1.5]) expect(stretch(input, speed).length).toBe(Math.round(input.length / speed));
});

test("the pitch stays: 180 Hz in, 180 Hz out, at 1.2× and 0.8×", () => {
	const input = voiced(2);
	expect(pitch(input)).toBeCloseTo(180, -1);
	for (const speed of [1.2, 0.8]) expect(Math.abs(pitch(stretch(input, speed)) - 180)).toBeLessThan(3);
});

test("no warble: frames join in phase, so a steady tone keeps its loudness", () => {
	const tone = new Float32Array(2 * RATE);
	for (let i = 0; i < tone.length; i++) tone[i] = 0.3 * Math.sin((2 * Math.PI * 200 * i) / RATE);
	for (const speed of [0.8, 1.2, 1.5]) {
		const out = stretch(tone, speed);
		// RMS over 10 ms blocks (two periods): an out-of-phase join would dip deeply.
		const block = 240;
		for (let i = block * 10; i + block < out.length - block * 10; i += block) {
			let e = 0;
			for (let j = 0; j < block; j++) e += out[i + j]! ** 2;
			expect(Math.abs(Math.sqrt(e / block) - 0.3 / Math.SQRT2)).toBeLessThan(0.01);
		}
	}
});

test("streamed in any chunks, the output is the same", () => {
	const input = voiced(1.5);
	const whole = stretch(input, 1.2, input.length);
	for (const chunk of [100, 997, 4800]) expect(stretch(input, 1.2, chunk)).toEqual(whole);
});

test("output starts within about 40 ms of input, so streaming stays quick", () => {
	const s = new TimeStretch(1.2, RATE);
	expect(s.push(voiced(0.02)).length).toBe(0);
	expect(s.push(voiced(0.03)).length).toBeGreaterThan(0);
});

test("silence stays silence; a speed that isn't positive is refused", () => {
	expect(stretch(new Float32Array(RATE), 1.3).every((x) => x === 0)).toBe(true);
	expect(() => new TimeStretch(0, RATE)).toThrow();
});
