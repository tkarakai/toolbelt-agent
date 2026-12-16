import { expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MAX_THREADS, Threads, titleOf, type Thread } from "../src/threads";
import type { Message } from "@toolbelt/sdk";

const DAY = 86_400_000;
const make = (id: string, updated: number, extra: Partial<Thread> = {}): Thread => ({ id, title: titleOf(`Question ${id}`), created: updated, updated, pinned: false, agent: "claude", agentName: "Claude Code", count: 2, messages: [{ role: "user", text: `Question ${id}` }, { role: "assistant", text: "Answer" }], sessionId: `s-${id}`, ...extra });

test("titles are the first question on one line, shortened", () => {
	expect(titleOf("  What's\n overdue?  ")).toBe("What's overdue?");
	expect(titleOf("x".repeat(100))).toHaveLength(60);
	expect(titleOf("   ")).toBe("New chat");
});

test("chats are saved, listed newest first, reloaded, renamed, pinned and deleted", () => {
	const dir = mkdtempSync(join(tmpdir(), "agent-threads-"));
	const t = new Threads(dir);
	t.save(make("aaaaaa1", 1000));
	t.save(make("aaaaaa2", 2000));
	expect(t.list().map((x) => x.id)).toEqual(["aaaaaa2", "aaaaaa1"]);
	const again = new Threads(dir);
	expect(again.load("aaaaaa1")).toMatchObject({ sessionId: "s-aaaaaa1", messages: [{ text: "Question aaaaaa1" }, { text: "Answer" }] });
	again.update("aaaaaa1", { title: "Renamed", pinned: true });
	expect(new Threads(dir).get("aaaaaa1")).toMatchObject({ title: "Renamed", pinned: true });
	again.remove("aaaaaa1");
	expect(existsSync(join(dir, "threads", "aaaaaa1.json"))).toBe(false);
	expect(new Threads(dir).list().map((x) => x.id)).toEqual(["aaaaaa2"]);
	again.clear();
	expect(new Threads(dir).list()).toEqual([]);
});

test("pruning drops chats older than the person keeps them, and the oldest beyond the limit, never pinned ones", () => {
	const dir = mkdtempSync(join(tmpdir(), "agent-threads-"));
	const t = new Threads(dir);
	const now = 100 * DAY;
	t.save(make("old0001", now - 40 * DAY));
	t.save(make("pinned1", now - 400 * DAY, { pinned: true }));
	t.save(make("new0001", now - DAY));
	expect(t.prune("forever", now)).toEqual([]);
	expect(t.prune("90", now)).toEqual([]);
	expect(t.prune("30", now)).toEqual(["old0001"]);
	expect(t.list().map((x) => x.id)).toEqual(["new0001", "pinned1"]);
	for (let i = 0; i < MAX_THREADS + 2; i++) t.save(make(`many${String(i).padStart(4, "0")}`, now - i * 1000));
	t.prune("forever", now);
	expect(t.list().filter((x) => !x.pinned)).toHaveLength(MAX_THREADS);
	expect(t.get("pinned1")).toBeDefined();
	expect(t.get("new0001")).toBeUndefined();
});

test("a damaged index or bad entries load as nothing rather than failing", () => {
	const dir = mkdtempSync(join(tmpdir(), "agent-threads-"));
	const t = new Threads(dir);
	t.save(make("aaaaaa1", 1000));
	writeFileSync(join(dir, "threads", "index.json"), JSON.stringify([{ id: "../etc" , updated: 1 }, { id: "missing1", updated: 2 }, { id: "aaaaaa1", updated: 3, title: 5 }]));
	expect(new Threads(dir).list()).toMatchObject([{ id: "aaaaaa1", title: "Chat" }]);
	writeFileSync(join(dir, "threads", "index.json"), "{");
	expect(new Threads(dir).list()).toEqual([]);
	expect(() => t.save(make("../x", 1))).toThrow();
});

test("the ongoing conversation is saved with the agent's notes, found again, and never pruned as a whole", () => {
	const dir = mkdtempSync(join(tmpdir(), "agent-threads-"));
	const t = new Threads(dir);
	const now = 100 * DAY;
	t.save(make("chat0001", now - DAY));
	expect(t.ongoing()).toBeUndefined();
	t.save(make("ongoing1", now - 400 * DAY, { title: "Ongoing conversation", ongoing: true, notes: { text: "Offsite for 30 people.", at: now - 400 * DAY } }));
	const again = new Threads(dir);
	expect(again.ongoing()).toMatchObject({ id: "ongoing1", ongoing: true });
	expect(again.load("ongoing1")).toMatchObject({ notes: { text: "Offsite for 30 people.", at: now - 400 * DAY } });
	expect(again.load("chat0001")?.notes).toBeNull();
	// Notes the person edited say so after a restart.
	again.save({ ...again.load("ongoing1")!, notes: { text: "Mine.", at: 0, edited: now } });
	expect(new Threads(dir).load("ongoing1")?.notes).toEqual({ text: "Mine.", at: 0, edited: now });
	expect(again.prune("30", now)).toEqual([]);
	expect(again.get("ongoing1")).toBeDefined();
	// A chat that becomes the ongoing conversation.
	again.update("chat0001", { ongoing: true });
	expect(new Threads(dir).get("chat0001")?.ongoing).toBe(true);
	// Damaged notes load as none.
	writeFileSync(join(dir, "threads", "ongoing1.json"), JSON.stringify({ messages: [], sessionId: null, notes: { text: 5 } }));
	expect(new Threads(dir).load("ongoing1")?.notes).toBeNull();
});

test("the ongoing conversation's older parts are archived, read back newest first, and deleted by age or with it", () => {
	const dir = mkdtempSync(join(tmpdir(), "agent-threads-"));
	const t = new Threads(dir);
	t.save(make("ongoing1", 5 * DAY, { ongoing: true }));
	const part = (n: number): Message[] => [{ role: "system", text: `Day ${n}`, at: n * DAY }, { role: "user", text: `Question ${n}`, at: n * DAY + 1 }, { role: "assistant", text: `Answer ${n}`, at: n * DAY + 2 }];
	const a = t.archive("ongoing1");
	expect(a.count).toBe(0);
	expect(a.read(0, 3)).toEqual([]);
	a.append([part(1), part(2)]);
	a.append([part(3)]);
	expect(a.count).toBe(3);
	// Another start reads the same file.
	const again = new Threads(dir).archive("ongoing1");
	expect(again.count).toBe(3);
	expect(again.read(0, 2).map((p) => p[1]!.text)).toEqual(["Question 2", "Question 3"]);
	expect(again.read(2, 5).map((p) => p[1]!.text)).toEqual(["Question 1"]);
	expect(again.read(3, 5)).toEqual([]);
	// A line that doesn't read is an empty part, so the others keep their places.
	writeFileSync(join(dir, "threads", "ongoing1.parts.jsonl"), `${readFileSync(join(dir, "threads", "ongoing1.parts.jsonl"), "utf8")}{"end":${4 * DAY},"messages":[oops\n`);
	const broken = new Threads(dir).archive("ongoing1");
	expect(broken.count).toBe(4);
	expect(broken.read(0, 2)).toEqual([part(3), []]);
	// Parts that ended before the Keep chats period are deleted.
	expect(broken.prune(2 * DAY + 10)).toBe(2);
	expect(broken.count).toBe(2);
	expect(new Threads(dir).archive("ongoing1").read(0, 5)).toEqual([part(3), []]);
	expect(broken.prune(0)).toBe(0);
	// Deleting the conversation deletes its archive.
	t.remove("ongoing1");
	expect(existsSync(join(dir, "threads", "ongoing1.parts.jsonl"))).toBe(false);
	expect(() => t.archive("../x")).toThrow("Bad chat id");
});
