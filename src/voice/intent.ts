// What a spoken turn is, by its meaning rather than a word list: bge-micro-v2 (a 3-layer sentence model) turns the words
// into a sentence vector (mean of its token vectors, normalized), and a small softmax layer trained
// on invented examples (scripts/intent-train.ts → intent-head.json) gives each kind's probability.
// A few milliseconds on the CPU, nothing leaves the Mac. The kind is the words' alone; what to do
// with it (a "yeah" answers a question asked, "that's all" while it works isn't goodbye) is the
// engine's (`decide` in text.ts).
import { readFileSync } from "node:fs";
import type * as Ort from "onnxruntime-node";
import head from "./intent-head.json";
import { modelPath, runtime } from "./runtime.ts";
import { WordPiece } from "./wordpiece.ts";

/**
 * The kinds of turn. request: anything to act on or answer. stop: stop talking or doing ("shut up",
 * "never mind"). attention: wants its attention or checks it's there ("hello?", "listen", "are you
 * still working?"). affirm / deny: yes / no. backchannel: listening noises ("mm-hmm", "I see").
 * thanks. closing: done talking ("that's all", "bye"). repeat: say that again. aside: said to
 * someone else. filler: thinking aloud ("um, let me think").
 */
export const INTENTS = ["request", "stop", "attention", "affirm", "deny", "backchannel", "thanks", "closing", "repeat", "aside", "filler"] as const;
export type Intent = (typeof INTENTS)[number];

export type IntentHead = { labels: string[]; dim: number; scale: number; w: number[][]; b: number[]; examples: string; trained: string };
export type IntentResult = { label: Intent; p: number; probs: Record<Intent, number>; ms: number };

/** What the engine needs of it (a stand-in in tests). */
export type IntentClassifier = { classify(text: string): Promise<IntentResult> };

export class IntentModel implements IntentClassifier {
	private constructor(
		private readonly s: Ort.InferenceSession,
		private readonly wp: WordPiece,
		private readonly head: IntentHead,
	) {}

	static async load(o: { head?: IntentHead } = {}) {
		const ort = runtime();
		const s = await ort.InferenceSession.create(modelPath("intent-encoder"), { intraOpNumThreads: 1, interOpNumThreads: 1, graphOptimizationLevel: "all" });
		const m = new IntentModel(s, new WordPiece(readFileSync(modelPath("intent-vocab"), "utf8")), o.head ?? (head as IntentHead));
		await m.embed("hello"); // the first run is slow: get it out of the way
		return m;
	}

	/** The sentence vector: the mean of its token vectors, unit length. */
	async embed(text: string): Promise<Float32Array> {
		const ort = runtime();
		const ids = this.wp.encode(text, 64);
		const n = ids.length;
		const t = (v: number[] | BigInt64Array) => new ort.Tensor("int64", v instanceof BigInt64Array ? v : BigInt64Array.from(v.map(BigInt)), [1, n]);
		const out = await this.s.run({ input_ids: t(ids), attention_mask: t(new Array(n).fill(1)), token_type_ids: t(new Array(n).fill(0)) });
		const h = out.last_hidden_state!.data as Float32Array;
		const dim = h.length / n;
		const v = new Float32Array(dim);
		for (let i = 0; i < n; i++) for (let j = 0; j < dim; j++) v[j]! += h[i * dim + j]!;
		let norm = 0;
		for (let j = 0; j < dim; j++) norm += v[j]! * v[j]!;
		norm = Math.sqrt(norm) || 1;
		for (let j = 0; j < dim; j++) v[j]! /= norm;
		return v;
	}

	async classify(text: string): Promise<IntentResult> {
		const t0 = performance.now();
		const probs = applyHead(this.head, await this.embed(text));
		return { ...best(probs), probs, ms: performance.now() - t0 };
	}
}

/** The softmax layer: each kind's probability for a sentence vector. */
export function applyHead(h: IntentHead, v: Float32Array): Record<Intent, number> {
	const z = h.w.map((row, k) => {
		let s = h.b[k]!;
		for (let j = 0; j < row.length; j++) s += row[j]! * v[j]! * h.scale;
		return s;
	});
	const m = Math.max(...z);
	const e = z.map((x) => Math.exp(x - m));
	const sum = e.reduce((a, b) => a + b, 0);
	return Object.fromEntries(h.labels.map((l, k) => [l, e[k]! / sum])) as Record<Intent, number>;
}

export function best(probs: Record<Intent, number>): { label: Intent; p: number } {
	let label: Intent = "request";
	let p = -1;
	for (const [k, v] of Object.entries(probs) as [Intent, number][]) if (v > p) [label, p] = [k, v];
	return { label, p };
}
