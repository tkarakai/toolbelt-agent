import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PlaybackClock, VoiceLog } from "../src/voicelog";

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
