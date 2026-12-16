// One ongoing conversation (experimental, `Settings.ongoing`): instead of separate chats, the person
// keeps talking in one conversation that never needs a new chat. It reopens after a restart, and what
// it shows grows (older messages fall off by the Keep chats period, `trimConversation`).
//
// The agent's context can't grow with it, so the conversation is made of sessions. After a quiet spell
// (`BREAK_AFTER_MS`) the next question opens a new agent session, shown as a date between the
// messages, not as a new chat. That session starts from what the agent needs to carry on
// (`carryOver`): its notes, a running summary of everything before (written by agents that offer
// `_toolbelt/notes`, kept fresh after `NOTES_AFTER_MS` of quiet), and the last messages word for word.
// Within a session the agent's own summaries keep its context in bounds (Direct's idle summaries). A
// server's prompt cache is cold after a quiet spell anyway, so the smallest context is the cheapest one
// to start again from, which matters most for a local model. `Ongoing` keeps its notes and decides
// when; index.ts saves the conversation and shows it.
import type { Message } from "@toolbelt/sdk";
import type { Chat } from "./chat";
import type { AgentSession } from "./session";
import type { Keep } from "./threads";

/** How long the conversation is quiet before the next question opens a new agent session. */
export const BREAK_AFTER_MS = 2 * 60 * 60_000;
/** How long the conversation is quiet before the agent's notes are brought up to date, so a break doesn't wait for them. */
export const NOTES_AFTER_MS = 10 * 60_000;
/** The longest a question waits for notes at a break; without them the new session gets more of the last messages. */
export const NOTES_WAIT_MS = 20_000;
/** How much of the last messages a new session is told word for word: less beside notes, more without them. */
export const WINDOW_WITH_NOTES = 3000;
export const WINDOW = 8000;
/** At most this many of the person's messages and the agent's answers are kept (with the steps between them). */
export const MAX_TURNS = 1000;
/** Tool calls keep their input and output only among the last this many messages: older ones keep their line. */
export const DETAIL_TURNS = 100;
/** The ongoing conversation's title among saved chats (when the setting is turned off again). */
export const ONGOING_TITLE = "Ongoing conversation";

/** The agent's notes on the conversation, and the time of the last message they cover. */
export type Notes = { text: string; at: number };

const DAY = 86_400_000;
const isTurn = (m: Message) => m.role === "user" || m.role === "assistant";

/** When the person or the agent last said something; null in an empty conversation. */
export function lastAt(messages: readonly Message[]): number | null {
	for (let i = messages.length - 1; i >= 0; i--) {
		const m = messages[i]!;
		if (isTurn(m) && m.at !== undefined) return m.at;
	}
	return null;
}

/** Whether the conversation has been quiet long enough that the next question opens a new session. */
export function breakDue(messages: readonly Message[], now: number): boolean {
	const last = lastAt(messages);
	return last !== null && now - last >= BREAK_AFTER_MS;
}

/** Whether the notes miss something said since they were written. */
export function notesStale(notes: Notes | null, messages: readonly Message[]): boolean {
	const last = lastAt(messages);
	return last !== null && (!notes || notes.at < last);
}

/** What shows between the messages where a new session starts: when the person came back. */
export function separator(at: number): Message {
	const when = new Date(at).toLocaleString("en-US", { weekday: "long", month: "long", day: "numeric", hour: "numeric", minute: "2-digit" });
	return { role: "system", text: when, at };
}

/**
 * What a new session in an ongoing conversation is told before the person's question: the agent's
 * notes on everything before, and the last messages word for word (oldest first, newest kept within
 * `size` characters). Without notes, more of the last messages. Null in an empty conversation.
 */
export function carryOver(notes: string | null, earlier: Chat, size = notes ? WINDOW_WITH_NOTES : WINDOW): string | null {
	const window = earlier.transcript(size);
	if (!notes) return window ? `This continues an earlier conversation with the person. You can't see it, so here it is (oldest first):\n\n${window}` : null;
	return `This continues your ongoing conversation with the person: its earlier sessions are out of your sight. Your notes on them:\n\n${notes.trim()}${window ? `\n\nThe last messages before this session (oldest first):\n\n${window}` : ""}`;
}

/**
 * Keeps the ongoing conversation within bounds, in place: messages from before the Keep chats period
 * and beyond `MAX_TURNS` fall off its start, a question with its answer at a time, and tool calls
 * before the last `DETAIL_TURNS` messages lose their input and output. Returns whether it changed.
 */
export function trimConversation(messages: Message[], keep: Keep, now: number): boolean {
	const days = keep === "30" ? 30 : keep === "90" ? 90 : null;
	const since = days === null ? -Infinity : now - days * DAY;
	let turns = 0;
	let from = 0;
	let detailsFrom = 0;
	for (let i = messages.length - 1; i >= 0; i--) {
		const m = messages[i]!;
		if (!isTurn(m)) continue;
		turns++;
		if (turns === DETAIL_TURNS) detailsFrom = i;
		if (turns > MAX_TURNS || (m.at !== undefined && m.at < since)) {
			// Cut at the next question, so no answer is left without it.
			from = messages.findIndex((x, j) => j > i && x.role === "user");
			if (from < 0) from = messages.length;
			break;
		}
	}
	let changed = false;
	for (let i = from; i < Math.min(detailsFrom, messages.length); i++) {
		const tool = messages[i]!.tool;
		if (tool?.detail === undefined) continue;
		delete tool.detail;
		changed = true;
	}
	if (from > 0) {
		messages.splice(0, from);
		changed = true;
	}
	return changed;
}

/** A session the conversation moved on from: its id and agent (a settings id). */
export type Retired = { id: string; agent: string | null };

export type OngoingOptions = {
	session: Pick<AgentSession, "chat" | "busy" | "renewed" | "session" | "notes" | "renew">;
	/** The notes changed, or the conversation moved to a new session: save it. */
	saved: () => void;
	/** The agent's records of a session nothing will reopen can go. */
	retire: (old: Retired | null) => void;
	/** Nothing else is going on that a break or notes would get in the way of (the voice talking or hearing). */
	quiet?: () => boolean;
	now?: () => number;
};

/**
 * The ongoing conversation's sessions: the agent's notes on it (written once it has been quiet for
 * `NOTES_AFTER_MS`, and at a break when they miss something), the break after `BREAK_AFTER_MS` (taken
 * while it's quiet, or by the question that finds it due), and what a new session is told.
 */
export class Ongoing {
	/** The agent's notes on the conversation, saved with it. */
	notes: Notes | null = null;
	/** Notes being written, a break being taken, and the last message notes were last tried for. */
	private noting: Promise<void> | null = null;
	private breaking: Promise<void> | null = null;
	private tried = 0;

	constructor(private readonly o: OngoingOptions) {}

	private get now() {
		return this.o.now?.() ?? Date.now();
	}

	/** Another conversation on screen (a saved one, or a new one): its notes. */
	reset(notes: Notes | null = null) {
		this.notes = notes;
		this.tried = 0;
	}

	/**
	 * What a new session in the conversation is told first: the notes and the last messages, all the
	 * more of them when the notes miss some (`carryOver`).
	 */
	recap(earlier: Chat): string | null {
		const n = this.notes;
		return carryOver(n?.text ?? null, earlier, n && !notesStale(n, earlier.messages) ? WINDOW_WITH_NOTES : WINDOW);
	}

	/**
	 * At a break (`breakDue`), what the next question waits for: the break (usually taken already
	 * while it was quiet), then when the person came back shows above the question. Undefined when it
	 * isn't one. Called before the question is added to the chat.
	 */
	before(): (() => Promise<void>) | undefined {
		const chat = this.o.session.chat;
		if (!breakDue(chat.messages, this.now)) return undefined;
		// The last message before the question: what the notes have to cover.
		const upTo = lastAt(chat.messages);
		return async () => {
			await this.takeBreak(upTo);
			this.o.session.chat.noteBefore(separator(this.now));
		};
	}

	/**
	 * Ends the agent's session, not the conversation: the notes first, unless they're up to date, then
	 * the next question opens a new session that's told them (`AgentSession.renew`). The old session's
	 * records go: nothing reopens it.
	 */
	takeBreak(upTo = lastAt(this.o.session.chat.messages)): Promise<void> {
		this.breaking ??= (async () => {
			const s = this.o.session;
			if (s.renewed) return;
			await this.writeNotes(upTo, true);
			const old = s.session;
			s.renew();
			this.o.retire(old);
			this.o.saved();
		})().finally(() => (this.breaking = null));
		return this.breaking;
	}

	/**
	 * Brings the notes up to date (from the agents that write them, `AgentSession.notes`), once per
	 * last message unless `retry`.
	 */
	writeNotes(upTo: number | null, retry = false): Promise<void> {
		if (this.noting) return this.noting;
		if (upTo === null || (this.notes && this.notes.at >= upTo) || (!retry && this.tried >= upTo)) return Promise.resolve();
		this.tried = upTo;
		this.noting = this.o.session
			.notes(NOTES_WAIT_MS)
			.then((text) => {
				if (!text) return;
				this.notes = { text, at: upTo };
				this.o.saved();
			})
			.finally(() => (this.noting = null));
		return this.noting;
	}

	/**
	 * A check while nobody waits (once a minute): after `NOTES_AFTER_MS` of quiet the notes, after
	 * `BREAK_AFTER_MS` the break, so a question doesn't wait for either. Resolves with what it did.
	 */
	async tick(): Promise<"notes" | "break" | null> {
		const s = this.o.session;
		if (s.busy || s.renewed || this.breaking || this.o.quiet?.() === false) return null;
		const last = lastAt(s.chat.messages);
		if (last === null) return null;
		const quiet = this.now - last;
		if (quiet >= BREAK_AFTER_MS) {
			await this.takeBreak(last);
			return "break";
		}
		if (quiet < NOTES_AFTER_MS || this.tried >= last || (this.notes && this.notes.at >= last)) return null;
		await this.writeNotes(last);
		return "notes";
	}
}
