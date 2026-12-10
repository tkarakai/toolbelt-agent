// Trains the turn classifier's softmax layer (src/voice/intent-head.json) on the invented examples
// in scripts/intent-examples.ts, from bge-micro-v2's sentence vectors. Deterministic: the same
// examples and model give the same file. `bun run voice:intents` (after `bun run voice:models`);
// `--cv` also reports 5-fold cross-validated accuracy.
import { createHash } from "node:crypto";
import { writeFileSync } from "node:fs";
import { INTENTS, IntentModel, type IntentHead } from "../src/voice/intent";
import { loadRuntime } from "../src/voice/runtime";
import { EXAMPLES } from "./intent-examples";
import { MODELS_DIR, SOURCES } from "./voice-models";

export const HEAD_FILE = "src/voice/intent-head.json";
export const examplesHash = () => createHash("sha256").update(JSON.stringify(EXAMPLES)).digest("hex").slice(0, 16);

type Row = { v: Float32Array; y: number };

/** An example as written, bare (lower case, no punctuation), and after "um" and "okay". */
export function variants(text: string): string[] {
	const bare = text.toLowerCase().replace(/[^\p{L}\p{N}' ]+/gu, " ").replace(/\s+/g, " ").trim();
	const lower = text.charAt(0).toLowerCase() + text.slice(1);
	return [...new Set([text, bare, `Um, ${lower}`, `Okay, ${lower}`])];
}

/** Softmax regression by full-batch Adam, each kind weighted by how rare it is. */
export function train(rows: Row[], o: { dim: number; classes: number; epochs?: number; lr?: number; l2?: number; scale?: number }): { w: number[][]; b: number[] } {
	const { dim, classes } = o;
	const epochs = o.epochs ?? 600;
	const lr = o.lr ?? 0.05;
	const l2 = o.l2 ?? 1e-4;
	const scale = o.scale ?? 1;
	const counts = new Array(classes).fill(0);
	for (const r of rows) counts[r.y]++;
	const weight = counts.map((c) => (c ? rows.length / (classes * c) : 0));
	const w = Array.from({ length: classes }, () => new Float64Array(dim));
	const b = new Float64Array(classes);
	const mw = w.map(() => new Float64Array(dim));
	const vw = w.map(() => new Float64Array(dim));
	const mb = new Float64Array(classes);
	const vb = new Float64Array(classes);
	const z = new Float64Array(classes);
	for (let t = 1; t <= epochs; t++) {
		const gw = w.map(() => new Float64Array(dim));
		const gb = new Float64Array(classes);
		let total = 0;
		for (const r of rows) {
			let max = -Infinity;
			for (let k = 0; k < classes; k++) {
				let s = b[k]!;
				const wk = w[k]!;
				for (let j = 0; j < dim; j++) s += wk[j]! * r.v[j]! * scale;
				z[k] = s;
				if (s > max) max = s;
			}
			let sum = 0;
			for (let k = 0; k < classes; k++) sum += (z[k] = Math.exp(z[k]! - max));
			const rw = weight[r.y]!;
			total += rw;
			for (let k = 0; k < classes; k++) {
				const g = (z[k]! / sum - (k === r.y ? 1 : 0)) * rw;
				gb[k]! += g;
				const gk = gw[k]!;
				for (let j = 0; j < dim; j++) gk[j]! += g * r.v[j]! * scale;
			}
		}
		const step = (p: Float64Array, g: Float64Array, m: Float64Array, v: Float64Array, decay: boolean) => {
			for (let j = 0; j < p.length; j++) {
				const gj = g[j]! / total + (decay ? l2 * p[j]! : 0);
				m[j] = 0.9 * m[j]! + 0.1 * gj;
				v[j] = 0.999 * v[j]! + 0.001 * gj * gj;
				p[j]! -= (lr * (m[j]! / (1 - 0.9 ** t))) / (Math.sqrt(v[j]! / (1 - 0.999 ** t)) + 1e-8);
			}
		};
		for (let k = 0; k < classes; k++) step(w[k]!, gw[k]!, mw[k]!, vw[k]!, true);
		step(b, gb, mb, vb, false);
	}
	const r4 = (x: number) => Math.round(x * 1e4) / 1e4;
	return { w: w.map((row) => [...row].map(r4)), b: [...b].map(r4) };
}

if (import.meta.main) {
	await loadRuntime({ models: MODELS_DIR });
	const model = await IntentModel.load();
	// Each example, and the forms speech-to-text gives it: without punctuation or capitals, after an
	// "um" or "okay". `base` keeps an example's forms together when cross-validating.
	const rows: (Row & { text: string; base: number })[] = [];
	let base = 0;
	for (const [label, texts] of Object.entries(EXAMPLES)) {
		const y = INTENTS.indexOf(label as (typeof INTENTS)[number]);
		for (const text of texts) {
			for (const form of variants(text)) rows.push({ v: await model.embed(form), y, text: form, base });
			base++;
		}
	}
	const dim = rows[0]!.v.length;
	const opts = { dim, classes: INTENTS.length, epochs: Number(process.env.EPOCHS ?? 800), l2: Number(process.env.L2 ?? 1e-4) };
	if (process.argv.includes("--cv")) {
		let right = 0;
		let n = 0;
		const wrong: string[] = [];
		for (let f = 0; f < 5; f++) {
			const head = train(rows.filter((r) => r.base % 5 !== f), opts);
			// Tested on the examples as written, never seen in any form.
			for (const r of rows.filter((r) => r.base % 5 === f && EXAMPLES[INTENTS[r.y]!].includes(r.text))) {
				const z = head.w.map((row, k) => row.reduce((s, x, j) => s + x * r.v[j]!, head.b[k]!));
				const y = z.indexOf(Math.max(...z));
				n++;
				if (y === r.y) right++;
				else wrong.push(`${INTENTS[r.y]} → ${INTENTS[y]}: ${r.text}`);
			}
		}
		console.log(`5-fold accuracy: ${right}/${n} (${((100 * right) / n).toFixed(1)}%)`);
		if (process.argv.includes("--wrong")) for (const w of wrong) console.log(`  ${w}`);
	}
	const head: IntentHead = { labels: [...INTENTS], dim, scale: 1, ...train(rows, opts), examples: examplesHash(), trained: SOURCES["intent-encoder"].sha256.slice(0, 16) };
	writeFileSync(HEAD_FILE, JSON.stringify(head) + "\n");
	console.log(`Wrote ${HEAD_FILE}: ${base} examples in ${rows.length} forms, ${INTENTS.length} kinds.`);
	process.exit(0);
}
