import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { VoiceLog } from "../src/voicelog";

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
