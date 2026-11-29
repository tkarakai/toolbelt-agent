// The voice engine with stand-ins for the models: loud audio is speech, the turn model says
// "finished", speech-to-text returns the scripted words, speaking produces 0.1 s per phrase.
import { describe, expect, test } from "bun:test";
import { VoiceEngine, type AnswerEvent, type EngineConfig, type EngineOut } from "../src/voice/engine";

const RATE = 16000;
const loud = (s: number) => new Float32Array(Math.round(s * RATE)).fill(0.5);
const quiet = (s: number) => new Float32Array(Math.round(s * RATE));

function harness(o: { said: string[]; answer?: (text: string) => AnswerEvent[]; config?: Partial<EngineConfig>; voiceprint?: Float32Array; score?: () => number; slowAnswer?: Promise<void> }) {
	const out: EngineOut[] = [];
	const asked: { text: string; continues: boolean }[] = [];
	let clock = 0;
	const said = [...o.said];
	const engine = new VoiceEngine({
		vad: { frame: async (f: Float32Array) => (Math.abs(f[0]!) > 0.1 ? 0.9 : 0.01), reset() {} },
		smart: { predict: async () => ({ complete: true, probability: 0.95, featuresMs: 0, inferenceMs: 0 }) },
		speech: {
			transcribe: async () => ({ text: said[0] ?? "", ms: 1 }),
			speak: async (_text, { onAudio, signal }) => {
				if (!signal.aborted) onAudio(new Float32Array(2400).fill(0.1), 24000);
			},
		},
		answer: async function* (text, { signal, continues }) {
			asked.push({ text, continues });
			said.shift();
			if (o.slowAnswer) await o.slowAnswer;
			for (const e of o.answer?.(text) ?? [{ kind: "text", text: "Three tasks are overdue. The oldest is the roofer." } as AnswerEvent]) {
				if (signal.aborted) return;
				yield e;
			}
		},
		out: (m) => out.push(m),
		config: { idleCloseMs: 0, ...o.config },
		...(o.voiceprint ? { speaker: { encoder: { embed: async () => ({ vector: o.voiceprint!.map((x) => x * (o.score?.() ?? 1)), ms: 1 }) }, voiceprint: o.voiceprint } } : {}),
		names: { ontrack: "OnTrack" },
		now: () => clock,
	});
	const feed = async (audio: Float32Array) => {
		for (let i = 0; i < audio.length; i += 960) {
			engine.pushFloat(audio.subarray(i, i + 960));
			clock += 60;
		}
		await settle();
	};
	return { engine, out, asked, feed, advance: (ms: number) => (clock += ms) };
}
const settle = async () => {
	for (let i = 0; i < 30; i++) await new Promise((r) => setTimeout(r, 1));
};
const types = (out: EngineOut[]) => out.map((m) => m.type);
const states = (out: EngineOut[]) => out.flatMap((m) => (m.type === "state" ? [m.state] : []));
const clips = (out: EngineOut[]) => [...new Set(out.flatMap((m) => (m.type === "play" ? [m.clip] : [])))];

describe("the voice engine", () => {
	test("a request is answered sentence by sentence; playback reports bring it back to listening", async () => {
		const h = harness({ said: ["What's overdue in Houses?"] });
		await h.feed(concat(loud(1), quiet(0.5)));
		expect(h.asked).toEqual([{ text: "What's overdue in Houses?", continues: false }]);
		expect(h.out.find((m) => m.type === "heard")).toMatchObject({ text: "What's overdue in Houses?" });
		const played = clips(h.out);
		expect(played).toEqual(["t1.1", "t1.2"]);
		const lasts = h.out.filter((m) => m.type === "play" && m.last).map((m) => (m as { clip: string }).clip);
		expect(lasts).toEqual(["t1.1", "t1.2"]);
		expect(states(h.out)).toContain("speaking");
		for (const c of played) h.engine.played(c, "played");
		expect(states(h.out).at(-1)).toBe("listening");
		h.engine.close();
	});

	test("fillers and lone words get no answer", async () => {
		const h = harness({ said: ["Mm-hmm."] });
		await h.feed(concat(loud(0.6), quiet(2)));
		expect(h.asked).toEqual([]);
		expect(h.out.find((m) => m.type === "ignored")).toMatchObject({ reason: "noise", text: "Mm-hmm." });
		h.engine.close();
	});

	test("talking over the answer ducks it, then stops it; the chat learns what was heard", async () => {
		const h = harness({ said: ["What's overdue in Houses?", "Just the roofer one, when was it added?"] });
		await h.feed(concat(loud(1), quiet(0.5)));
		h.engine.played("t1.1", "played");
		h.advance(2000); // well after the reply became audible
		await h.feed(loud(0.3));
		expect(h.out.some((m) => m.type === "duck" && m.on)).toBe(true);
		await h.feed(loud(0.5));
		expect(types(h.out)).toContain("flush");
		expect(h.out.find((m) => m.type === "cut")).toMatchObject({ turn: 1, spoken: "Three tasks are overdue." });
		await h.feed(quiet(0.5));
		expect(h.asked.at(-1)).toEqual({ text: "Just the roofer one, when was it added?", continues: false });
		h.engine.close();
	});

	test("carrying on before the answer could be heard joins both parts", async () => {
		let release!: () => void;
		const slow = new Promise<void>((r) => (release = r));
		const h = harness({ said: ["Show me the overdue tasks.", "In the Houses project."], slowAnswer: slow });
		await h.feed(concat(loud(1), quiet(0.4)));
		await h.feed(concat(loud(0.8), quiet(0.4)));
		release();
		await settle();
		expect(h.asked.at(-1)).toEqual({ text: "Show me the overdue tasks. In the Houses project.", continues: true });
		expect(h.out.find((m) => m.type === "heard" && m.continues)).toMatchObject({ turn: 2, continues: 1 });
		h.engine.close();
	});

	test("a tool call before any words says what it's checking", async () => {
		const h = harness({ said: ["What's overdue?"], answer: () => [{ kind: "tool", plugin: "ontrack" }, { kind: "text", text: "Two tasks." }] });
		await h.feed(concat(loud(1), quiet(0.5)));
		expect(clips(h.out)).toEqual(["t1.1", "t1.2"]);
		h.engine.close();
	});

	test("waiting for an approval shows, and isn't counted as quiet", async () => {
		const h = harness({ said: ["Filter OnTrack to overdue."], answer: () => [{ kind: "text", text: "I'll filter it." }, { kind: "waiting", on: true }] });
		await h.feed(concat(loud(1), quiet(0.5)));
		expect(states(h.out)).toContain("waiting");
		h.engine.close();
	});

	test("only answer me: another voice is refused, “That was me” answers it, “stop” works for anyone", async () => {
		const vp = Float32Array.from({ length: 64 }, (_, i) => (i === 0 ? 1 : 0));
		let score = 0.1;
		const h = harness({ said: ["What's on my calendar today please?"], config: { onlyMe: true }, voiceprint: vp, score: () => score });
		await h.feed(concat(loud(2), quiet(0.5)));
		expect(h.asked).toEqual([]);
		const ignored = h.out.find((m) => m.type === "ignored");
		expect(ignored).toMatchObject({ reason: "not-me" });
		h.engine.overrule((ignored as { turn: number }).turn);
		await settle();
		expect(h.asked.map((a) => a.text)).toEqual(["What's on my calendar today please?"]);
		score = 1;
		h.engine.close();
	});

	test("after the quiet spell it ends itself, once", async () => {
		const h = harness({ said: [], config: { idleCloseMs: 50 } });
		h.advance(100);
		await new Promise((r) => setTimeout(r, 1100));
		expect(h.out.filter((m) => m.type === "end")).toEqual([{ type: "end", reason: "quiet" }]);
		h.engine.close();
	});
});

function concat(...parts: Float32Array[]) {
	const out = new Float32Array(parts.reduce((n, p) => n + p.length, 0));
	let o = 0;
	for (const p of parts) out.set(p, (o += p.length) - p.length);
	return out;
}
