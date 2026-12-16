import { expect, test } from "bun:test";
import type { Message } from "@toolbelt/sdk";
import { Chat } from "../src/chat";
import { BREAK_AFTER_MS, breakDue, carryOver, DETAIL_TURNS, lastAt, MAX_TURNS, NOTES_AFTER_MS, notesStale, Ongoing, separator, trimConversation, WINDOW_WITH_NOTES, type Retired } from "../src/ongoing";

const H = 3_600_000;
const DAY = 24 * H;
const NOW = new Date(2026, 11, 15, 9, 5).getTime();

const exchange = (at: number, q = "What's overdue?", a = "Three tasks."): Message[] => [
	{ role: "user", text: q, at },
	{ role: "tool", text: "ontrack · tasks · done", at: at + 1, tool: { name: "read_screen", detail: "{…}\n→ rows", status: "done" } },
	{ role: "assistant", text: a, at: at + 2 },
];

test("the last thing said is what a break is measured from: steps and notes don't count", () => {
	const messages = [...exchange(NOW - 3 * H), { role: "system", text: "Moved KEY into the Keychain." } as Message];
	expect(lastAt(messages)).toBe(NOW - 3 * H + 2);
	expect(lastAt([])).toBeNull();
	expect(breakDue(messages, NOW)).toBe(true);
	expect(breakDue(exchange(NOW - BREAK_AFTER_MS + 60_000), NOW)).toBe(false);
	expect(breakDue([], NOW)).toBe(false);
});

test("notes are stale when something was said after the last message they cover", () => {
	const messages = exchange(NOW - H);
	expect(notesStale(null, messages)).toBe(true);
	expect(notesStale({ text: "n", at: NOW - H + 2 }, messages)).toBe(false);
	expect(notesStale({ text: "n", at: NOW - 2 * H }, messages)).toBe(true);
	expect(notesStale(null, [])).toBe(false);
});

test("where a new session starts, the conversation shows when the person came back", () => {
	expect(separator(NOW)).toEqual({ role: "system", text: "Tuesday, December 15 at 9:05 AM", at: NOW });
});

test("a new session is told the agent's notes and the last messages word for word, or more of them without notes", () => {
	const chat = new Chat([...exchange(NOW - 5 * H, "Plan the offsite for 30 people.", "Lakeside Lodge holds 40."), ...exchange(NOW - 4 * H, "Book it.", "Booked.")]);
	const withNotes = carryOver("The person plans an offsite for 30 people at Lakeside Lodge.", chat)!;
	expect(withNotes).toStartWith("This continues your ongoing conversation with the person");
	expect(withNotes).toContain("Your notes on them:\n\nThe person plans an offsite for 30 people at Lakeside Lodge.");
	expect(withNotes).toContain("The last messages before this session (oldest first):");
	expect(withNotes).toMatch(/Person \([^)]+\): Book it\.\n\nYou \([^)]+\): Booked\./);
	// Steps aren't told: only what the person and the agent said.
	expect(withNotes).not.toContain("read_screen");
	const without = carryOver(null, chat)!;
	expect(without).toStartWith("This continues an earlier conversation with the person. You can't see it, so here it is (oldest first):");
	expect(without).toContain("Plan the offsite for 30 people.");
	expect(carryOver(null, new Chat())).toBeNull();
	// The window keeps the newest messages within its size.
	const long = new Chat(Array.from({ length: 60 }, (_, i) => exchange(NOW - (60 - i) * H, `Question ${i} ${"x".repeat(100)}`)).flat());
	const window = carryOver("notes", long)!.split("(oldest first):\n\n")[1]!;
	expect(window.length).toBeLessThanOrEqual(WINDOW_WITH_NOTES);
	expect(window).toContain("Question 59");
	expect(window).not.toContain("Question 0 ");
});

test("the conversation keeps the Keep chats period, a question with its answer at a time", () => {
	const messages = [...exchange(NOW - 40 * DAY, "Old"), { role: "system", text: "Monday, November 9 at 8:00 AM", at: NOW - 35 * DAY } as Message, ...exchange(NOW - 29 * DAY, "Recent"), ...exchange(NOW - H, "Now")];
	const kept = [...messages];
	expect(trimConversation(kept, "30", NOW)).toBe(true);
	expect(kept.filter((m) => m.role === "user").map((m) => m.text)).toEqual(["Recent", "Now"]);
	expect(kept[0]).toMatchObject({ role: "user", text: "Recent" });
	const forever = [...messages];
	expect(trimConversation(forever, "forever", NOW)).toBe(false);
	expect(forever).toHaveLength(messages.length);
});

test("the conversation keeps at most MAX_TURNS messages, and only the last ones keep their tools' details", () => {
	const messages = Array.from({ length: MAX_TURNS / 2 + 10 }, (_, i) => exchange(NOW - (1000 - i) * 60_000, `Q${i}`)).flat();
	expect(trimConversation(messages, "forever", NOW)).toBe(true);
	expect(messages.filter((m) => m.role === "user" || m.role === "assistant")).toHaveLength(MAX_TURNS);
	expect(messages[0]).toMatchObject({ role: "user", text: "Q10" });
	const tools = messages.filter((m) => m.role === "tool");
	const detailed = tools.filter((m) => m.tool?.detail !== undefined);
	expect(detailed.length).toBe(DETAIL_TURNS / 2);
	// Older tool calls keep their line and status.
	expect(tools[0]).toMatchObject({ text: "ontrack · tasks · done", tool: { name: "read_screen", status: "done" } });
	expect(trimConversation(messages, "forever", NOW)).toBe(false);
});

/** A stand-in for the agent session: the chat, and what `Ongoing` asks of it. */
function rig(messages: Message[], o: { notes?: (ms: number) => Promise<string | null>; quiet?: boolean } = {}) {
	let now = NOW;
	const calls: string[] = [];
	const retired: (Retired | null)[] = [];
	let saves = 0;
	const session = {
		chat: new Chat(messages),
		busy: false,
		renewed: false,
		session: { id: "old-session", agent: "model-api" } as Retired | null,
		notes: async (ms: number) => (calls.push(`notes ${ms}`), o.notes ? o.notes(ms) : "The person plans an offsite."),
		renew() {
			calls.push("renew");
			this.renewed = true;
			this.session = null;
		},
	};
	const ongoing = new Ongoing({ session, saved: () => saves++, retire: (old) => retired.push(old), quiet: () => o.quiet ?? true, now: () => now });
	return { ongoing, session, calls, retired, saves: () => saves, at: (t: number) => (now = t) };
}

test("after a quiet spell the notes are written once; after a longer one the session ends, not the conversation", async () => {
	const r = rig(exchange(NOW - NOTES_AFTER_MS + 60_000));
	expect(await r.ongoing.tick()).toBeNull();
	r.at(NOW + 60_002);
	expect(await r.ongoing.tick()).toBe("notes");
	expect(r.ongoing.notes).toEqual({ text: "The person plans an offsite.", at: NOW - NOTES_AFTER_MS + 60_002 });
	expect(r.saves()).toBe(1);
	// Up to date: not written again while nothing new was said.
	expect(await r.ongoing.tick()).toBeNull();
	r.at(NOW - NOTES_AFTER_MS + BREAK_AFTER_MS + 60_002);
	expect(await r.ongoing.tick()).toBe("break");
	// The notes were up to date, so the break only renews the session; its records go.
	expect(r.calls).toEqual(["notes 20000", "renew"]);
	expect(r.retired).toEqual([{ id: "old-session", agent: "model-api" }]);
	expect(r.saves()).toBe(2);
	expect(await r.ongoing.tick()).toBeNull();
});

test("nothing happens while the agent answers, the voice talks or hears, or the conversation is empty", async () => {
	const busy = rig(exchange(NOW - BREAK_AFTER_MS));
	busy.session.busy = true;
	expect(await busy.ongoing.tick()).toBeNull();
	const talking = rig(exchange(NOW - BREAK_AFTER_MS), { quiet: false });
	expect(await talking.ongoing.tick()).toBeNull();
	expect(await rig([]).ongoing.tick()).toBeNull();
	expect(busy.calls).toEqual([]);
	expect(talking.calls).toEqual([]);
});

test("notes that couldn't be written aren't tried again for the same messages, except at the break", async () => {
	const r = rig(exchange(NOW - NOTES_AFTER_MS - 2), { notes: async () => null });
	expect(await r.ongoing.tick()).toBe("notes");
	expect(await r.ongoing.tick()).toBeNull();
	expect(r.ongoing.notes).toBeNull();
	r.at(NOW - NOTES_AFTER_MS + BREAK_AFTER_MS);
	expect(await r.ongoing.tick()).toBe("break");
	expect(r.calls).toEqual(["notes 20000", "notes 20000", "renew"]);
});

test("a question after a break waits for it, then shows when the person came back above it", async () => {
	const r = rig(exchange(NOW - 3 * H));
	expect(rig(exchange(NOW - H)).ongoing.before()).toBeUndefined();
	const before = r.ongoing.before()!;
	// The question is in the chat by the time `before` runs (AgentSession.ask adds it first).
	r.session.chat.user("And today?");
	await before();
	expect(r.calls).toEqual(["notes 20000", "renew"]);
	// The notes cover the messages before the question, not the question.
	expect(r.ongoing.notes?.at).toBe(NOW - 3 * H + 2);
	expect(r.session.chat.messages.slice(-2)).toEqual([{ role: "system", text: "Tuesday, December 15 at 9:05 AM", at: NOW }, expect.objectContaining({ role: "user", text: "And today?" })]);
	// A break taken while it was quiet isn't taken again: the question only shows the date.
	const quiet = rig(exchange(NOW - 3 * H));
	await quiet.ongoing.tick();
	const after = quiet.ongoing.before()!;
	await after();
	expect(quiet.calls).toEqual(["notes 20000", "renew"]);
	expect(quiet.session.chat.messages.at(-1)).toMatchObject({ role: "system", text: "Tuesday, December 15 at 9:05 AM" });
});

test("a question that comes while the break's notes are written waits for that break, not another", async () => {
	let finish: (text: string) => void = () => {};
	const r = rig(exchange(NOW - 3 * H), { notes: () => new Promise((resolve) => (finish = resolve)) });
	const ticking = r.ongoing.tick();
	const before = r.ongoing.before()!;
	const asked = before();
	finish("notes");
	await Promise.all([ticking, asked]);
	expect(r.calls).toEqual(["notes 20000", "renew"]);
});

test("a new session is told the notes with a short window, or a longer one when the notes miss the last messages", () => {
	const messages = [...exchange(NOW - 5 * H, `Plan the offsite ${"x".repeat(4000)}`), ...exchange(NOW - 4 * H, "Book it.", "Booked.")];
	const r = rig(messages);
	r.ongoing.reset({ text: "Offsite for 30 people.", at: NOW - 4 * H + 2 });
	const fresh = r.ongoing.recap(r.session.chat)!;
	expect(fresh).toContain("Offsite for 30 people.");
	expect(fresh).not.toContain("Plan the offsite");
	r.ongoing.reset({ text: "Offsite for 30 people.", at: NOW - 5 * H + 2 });
	expect(r.ongoing.recap(r.session.chat)).toContain("Plan the offsite");
	r.ongoing.reset();
	expect(r.ongoing.recap(r.session.chat)).toStartWith("This continues an earlier conversation");
});
