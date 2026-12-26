// The call word's page: its microphone records the phrase, then tries it, and nothing said goes
// anywhere else. The detector itself is tested in voice-wake.test.ts; here it runs on made-up audio.
import { afterEach, beforeEach, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Context } from "@toolbelt/sdk";
import { CallWord, WAKE_LIKENESS, WAKE_TIMES } from "../src/callword";
import { VOICE_DEFAULTS, type VoiceSettings } from "../src/settings";
import type { VoiceLogEvent } from "../src/voicelog";
import * as wake from "../src/voice/wake";

const DIM = 512;
let dir: string;
let settings: VoiceSettings;
let voiceprint: Float32Array | null;
let who: number[];
let log: VoiceLogEvent[];
let ended: string[];
let toasts: string[];
let ctx: Context;
let word: CallWord;

/** Letters as audio: each 200 ms at a level of its own; "." is quiet. */
function say(text: string): Int16Array {
	const out = new Int16Array(text.length * 3200);
	[...text].forEach((c, i) => c !== "." && out.fill((c.charCodeAt(0) - 32) * 32, i * 3200, (i + 1) * 3200));
	return out;
}
const encoder: wake.WakeEncoder = {
	id: "speaker-campplus",
	async sounds(audio) {
		const count = Math.floor(audio.length / 320);
		const data = new Float32Array(count * DIM);
		for (let t = 0; t < count; t++) data[t * DIM + Math.round((audio[t * 320]! * 32768) / 32)] = 1000;
		return { data, count, dim: DIM };
	},
	embed: async () => ({ vector: Float32Array.from(who), ms: 1 }),
};
async function hear(text: string) {
	const pcm = say(text);
	for (let i = 0; i < pcm.length; i += 960) await word.audio(pcm.slice(i, i + 960));
}
const record = async (said = "abc") => {
	for (let i = 0; i < WAKE_TIMES; i++) await hear(`..${said}....`);
};

beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "callword-"));
	settings = { ...VOICE_DEFAULTS };
	voiceprint = null;
	who = [1, 0];
	log = [];
	ended = [];
	toasts = [];
	ctx = { toast: (t: string) => toasts.push(t), voice: { end: (s: string) => ended.push(s) } } as unknown as Context;
	word = new CallWord({
		dir,
		settings: () => settings,
		hasVoiceprint: () => !!voiceprint,
		voiceprint: async () => voiceprint,
		load: async () => ({ wake, encoder, vad: async () => ({ frame: async (f: Float32Array) => (f.some((x) => x) ? 0.9 : 0.1), reset() {} }) }),
		changed: () => {},
		record: (e) => log.push(e),
		now: () => 1000,
	});
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

test("the page says the detector's own numbers", () => {
	expect(WAKE_TIMES).toBe(wake.WAKE_RECORDINGS);
	expect(WAKE_LIKENESS).toBe(wake.WAKE_VOICE);
});

test("recorded, saved, and tried on the same microphone", async () => {
	expect(word.composer()).toEqual({ only: true, label: "Record" });
	await word.start("s1", ctx);
	expect(word.view()).toMatchObject({ saved: false, doing: "recording", count: 0 });
	expect(word.composer()).toMatchObject({ state: "listening", hint: "Say it: 1 of 4" });
	await hear("..abc....");
	expect(word.view().count).toBe(1);
	await hear("..a....");
	expect(word.view()).toMatchObject({ count: 1, note: { tone: "warning", text: expect.stringContaining("too short") } });
	for (let i = 0; i < 3; i++) await hear("..abc....");
	expect(word.view()).toMatchObject({ saved: true, doing: "trying", note: { tone: "success" }, heard: [] });
	await hear("....xyzwv....");
	await hear("....xyabc....");
	const v = word.view();
	expect(v.calls).toBe(1);
	expect(v.heard.map((h) => h.kind)).toContain("other");
	expect(v.heard.some((h) => h.kind === "call" && h.at === 1000)).toBe(true);
	// Every verdict is in the log with what decided it, and no audio is on disk.
	expect(log.filter((e) => e.e === "wake-record").map((e) => e.kind)).toEqual(["kept", "refused", "kept", "kept", "kept"]);
	expect(log.find((e) => e.e === "wake-heard" && e.kind === "call")).toMatchObject({ session: "s1", score: expect.any(Number), cutoff: expect.any(Number), voice: { score: 1, needs: 0.4 }, checks: expect.any(Number) });
	expect(Object.keys(JSON.parse(readFileSync(join(dir, "wake.json"), "utf8")).recordings[0])).toEqual(["count", "dim", "sounds", "vector"]);
	word.stopped("s1", "person");
	expect(word.view().doing).toBeNull();
	expect(log.at(-1)).toMatchObject({ e: "wake-end", reason: "person", calls: 1 });
	expect(word.composer()).toEqual({ only: true, label: "Try it" });
});

test("recording again keeps the saved call word until the new one is complete", async () => {
	await word.start("s1", ctx);
	await record();
	const before = readFileSync(join(dir, "wake.json"), "utf8");
	await word.replace();
	expect(word.view()).toMatchObject({ saved: true, doing: "recording", again: true, count: 0 });
	await hear("..xyz....");
	word.stopped("s1", "person");
	expect(readFileSync(join(dir, "wake.json"), "utf8")).toBe(before);
	// Coming back to the page tries the old one; pressing Record again starts over.
	word.keep();
	await word.start("s2", ctx);
	expect(word.view().doing).toBe("trying");
	await word.replace();
	await record("xyz");
	expect(readFileSync(join(dir, "wake.json"), "utf8")).not.toBe(before);
	expect(word.view()).toMatchObject({ doing: "trying", again: false });
});

test("only answer me: another voice is told apart, and the switch counts at once", async () => {
	voiceprint = Float32Array.from([1, 0]);
	await word.start("s1", ctx);
	await record();
	who = [0, 1];
	await hear("....abc....");
	expect(word.view().heard[0]!.kind).toBe("call");
	settings.onlyMe = true;
	await hear("....abc....");
	expect(word.view().heard[0]).toMatchObject({ kind: "not-me", voice: { score: 0 } });
});

test("a call word in someone else's voice is pointed out, also when the sentences are read again", async () => {
	voiceprint = Float32Array.from([0, 1]);
	await word.start("s1", ctx);
	await record();
	expect(word.view().note).toMatchObject({ tone: "warning", text: expect.stringContaining("someone else") });
	expect(await word.voiceChanged(Float32Array.from([1, 0]))).toBeNull();
	expect(await word.voiceChanged(Float32Array.from([0, 1]))).toContain("someone else");
	// Forgetting "Only answer me" forgets the phrase's voice too, not the phrase.
	await word.forgetVoice();
	expect(word.saved).toBe(true);
	expect(await word.voiceChanged(Float32Array.from([1, 0]))).toContain("again too");
});

test("forgetting deletes it and closes the microphone; two minutes without speech close it too", async () => {
	await word.start("s1", ctx);
	await record();
	await word.forget();
	expect(existsSync(join(dir, "wake.json"))).toBe(false);
	expect(ended).toEqual(["s1"]);
	expect(word.view()).toMatchObject({ saved: false, doing: null, heard: [], calls: 0 });
	await word.start("s2", ctx);
	const quiet = new Int16Array(16000);
	for (let i = 0; i < 121; i++) await word.audio(quiet);
	expect(ended).toEqual(["s1", "s2"]);
	expect(log.at(-1)).toMatchObject({ e: "wake-end", reason: "quiet" });
});

test("models that don't load say so and give the microphone back", async () => {
	const broken = new CallWord({ dir, settings: () => settings, hasVoiceprint: () => false, voiceprint: async () => null, load: async () => Promise.reject(new Error("no model")), changed: () => {} });
	await broken.start("s1", ctx);
	expect(toasts).toEqual(["Couldn't listen: no model"]);
	expect(ended).toEqual(["s1"]);
	expect(broken.view().doing).toBeNull();
});
