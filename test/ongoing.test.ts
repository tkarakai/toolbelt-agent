import { expect, test } from "bun:test";
import type { Message } from "@toolbelt/sdk";
import { Chat } from "../src/chat";
import { BREAK_AFTER_MS, breakDue, carryOver, DETAIL_TURNS, keepSince, lastAt, NOTES_AFTER_MS, notesStale, Ongoing, partsOf, RECENT_PARTS, RECENT_TURNS, separator, splitOff, trimConversation, turnsIn, WINDOW_WITH_NOTES, type Notes, type Retired } from "../src/ongoing";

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

test("a conversation kept until it's deleted keeps every message; only the last ones keep their tools' details", () => {
	const messages = Array.from({ length: 1500 }, (_, i) => exchange(NOW - (2000 - i) * 60_000, `Q${i}`)).flat();
	expect(trimConversation(messages, "forever", NOW)).toBe(true);
	expect(turnsIn(messages)).toBe(3000);
	expect(messages[0]).toMatchObject({ role: "user", text: "Q0" });
	expect(keepSince("forever", NOW)).toBeNull();
	expect(keepSince("off", NOW)).toBeNull();
	expect(keepSince("90", NOW)).toBe(NOW - 90 * DAY);
	const tools = messages.filter((m) => m.role === "tool");
	const detailed = tools.filter((m) => m.tool?.detail !== undefined);
	expect(detailed.length).toBe(DETAIL_TURNS / 2);
	// Older tool calls keep their line and status.
	expect(tools[0]).toMatchObject({ text: "ontrack · tasks · done", tool: { name: "read_screen", status: "done" } });
	expect(trimConversation(messages, "forever", NOW)).toBe(false);
});

test("the conversation's parts start where the person came back; its oldest whole parts move out, never its last", () => {
	const part = (at: number, n: number, first = false): Message[] => [...(first ? [] : [separator(at)]), ...Array.from({ length: n }, (_, i) => exchange(at + i * 60_000, `Q${at}-${i}`)).flat()];
	const notice: Message = { role: "system", text: "Moved KEY into the Keychain." };
	const five = [...part(NOW - 5 * DAY, 2, true), notice, ...part(NOW - 4 * DAY, 2), ...part(NOW - 3 * DAY, 2), ...part(NOW - 2 * DAY, 2), ...part(NOW - DAY, 2)];
	// A notice without a time isn't where a part starts.
	expect(partsOf(five).map((p) => turnsIn(p))).toEqual([4, 4, 4, 4, 4]);
	expect(partsOf([])).toEqual([]);
	const moved = splitOff(five);
	expect(moved).toHaveLength(5 - RECENT_PARTS);
	expect(moved[0]!.at(-1)).toEqual(notice);
	expect(moved[1]![0]).toEqual(separator(NOW - 4 * DAY));
	expect(partsOf(five)).toHaveLength(RECENT_PARTS);
	expect(five[0]).toEqual(separator(NOW - 3 * DAY));
	expect(splitOff(five)).toEqual([]);
	// Many messages in few parts: the older parts go too, but the last part stays whole.
	const big = [...part(NOW - 3 * DAY, 10, true), ...part(NOW - 2 * DAY, RECENT_TURNS / 2 + 10)];
	expect(splitOff(big).map((p) => turnsIn(p))).toEqual([20]);
	expect(turnsIn(big)).toBe(RECENT_TURNS + 20);
	expect(splitOff(big)).toEqual([]);
});

/** A stand-in for the agent session: the chat, and what `Ongoing` asks of it. */
function rig(messages: Message[], o: { notes?: (ms: number, current: Notes | null) => Promise<string | null>; quiet?: boolean } = {}) {
	let now = NOW;
	const calls: string[] = [];
	const told: string[] = [];
	const retired: (Retired | null)[] = [];
	let saves = 0;
	const session = {
		chat: new Chat(messages),
		busy: false,
		renewed: false,
		session: { id: "old-session", agent: "model-api" } as Retired | null,
		notes: async (ms: number, current: Notes | null = null) => (calls.push(`notes ${ms}`), o.notes ? o.notes(ms, current) : "The person plans an offsite."),
		tell: (text: string) => void told.push(text),
		renew() {
			calls.push("renew");
			this.renewed = true;
			this.session = null;
		},
	};
	const ongoing = new Ongoing({ session, saved: () => saves++, retire: (old) => retired.push(old), quiet: () => o.quiet ?? true, now: () => now });
	return { ongoing, session, calls, told, retired, saves: () => saves, at: (t: number) => (now = t) };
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

test("the person's notes are theirs from now on: an open session is told them, and the next notes build on them", async () => {
	const seen: (Notes | null)[] = [];
	const r = rig(exchange(NOW - 3 * H), { notes: async (_ms, current) => (seen.push(current), "Offsite for 30 people at Lakeside Lodge, booked.") });
	r.ongoing.reset({ text: "Offsite for 30 people.", at: NOW - 3 * H + 2 });
	r.at(NOW + 1000);
	expect(r.ongoing.edit("Offsite for 30 people at Lakeside Lodge.\n\n")).toBe(true);
	expect(r.ongoing.notes).toEqual({ text: "Offsite for 30 people at Lakeside Lodge.", at: NOW - 3 * H + 2, edited: NOW + 1000 });
	expect(r.saves()).toBe(1);
	expect(r.told).toEqual(["The person edited your notes on this conversation. Go by them from now on:\n\nOffsite for 30 people at Lakeside Lodge."]);
	// The same text again changes nothing.
	expect(r.ongoing.edit("Offsite for 30 people at Lakeside Lodge.")).toBe(false);
	// Something said since: the next notes are written from the person's version.
	r.session.chat.messages.push(...exchange(NOW + 2000, "Book it.", "Booked."));
	await r.ongoing.writeNotes(NOW + 2002);
	expect(seen).toEqual([{ text: "Offsite for 30 people at Lakeside Lodge.", at: NOW - 3 * H + 2, edited: NOW + 1000 }]);
	expect(r.ongoing.notes).toEqual({ text: "Offsite for 30 people at Lakeside Lodge, booked.", at: NOW + 2002 });
	// Cleared: no notes, and the session is told not to go by them.
	expect(r.ongoing.edit("  ")).toBe(true);
	expect(r.ongoing.notes).toBeNull();
	expect(r.told.at(-1)).toBe("The person cleared your notes on this conversation: don't go by them any more.");
});

test("notes edited while the agent writes new ones stay the person's, and are built on next time", async () => {
	let finish: (text: string) => void = () => {};
	const r = rig(exchange(NOW - H), { notes: () => new Promise((resolve) => (finish = resolve)) });
	const writing = r.ongoing.writeNotes(NOW - H + 2);
	r.ongoing.edit("Mine.");
	finish("The agent's.");
	await writing;
	expect(r.ongoing.notes?.text).toBe("Mine.");
	// Notes the person wrote from nothing cover nothing yet: the agent's next ones fold the conversation in.
	expect(notesStale(r.ongoing.notes, r.session.chat.messages)).toBe(true);
	r.at(NOW + NOTES_AFTER_MS);
	const ticking = r.ongoing.tick();
	finish("Mine, and the offsite.");
	expect(await ticking).toBe("notes");
	expect(r.ongoing.notes?.text).toBe("Mine, and the offsite.");
});

test("a session that a break renewed isn't told the edit: its recap has the notes anyway", () => {
	const r = rig(exchange(NOW - 3 * H));
	r.session.renewed = true;
	r.ongoing.edit("Mine.");
	expect(r.told).toEqual([]);
	expect(r.ongoing.recap(r.session.chat)).toContain("Your notes on them:\n\nMine.");
});
