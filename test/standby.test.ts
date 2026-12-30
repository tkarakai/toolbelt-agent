// Asleep and called: the standby microphone, the call word on made-up sounds (as in
// callword.test.ts), and what's handed to the conversation it opens.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Context } from "@toolbelt/sdk";
import { VOICE_DEFAULTS, type VoiceSettings } from "../src/settings";
import { Standby } from "../src/standby";
import { NOT_CALLED, Talk } from "../src/talk";
import type { VoiceLogEvent } from "../src/voicelog";
import { VoiceEngine } from "../src/voice/engine";
import * as wake from "../src/voice/wake";

const DIM = 512;
let dir: string;
let settings: VoiceSettings;
let log: VoiceLogEvent[];
let asked: unknown[];
let calls: string[];
let ended: string[];
let caps: Set<string>;
let ctx: Context;

/** Letters as audio: each 200 ms at a level of its own; "." is quiet. */
function say(text: string): Int16Array {
	const out = new Int16Array(text.length * 3200);
	[...text].forEach((c, i) => c !== "." && out.fill((c.charCodeAt(0) - 32) * 32, i * 3200, (i + 1) * 3200));
	return out;
}
/** The letters in audio, one per 200 ms of them. */
const letters = (pcm: Int16Array[]) => {
	const all = Int16Array.from(pcm.flatMap((p) => [...p]));
	let s = "";
	for (let i = all.length % 3200; i < all.length; i += 3200) s += all[i + 1600] ? String.fromCharCode(all[i + 1600]! / 32 + 32) : ".";
	return s;
};
const encoder: wake.WakeEncoder = {
	id: "speaker-campplus",
	async sounds(audio) {
		const count = Math.floor(audio.length / 320);
		const data = new Float32Array(count * DIM);
		for (let t = 0; t < count; t++) data[t * DIM + Math.round((audio[t * 320]! * 32768) / 32)] = 1000;
		return { data, count, dim: DIM };
	},
	embed: async () => ({ vector: Float32Array.from([1, 0]), ms: 1 }),
};
const vad = async () => ({ frame: async (f: Float32Array) => (f.some((x) => x) ? 0.9 : 0.1), reset() {} });
const loaded = { wake, encoder, vad };
async function savePhrase() {
	const recordings = [];
	for (let i = 0; i < 4; i++) recordings.push(await wake.recordPhrase(encoder, Float32Array.from(say("abc"), (x) => x / 32768)));
	wake.saveWake(dir, encoder.id, recordings);
}
const chunks = (text: string) => {
	const pcm = say(text);
	return Array.from({ length: Math.ceil(pcm.length / 960) }, (_, i) => pcm.slice(i * 960, (i + 1) * 960));
};

beforeEach(async () => {
	dir = mkdtempSync(join(tmpdir(), "standby-"));
	settings = { ...VOICE_DEFAULTS, on: true, standby: true };
	log = [];
	asked = [];
	calls = [];
	ended = [];
	caps = new Set(["ui.voice", "ui.voice-standby"]);
	ctx = {
		mode: "active",
		capabilities: caps,
		toast: () => {},
		voice: { standby: (on: unknown) => asked.push(on), call: (s: string) => calls.push(s), end: (s: string) => ended.push(s), play() {}, flush() {} },
	} as unknown as Context;
	await savePhrase();
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe("asleep", () => {
	let standby: Standby;
	const make = (load = async () => loaded as Awaited<ReturnType<ConstructorParameters<typeof Standby>[0]["load"]>>) =>
		(standby = new Standby({ dir, surface: "floating", composer: "ask", settings: () => settings, saved: () => true, hasVoiceprint: () => false, load, called: () => {}, changed: () => {}, record: (e) => log.push(e), now: () => 0 }));
	const hear = async (text: string) => {
		for (const c of chunks(text)) await standby.audio(c);
	};

	test("asks ToolBelt while it's switched on, once, and only where ToolBelt can", () => {
		make();
		standby.sync(ctx);
		standby.sync();
		expect(asked).toEqual([{ surface: "floating", composer: "ask", label: "your call word" }]);
		settings.on = false;
		standby.sync();
		expect(asked.at(-1)).toBeNull();
		settings.on = true;
		settings.standby = false;
		standby.sync();
		expect(asked).toHaveLength(2);
		caps.delete("ui.voice-standby");
		settings.standby = true;
		standby.sync();
		expect(asked).toHaveLength(2);
	});

	test("the call word opens the conversation, which gets what was said right after it", async () => {
		make().sync(ctx);
		await standby.start("s1");
		await hear("....xyzwv....");
		expect(calls).toEqual([]);
		await hear("..xyabcm");
		expect(calls).toEqual(["s1"]);
		await hear("nop");
		const got: Int16Array[] = [];
		standby.handOver((p) => got.push(p));
		await hear("qr");
		expect(letters(got)).toBe("mnopqr");
		standby.stopped("s1", "person");
		await hear("xyz");
		expect(letters(got)).toBe("mnopqr");
		// The log has the call and what decided it; of the rest, only how much there was.
		expect(log.map((e) => e.e)).toEqual(["standby-start", "wake", "standby-end"]);
		expect(log[0]).toMatchObject({ via: "window" });
		expect(log[1]).toMatchObject({ session: "s1", score: expect.any(Number), cutoff: expect.any(Number), voice: { score: 1 } });
		expect(log[2]).toMatchObject({ others: 1, closest: expect.any(Number), reason: "person" });
	});

	test("a call that opens nothing: it listens again, and the next call is cut in the right place", async () => {
		make().sync(ctx);
		await standby.start("s1");
		await hear("..abc....");
		expect(calls).toHaveLength(1);
		await hear(".".repeat(101));
		expect(log.at(-1)).toMatchObject({ e: "wake-missed" });
		await hear("..abcde");
		expect(calls).toHaveLength(2);
		const got: Int16Array[] = [];
		standby.handOver((p) => got.push(p));
		expect(letters(got)).toBe("de");
	});

	test("without a call there's nothing to hand over", async () => {
		make().sync(ctx);
		await standby.start("s1");
		await hear("..xyz..");
		const got: Int16Array[] = [];
		expect(standby.handOver((p) => got.push(p))).toBe(0);
		expect(got).toEqual([]);
	});

	test("models that don't load give the microphone back and say so; recording again tries again", async () => {
		make(async () => Promise.reject(new Error("no model"))).sync(ctx);
		await standby.start("s1");
		expect(asked.at(-1)).toBeNull();
		expect(standby.view()).toMatchObject({ problem: "no model" });
		standby.sync();
		expect(asked).toHaveLength(2);
		standby.sync(ctx, true);
		expect(asked.at(-1)).toMatchObject({ composer: "ask" });
	});
});

describe("called", () => {
	let talk: Talk;
	let took: number[];
	let heard: string[];
	let engine: VoiceEngine | null;
	const settle = (ms = 60) => new Promise((r) => setTimeout(r, ms));
	/** Talk with the real engine and stand-ins for the models: speech-to-text gives the letters back, in a sentence. */
	const make = () => {
		took = [];
		heard = [];
		engine = null;
		const chat = { waiting: false, cut() {}, retract() {} };
		talk = new Talk({
			dir,
			payload: dir,
			settings: () => settings,
			server: async () => ({ url: "http://127.0.0.1:9", key: "" }),
			session: { busy: false, chat, stop() {}, listen: () => () => {}, problem: null } as never,
			ask: async (text) => void heard.push(text),
			changed: () => {},
			saveVoice: () => {},
			takeBack: async (n) => void took.push(n),
			record: (e) => log.push(e),
		});
		const models = {
			engine: { VoiceEngine: class extends VoiceEngine { constructor(d: ConstructorParameters<typeof VoiceEngine>[0]) { super(d); engine = this; } } },
			speech: { speechModels: async () => ({ stt: ["a"], tts: ["b"] }), pickStt: () => "a", pickTts: () => "b", voices: async () => [], pickVoice: () => "", englishVoice: () => true, speakable: (t: string) => t, speak: async () => ({ ms: 1 }), transcribe: async (_: unknown, audio: Float32Array) => ({ text: "Show me the tasks in " + letters([Int16Array.from(audio, (x) => Math.round(x * 32768))]).replaceAll(".", ""), ms: 1 }) },
			speaker: { loadVoiceprint: () => null },
			phrases: { say: async () => null, prepare: async () => ({ made: 0, failed: 0 }) },
			controller: { decisionModel: async () => null },
			vad,
			smart: { predict: async () => ({ complete: true, probability: 0.95, featuresMs: 0, inferenceMs: 0 }) },
			encoder: null,
			intent: null,
		};
		Object.assign(talk as unknown as Record<string, unknown>, { load: async () => models, callWordParts: Promise.resolve(loaded) });
		talk.begin(ctx);
	};
	const start = (session: string, over: object) => talk.handlers.start({ session, surface: "floating", composer: "ask", instance: "person", rate: 16000, via: "window", ...over } as never, ctx);
	const send = async (session: string, text: string) => {
		for (const c of chunks(text)) talk.handlers.audio(session, c);
		await settle();
	};

	test("what's said right after the call word is asked, across both microphones; then it's asleep again", async () => {
		make();
		await start("s1", { standby: true });
		await send("s1", "..abcmn");
		expect(calls).toEqual(["s1"]);
		expect(talk.composer(ctx)).toEqual({ label: "Talk" });
		const starting = start("c1", { called: true });
		await send("s1", "op");
		talk.handlers.stop("s1", "person");
		await starting;
		await send("c1", "qr......");
		expect(heard).toHaveLength(1);
		expect(heard[0]).toEndWith("mnopqr");
		expect(log.find((e) => e.e === "start")).toMatchObject({ called: true, idleS: 60 });
		expect(engine!.config).toMatchObject({ idleCloseMs: 60_000, firstCloseMs: 8_000, idleBySpoken: true, goodbye: false });
		// Changed settings leave a called conversation's own quiet as it is.
		talk.updated();
		expect(engine!.config.idleCloseMs).toBe(60_000);
		talk.handlers.stop("c1", "person");
		expect(talk.composer(ctx)).toEqual({ label: "Talk" });
		talk.close();
	});

	test("“Wasn't for you” ends it, takes back what was asked and is in the log with the scores", async () => {
		make();
		await start("s1", { standby: true });
		await send("s1", "..abc.");
		await start("c1", { called: true });
		expect(talk.composer(ctx)!.note).toMatchObject({ action: { id: NOT_CALLED } });
		talk.handlers.stop("s1", "person");
		await send("c1", "..mnop......");
		expect(heard).toEqual(["Show me the tasks in mnop"]);
		expect(talk.composer(ctx)!.note).toMatchObject({ action: { id: NOT_CALLED } });
		await talk.notCalled();
		expect(ended).toEqual(["c1"]);
		expect(took).toEqual([1]);
		expect(log.find((e) => e.e === "wake-wrong")).toMatchObject({ session: "c1", asked: 1, score: expect.any(Number) });
		expect(talk.composer(ctx)).toEqual({ label: "Talk" });
	});

	test("a second question means it was called: the note goes. A tapped conversation has none, and its own quiet", async () => {
		make();
		await start("s1", { standby: true });
		await send("s1", "..abc.");
		await start("c1", { called: true });
		talk.handlers.stop("s1", "person");
		await send("c1", "..mnop......");
		await send("c1", `${".".repeat(15)}qrst......`); // later than what would join the first
		expect(heard).toHaveLength(2);
		expect(talk.composer(ctx)!.note).toBeUndefined();
		talk.handlers.stop("c1", "person");
		await start("t1", {});
		expect(talk.composer(ctx)!.note).toBeUndefined();
		expect(engine!.config).toMatchObject({ idleCloseMs: 30_000, goodbye: true });
		await talk.notCalled();
		expect(ended).toEqual([]);
		talk.close();
	});
});
