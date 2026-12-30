// The voice engine with stand-ins for the models: loud audio is speech, the turn model says
// "finished", speech-to-text returns the scripted words, speaking produces 0.1 s per phrase.
import { describe, expect, test } from "bun:test";
import { ACKS, BYE, CATCHING_UP, HERE, LISTENING, QUEUED, STILL, VoiceEngine, WAITING, WELCOME, type AnswerEvent, type EngineConfig, type EngineOut } from "../src/voice/engine";
import type { Intent, IntentResult } from "../src/voice/intent";
import { DECISIONS, type DecisionLabel, type Moment } from "../src/voice/controller";
import { speakable } from "../src/voice/speakable";

const RATE = 16000;
const loud = (s: number) => new Float32Array(Math.round(s * RATE)).fill(0.5);
const quiet = (s: number) => new Float32Array(Math.round(s * RATE));

function harness(o: { said: string[]; answer?: (text: string) => AnswerEvent[]; stream?: (text: string, signal: AbortSignal) => AsyncIterable<AnswerEvent>; config?: Partial<EngineConfig>; voiceprint?: Float32Array; score?: () => number; slowAnswer?: Promise<void>; transcripts?: string[]; speakSeconds?: number; speakable?: (text: string) => string; own?: string[]; embed?: (audio: Float32Array) => Float32Array; intent?: (text: string) => [Intent, number]; controller?: (m: Moment) => [DecisionLabel, number] | null }) {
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
				if (!signal.aborted) onAudio(new Float32Array(Math.round((o.speakSeconds ?? 0.1) * 24000)).fill(0.1), 24000);
			},
			...(o.speakable ? { speakable: o.speakable } : {}),
			...(o.own ? { own: async (text: string, { onAudio }: { onAudio: (c: Float32Array, rate: number) => void }) => (o.own!.push(text), onAudio(new Float32Array(2400).fill(0.1), 24000)) } : {}),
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
		...(o.embed ? { speaker: { encoder: { embed: async (a: Float32Array) => ({ vector: o.embed!(a), ms: 1 }) }, voiceprint: null } } : {}),
		...(o.voiceprint ? { speaker: { encoder: { embed: async () => ({ vector: o.voiceprint!.map((x) => x * (o.score?.() ?? 1)), ms: 1 }) }, voiceprint: o.voiceprint } } : {}),
		names: { ontrack: "OnTrack" },
		...(o.intent ? { intent: { classify: async (t: string) => { const [label, p] = o.intent!(t); return { label, p, probs: {} as IntentResult["probs"], ms: 1 }; } } } : {}),
		...(o.controller
			? {
					controller: {
						decide: async (m: Moment) => {
							const r = o.controller!(m);
							if (!r) throw new Error("no decision model");
							return { label: r[0], p: r[1], probabilities: Object.fromEntries(DECISIONS.map((d) => [d, d === r[0] ? r[1] : 0])) as Record<DecisionLabel, number>, ms: 1 };
						},
					},
				}
			: {}),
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
	test("its own phrases are said by `own` (made ahead), the answer by the voice model as it streams", async () => {
		const own: string[] = [];
		const h = harness({ said: ["What's overdue in Houses?"], own, config: { ackAfterMs: 0 }, slowAnswer: Bun.sleep(400) });
		await h.feed(concat(loud(1), quiet(0.5)));
		await Bun.sleep(500);
		expect(own).toHaveLength(1);
		expect(ACKS).toContain(own[0]!);
		expect(h.engine.ownPhrases()).toContain(own[0]!);
		expect(h.spoken).toEqual(["Three tasks are overdue.", "The oldest is the roofer."]);
	});

	test("the phrases to make ahead are the ones switched on, the person's own in place of the built-in", () => {
		const h = harness({ said: [], config: { ack: true, sayStill: false, phrases: { ack: ["Righto."] } } });
		expect(h.engine.ownPhrases()[0]).toBe("Righto.");
		expect(h.engine.ownPhrases()).not.toContain(ACKS[0]!);
		expect(h.engine.ownPhrases()).not.toContain(STILL[0]!);
		expect(h.engine.ownPhrases()).toContain(BYE);
	});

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

	test("the voice model gets each phrase as it's said, streamed in pieces; the chat keeps what was written", async () => {
		const written = "Your list is fine — No. 1 is settled, and a fresh No. 2 is in your Inbox.";
		const h = harness({
			said: ["How's my list?"],
			stream: async function* () {
				for (const piece of written.split(/(?<=[ .])/)) {
					yield { kind: "text", text: piece } as AnswerEvent;
					if (piece === "— ") await Bun.sleep(500); // the rest of the first sentence comes too late to wait for
				}
			},
		});
		await h.feed(concat(loud(1), quiet(0.5)));
		await Bun.sleep(600);
		expect(h.spoken.join(" ")).toBe("Your list is fine, number 1 is settled, and a fresh number 2 is in your Inbox.");
		expect(h.spoken.some((p) => /^\d/.test(p))).toBe(false); // "No." never ends a phrase before its number
		h.engine.played("t1.1", "played"); // the rest is still playing when it's cut
		h.engine.interrupt("test");
		expect(h.out.find((m) => m.type === "cut")).toMatchObject({ spoken: "Your list is fine —" });
		h.engine.close();
	});

	test("while the voice has plenty to say, a sentence is spoken whole, not clause by clause", async () => {
		const written = "You've got three open tasks: a new one in the Inbox about a failing plugin, the batch bug in To do, and the search task in Watching. That's all.";
		const h = harness({
			said: ["What's open?"],
			speakSeconds: 5, // each phrase plays for 5 s: the voice is never about to run dry
			stream: async function* () {
				for (const piece of written.split(/(?<= )/)) {
					yield { kind: "text", text: piece } as AnswerEvent;
					if (piece === "tasks: ") await Bun.sleep(500); // too long to wait for the first sentence
				}
			},
		});
		await h.feed(concat(loud(1), quiet(0.5)));
		await Bun.sleep(600);
		expect(h.spoken).toEqual(["You've got three open tasks:", "a new one in the Inbox about a failing plugin, the batch bug in To do, and the search task in Watching.", "That's all."]);
		h.engine.close();
	});

	test("the first sentence is spoken whole when it ends soon after its first clause", async () => {
		const written = "You've got three open tasks: a new one in the Inbox, the batch bug in To do, and the search task in Watching. That's all.";
		const h = harness({
			said: ["What's open?"],
			stream: async function* () {
				for (const piece of written.split(/(?<= )/)) {
					yield { kind: "text", text: piece } as AnswerEvent;
					await Bun.sleep(10); // the sentence ends about 0.2 s after its colon
				}
			},
		});
		await h.feed(concat(loud(1), quiet(0.5)));
		await Bun.sleep(400);
		expect(h.spoken).toEqual(["You've got three open tasks: a new one in the Inbox, the batch bug in To do, and the search task in Watching.", "That's all."]);
		h.engine.close();
	});

	test("waiting for the first sentence delays the voice by 0.4 s at most", async () => {
		let clauseAt = 0;
		const h = harness({
			said: ["What's open?"],
			stream: async function* () {
				clauseAt = performance.now();
				yield { kind: "text", text: "You have a few tasks, " } as AnswerEvent;
				yield { kind: "text", text: "let me think about " } as AnswerEvent;
				await Bun.sleep(900);
				yield { kind: "text", text: "that. Three tasks." } as AnswerEvent;
			},
		});
		await h.feed(concat(loud(1), quiet(0.5)));
		while (!h.spoken.length && performance.now() - clauseAt < 900) await Bun.sleep(5);
		const waited = performance.now() - clauseAt;
		expect(h.spoken).toEqual(["You have a few tasks,"]); // the sentence took too long: its first clause
		expect(waited).toBeGreaterThanOrEqual(395);
		expect(waited).toBeLessThan(550); // on time, not at the next 100 ms tick or later
		await Bun.sleep(700);
		expect(h.spoken).toEqual(["You have a few tasks,", "let me think about that.", "Three tasks."]);
		h.engine.close();
	});

	test("a short reply with no sentence end is spoken whole when the answer ends", async () => {
		const h = harness({
			said: ["Add milk."],
			stream: async function* () {
				yield { kind: "text", text: "Done, " } as AnswerEvent;
				yield { kind: "text", text: "milk is on your list" } as AnswerEvent;
			},
		});
		await h.feed(concat(loud(1), quiet(0.5)));
		await settle();
		expect(h.spoken).toEqual(["Done, milk is on your list"]);
		h.engine.close();
	});

	test("with a voice in another language, the first sentence waits the same and only its dashes change", async () => {
		const written = "Három nyitott feladatod van — az egyik a bevásárlólista, a másik az adó. Ennyi.";
		const h = harness({
			said: ["Mi van nyitva?"],
			speakable: (t) => speakable(t, { english: false }),
			stream: async function* () {
				for (const piece of written.split(/(?<= )/)) yield { kind: "text", text: piece } as AnswerEvent;
			},
		});
		await h.feed(concat(loud(1), quiet(0.5)));
		await settle();
		expect(h.spoken).toEqual(["Három nyitott feladatod van, az egyik a bevásárlólista, a másik az adó.", "Ennyi."]);
		h.engine.close();
	});

	test("fillers and lone words get no answer", async () => {
		const h = harness({ said: ["Mm-hmm."] });
		await h.feed(concat(loud(0.6), quiet(2)));
		expect(h.asked).toEqual([]);
		expect(h.out.find((m) => m.type === "ignored")).toMatchObject({ reason: "noise", text: "Mm-hmm." });
		h.engine.close();
	});

	test("talking over the answer stops it, without lowering it first; the chat learns what was heard", async () => {
		const h = harness({ said: ["What's overdue in Houses?", "Just the roofer one, when was it added?"] });
		await h.feed(concat(loud(1), quiet(0.5)));
		h.engine.played("t1.1", "played");
		h.advance(2000); // well after the reply became audible
		await h.feed(loud(0.3));
		await h.feed(loud(0.5));
		expect(types(h.out)).not.toContain("flush"); // could still be a "yeah"
		expect(types(h.out) as string[]).not.toContain("duck"); // its voice stays as loud
		await h.feed(loud(0.5));
		expect(types(h.out)).toContain("flush");
		expect(h.out.find((m) => m.type === "cut")).toMatchObject({ turn: 1, spoken: "Three tasks are overdue." });
		await h.feed(quiet(0.5));
		expect(h.asked.at(-1)).toEqual({ text: "Just the roofer one, when was it added?", continues: false });
		h.engine.close();
	});

	test("a “yeah” over the voice lets it go on, at full volume", async () => {
		const h = harness({ said: ["What's overdue in Houses?", "Yeah."] });
		await h.feed(concat(loud(1), quiet(0.5)));
		h.engine.played("t1.1", "played");
		h.advance(2000);
		await h.feed(concat(loud(0.7), quiet(0.5)));
		expect(types(h.out)).not.toContain("flush");
		expect(types(h.out)).not.toContain("cut");
		expect(types(h.out) as string[]).not.toContain("duck");
		expect(states(h.out).at(-1)).toBe("speaking");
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

	test("the acknowledgement is quicker by default, can be switched off, and can use the person's own words", async () => {
		const slow = (config: Partial<EngineConfig>) => {
			let release!: () => void;
			const gate = new Promise<void>((r) => (release = r));
			const h = harness({
				said: ["What's overdue?"],
				config,
				stream: async function* () {
					await gate;
					yield { kind: "text", text: "Nothing is." };
				},
			});
			return { h, release };
		};
		// The default: said about a second in, not five.
		const a = slow({});
		await a.h.feed(concat(loud(1), quiet(0.5)));
		await new Promise((r) => setTimeout(r, 1000));
		expect(ACKS).toContain(a.h.spoken[0]!);
		a.release();
		await settle();
		a.h.engine.close();
		// Switched off: quiet until the answer.
		const off = slow({ ack: false, ackAfterMs: 0 });
		await off.h.feed(concat(loud(1), quiet(0.5)));
		await new Promise((r) => setTimeout(r, 500));
		expect(off.h.spoken).toEqual([]);
		off.release();
		await settle();
		expect(off.h.spoken).toEqual(["Nothing is."]);
		off.h.engine.close();
		// The person's own phrases, at once.
		const own = slow({ ackAfterMs: 0, phrases: { ack: ["Mhm, looking."] } });
		await own.h.feed(concat(loud(1), quiet(0.5)));
		await new Promise((r) => setTimeout(r, 400));
		expect(own.h.spoken[0]).toBe("Mhm, looking.");
		own.release();
		await settle();
		own.h.engine.close();
	});

	test("a call count of 1 acknowledges on the first tool call, 0 never by calls, and each extra can be switched off", async () => {
		const answer = () => [{ kind: "tool" as const, plugin: "ontrack" }, { kind: "text" as const, text: "Done." }];
		const first = harness({ said: ["What is overdue today?"], answer, config: { ackTools: 1, ackAfterMs: 60_000 } });
		await first.feed(concat(loud(1), quiet(0.5)));
		expect(ACKS).toContain(first.spoken[0]!);
		first.engine.close();
		const never = harness({ said: ["What is overdue today?"], answer: () => [{ kind: "tool", plugin: "ontrack" }, { kind: "tool", plugin: "ontrack" }, { kind: "text", text: "Done." }], config: { ackTools: 0, ackAfterMs: 60_000 } });
		await never.feed(concat(loud(1), quiet(0.5)));
		expect(never.spoken).toEqual(["Done."]);
		never.engine.close();
		const e = new VoiceEngine({ ...harness({ said: [] }).engine["d"], config: { sayHere: false, sayStill: false, phrases: { here: ["Yep."] } } } as never);
		expect(e.phrase("here")).toBeNull();
		expect(e.phrase("still")).toBeNull();
		e.update({ sayHere: true });
		expect(e.phrase("here")).toBe("Yep.");
		expect(ACKS).toContain(e.phrase("ack")!);
		e.close();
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
		const h = harness({ said: [], config: { idleCloseMs: 1000 } });
		await h.feed(quiet(1.2)); // the microphone sends silence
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

	describe("opened by the call word", () => {
		const called = { idleCloseMs: 6000, firstCloseMs: 2000, idleBySpoken: true, countdownMs: 3000, goodbye: false };
		const tick = () => new Promise((r) => setTimeout(r, 1050));
		const ends = (h: ReturnType<typeof harness>) => h.out.filter((m) => m.type === "end").length;

		test("nothing said to it: it ends soon, without a word", async () => {
			const h = harness({ said: [], config: called });
			await h.feed(quiet(1.5));
			await tick();
			expect(ends(h)).toBe(0);
			await h.feed(quiet(0.6));
			await tick();
			expect(ends(h)).toBe(1);
			expect(h.spoken).toEqual([]);
			h.engine.close();
		});

		test("once spoken to, it stays for the longer quiet, counted from its answer, and shows the last of it", async () => {
			const h = harness({ said: ["What's overdue?"], config: called });
			await h.feed(concat(loud(1), quiet(0.5)));
			expect(h.asked).toHaveLength(1);
			for (const c of clips(h.out)) h.engine.played(c, "played");
			await h.feed(quiet(2.4));
			await tick();
			expect(ends(h)).toBe(0);
			expect(h.out.some((m) => m.type === "state" && m.hint)).toBe(false);
			await h.feed(quiet(1.2));
			await tick();
			expect(h.out.filter((m) => m.type === "state").at(-1)).toMatchObject({ state: "listening", hint: "Going to sleep in 3 s" });
			await h.feed(quiet(2.4));
			await tick();
			expect(ends(h)).toBe(1);
			h.engine.close();
		});

		test("other voices don't keep it awake, also while one is still talking; you do", async () => {
			const vp = Float32Array.from([1, 0]);
			let score = 0.1;
			const h = harness({ said: [], transcripts: ["Tonight at nine, the news.", "Then the weather.", "Wait, one more."], config: { ...called, onlyMe: true }, voiceprint: vp, score: () => score });
			await h.feed(concat(loud(1.6), quiet(0.5)));
			await h.feed(loud(1.6)); // began after the two seconds were over
			await tick();
			expect(ends(h)).toBe(1);
			h.engine.close();

			score = 1;
			const me = harness({ said: [], transcripts: ["What's overdue in Houses?"], config: { ...called, onlyMe: true }, voiceprint: vp, score: () => score });
			await me.feed(quiet(1.5));
			await me.feed(loud(0.3)); // began in time: it waits to hear what it is
			await me.feed(loud(1.3));
			await tick();
			expect(ends(me)).toBe(0);
			await me.feed(quiet(0.5));
			expect(me.asked).toHaveLength(1);
			await tick();
			expect(ends(me)).toBe(0);
			me.engine.close();
		});
	});

	test("its own goodbye, heard by the microphone, doesn't keep the conversation going", async () => {
		const h = harness({ said: ["I'll stop listening for now."], config: { idleCloseMs: 1000 } });
		await h.feed(quiet(1.2)); // the microphone sends silence
		await new Promise((r) => setTimeout(r, 1100));
		expect(h.spoken).toEqual([BYE]);
		await h.feed(loud(1)); // the goodbye coming back, still being heard as it finishes
		h.engine.played(clips(h.out)[0]!, "played");
		await settle();
		expect(h.out.some((m) => m.type === "end")).toBe(false); // not known yet whose words
		await h.feed(quiet(2));
		expect(h.asked).toEqual([]);
		expect(h.out.some((m) => m.type === "end")).toBe(true);
		h.engine.close();
	});

	test("talking during the goodbye keeps the conversation going", async () => {
		const h = harness({ said: ["What's overdue?"], config: { idleCloseMs: 1000 } });
		await h.feed(quiet(1.2)); // the microphone sends silence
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

	// On a phone the answer's first phrase can come back through its speaker as a few words of it,
	// or as other words: taken for a request, that cut the answer short.
	test("a short or garbled echo of the answer's first phrase is ignored, and the answer goes on", async () => {
		const answer = [{ kind: "text", text: "There are 14 open items. The oldest is the roofer invoice." } as AnswerEvent];
		const h = harness({ said: ["Tell me about all the open items."], answer: () => answer, transcripts: ["Tell me about all the open items.", "There are open.", "Four open items oldest."] });
		await h.feed(concat(loud(1), quiet(0.5)));
		expect(h.asked).toHaveLength(1);
		await h.feed(concat(loud(0.6), quiet(0.6)));
		await h.feed(concat(loud(0.6), quiet(0.6)));
		expect(h.asked).toHaveLength(1);
		expect(types(h.out)).not.toContain("flush");
		expect(types(h.out)).not.toContain("cut");
		expect(h.out.filter((m) => m.type === "turn" && m.summary.heard === "echo" && m.summary.echoBy === "words" && m.summary.over)).toHaveLength(2);
		h.engine.close();
	});

	test("the same few words said after the voice has finished are the person's", async () => {
		const answer = [{ kind: "text", text: "There are 14 open items. Want me to show those?" } as AnswerEvent];
		const h = harness({ said: ["Tell me about the open items.", "Show those."], answer: () => answer, transcripts: ["Tell me about the open items.", "Show those."] });
		await h.feed(concat(loud(1), quiet(0.5)));
		h.engine.played("t1.1", "played");
		h.engine.played("t1.2", "played");
		h.advance(1000);
		await h.feed(concat(loud(0.6), quiet(0.6)));
		expect(h.asked.map((a) => a.text)).toEqual(["Tell me about the open items.", "Show those."]);
		h.engine.close();
	});

	// An echo can be heard as words the voice never said.
	test("speech over the voice that sounds like the voice itself is its echo, whatever words were made of it", async () => {
		// The stand-in voiceprint: the voice's own audio (level 0.1) points one way, the microphone's `like` of the way there.
		let like = 0.9;
		const embed = (a: Float32Array) => (Math.abs(a[0]! - 0.1) < 0.01 ? Float32Array.from([1, 0]) : Float32Array.from([like, Math.sqrt(1 - like * like)]));
		const h = harness({ said: ["What is the last item?", "Tell me about the seventh."], transcripts: ["What is the last item?", "Heaven sea.", "Tell me about the seventh."], speakSeconds: 4, embed });
		await h.feed(concat(loud(1), quiet(0.5)));
		expect(h.spoken).toHaveLength(2); // 8 s of its speech: it knows its own sound now
		await h.feed(concat(loud(0.6), quiet(0.6)));
		expect(h.asked).toHaveLength(1);
		expect(types(h.out)).not.toContain("flush");
		expect(h.out.find((m) => m.type === "turn" && m.summary.heard === "echo")).toMatchObject({ summary: { echoBy: "voice", own: 0.9 } });
		// The person, talking over it: a different voice.
		like = 0.2;
		await h.feed(concat(loud(0.6), quiet(0.6)));
		expect(h.asked.map((a) => a.text)).toEqual(["What is the last item?", "Tell me about the seventh."]);
		h.engine.close();
	});

	test("a few words over the voice's first moments get no answer, with a note; later they're a request", async () => {
		const h = harness({ said: ["What is the last item?", "Heaven sea."], transcripts: ["What is the last item?", "Heaven sea.", "Heaven sea."] });
		await h.feed(concat(loud(1), quiet(0.5)));
		await h.feed(concat(loud(0.6), quiet(0.6)));
		expect(h.asked).toHaveLength(1);
		expect(types(h.out)).not.toContain("flush");
		expect(h.out.find((m) => m.type === "ignored")).toMatchObject({ reason: "noise", text: "Heaven sea." });
		h.advance(3000);
		await h.feed(concat(loud(0.6), quiet(0.6)));
		expect(h.asked.map((a) => a.text)).toEqual(["What is the last item?", "Heaven sea."]);
		h.engine.close();
	});

	test("long speech over an answer's first moments doesn't stop it by length: it's decided once heard", async () => {
		const h = harness({ said: ["What's overdue in Houses?"], transcripts: ["What's overdue in Houses?", "Three tasks are overdue the oldest is the roofer"] });
		await h.feed(concat(loud(1), quiet(0.5)));
		await h.feed(loud(1.5)); // straight away: its own first phrase, coming back
		expect(types(h.out)).not.toContain("flush");
		await h.feed(quiet(0.6));
		expect(types(h.out)).not.toContain("flush");
		expect(h.out.some((m) => m.type === "turn" && m.summary.heard === "echo")).toBe(true);
		h.engine.close();
	});

	test("muted: a turn being heard is dropped, and the quiet spell waits for unmuting", async () => {
		const h = harness({ said: ["Show me the overdue"], config: { idleCloseMs: 1000 } });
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
		await h.feed(quiet(1.2));
		await new Promise((r) => setTimeout(r, 1100));
		expect(h.spoken).toEqual([BYE]);
		h.engine.close();
	});
});

// The microphone's audio stopping mid-conversation (a hidden window; voice log, December 2026): the
// quiet spell runs on the wall clock, whatever was half-heard or never reported played.
describe("when the microphone's audio stops arriving", () => {
	const tick = () => new Promise((r) => setTimeout(r, 1100)); // the quiet spell is checked each second
	const ends = (out: EngineOut[]) => out.filter((m) => m.type === "end");

	test("stopping mid-turn still ends the conversation after the quiet spell, without a goodbye", async () => {
		const h = harness({ said: ["What's overdue?"], config: { idleCloseMs: 1000 } });
		await h.feed(concat(loud(1), quiet(0.5)));
		for (const c of clips(h.out)) h.engine.played(c, "played");
		await h.feed(loud(0.4)); // someone starts talking, then no more audio comes
		h.advance(1500);
		await tick();
		expect(ends(h.out)).toEqual([{ type: "end", reason: "quiet" }]);
		expect(h.spoken).not.toContain(BYE);
		expect(h.out.some((m) => m.type === "trace" && m.e === "bye" && m.data.why === "no microphone audio")).toBe(true);
		h.engine.close();
	});

	test("an answer that finishes after the audio stopped ends without waiting for a goodbye nobody reports played", async () => {
		let release!: () => void;
		const h = harness({ said: ["Add green chili to the Costco list."], slowAnswer: new Promise<void>((r) => (release = r)), config: { idleCloseMs: 1000 } });
		await h.feed(concat(loud(1), quiet(0.5))); // the last audio: the agent is still working
		h.advance(1200);
		await tick();
		expect(ends(h.out)).toEqual([]); // mid-answer: not yet
		release();
		await settle();
		for (const c of clips(h.out)) h.engine.played(c, "played");
		h.advance(500);
		await tick();
		expect(ends(h.out)).toEqual([{ type: "end", reason: "quiet" }]);
		await tick();
		expect(ends(h.out)).toHaveLength(1); // once
		h.engine.close();
	});

	test("an answer or an approval still in progress gets four quiet spells with no audio", async () => {
		const h = harness({
			said: ["Rename the task."],
			stream: async function* (_t, signal) {
				yield { kind: "waiting", on: true } as AnswerEvent;
				await new Promise((r) => signal.addEventListener("abort", r));
			},
			config: { idleCloseMs: 1000, sayWaiting: false },
		});
		await h.feed(concat(loud(1), quiet(0.5)));
		h.advance(3000);
		await tick();
		expect(ends(h.out)).toEqual([]);
		h.advance(1500);
		await tick();
		expect(ends(h.out)).toEqual([{ type: "end", reason: "quiet" }]);
		h.engine.close();
	});

	test("muted with no audio, it ends after ten quiet spells", async () => {
		const h = harness({ said: [], config: { idleCloseMs: 1000 } });
		await h.feed(quiet(0.3));
		h.engine.mute(true);
		await settle();
		h.advance(5000);
		await tick();
		expect(ends(h.out)).toEqual([]);
		h.advance(6000);
		await tick();
		expect(ends(h.out)).toEqual([{ type: "end", reason: "quiet" }]);
		h.engine.close();
	});

	test("a goodbye the device never reports played still ends the conversation", async () => {
		const h = harness({ said: [], config: { idleCloseMs: 1000 } });
		await h.feed(quiet(1.2));
		await tick();
		expect(h.spoken).toEqual([BYE]);
		expect(ends(h.out)).toEqual([]);
		await h.feed(quiet(0.3)); // the microphone still sends silence
		h.advance(10_000);
		await h.feed(quiet(0.06));
		await tick();
		expect(ends(h.out)).toEqual([{ type: "end", reason: "quiet" }]);
		h.engine.close();
	});
});

// Shapes from real conversations (invented words): talking over the voice for seconds while its
// echo blurred the voiceprint, a reply over the voice refused at 0.49, the person repeating the
// voice's words, and long silent work the log couldn't explain.
describe("talking over the voice", () => {
	const vp = Float32Array.from({ length: 64 }, (_, i) => (i === 0 ? 1 : 0));

	test("talking on over it is checked again: once the voiceprint is clear, it stops", async () => {
		let score = 1;
		const h = harness({ said: ["What's overdue in Houses?", "No wait, I meant the roofer invoice, hello?"], config: { onlyMe: true }, voiceprint: vp, score: () => score });
		await h.feed(concat(loud(1), quiet(0.5)));
		h.engine.played("t1.1", "played");
		h.advance(2500);
		score = 0.3; // its echo mixed in: not clearly the person yet
		await h.feed(loud(1.4));
		expect(types(h.out)).not.toContain("flush");
		score = 0.7;
		await h.feed(loud(0.6));
		expect(types(h.out)).toContain("flush");
		await h.feed(quiet(0.6));
		const turn = h.out.find((m) => m.type === "turn" && m.summary.id === 2);
		expect(turn).toMatchObject({ summary: { bargeChecks: 2 } });
		h.engine.close();
	});

	test("checked only once, as before, when checking again is off", async () => {
		let score = 1;
		const h = harness({ said: ["What's overdue in Houses?", "No wait, I meant the roofer invoice, hello?"], config: { onlyMe: true, bargeInAgainMs: 0 }, voiceprint: vp, score: () => score });
		await h.feed(concat(loud(1), quiet(0.5)));
		h.engine.played("t1.1", "played");
		h.advance(2500);
		score = 0.3;
		await h.feed(loud(1.4));
		score = 0.7;
		await h.feed(loud(2));
		expect(types(h.out)).not.toContain("flush");
		h.engine.close();
	});

	test("speech begun over its first moments stops it once they're over, when the voiceprint says it's you", async () => {
		const h = harness({ said: ["What's overdue in Houses?", "Hello? Hello? Can you put it back in the inbox?"], config: { onlyMe: true }, voiceprint: vp, score: () => 1 });
		await h.feed(concat(loud(1), quiet(0.5)));
		await h.feed(loud(1.5)); // straight away: could be its echo
		expect(types(h.out)).not.toContain("flush");
		await h.feed(loud(1));
		expect(types(h.out)).toContain("flush");
		h.engine.close();
	});

	test("without a voiceprint, long speech begun over its first moments still waits to be heard", async () => {
		const h = harness({ said: ["What's overdue in Houses?"], transcripts: ["What's overdue in Houses?", "Three tasks are overdue the oldest is the roofer"] });
		await h.feed(concat(loud(1), quiet(0.5)));
		await h.feed(loud(1.5)); // (the test clock moves a feed at a time: this one is within its first moments)
		await h.feed(loud(1.5));
		expect(types(h.out)).not.toContain("flush");
		h.engine.close();
	});

	test("a reply over the voice is held to a lower voiceprint bar; another voice is still refused", async () => {
		const answer = () => [{ kind: "text", text: "Pizza is still in the Inbox. Want me to accept it?" } as AnswerEvent];
		let score = 1;
		const h = harness({ said: [], transcripts: ["Is everything accepted?", "Yes please, accept it and the rest."], answer, config: { onlyMe: true }, voiceprint: vp, score: () => score });
		await h.feed(concat(loud(1), quiet(0.5)));
		h.engine.played("t1.1", "played");
		h.advance(2500);
		score = 0.45; // the person, over its echo (0.49 was refused against 0.5)
		await h.feed(concat(loud(1.6), quiet(0.6)));
		expect(h.asked.map((a) => a.text)).toEqual(["Is everything accepted?", "Yes please, accept it and the rest."]);
		expect(h.out.find((m) => m.type === "turn" && m.summary.id === 2)).toMatchObject({ summary: { heard: "request", over: true, speaker: { threshold: 0.4 } } });
		h.engine.close();

		score = 1;
		const other = harness({ said: [], transcripts: ["Is everything accepted?", "Did you see the game last night?"], answer, config: { onlyMe: true }, voiceprint: vp, score: () => score });
		await other.feed(concat(loud(1), quiet(0.5)));
		other.engine.played("t1.1", "played");
		other.advance(2500);
		score = 0.2;
		await other.feed(concat(loud(1.6), quiet(0.6)));
		expect(other.asked).toHaveLength(1);
		expect(other.out.find((m) => m.type === "ignored")).toMatchObject({ reason: "not-me" });
		other.engine.close();
	});

	test("not over the voice, the full bar holds", async () => {
		let score = 1;
		const h = harness({ said: [], transcripts: ["Is everything accepted?", "Yes please, accept it and the rest."], config: { onlyMe: true }, voiceprint: vp, score: () => score });
		await h.feed(concat(loud(1), quiet(0.5)));
		for (const c of clips(h.out)) h.engine.played(c, "played");
		h.advance(5000);
		score = 0.45;
		await h.feed(concat(loud(1.6), quiet(0.6)));
		expect(h.asked).toHaveLength(1);
		expect(h.out.find((m) => m.type === "ignored")).toMatchObject({ reason: "not-me" });
		h.engine.close();
	});

	test("repeating the voice's words is the person's when the voiceprint is clear; a blurred match stays its echo", async () => {
		const answer = () => [{ kind: "text", text: "Should I move the roofer invoice back to To do? It is settled now." } as AnswerEvent];
		const run = async (score: number) => {
			let s = 1;
			const h = harness({ said: [], transcripts: ["Put the roofer invoice back.", "move the roofer invoice back to the inbox"], answer, config: { onlyMe: true }, voiceprint: vp, score: () => s });
			await h.feed(concat(loud(1), quiet(0.5)));
			h.engine.played("t1.1", "played");
			h.advance(2500);
			s = score;
			await h.feed(concat(loud(2), quiet(0.6)));
			h.engine.close();
			return h;
		};
		const me = await run(0.7);
		expect(me.asked.map((a) => a.text)).toEqual(["Put the roofer invoice back.", "move the roofer invoice back to the inbox"]);
		expect(me.out.find((m) => m.type === "turn" && m.summary.id === 2)).toMatchObject({ summary: { heard: "request", echoOverruled: true } });
		const blurred = await run(0.55);
		expect(blurred.asked).toHaveLength(1);
		expect(blurred.out.find((m) => m.type === "turn" && m.summary.id === 2)).toMatchObject({ summary: { heard: "echo", echoBy: "words" } });
	});
});

describe("what the voice log learns of a turn", () => {
	test("tool calls, approval waits and the voice's own phrases are reported as steps, and counted in the turn", async () => {
		const h = harness({
			said: ["Move the roofer invoice to the inbox."],
			answer: () => [{ kind: "tool", plugin: "ontrack" }, { kind: "tool", plugin: "ontrack" }, { kind: "waiting", on: true }, { kind: "waiting", on: false }, { kind: "text", text: "Done, it's in the inbox." }],
		});
		await h.feed(concat(loud(1), quiet(0.5)));
		const steps = h.out.flatMap((m) => (m.type === "step" ? [m.step + (m.kind ? `:${m.kind}` : "") + (m.plugin ? `:${m.plugin}` : "")] : []));
		expect(steps).toEqual(["tool:ontrack", "tool:ontrack", "said:ack", "waiting", "said:waiting", "waited"]);
		const plays = h.out.filter((m) => m.type === "play" && !m.last) as Extract<EngineOut, { type: "play" }>[];
		expect(plays.map((p) => p.local ?? "answer")).toEqual(["ack", "waiting", "answer"]);
		for (const c of clips(h.out)) h.engine.played(c, "played");
		await settle();
		const turn = h.out.find((m) => m.type === "turn") as Extract<EngineOut, { type: "turn" }>;
		expect(turn.summary).toMatchObject({ tools: 2 });
		expect(turn.summary.waitedMs).toBeGreaterThanOrEqual(0);
		h.engine.close();
	});

	test("the longest stretch with nothing heard while it works is in the turn", async () => {
		let release!: () => void;
		const gate = new Promise<void>((r) => (release = r));
		const h = harness({
			said: ["Clean up my tasks."],
			config: { stillFirstMs: 0, ack: false },
			stream: async function* () {
				yield { kind: "tool" };
				await gate;
				yield { kind: "text", text: "All done." };
			},
		});
		await h.feed(concat(loud(1), quiet(0.5)));
		await new Promise((r) => setTimeout(r, 400));
		release();
		await settle();
		for (const c of clips(h.out)) h.engine.played(c, "played");
		await settle();
		const turn = h.out.find((m) => m.type === "turn") as Extract<EngineOut, { type: "turn" }>;
		expect(turn.summary.longestQuietMs).toBeGreaterThanOrEqual(300);
		h.engine.close();
	});
});

// The turn classifier's kinds in the engine, with a stand-in for the model.
describe("telling what a turn means", () => {
	const kinds: Record<string, [Intent, number]> = {
		"Shut up.": ["stop", 0.7], "Hello? Hello?": ["attention", 0.8], "Thank you.": ["thanks", 0.9], "That's everything.": ["closing", 0.6],
		"Say that again.": ["repeat", 0.9], "That's all, bye.": ["closing", 0.9], "stop the timer from the screen": ["stop", 0.9], "Honey, the door.": ["aside", 0.95],
	};
	const intent = (t: string): [Intent, number] => kinds[t] ?? ["request", 0.9];

	test("“shut up” over its voice stops it, as “stop” does, and isn't answered", async () => {
		const h = harness({ said: ["What's overdue in Houses?", "Shut up."], intent });
		await h.feed(concat(loud(1), quiet(0.5)));
		h.engine.played("t1.1", "played");
		h.advance(2500);
		await h.feed(concat(loud(0.7), quiet(0.6)));
		expect(types(h.out)).toContain("flush");
		expect(h.asked).toHaveLength(1);
		expect(h.out.find((m) => m.type === "turn" && m.summary.id === 2)).toMatchObject({ summary: { heard: "stop", intent: { label: "stop", p: 0.7 } } });
		h.engine.close();

		const rules = harness({ said: ["What's overdue in Houses?", "Shut up."], intent, config: { classify: false } });
		await rules.feed(concat(loud(1), quiet(0.5)));
		rules.engine.played("t1.1", "played");
		rules.advance(2500);
		await rules.feed(concat(loud(0.7), quiet(0.6)));
		expect(rules.asked.map((a) => a.text)).toEqual(["What's overdue in Houses?", "Shut up."]); // what happened before: a new question
		rules.engine.close();
	});

	test("calling it while it talks stops it, and it says it's listening", async () => {
		const h = harness({ said: ["What's overdue in Houses?", "Hello? Hello?"], intent });
		await h.feed(concat(loud(1), quiet(0.5)));
		h.engine.played("t1.1", "played");
		h.advance(2500);
		await h.feed(concat(loud(0.8), quiet(0.6)));
		expect(h.out.find((m) => m.type === "cut")).toMatchObject({ turn: 1 });
		expect(LISTENING).toContain(h.spoken.at(-1)!);
		expect(h.asked).toHaveLength(1);
		h.engine.close();
	});

	test("thanks once it's done: “you're welcome”, and the agent isn't asked", async () => {
		const h = harness({ said: ["What's overdue in Houses?", "Thank you."], intent });
		await h.feed(concat(loud(1), quiet(0.5)));
		for (const c of clips(h.out)) h.engine.played(c, "played");
		h.advance(3000);
		await h.feed(concat(loud(0.8), quiet(0.6)));
		expect(WELCOME).toContain(h.spoken.at(-1)!);
		expect(h.asked).toHaveLength(1);
		h.engine.close();
	});

	test("“that's everything” while it works lets the work go on", async () => {
		let release!: () => void;
		const gate = new Promise<void>((r) => (release = r));
		const h = harness({
			said: ["Clear the list and add sandpaper and glue.", "That's everything."],
			intent,
			stream: async function* () {
				yield { kind: "tool" };
				await gate;
				yield { kind: "text", text: "Done." };
			},
		});
		await h.feed(concat(loud(1.5), quiet(0.5)));
		h.advance(3000);
		await h.feed(concat(loud(0.8), quiet(0.6)));
		expect(types(h.out)).not.toContain("cut");
		expect(h.spoken.some((t) => QUEUED.includes(t))).toBe(false);
		release();
		await settle();
		expect(h.asked).toHaveLength(1);
		expect(h.spoken.at(-1)).toBe("Done.");
		h.engine.close();
	});

	test("“say that again” says the last answer again without asking the agent", async () => {
		const h = harness({ said: ["What's overdue in Houses?", "Say that again."], intent });
		await h.feed(concat(loud(1), quiet(0.5)));
		for (const c of clips(h.out)) h.engine.played(c, "played");
		h.advance(3000);
		await h.feed(concat(loud(0.8), quiet(0.6)));
		expect(h.asked).toHaveLength(1);
		expect(h.spoken.slice(-2)).toEqual(["Three tasks are overdue.", "The oldest is the roofer."]);
		expect(h.out.find((m) => m.type === "turn" && m.summary.heard === "repeat")).toBeTruthy();
		h.engine.close();
	});

	test("“that's all” with nothing going on says goodbye and ends", async () => {
		const h = harness({ said: ["What's overdue in Houses?", "That's all, bye."], intent });
		await h.feed(concat(loud(1), quiet(0.5)));
		for (const c of clips(h.out)) h.engine.played(c, "played");
		h.advance(3000);
		await h.feed(concat(loud(0.8), quiet(0.6)));
		expect(h.spoken.at(-1)).toBe(BYE);
		h.engine.played(clips(h.out).at(-1)!, "played");
		expect(h.out.filter((m) => m.type === "end")).toEqual([{ type: "end", reason: "quiet" }]);
		h.engine.close();
	});

	test("said to someone else: not answered, with a note", async () => {
		const h = harness({ said: ["Honey, the door."], intent });
		await h.feed(concat(loud(1), quiet(0.5)));
		expect(h.asked).toEqual([]);
		expect(h.out.find((m) => m.type === "ignored")).toMatchObject({ reason: "noise", text: "Honey, the door." });
		h.engine.close();
	});

	test("its own words coming back are its echo even when the classifier hears “stop” in them", async () => {
		const answer = () => [{ kind: "text", text: "You can stop the timer from the screen. It's on the left." } as AnswerEvent];
		const h = harness({ said: [], transcripts: ["How do I stop the timer?", "stop the timer from the screen"], answer, intent });
		await h.feed(concat(loud(1), quiet(0.5)));
		h.engine.played("t1.1", "played");
		h.advance(2500);
		await h.feed(concat(loud(0.6), quiet(0.6)));
		expect(types(h.out)).not.toContain("flush");
		expect(h.out.find((m) => m.type === "turn" && m.summary.id === 2)).toMatchObject({ summary: { heard: "echo" } });
		h.engine.close();
	});
});

function concat(...parts: Float32Array[]) {
	const out = new Float32Array(parts.reduce((n, p) => n + p.length, 0));
	let o = 0;
	for (const p of parts) out.set(p, (o += p.length) - p.length);
	return out;
}

describe("the conversation controller", () => {
	const on = { controller: true };
	const turns = (out: EngineOut[]) => out.flatMap((m) => (m.type === "turn" ? [m.summary] : []));
	/** An answer that takes until it's stopped (the agent thinking, or acting after `first`). */
	const pending = (first: AnswerEvent[] = []) =>
		async function* (_text: string, signal: AbortSignal): AsyncIterable<AnswerEvent> {
			yield* first;
			await new Promise<void>((r) => signal.addEventListener("abort", () => r()));
		};

	test("a request that isn't whole yet waits for the rest, and is asked once", async () => {
		const seen: Moment[] = [];
		const h = harness({ said: [], transcripts: ["Add a task.", "Add a task called dentist."], config: on, controller: (m) => (seen.push(m), m.said === "Add a task." ? ["wait", 0.9] : ["act", 0.9]) });
		await h.feed(concat(loud(1), quiet(1)));
		expect(h.asked).toEqual([]); // "sounds finished" no longer ends it
		await h.feed(concat(loud(1), quiet(0.6)));
		expect(h.asked).toEqual([{ text: "Add a task called dentist.", continues: false }]);
		expect(seen.map((m) => m.doing.kind)).toEqual(["idle", "idle"]);
		expect(turns(h.out)[0]).toMatchObject({ endReason: "judge", controller: { label: "act" } });
		h.engine.close();
	});

	test("after a long silence an unfinished request goes to the agent, which asks for the rest", async () => {
		const h = harness({ said: ["Add a task."], config: { ...on, longWaitMs: 1000 }, controller: () => ["wait", 0.9] });
		await h.feed(concat(loud(1), quiet(0.8)));
		expect(h.asked).toEqual([]);
		await h.feed(quiet(0.6));
		expect(h.asked).toEqual([{ text: "Add a task.", continues: false }]);
		expect(turns(h.out)[0]).toMatchObject({ endReason: "wait" });
		h.engine.close();
	});

	test("more detail joins the request in progress, as often as it comes", async () => {
		const seen: Moment[] = [];
		const h = harness({ said: [], transcripts: ["Add a task called dentist.", "for the garden project.", "due on Friday."], stream: pending(), config: { ...on, resumeMs: 0 }, controller: (m) => (seen.push(m), m.doing.kind === "working" ? ["amend", 0.8] : ["act", 0.9]) });
		await h.feed(concat(loud(1), quiet(0.6)));
		h.advance(5000);
		await h.feed(concat(loud(1), quiet(0.6)));
		h.advance(5000);
		await h.feed(concat(loud(1), quiet(0.6)));
		expect(h.asked.map((a) => a.text)).toEqual(["Add a task called dentist.", "Add a task called dentist. for the garden project.", "Add a task called dentist. for the garden project. due on Friday."]);
		expect(h.asked.map((a) => a.continues)).toEqual([false, true, true]);
		expect(seen[2]!.history).toEqual(["Person: Add a task called dentist. for the garden project."]);
		h.engine.close();
	});

	test("more detail while the agent acts is queued as one request", async () => {
		let release!: () => void;
		const gate = new Promise<void>((r) => (release = r));
		const stream = async function* (text: string): AsyncIterable<AnswerEvent> {
			if (text.startsWith("Add")) {
				yield { kind: "tool", plugin: "ontrack" };
				await gate;
			}
			yield { kind: "text", text: "Done." };
		};
		const h = harness({ said: [], transcripts: ["Add a task called dentist.", "for the garden project.", "and make it due on Friday."], stream, config: on, controller: (m) => (m.doing.kind === "idle" ? ["act", 0.9] : ["amend", 0.8]) });
		await h.feed(concat(loud(1), quiet(0.6)));
		await h.feed(concat(loud(1), quiet(0.6)));
		h.advance(5000); // "Okay, right after this." has played
		await h.feed(concat(loud(1), quiet(0.6)));
		expect(h.asked).toHaveLength(1);
		release();
		await settle();
		expect(h.asked.map((a) => a.text)).toEqual(["Add a task called dentist.", "for the garden project. and make it due on Friday."]);
		h.engine.close();
	});

	test("“hang on”, in any words, makes it stop talking and listen", async () => {
		const h = harness({ said: ["What's overdue in Houses?", "Gimme a moment."], config: on, controller: (m) => (m.doing.kind === "speaking" ? ["hold", 0.8] : ["act", 0.9]) });
		await h.feed(concat(loud(1), quiet(0.5)));
		h.engine.played("t1.1", "played");
		h.advance(2000);
		await h.feed(concat(loud(0.7), quiet(0.5)));
		expect(types(h.out)).toContain("flush");
		expect(LISTENING).toContain(h.spoken.at(-1)!);
		expect(h.asked).toHaveLength(1);
		h.engine.close();
	});

	test("talk that isn't for it gets no answer", async () => {
		const h = harness({ said: ["Honey, can you grab the door?"], config: on, controller: () => ["ignore", 0.8] });
		await h.feed(concat(loud(1.5), quiet(0.6)));
		expect(h.asked).toEqual([]);
		expect(h.out.find((m) => m.type === "ignored")).toMatchObject({ reason: "noise" });
		h.engine.close();
	});

	test("the rules and the turn classifier have no say: its choice stands, however sure it is", async () => {
		let classified = 0;
		const h = harness({ said: ["Mm-hmm."], config: on, intent: () => (classified++, ["backchannel", 0.99]), controller: () => ["act", 0.2] });
		await h.feed(concat(loud(0.6), quiet(0.6)));
		expect(h.asked).toEqual([{ text: "Mm-hmm.", continues: false }]);
		expect(classified).toBe(0);
		expect(turns(h.out)[0]).toMatchObject({ heard: "request", controller: { label: "act", p: 0.2 } });
		expect(turns(h.out)[0]).not.toHaveProperty("intent");
		h.engine.close();
	});

	test("“stop” and “that's all” are what it says they are, not what the word lists say", async () => {
		const stop = harness({ said: ["Stop."], config: on, controller: () => ["act", 0.9] });
		await stop.feed(concat(loud(0.6), quiet(0.6)));
		expect(stop.asked).toHaveLength(1);
		stop.engine.close();
		const bye = harness({ said: ["I think we're finished here."], config: on, controller: () => ["bye", 0.8] });
		await bye.feed(concat(loud(1), quiet(0.6)));
		expect(bye.asked).toEqual([]);
		expect(bye.spoken).toContain(BYE);
		bye.engine.close();
		const thanks = harness({ said: ["That's all, thanks."], config: on, controller: () => ["thanks", 0.8] });
		await thanks.feed(concat(loud(1), quiet(0.6)));
		expect(WELCOME).toContain(thanks.spoken.at(-1)!);
		thanks.engine.close();
	});

	test("when it doesn't answer, the words go to the agent after a moment, whatever they are", async () => {
		const h = harness({ said: ["Mm-hmm."], config: on, controller: () => null });
		await h.feed(concat(loud(0.6), quiet(1)));
		expect(h.asked).toEqual([]); // not ended by how it sounds
		await h.feed(quiet(0.8));
		expect(h.asked).toEqual([{ text: "Mm-hmm.", continues: false }]);
		expect(turns(h.out)[0]).not.toHaveProperty("controller");
		expect(turns(h.out)[0]).toMatchObject({ heard: "request", endReason: "wait" });
		h.engine.close();
	});

	test("when it isn't sure the words are thanks, goodbye, stop or not for it, the agent gets them", async () => {
		for (const label of ["thanks", "bye", "stop", "ignore"] as const) {
			const h = harness({ said: ["Okay so what I wanted to say is this."], config: on, controller: () => [label, 0.6] });
			await h.feed(concat(loud(1.5), quiet(0.6)));
			expect(h.asked).toEqual([{ text: "Okay so what I wanted to say is this.", continues: false }]);
			expect(turns(h.out)[0]!.why).toContain("not sure enough");
			h.engine.close();
		}
	});

	test("it's off unless switched on", async () => {
		let calls = 0;
		const h = harness({ said: ["Add a task."], controller: () => (calls++, ["wait", 0.9]) });
		await h.feed(concat(loud(1), quiet(0.5)));
		expect(h.asked).toHaveLength(1);
		expect(calls).toBe(0);
		h.engine.close();
	});
});

describe("what the voice log is told", () => {
	const traces = (out: EngineOut[], e: string) => out.flatMap((m) => (m.type === "trace" && m.e === e ? [m.data] : []));
	const turns = (out: EngineOut[]) => out.flatMap((m) => (m.type === "turn" ? [m.summary] : []));

	test("the words of every turn, answered or not, and why it was heard as it was", async () => {
		const h = harness({ said: ["Mm-hmm."] });
		await h.feed(concat(loud(0.6), quiet(2)));
		expect(turns(h.out)[0]).toMatchObject({ text: "Mm-hmm.", heard: "filler" });
		expect(turns(h.out)[0]!.why).toBeTruthy();
		expect(turns(h.out)[0]!.pauses![0]).toMatchObject({ words: "Mm-hmm." });
		h.engine.close();
	});

	test("each pause, and what the controller was shown and chose at it", async () => {
		const h = harness({ said: ["Add a task."], config: { controller: true, longWaitMs: 1000 }, controller: () => ["wait", 0.9] });
		await h.feed(concat(loud(1), quiet(2)));
		expect(traces(h.out, "pause")[0]).toMatchObject({ words: "Add a task.", judging: true });
		expect(traces(h.out, "judge")[0]).toMatchObject({ said: "Add a task.", history: [], doing: { kind: "idle" }, label: "wait", p: 0.9, wait: true });
		expect(traces(h.out, "judge")[0]!.probabilities).toMatchObject({ wait: 0.9 });
		expect(turns(h.out)[0]!.pauses![0]).toMatchObject({ why: "controller: wait 0.90", waitMs: 1000 });
		expect(traces(h.out, "asked")[0]).toMatchObject({ turn: 1, text: "Add a task." });
		h.engine.close();
	});

	test("a controller that fails is logged with its error", async () => {
		const h = harness({ said: ["Hello there."], config: { controller: true }, controller: () => null });
		await h.feed(concat(loud(1), quiet(2)));
		expect(traces(h.out, "judge")[0]).toMatchObject({ said: "Hello there.", error: "no decision model" });
		h.engine.close();
	});

	test("every check before stopping the voice, with its scores and outcome; what it said; why it stopped", async () => {
		const vp = new Float32Array(192).fill(1);
		let score = 1;
		const h = harness({ said: ["What's overdue in Houses?", "No wait, I meant the roofer invoice, hello?"], config: { onlyMe: true }, voiceprint: vp, score: () => score });
		await h.feed(concat(loud(1), quiet(0.5)));
		expect(traces(h.out, "say").find((s) => !s.local)).toMatchObject({ clip: "t1.1", text: "Three tasks are overdue." });
		h.engine.played("t1.1", "played");
		h.advance(3000);
		score = -1; // the voice check says it isn't the person
		await h.feed(loud(1.4));
		const refused = traces(h.out, "barge");
		expect(refused.length).toBeGreaterThan(0);
		expect(refused[0]).toMatchObject({ check: 1, outcome: "doesn't sound like the person" });
		expect(refused[0]!.speaker).toMatchObject({ needs: 0.4 });
		score = 1;
		await h.feed(loud(0.6));
		expect(traces(h.out, "barge").at(-1)).toMatchObject({ outcome: "stops the voice" });
		expect(traces(h.out, "interrupt").at(-1)).toMatchObject({ reason: "barge-in", turn: 1 });
		expect(traces(h.out, "speech")[0]).toMatchObject({ step: "start" });
		h.engine.close();
	});
});
