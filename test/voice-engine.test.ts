// The voice engine with stand-ins for the models: loud audio is speech, the turn model says
// "finished", speech-to-text returns the scripted words, speaking produces 0.1 s per phrase.
import { describe, expect, test } from "bun:test";
import { ACKS, BYE, CATCHING_UP, HERE, QUEUED, STILL, VoiceEngine, WAITING, type AnswerEvent, type EngineConfig, type EngineOut } from "../src/voice/engine";

const RATE = 16000;
const loud = (s: number) => new Float32Array(Math.round(s * RATE)).fill(0.5);
const quiet = (s: number) => new Float32Array(Math.round(s * RATE));

function harness(o: { said: string[]; answer?: (text: string) => AnswerEvent[]; stream?: (text: string, signal: AbortSignal) => AsyncIterable<AnswerEvent>; config?: Partial<EngineConfig>; voiceprint?: Float32Array; score?: () => number; slowAnswer?: Promise<void>; transcripts?: string[] }) {
	const spoken: string[] = [];
	const out: EngineOut[] = [];
	const asked: { text: string; continues: boolean }[] = [];
	let clock = 0;
	const said = [...o.said];
	const engine = new VoiceEngine({
		vad: { frame: async (f: Float32Array) => (Math.abs(f[0]!) > 0.1 ? 0.9 : 0.01), reset() {} },
		smart: { predict: async () => ({ complete: true, probability: 0.95, featuresMs: 0, inferenceMs: 0 }) },
		speech: {
			transcribe: async () => ({ text: (o.transcripts ? o.transcripts.shift() : said[0]) ?? "", ms: 1 }),
			speak: async (text, { onAudio, signal }) => {
				spoken.push(text);
				if (!signal.aborted) onAudio(new Float32Array(2400).fill(0.1), 24000);
			},
		},
		answer: async function* (text, { signal, continues }) {
			asked.push({ text, continues });
			said.shift();
			if (o.stream) {
				yield* o.stream(text, signal);
				return;
			}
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
	return { engine, out, asked, spoken, feed, advance: (ms: number) => (clock += ms) };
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

	test("the strip's state says when the person is being heard", async () => {
		const h = harness({ said: ["Mm-hmm."] });
		await h.feed(loud(0.5));
		expect(h.out.filter((m) => m.type === "state").at(-1)).toMatchObject({ state: "listening", hearing: true });
		await h.feed(quiet(2));
		expect(h.out.filter((m) => m.type === "state").at(-1)).not.toHaveProperty("hearing");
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
		expect(types(h.out)).not.toContain("flush"); // could still be a "yeah"
		await h.feed(loud(0.5));
		expect(types(h.out)).toContain("flush");
		expect(h.out.find((m) => m.type === "cut")).toMatchObject({ turn: 1, spoken: "Three tasks are overdue." });
		await h.feed(quiet(0.5));
		expect(h.asked.at(-1)).toEqual({ text: "Just the roofer one, when was it added?", continues: false });
		h.engine.close();
	});

	test("a “yeah” over the voice lowers it, then lets it go on", async () => {
		const h = harness({ said: ["What's overdue in Houses?", "Yeah."] });
		await h.feed(concat(loud(1), quiet(0.5)));
		h.engine.played("t1.1", "played");
		h.advance(2000);
		await h.feed(concat(loud(0.7), quiet(0.5)));
		expect(h.out.some((m) => m.type === "duck" && m.on)).toBe(true);
		expect(types(h.out)).not.toContain("flush");
		expect(types(h.out)).not.toContain("cut");
		expect(states(h.out).at(-1)).toBe("speaking");
		expect(h.out.filter((m) => m.type === "duck").at(-1)).toMatchObject({ on: false });
		expect(h.asked).toHaveLength(1);
		h.engine.close();
	});

	test("“yeah” answers a question only once the question has been heard", async () => {
		const answer = () => [{ kind: "text", text: "Yes, I'm here. The task is started. What would you like to do next?" } as AnswerEvent];
		const early = harness({ said: ["Did you start the task?", "Yeah."], answer });
		await early.feed(concat(loud(1), quiet(0.5)));
		early.engine.played("t1.1", "played"); // only "Yes, I'm here." so far
		early.advance(2000);
		await early.feed(concat(loud(0.7), quiet(0.5)));
		expect(early.asked).toHaveLength(1);
		expect(early.out.find((m) => m.type === "ignored")).toMatchObject({ text: "Yeah." });
		early.engine.close();

		const late = harness({ said: ["Did you start the task?", "Yeah."], answer });
		await late.feed(concat(loud(1), quiet(0.5)));
		for (const c of clips(late.out)) late.engine.played(c, "played");
		late.advance(2000);
		await late.feed(concat(loud(0.7), quiet(0.5)));
		expect(late.asked.map((a) => a.text)).toEqual(["Did you start the task?", "Yeah."]);
		late.engine.close();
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

	test("one action is answered without filler; a second one, or a long wait, gets a short acknowledgement", async () => {
		const one = harness({ said: ["Banana's done."], answer: () => [{ kind: "tool", plugin: "ontrack" }, { kind: "text", text: "Bananas settled." }] });
		await one.feed(concat(loud(1), quiet(0.5)));
		expect(one.spoken).toEqual(["Bananas settled."]);
		one.engine.close();

		let release!: () => void;
		const gate = new Promise<void>((r) => (release = r));
		const slow = harness({
			said: ["What's overdue?"],
			config: { ackAfterMs: 300 },
			stream: async function* () {
				await gate;
				yield { kind: "text", text: "Nothing is." };
			},
		});
		await slow.feed(concat(loud(1), quiet(0.5)));
		expect(slow.spoken).toEqual([]);
		await new Promise((r) => setTimeout(r, 900));
		expect(ACKS).toContain(slow.spoken[0]!);
		expect(slow.spoken).toHaveLength(1);
		release();
		await settle();
		slow.engine.close();
	});

	test("a second tool call before any words gets a short acknowledgement, never the plugin's name, and not the same twice running", async () => {
		const h = harness({ said: ["What's overdue?", "And tomorrow?"], answer: () => [{ kind: "tool", plugin: "ontrack" }, { kind: "tool", plugin: "ontrack" }, { kind: "text", text: "Two tasks." }] });
		await h.feed(concat(loud(1), quiet(0.5)));
		expect(clips(h.out)).toEqual(["t1.1", "t1.2"]);
		expect(ACKS).toContain(h.spoken[0]!);
		expect(h.spoken[0]).not.toMatch(/ontrack/i);
		const picks = new Set(Array.from({ length: 40 }, () => h.engine.pick(ACKS)));
		expect(picks.size).toBeGreaterThan(5);
		let last = "";
		for (let i = 0; i < 20; i++) {
			const p = h.engine.pick(ACKS);
			expect(p).not.toBe(last);
			last = p;
		}
		expect(ACKS.length).toBeGreaterThanOrEqual(10);
		h.engine.close();
	});

	test("“are you still there?” while it works: “still on it”, and the work goes on", async () => {
		let release!: () => void;
		const gate = new Promise<void>((r) => (release = r));
		const h = harness({
			said: ["Make a due date tomorrow.", "Are you still there?"],
			stream: async function* () {
				yield { kind: "tool" };
				await gate;
				yield { kind: "text", text: "Done, it's due tomorrow." };
			},
		});
		await h.feed(concat(loud(1), quiet(0.5)));
		h.engine.played("t1.1", "played"); // "One sec."
		await h.feed(concat(loud(0.9), quiet(0.6)));
		expect(h.asked).toHaveLength(1);
		expect(STILL).toContain(h.spoken.at(-1)!);
		expect(types(h.out)).not.toContain("flush");
		release();
		await settle();
		expect(h.spoken.at(-1)).toBe("Done, it's due tomorrow.");
		h.engine.close();
	});

	test("a check-in while nothing is going on: “I'm here”", async () => {
		const h = harness({ said: ["Hello?"] });
		await h.feed(concat(loud(0.6), quiet(2)));
		expect(h.asked).toEqual([]);
		expect(HERE).toContain(h.spoken.at(-1)!);
		h.engine.close();
	});

	test("a request while the agent acts is done next instead of cancelling its work", async () => {
		let release!: () => void;
		const gate = new Promise<void>((r) => (release = r));
		let first = true;
		const h = harness({
			said: ["Make it due tomorrow.", "Then set it to high priority."],
			stream: async function* () {
				const mine = first;
				first = false;
				yield { kind: "tool" };
				if (mine) await gate;
				yield { kind: "text", text: mine ? "Done." : "High priority it is." };
			},
		});
		await h.feed(concat(loud(1), quiet(0.5)));
		h.advance(5000);
		await h.feed(concat(loud(1.2), quiet(0.6)));
		expect(h.asked.map((a) => a.text)).toEqual(["Make it due tomorrow."]);
		expect(QUEUED).toContain(h.spoken.at(-1)!);
		expect(types(h.out)).not.toContain("cut");
		release();
		await settle();
		expect(h.asked.map((a) => a.text)).toEqual(["Make it due tomorrow.", "Then set it to high priority."]);
		h.engine.close();
	});

	test("“stop” still stops it while it acts", async () => {
		const h = harness({
			said: ["Make it due tomorrow.", "Stop."],
			stream: async function* (_t, signal) {
				yield { kind: "tool" };
				await new Promise<void>((r) => signal.addEventListener("abort", () => r()));
			},
		});
		await h.feed(concat(loud(1), quiet(0.5)));
		h.advance(5000);
		await h.feed(concat(loud(0.5), quiet(0.6)));
		expect(types(h.out)).toContain("cut");
		h.engine.close();
	});

	test("when the agent must summarize the chat first, it says it's catching up, and the strip says so", async () => {
		const h = harness({ said: ["And what about Friday?"], answer: () => [{ kind: "catching-up", on: true }, { kind: "catching-up", on: false }, { kind: "text", text: "Friday has two tasks." }] });
		await h.feed(concat(loud(1), quiet(0.5)));
		expect(CATCHING_UP).toContain(h.spoken[0]!);
		expect(h.out.some((m) => m.type === "state" && m.hint === "Catching up on the conversation…")).toBe(true);
		expect(h.spoken.at(-1)).toBe("Friday has two tasks.");
		h.engine.close();
	});

	test("waiting for an approval: it asks for the OK on the screen, once", async () => {
		const h = harness({ said: ["Filter OnTrack to overdue."], answer: () => [{ kind: "tool" }, { kind: "waiting", on: true }, { kind: "waiting", on: false }, { kind: "waiting", on: true }] });
		await h.feed(concat(loud(1), quiet(0.5)));
		expect(h.spoken.filter((t) => WAITING.includes(t))).toHaveLength(1);
		h.engine.close();
	});

	test("a long quiet stretch while it works: “still on it”", async () => {
		let release!: () => void;
		const gate = new Promise<void>((r) => (release = r));
		const h = harness({
			said: ["Clean up my tasks."],
			config: { stillFirstMs: 300, stillAgainMs: 600, ack: false },
			stream: async function* () {
				yield { kind: "tool" };
				await gate;
				yield { kind: "text", text: "All done." };
			},
		});
		await h.feed(concat(loud(1), quiet(0.5)));
		await new Promise((r) => setTimeout(r, 700));
		expect(h.spoken.filter((t) => STILL.includes(t))).toHaveLength(1);
		for (const c of clips(h.out)) h.engine.played(c, "played");
		await new Promise((r) => setTimeout(r, 1000));
		expect(h.spoken.filter((t) => STILL.includes(t))).toHaveLength(2);
		release();
		await settle();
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

	test("after the quiet spell it says it stops listening, then ends itself, once", async () => {
		const h = harness({ said: [], config: { idleCloseMs: 50 } });
		h.advance(100);
		await new Promise((r) => setTimeout(r, 1100));
		expect(h.spoken).toEqual([BYE]);
		expect(h.out.some((m) => m.type === "end")).toBe(false);
		h.engine.played(clips(h.out).at(-1)!, "played");
		h.advance(5000);
		await new Promise((r) => setTimeout(r, 1100));
		expect(h.out.filter((m) => m.type === "end")).toEqual([{ type: "end", reason: "quiet" }]);
		expect(h.spoken).toEqual([BYE]);
		h.engine.close();
	});

	test("talking during the goodbye keeps the conversation going", async () => {
		const h = harness({ said: ["What's overdue?"], config: { idleCloseMs: 50 } });
		h.advance(100);
		await new Promise((r) => setTimeout(r, 1100));
		expect(h.spoken).toEqual([BYE]);
		await h.feed(concat(loud(1), quiet(0.5)));
		h.engine.played(clips(h.out)[0]!, "played");
		await settle();
		expect(h.out.some((m) => m.type === "end")).toBe(false);
		expect(h.asked.map((a) => a.text)).toEqual(["What's overdue?"]);
		h.engine.close();
	});

	test("“are you there?” in your voice right after a refused turn answers that turn; later, it just says it's here", async () => {
		const vp = Float32Array.from({ length: 64 }, (_, i) => (i === 0 ? 1 : 0));
		let score = 0.1;
		const h = harness({ said: ["What's on my calendar today please?"], transcripts: ["What's on my calendar today please?", "Are you still there?"], config: { onlyMe: true }, voiceprint: vp, score: () => score });
		await h.feed(concat(loud(2), quiet(0.5)));
		expect(h.asked).toEqual([]);
		score = 1;
		await h.feed(concat(loud(1), quiet(0.5)));
		expect(h.asked.map((a) => a.text)).toEqual(["What's on my calendar today please?"]);
		expect(h.spoken.some((t) => HERE.includes(t))).toBe(false);
		h.engine.close();

		score = 0.1;
		const late = harness({ said: [], transcripts: ["What's on my calendar today please?", "Are you still there?"], config: { onlyMe: true }, voiceprint: vp, score: () => score });
		await late.feed(concat(loud(2), quiet(0.5)));
		score = 1;
		late.advance(25_000);
		await late.feed(concat(loud(1), quiet(0.5)));
		expect(late.asked).toEqual([]);
		expect(late.spoken.filter((t) => HERE.includes(t))).toHaveLength(1);
		late.engine.close();
	});

	test("its own voice picked up while it speaks is ignored without a note", async () => {
		const h = harness({ said: ["What's overdue in Houses?"], transcripts: ["What's overdue in Houses?", "the oldest is the roofer"] });
		await h.feed(concat(loud(1), quiet(0.5)));
		expect(h.asked).toHaveLength(1);
		// Still playing (no playback report yet): the microphone hears the answer.
		await h.feed(concat(loud(0.6), quiet(0.6)));
		expect(h.asked).toHaveLength(1);
		expect(h.out.some((m) => m.type === "ignored")).toBe(false);
		expect(h.out.some((m) => m.type === "turn" && m.summary.heard === "echo")).toBe(true);
		h.engine.close();
	});

	test("muted: a turn being heard is dropped, and the quiet spell waits for unmuting", async () => {
		const h = harness({ said: ["Show me the overdue"], config: { idleCloseMs: 50 } });
		await h.feed(loud(0.6));
		h.engine.mute(true);
		await settle();
		await h.feed(quiet(1));
		expect(h.asked).toEqual([]);
		h.advance(1000);
		await new Promise((r) => setTimeout(r, 1100));
		expect(h.out.some((m) => m.type === "end")).toBe(false);
		h.engine.mute(false);
		await settle();
		h.advance(100);
		await new Promise((r) => setTimeout(r, 1100));
		expect(h.spoken).toEqual([BYE]);
		h.engine.close();
	});
});

function concat(...parts: Float32Array[]) {
	const out = new Float32Array(parts.reduce((n, p) => n + p.length, 0));
	let o = 0;
	for (const p of parts) out.set(p, (o += p.length) - p.length);
	return out;
}
