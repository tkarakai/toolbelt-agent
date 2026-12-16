// Saved conversations, in the plugin's data folder: `threads/index.json` lists them (title, times,
// pinned, agent, size) and `threads/<id>.json` holds each one's messages and the agent's session
// id. Written atomically. How long they're kept is the person's choice (`Settings.keep`); pinned
// ones are kept until deleted, and at most `MAX_THREADS` unpinned ones are kept. The one ongoing
// conversation (`ongoing`, see ongoing.ts) is one of them, with the agent's notes on it; it isn't
// pruned as a whole: its older parts move to `threads/<id>.parts.jsonl` (`Archive`), and those
// older than the Keep chats period are deleted.
import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Message } from "@toolbelt/sdk";
import type { Notes } from "./ongoing";

export const MAX_THREADS = 200;
export const TITLE_LENGTH = 60;
const DAY = 86_400_000;

export type Keep = "off" | "30" | "90" | "forever";
export type ThreadMeta = {
	id: string;
	title: string;
	created: number;
	updated: number;
	pinned: boolean;
	/** The agent the chat is with (a settings connection id). */
	agent: string | null;
	/** The agent's name when the chat was saved. */
	agentName: string;
	count: number;
	/** The one ongoing conversation (experimental `Settings.ongoing`). */
	ongoing?: boolean;
};
/** `notes`: the agent's notes on the ongoing conversation, for its next session. */
export type Thread = ThreadMeta & { messages: Message[]; sessionId: string | null; notes?: Notes | null };

/** A chat's title: its first question on one line, shortened. */
export function titleOf(text: string): string {
	const line = text.replace(/\s+/g, " ").trim();
	return line.length > TITLE_LENGTH ? `${line.slice(0, TITLE_LENGTH - 1).trimEnd()}…` : line || "New chat";
}

const ID = /^[a-z0-9]{6,24}$/;

export class Threads {
	private index: ThreadMeta[] = [];
	private readonly dir: string;

	constructor(data: string) {
		this.dir = join(data, "threads");
		this.index = this.read();
	}

	/** Every saved chat, newest first. */
	list(): ThreadMeta[] {
		return [...this.index].sort((a, b) => b.updated - a.updated);
	}

	get(id: string): ThreadMeta | undefined {
		return this.index.find((t) => t.id === id);
	}

	/** The ongoing conversation, if there is one (the most recent, should there be more). */
	ongoing(): ThreadMeta | undefined {
		return this.list().find((t) => t.ongoing);
	}

	load(id: string): Thread | null {
		const meta = this.get(id);
		if (!meta || !ID.test(id)) return null;
		try {
			const raw = JSON.parse(readFileSync(join(this.dir, `${id}.json`), "utf8")) as { messages?: unknown; sessionId?: unknown; notes?: Partial<Notes> };
			const messages = Array.isArray(raw.messages) ? (raw.messages as Message[]).filter((m) => m && typeof m.text === "string" && typeof m.role === "string") : [];
			const n = raw.notes;
			const notes = typeof n?.text === "string" && n.text.trim() && typeof n.at === "number" ? { text: n.text, at: n.at, ...(typeof n.edited === "number" ? { edited: n.edited } : {}) } : null;
			return { ...meta, messages, sessionId: typeof raw.sessionId === "string" ? raw.sessionId : null, notes };
		} catch {
			return null;
		}
	}

	save(thread: Thread) {
		if (!ID.test(thread.id)) throw new Error("Bad chat id");
		mkdirSync(this.dir, { recursive: true });
		write(join(this.dir, `${thread.id}.json`), { messages: thread.messages, sessionId: thread.sessionId, ...(thread.notes ? { notes: thread.notes } : {}) });
		const { messages, sessionId, notes, ...meta } = thread;
		void messages;
		void sessionId;
		void notes;
		this.index = [...this.index.filter((t) => t.id !== thread.id), meta];
		this.writeIndex();
	}

	update(id: string, change: Partial<Pick<ThreadMeta, "title" | "pinned" | "ongoing">>) {
		const meta = this.get(id);
		if (!meta) return;
		this.index = this.index.map((t) => (t.id === id ? { ...t, ...change } : t));
		this.writeIndex();
	}

	remove(id: string) {
		if (!this.get(id)) return;
		this.index = this.index.filter((t) => t.id !== id);
		this.writeIndex();
		if (!ID.test(id)) return;
		rmSync(join(this.dir, `${id}.json`), { force: true });
		this.archives.get(id)?.clear();
		this.archives.delete(id);
		rmSync(join(this.dir, `${id}.parts.jsonl`), { force: true });
	}

	private archives = new Map<string, Archive>();

	/** The older parts of the ongoing conversation `id` (see `Archive`). */
	archive(id: string): Archive {
		if (!ID.test(id)) throw new Error("Bad chat id");
		let a = this.archives.get(id);
		if (!a) this.archives.set(id, (a = new Archive(join(this.dir, `${id}.parts.jsonl`))));
		return a;
	}

	/** Deletes every saved chat, pinned ones too. */
	clear() {
		for (const t of this.index) this.remove(t.id);
		rmSync(this.dir, { recursive: true, force: true });
		for (const a of this.archives.values()) a.clear();
		this.archives.clear();
		this.index = [];
	}

	/** Removes chats older than the person keeps them, and the oldest beyond `MAX_THREADS`; never the ongoing conversation. */
	prune(keep: Keep, now = Date.now()): string[] {
		const days = keep === "30" ? 30 : keep === "90" ? 90 : null;
		const unpinned = this.list().filter((t) => !t.pinned && !t.ongoing);
		const gone = unpinned.filter((t, i) => (days !== null && now - t.updated > days * DAY) || i >= MAX_THREADS).map((t) => t.id);
		for (const id of gone) this.remove(id);
		return gone;
	}

	private read(): ThreadMeta[] {
		const file = join(this.dir, "index.json");
		if (!existsSync(file)) return [];
		try {
			const raw = JSON.parse(readFileSync(file, "utf8"));
			if (!Array.isArray(raw)) return [];
			const seen = new Set<string>();
			return raw.flatMap((t: Partial<ThreadMeta>) => {
				if (typeof t?.id !== "string" || !ID.test(t.id) || seen.has(t.id) || typeof t.updated !== "number" || !existsSync(join(this.dir, `${t.id}.json`))) return [];
				seen.add(t.id);
				return [{ id: t.id, title: typeof t.title === "string" ? t.title : "Chat", created: typeof t.created === "number" ? t.created : t.updated, updated: t.updated, pinned: t.pinned === true, agent: typeof t.agent === "string" ? t.agent : null, agentName: typeof t.agentName === "string" ? t.agentName : "", count: typeof t.count === "number" ? t.count : 0, ...(t.ongoing === true ? { ongoing: true } : {}) }];
			});
		} catch {
			return [];
		}
	}

	private writeIndex() {
		mkdirSync(this.dir, { recursive: true });
		write(join(this.dir, "index.json"), this.index);
	}
}

/**
 * The ongoing conversation's older parts, oldest first: one line each, `{"end":…,"messages":[…]}`,
 * `end` being when its last message was said. Only the window's "Load previous parts…" reads them,
 * newest first; only the parts' ends stay in memory, for counting and for deleting by the Keep chats
 * period.
 */
export class Archive {
	private ends: number[] | null = null;

	constructor(private readonly file: string) {}

	/** Each part's end, oldest first, read once. */
	private get known(): number[] {
		if (this.ends) return this.ends;
		this.ends = this.lines().map((l) => Number(/^\{"end":(\d+)/.exec(l)?.[1] ?? 0));
		return this.ends;
	}

	private lines(): string[] {
		if (!existsSync(this.file)) return [];
		try {
			return readFileSync(this.file, "utf8").split("\n").filter((l) => l.startsWith('{"end":'));
		} catch {
			return [];
		}
	}

	/** How many parts it holds. */
	get count(): number {
		return this.known.length;
	}

	/** Adds parts after the ones it holds (the next older ones the conversation let go of). */
	append(parts: Message[][]) {
		if (!parts.length) return;
		const ends = this.known;
		mkdirSync(join(this.file, ".."), { recursive: true });
		const lines = parts.map((messages) => {
			const end = Math.max(0, ...messages.map((m) => m.at ?? 0));
			ends.push(end);
			return `${JSON.stringify({ end, messages })}\n`;
		});
		appendFileSync(this.file, lines.join(""));
	}

	/**
	 * Parts from the newest back: `take` of them after skipping the `skip` newest, oldest first. Each
	 * part's messages, as saved (none for a line that doesn't read, so counts stay right).
	 */
	read(skip: number, take: number): Message[][] {
		const lines = this.lines();
		const to = Math.max(0, lines.length - skip);
		return lines.slice(Math.max(0, to - take), to).map((l) => {
			try {
				const messages = (JSON.parse(l) as { messages?: unknown }).messages;
				return Array.isArray(messages) ? (messages as Message[]).filter((m) => m && typeof m.text === "string" && typeof m.role === "string") : [];
			} catch {
				return [];
			}
		});
	}

	/** Deletes the parts that ended before `since`. Returns how many went. */
	prune(since: number): number {
		const ends = this.known;
		const gone = ends.filter((end) => end < since).length;
		if (!gone) return 0;
		const kept = this.lines().filter((l) => Number(/^\{"end":(\d+)/.exec(l)?.[1] ?? 0) >= since);
		if (kept.length) writeText(this.file, kept.map((l) => `${l}\n`).join(""));
		else rmSync(this.file, { force: true });
		this.ends = null;
		return gone;
	}

	/** Forgets what it read (the file was deleted). */
	clear() {
		this.ends = null;
	}
}

function write(file: string, value: unknown) {
	writeText(file, JSON.stringify(value) + "\n");
}

function writeText(file: string, text: string) {
	writeFileSync(`${file}.tmp`, text);
	renameSync(`${file}.tmp`, file);
}

/** A new chat id. */
export const newId = () => `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
