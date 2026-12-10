// The turn classifier with its real model (skipped without `bun run voice:models`): trained from
// the current examples, fast, and on held-out turns it decides better than the word rules alone.
import { describe, expect, test } from "bun:test";
import { examplesHash } from "../scripts/intent-train";
import { EXAMPLES } from "../scripts/intent-examples";
import { decide } from "../src/voice/decide";
import head from "../src/voice/intent-head.json";
import { INTENTS, IntentModel } from "../src/voice/intent";
import { heardAs, normalizeWords, type Heard } from "../src/voice/text";
import { CONFIRM, EVAL, type EvalCase, type Outcome } from "./voice-intent-eval";
import { haveModel } from "./voice-models";

const have = haveModel("intent-encoder") && haveModel("intent-vocab");

/** What the voice does with a turn of this kind at this moment. */
function outcome(h: Heard, c: EvalCase, old: boolean): Outcome {
	switch (h.kind) {
		case "request":
			return "answer";
		case "stop":
			return c.at.speaking || c.at.busy ? "stop" : "ignore";
		case "check-in":
			// The old engine let a check-in over its voice go: "it's talking, that answers it".
			return old && c.at.speaking ? "ignore" : "attention";
		case "thanks":
			return "thanks";
		case "closing":
			return "bye";
		case "repeat":
			return "repeat";
		default:
			return "ignore";
	}
}

describe("the turn classifier", () => {
	test("its layer was trained from the current examples, for every kind", () => {
		expect(head.examples).toBe(examplesHash());
		expect(head.labels).toEqual([...INTENTS]);
		expect(Object.keys(EXAMPLES).sort()).toEqual([...INTENTS].sort());
	});

	test("the held-out turns are none of the training examples", () => {
		const seen = new Set(Object.values(EXAMPLES).flat().map((t) => t.toLowerCase()));
		expect([...EVAL, ...CONFIRM].filter((c) => seen.has(c.text.toLowerCase())).map((c) => c.text)).toEqual([]);
	});

	async function score(cases: EvalCase[], name: string) {
		const model = await IntentModel.load();
		const rows: { c: EvalCase; old: Outcome; now: Outcome; label: string; p: number }[] = [];
		const ms: number[] = [];
		for (const c of cases) {
			const rules = heardAs(c.text, { asked: c.at.asked });
			const m = await model.classify(c.text);
			const at = { ...c.at, words: normalizeWords(c.text).length };
			ms.push(m.ms);
			rows.push({ c, old: outcome(rules, c, true), now: outcome(decide(rules, m, at), c, false), label: m.label, p: m.p });
		}
		const right = (k: "old" | "now") => rows.filter((r) => r[k] === r.c.expect).length;
		const byOutcome = new Map<Outcome, { n: number; old: number; now: number }>();
		for (const r of rows) {
			const b = byOutcome.get(r.c.expect) ?? { n: 0, old: 0, now: 0 };
			b.n++;
			if (r.old === r.c.expect) b.old++;
			if (r.now === r.c.expect) b.now++;
			byOutcome.set(r.c.expect, b);
		}
		ms.sort((a, b) => a - b);
		console.log(`\n${name}: ${rows.length} turns. Word rules ${right("old")} right (${((100 * right("old")) / rows.length).toFixed(0)}%), with the classifier ${right("now")} (${((100 * right("now")) / rows.length).toFixed(0)}%). Classifier median ${ms[ms.length >> 1]!.toFixed(1)} ms, p95 ${ms[Math.floor(ms.length * 0.95)]!.toFixed(1)} ms.`);
		for (const [o, b] of byOutcome) console.log(`  ${o.padEnd(9)} ${String(b.n).padStart(3)} turns: rules ${b.old}, now ${b.now}`);
		for (const r of rows.filter((r) => r.now !== r.c.expect)) console.log(`  wrong: “${r.c.text}” → ${r.now} (${r.label} ${r.p.toFixed(2)}), expected ${r.c.expect}${r.old === r.c.expect ? " (the rules had it)" : ""}`);
		const dropped = rows.filter((r) => r.c.expect === "answer" && r.old === "answer" && r.now !== "answer").map((r) => r.c.text);
		return { n: rows.length, old: right("old"), now: right("now"), dropped, today: rows.filter((r) => r.c.from === "today" && r.now !== r.c.expect).map((r) => r.c.text), p95: ms[Math.floor(ms.length * 0.95)]! };
	}

	test.skipIf(!have)("decides the held-out turns better than the word rules, and gets every shape from the day's conversations", async () => {
		const r = await score(EVAL, "Held-out turns");
		expect(r.today).toEqual([]);
		// A request is never dropped where the rules answered it.
		expect(r.dropped).toEqual([]);
		expect(r.now).toBeGreaterThanOrEqual(r.old + 25);
		expect(r.now / r.n).toBeGreaterThanOrEqual(0.9);
		// Fast enough to sit between speech-to-text and the answer.
		expect(r.p95).toBeLessThan(30);
	});

	test.skipIf(!have)("does as well on turns written after its thresholds were set", async () => {
		const r = await score(CONFIRM, "Confirmation turns");
		expect(r.dropped).toEqual([]);
		expect(r.now).toBeGreaterThanOrEqual(r.old + 15);
		expect(r.now / r.n).toBeGreaterThanOrEqual(0.85);
	});
});
