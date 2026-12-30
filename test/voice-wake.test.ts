// The call word: matching by sound, recording it, listening for it and keeping it. Most run on
// made-up sounds (each "sound" a direction of its own); the last run the real models on a phrase
// in Hungarian, spoken by a Mac voice, so it can't be going by English spelling.
import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readWav } from "../src/voice/audio";
import { extraOutput, SpeakerEncoder, type Frames } from "../src/voice/speaker";
import { SileroVad } from "../src/voice/turn";
import { deleteWake, fit, fitAll, forgetWakeVoice, loadWake, phraseIn, samePhrase, saveWake, WakeDetector, WakeRecorder, WakeWord, WAKE_RECORDINGS, type RecordEvent, type Sensitivity, type WakeEncoder, type WakeEvent } from "../src/voice/wake";
import { haveModel } from "./voice-models";

const dir = mkdtempSync(join(tmpdir(), "wake-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const DIM = 512;
/** Unit vectors, one per letter, each held for `hold` frames: "abc" is three sounds in a row. */
function sounds(word: string, hold = 10): Frames {
	const data = new Float32Array(word.length * hold * DIM);
	[...word].forEach((c, i) => {
		for (let t = 0; t < hold; t++) data[(i * hold + t) * DIM + (c.charCodeAt(0) - 32)] = 1;
	});
	return { data, count: word.length * hold, dim: DIM };
}

describe("matching", () => {
	test("a phrase is found inside longer speech, where it is, said faster or slower", () => {
		const at = fit(sounds("abc"), sounds("xyzabcxy"))!;
		expect(at.worst).toBeCloseTo(0);
		expect(at.from).toBeGreaterThanOrEqual(30);
		expect(at.to).toBeLessThan(60);
		expect(fit(sounds("abc"), sounds("xabcx", 7))!.worst).toBeCloseTo(0);
		expect(fit(sounds("abc"), sounds("xabcx", 14))!.worst).toBeCloseTo(0);
	});

	test("one wrong syllable counts in full, however long the rest matches", () => {
		const at = fit(sounds("abcdef"), sounds("abcxef"))!;
		expect(at.worst).toBeGreaterThan(0.9);
		expect(at.mean).toBeLessThan(0.3);
	});

	test("the recordings vote: one odd recording doesn't decide, and one lucky match doesn't either", () => {
		const said = sounds("abc");
		expect(fitAll([sounds("abc"), sounds("abc"), sounds("xyz"), sounds("abc")], said)!.worst).toBeCloseTo(0);
		expect(fitAll([sounds("abc"), sounds("xyz"), sounds("xyz"), sounds("xyz")], said)!.worst).toBeGreaterThan(0.9);
		expect(fitAll([], said)).toBeNull();
		expect(fit(said, { data: new Float32Array(0), count: 0, dim: DIM })).toBeNull();
	});

	test("two recordings are the same phrase by sound and length", () => {
		expect(samePhrase(sounds("abc"), sounds("abc", 12)).same).toBe(true);
		expect(samePhrase(sounds("abc"), sounds("abx")).same).toBe(false);
		expect(samePhrase(sounds("abc"), sounds("abcxyz")).same).toBe(false);
	});

	test("the quiet around a recording is left out", () => {
		const audio = new Float32Array(16000).map((_, i) => (i >= 4000 && i < 12000 ? 0.2 : 0.002) * (i % 2 ? 1 : -1));
		expect(phraseIn(audio)).toEqual({ from: 4000, to: 12000 });
		expect(phraseIn(new Float32Array(1600))).toEqual({ from: 0, to: 1600 });
	});
});

// ── made-up audio: each 32 ms frame's level names the sound in it, and 0 is quiet ──
const RATE = 16000;
/** Letters as audio, `ms` each; "." is quiet. */
function say(word: string, ms = 200): Float32Array {
	const per = Math.round((ms / 1000) * RATE);
	const out = new Float32Array(word.length * per);
	[...word].forEach((c, i) => c !== "." && out.fill((c.charCodeAt(0) - 32) / 1000, i * per, (i + 1) * per));
	return out;
}
const vad = () => ({ frame: async (f: Float32Array) => (f.some((x) => x !== 0) ? 0.9 : 0.1), reset() {} });
/** Reads the letters back out of made-up audio. `who` is the voice speaking. */
function encoder(who = { voice: 1 }): WakeEncoder & { checks: number } {
	return {
		id: "speaker-campplus",
		checks: 0,
		async sounds(audio) {
			this.checks++;
			const count = Math.floor(audio.length / 320);
			const data = new Float32Array(count * DIM);
			for (let t = 0; t < count; t++) data[t * DIM + Math.round(audio[t * 320]! * 1000)] = 1000;
			return { data, count, dim: DIM };
		},
		embed: async () => ({ vector: Float32Array.from([who.voice, Math.sqrt(1 - who.voice ** 2)]), ms: 1 }),
	};
}
async function feed<T>(to: { push(a: Float32Array): Promise<T[]> }, audio: Float32Array): Promise<T[]> {
	const out: T[] = [];
	for (let i = 0; i < audio.length; i += 960) out.push(...(await to.push(audio.slice(i, i + 960))));
	return out;
}
async function recorded(words = Array(WAKE_RECORDINGS).fill("abc") as string[]) {
	const r = new WakeRecorder(vad(), encoder());
	const events: RecordEvent[] = [];
	for (const w of words) events.push(...(await feed(r, say(`..${w}....`))));
	return { r, events };
}

describe("recording", () => {
	test("the phrase said four times, with pauses, is four recordings", async () => {
		const { r, events } = await recorded();
		expect(events.map((e) => (e.kind === "kept" ? e.count : e.why))).toEqual([1, 2, 3, 4]);
		expect(r.done).toBe(true);
		expect(events[0]!.ms).toBeGreaterThan(550);
		expect(events[0]!.ms).toBeLessThan(700);
	});

	test("too short, too long and something else are refused; the same phrase again carries on", async () => {
		const { r, events } = await recorded(["abc", "a", "abcdefghijk", "xyz", "abc", "abc"]);
		expect(events.map((e) => (e.kind === "kept" ? e.count : e.why))).toEqual([1, "short", "long", "different", 2, 3]);
		expect(r.done).toBe(false);
	});

	test("when the first recording was the odd one, it goes", async () => {
		const { r, events } = await recorded(["xyz", "abc", "abc", "abc", "abc"]);
		expect(events.map((e) => (e.kind === "kept" ? e.count : e.why))).toEqual([1, "different", 2, 3, 4]);
		expect(events[2]).toMatchObject({ kind: "kept", restarted: true });
		expect(r.done).toBe(true);
	});
});

describe("listening", () => {
	async function listener(o: { voice?: number; onlyMe?: boolean; sensitivity?: Sensitivity } = {}) {
		const { r } = await recorded();
		const enc = encoder({ voice: o.voice ?? 1 });
		return { enc, d: new WakeDetector(vad(), enc, new WakeWord(r.kept), { sensitivity: () => o.sensitivity ?? "normal", onlyMe: () => o.onlyMe ?? false }) };
	}
	const kinds = (e: WakeEvent[]) => e.map((x) => x.kind);

	test("the phrase is heard once: alone, after other speech, and straight into a request", async () => {
		for (const said of ["....abc....", "....xyzwabc....", "....abcxyzw...."]) {
			const { d } = await listener();
			const events = await feed(d, say(said));
			expect(events.filter((e) => e.kind === "call").length).toBe(1);
			expect(events[0]!.score).toBeLessThanOrEqual(events[0]!.cutoff);
			expect(events[0]!.checks).toBeGreaterThan(0);
		}
	});

	test("twice said is heard twice", async () => {
		const { d } = await listener();
		expect((await feed(d, say("....abc......abc....."))).filter((e) => e.kind === "call").length).toBe(2);
	});

	test("other speech, and a phrase off by one sound, isn't it: the closest it came is told", async () => {
		const { d } = await listener();
		const events = await feed(d, say("....xyzwvu....abx....."));
		expect(kinds(events)).toEqual(["other", "other"]);
		for (const e of events) expect(e.score).toBeGreaterThan(e.cutoff);
	});

	test("nothing is worked out while it's quiet", async () => {
		const { d, enc } = await listener();
		expect(await feed(d, new Float32Array(RATE * 10))).toEqual([]);
		expect(enc.checks).toBe(0);
	});

	test("another voice wakes it, unless only the person's may", async () => {
		const open = await listener({ voice: 0.1 });
		expect((await feed(open.d, say("....abc....")))[0]).toMatchObject({ kind: "call", voice: { needs: 0.4 } });
		const mine = await listener({ voice: 0.1, onlyMe: true });
		const events = await feed(mine.d, say("....abc...."));
		expect(kinds(events)).toEqual(["not-me"]);
		expect(events[0]!.voice!.score).toBeCloseTo(0.1);
		const me = await listener({ voice: 0.9, onlyMe: true });
		expect(kinds(await feed(me.d, say("....abc....")))).toContain("call");
	});

	test("sensitivity moves the cutoff; recordings that differ a lot allow a little more, up to a limit", async () => {
		const { r } = await recorded();
		const w = new WakeWord(r.kept);
		expect(w.cutoff("strict")).toBeLessThan(w.cutoff("normal"));
		expect(w.cutoff("relaxed")).toBeGreaterThan(w.cutoff("normal"));
		expect(w.cutoff()).toBeCloseTo(0.4, 1);
		const loose = new WakeWord(["abc", "rst", "xyz", "uvw"].map((x) => ({ sounds: { ...sounds(x), data: sounds(x).data.map((n) => n * 1000) }, vector: new Float32Array(0) })));
		expect(loose.cutoff()).toBeCloseTo(0.57);
		expect(loose.voiceprint).toBeNull();
	});
});

test("the voice a call needs follows how alike the recordings are, within limits", () => {
	const sounds = { data: new Float32Array(20 * DIM).fill(1), count: 20, dim: DIM };
	// Vectors whose every pair is `alike` alike.
	const word = (alike: number) => new WakeWord([0, 1, 2, 3].map((i) => ({ sounds, vector: Float32Array.from([Math.sqrt(alike), ...[0, 1, 2, 3].map((j) => (i === j ? Math.sqrt(1 - alike) : 0))]) })) as never);
	expect(word(0.8).voiceNeeds).toBeCloseTo(0.4);
	expect(word(0.45).voiceNeeds).toBeCloseTo(0.36);
	expect(word(0.2).voiceNeeds).toBeCloseTo(0.3);
});

describe("on disk", () => {
	test("numbers only, for this person's eyes; forgetting the voice keeps the phrase", async () => {
		const { r } = await recorded();
		saveWake(dir, "speaker-campplus", r.kept);
		const file = join(dir, "wake.json");
		expect(statSync(file).mode & 0o777).toBe(0o600);
		const w = loadWake(dir, "speaker-campplus")!;
		expect(w.ms).toBeCloseTo(new WakeWord(r.kept).ms);
		expect(w.voice(Float32Array.from([1, 0]))).toBeCloseTo(1);
		forgetWakeVoice(dir);
		const v = loadWake(dir, "speaker-campplus")!;
		expect(v.voiceprint).toBeNull();
		expect(v.voice(Float32Array.from([1, 0]))).toBeNull();
		expect(v.ms).toBeCloseTo(w.ms);
		deleteWake(dir);
		expect(loadWake(dir, "speaker-campplus")).toBeNull();
	});

	test("a damaged file, or one from another model, is no call word", async () => {
		const { r } = await recorded();
		saveWake(dir, "speaker-campplus", r.kept);
		const file = join(dir, "wake.json");
		const good = JSON.parse(readFileSync(file, "utf8"));
		for (const bad of ["{", "null", JSON.stringify({ ...good, version: 2 }), JSON.stringify({ ...good, model: "other" }), JSON.stringify({ ...good, recordings: [{ ...good.recordings[0], count: 99 }] }), JSON.stringify({ ...good, recordings: [] })]) {
			writeFileSync(file, bad);
			expect(loadWake(dir, "speaker-campplus")).toBeNull();
		}
	});
});

test("an output is added to a model by the bytes after it", () => {
	expect([...extraOutput("ab")]).toEqual([0x3a, 6, 0x62, 4, 0x0a, 2, 97, 98]);
	expect(() => extraOutput("x".repeat(200))).toThrow();
});

test.if(haveModel("speaker-campplus") && haveModel("silero-vad"))("with the real models: a phrase in Hungarian is recorded, kept and heard, and other speech isn't it", async () => {
	const wav = async (f: string) => (await readWav(join(import.meta.dir, "voice-fixtures", f), RATE)).samples;
	const enc = await SpeakerEncoder.load("speaker-campplus", 1);
	const r = new WakeRecorder(await SileroVad.load(), enc);
	expect((await feed(r, await wav("wake-record-Tunde.wav"))).map((e) => e.kind)).toEqual(["kept", "kept", "kept", "kept"]);
	saveWake(dir, enc.id, r.kept);
	const d = new WakeDetector(await SileroVad.load(), enc, loadWake(dir, enc.id)!, { sensitivity: () => "normal", onlyMe: () => true });
	// "Szia, hogy vagy…", then a sentence with the phrase after it, then "Szia Zoli".
	const events = await feed(d, await wav("wake-listen-Tunde.wav"));
	expect(events.map((e) => e.kind).filter((k) => k !== "other")).toEqual(["call"]);
	expect(events.find((e) => e.kind === "call")!.voice!.score).toBeGreaterThan(0.4);
	expect(events[0]!.kind).toBe("other");
	expect(events.at(-1)!.kind).toBe("other");
}, 20_000);
