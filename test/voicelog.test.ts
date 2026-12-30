import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { PlaybackClock, VoiceAudio, VoiceLog } from "../src/voicelog";

const dirs: string[] = [];
afterEach(() => {
	for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});
function file() {
	const d = mkdtempSync(join(tmpdir(), "voicelog-"));
	dirs.push(d);
	return join(d, "voice", "log.jsonl");
}
const lines = (f: string) => readFileSync(f, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
const DAY = 86_400_000;

describe("the voice log", () => {
	test("adds a stamped line per event, in a file only the person can read", () => {
		const f = file();
		const log = new VoiceLog(f, { now: () => Date.UTC(2026, 11, 7, 18) });
		log.write({ e: "start", session: "s1" });
		log.write({ e: "turn", session: "s1", heard: "echo", echoBy: "words" });
		expect(lines(f)).toEqual([
			{ at: "2026-12-07T18:00:00.000Z", e: "start", session: "s1" },
			{ at: "2026-12-07T18:00:00.000Z", e: "turn", session: "s1", heard: "echo", echoBy: "words" },
		]);
		expect(statSync(f).mode & 0o777).toBe(0o600);
	});

	test("the next run drops what's older than two weeks, and lines it can't read", () => {
		const f = file();
		let now = Date.UTC(2026, 10, 20);
		new VoiceLog(f, { now: () => now }).write({ e: "old" });
		now += 10 * DAY;
		new VoiceLog(f, { now: () => now }).write({ e: "recent" });
		writeFileSync(f, readFileSync(f, "utf8") + "not json\n");
		now += 5 * DAY;
		new VoiceLog(f, { now: () => now }).write({ e: "new" });
		expect(lines(f).map((l) => l.e)).toEqual(["recent", "new"]);
	});

	test("a file grown too large loses its older half", () => {
		const f = file();
		const log = new VoiceLog(f, { now: () => 1 });
		for (let i = 0; i < 10; i++) log.write({ e: "turn", n: i });
		new VoiceLog(f, { bytes: 100, now: () => 2 }).write({ e: "turn", n: 10 });
		expect(lines(f).map((l) => l.n)).toEqual([5, 6, 7, 8, 9, 10]);
	});

	test("a log that can't be written is skipped", () => {
		const f = file();
		// Its folder's place is taken by a file.
		const log = new VoiceLog(join(f, "log.jsonl"));
		writeFileSync(join(f, ".."), "");
		expect(() => log.write({ e: "start" })).not.toThrow();
	});
});

describe("the playback clock", () => {
	// Clips are made faster than they play: the device queues them, so each starts once the one
	// before has played. Counting from when it was sent made lateness climb through an answer.
	test("a queued clip is late by the delay only, not by the clips before it", () => {
		let now = 0;
		const c = new PlaybackClock(() => now);
		c.sent("t1.1", 24000 * 2, 24000); // 2 s
		now = 100;
		c.sent("t1.2", 24000 * 3, 24000); // 3 s, queued behind the first
		now = 2150;
		expect(c.done("t1.1", "played")).toEqual({ seconds: 2, lateMs: 150 });
		now = 5150;
		expect(c.done("t1.2", "played")).toEqual({ seconds: 3, lateMs: 150 });
	});

	test("after a pause a clip starts when it's sent; a clip sent in chunks counts all of them", () => {
		let now = 0;
		const c = new PlaybackClock(() => now);
		c.sent("t1.1", 24000, 24000);
		now = 1100;
		c.done("t1.1", "played");
		now = 10_000;
		c.sent("t2.1", 12000, 24000, "ack");
		c.sent("t2.1", 12000, 24000, "ack");
		now = 11_090;
		expect(c.done("t2.1", "played")).toEqual({ seconds: 1, local: "ack", lateMs: 90 });
	});

	test("a clip whose audio comes slower than it plays says how long it broke up, apart from its lateness", () => {
		let now = 0;
		const c = new PlaybackClock(() => now);
		c.sent("t1.1", 2400, 24000, "ack"); // 100 ms
		now = 300; // 200 ms of nothing
		c.sent("t1.1", 2400, 24000, "ack");
		now = 350; // in time
		c.sent("t1.1", 2400, 24000, "ack");
		now = 540;
		expect(c.done("t1.1", "played")).toEqual({ seconds: 0.3, local: "ack", lateMs: 40, brokeMs: 200 });
	});

	test("a stopped clip has no lateness, and what was queued after it is gone", () => {
		let now = 0;
		const c = new PlaybackClock(() => now);
		c.sent("t1.1", 24000 * 5, 24000);
		c.sent("t1.2", 24000 * 5, 24000);
		now = 1000;
		expect(c.done("t1.1", "stopped")).toEqual({ seconds: 5 });
		c.flush();
		c.sent("t2.1", 24000, 24000);
		now = 2100;
		expect(c.done("t2.1", "played")).toEqual({ seconds: 1, lateMs: 100 });
		expect(c.done("nope", "played")).toBeNull();
	});
});

describe("the conversation recordings", () => {
	const folder = () => join(dirname(file()), "audio");

	test("one WAV per conversation, with its length in the header once it ends", () => {
		const d = folder();
		const a = new VoiceAudio(d, { now: () => Date.UTC(2026, 0, 2, 3, 4, 5) });
		expect(a.ms).toBeNull();
		a.write(new Int16Array(160)); // nothing is open: dropped
		a.open("v1");
		expect(a.file).toBe("2026-01-02T03-04-05-000Z-v1.wav");
		a.write(new Int16Array(16000).fill(7));
		a.write(new Int16Array(8000).fill(-7));
		expect(a.ms).toBe(1500);
		const f = join(d, a.file!);
		a.close();
		expect(a.ms).toBeNull();
		const b = readFileSync(f);
		expect(b.length).toBe(44 + 24000 * 2);
		expect(b.toString("ascii", 0, 4)).toBe("RIFF");
		expect(b.readUInt32LE(24)).toBe(16000);
		expect(b.readUInt32LE(40)).toBe(48000);
		expect(b.readInt16LE(44)).toBe(7);
		expect(b.readInt16LE(44 + 16000 * 2)).toBe(-7);
		expect(statSync(f).mode & 0o777).toBe(0o600);
	});

	test("old recordings go, and the oldest when there is too much", () => {
		const d = folder();
		let now = 100 * DAY;
		const a = new VoiceAudio(d, { now: () => now, days: 14, bytes: 100_000 });
		for (const [name, age] of [["old", 20], ["mid", 3], ["new", 1]] as const) {
			a.open(name);
			a.write(new Int16Array(30_000));
			const f = join(d, a.file!);
			a.close();
			utimesSync(f, (now - age * DAY) / 1000, (now - age * DAY) / 1000);
		}
		a.open("next");
		const left = readdirSync(d).map((f) => f.replace(/^.*Z-/, ""));
		expect(left.sort()).toEqual(["new.wav", "next.wav"]); // "old" by age, "mid" by size
		a.close();
	});
});
