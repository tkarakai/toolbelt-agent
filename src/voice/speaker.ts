// "Only answer my voice": a speaker-embedding model turns a stretch of speech into a voiceprint
// (a vector; voices that sound alike point the same way), compared with the one saved when you
// enrolled. The voiceprint is 512 numbers in the plugin's data on this Mac, no audio; Forget
// deletes it. It's a filter against other people and the TV, not a lock: a recording
// of you, or a similar voice, can pass it.

import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type * as Ort from "onnxruntime-node";
import { modelPath, runtime } from "./runtime.ts";
import { fbank, subtractMean } from "./fbank.ts";

export type SpeakerModelId = "speaker-campplus";

export class SpeakerEncoder {
	private constructor(
		readonly id: SpeakerModelId,
		private readonly session: Ort.InferenceSession,
	) {}

	static async load(id: SpeakerModelId = "speaker-campplus") {
		return new SpeakerEncoder(id, await runtime().InferenceSession.create(modelPath(id), { intraOpNumThreads: 2 }));
	}

	/** Unit-length voiceprint of 16 kHz speech (best with 1.5 s or more). */
	async embed(audio16k: Float32Array, { trim = true } = {}): Promise<{ vector: Float32Array; ms: number }> {
		const t0 = performance.now();
		// The fbank scale doesn't matter after mean normalization, except for near-silent frames.
		const feat = subtractMean(fbank(trim ? trimSilence(audio16k) : audio16k));
		if (feat.frames < 10) throw new Error("too little speech for a voiceprint");
		const x = new (runtime().Tensor)("float32", feat.data, [1, feat.frames, feat.bins]);
		const out = await this.session.run({ [this.session.inputNames[0]!]: x });
		const v = out[this.session.outputNames[0]!]!.data as Float32Array;
		return { vector: normalize(Float32Array.from(v)), ms: performance.now() - t0 };
	}
}

export function normalize(v: Float32Array): Float32Array {
	let n = 0;
	for (const x of v) n += x * x;
	n = Math.sqrt(n) || 1;
	return v.map((x) => x / n);
}

export function cosine(a: Float32Array, b: Float32Array): number {
	let s = 0;
	for (let i = 0; i < a.length; i++) s += a[i]! * b[i]!;
	return s;
}

export function centroid(vectors: Float32Array[]): Float32Array {
	const c = new Float32Array(vectors[0]!.length);
	for (const v of vectors) for (let i = 0; i < c.length; i++) c[i]! += v[i]!;
	return normalize(c);
}

/** Drops leading and trailing quiet (below 2% of the clip's peak level, 20 ms windows). */
export function trimSilence(audio: Float32Array, rate = 16000): Float32Array {
	const win = Math.round(rate * 0.02);
	const levels: number[] = [];
	for (let i = 0; i + win <= audio.length; i += win) {
		let s = 0;
		for (let j = i; j < i + win; j++) s += audio[j]! * audio[j]!;
		levels.push(Math.sqrt(s / win));
	}
	const peak = Math.max(...levels, 0);
	if (!peak) return audio;
	const loud = levels.map((l) => l > peak * 0.02);
	const first = loud.indexOf(true);
	const last = loud.lastIndexOf(true);
	return audio.subarray(Math.max(0, (first - 5) * win), Math.min(audio.length, (last + 6) * win));
}

// ── Voiceprints on disk ────────────────────────────────────────────────────────────────────

export type Voiceprint = {
	name: string;
	model: SpeakerModelId;
	createdAt: string;
	/** Seconds of speech it was made from, and how alike the enrollment clips were. */
	seconds: number;
	clips: number;
	selfSimilarity: number;
	vector: number[];
};

/** The person's voiceprint, in `dir` (the plugin's voice data folder). */
const fileOf = (dir: string) => join(dir, "voiceprint.json");

export function saveVoiceprint(dir: string, vp: Voiceprint) {
	mkdirSync(dir, { recursive: true, mode: 0o700 });
	const tmp = `${fileOf(dir)}.tmp`;
	writeFileSync(tmp, JSON.stringify(vp), { mode: 0o600 });
	renameSync(tmp, fileOf(dir));
}

export function loadVoiceprint(dir: string): (Voiceprint & { v: Float32Array }) | null {
	try {
		const vp = JSON.parse(readFileSync(fileOf(dir), "utf8")) as Voiceprint;
		if (!Array.isArray(vp.vector) || vp.vector.length < 64 || !vp.vector.every((x) => typeof x === "number" && Number.isFinite(x))) return null;
		return { ...vp, v: Float32Array.from(vp.vector) };
	} catch {
		return null;
	}
}

export function deleteVoiceprint(dir: string) {
	rmSync(fileOf(dir), { force: true });
}

export const hasVoiceprint = (dir: string) => existsSync(fileOf(dir));

/** Builds a voiceprint from enrollment clips: their average direction. */
export async function enroll(encoder: SpeakerEncoder, clips: Float32Array[], name = "me"): Promise<Voiceprint> {
	const vectors: Float32Array[] = [];
	for (const c of clips) vectors.push((await encoder.embed(c)).vector);
	const c = centroid(vectors);
	const sims = vectors.map((v) => cosine(v, c));
	return {
		name,
		model: encoder.id,
		createdAt: new Date().toISOString(),
		seconds: clips.reduce((n, c) => n + c.length / 16000, 0),
		clips: clips.length,
		selfSimilarity: Math.min(...sims),
		vector: [...c],
	};
}
