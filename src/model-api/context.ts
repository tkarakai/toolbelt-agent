// Keeping a chat's context small on a local model, so it's summarized rarely and quickly:
// superseded screen reads are left out of requests, and summaries are short and written from that
// leaner transcript. Pure functions over pi-ai messages; agent.ts installs them as hooks.
import type { Message } from "@earendil-works/pi-ai";

/** Above this share of the context, an idle chat is summarized (`ModelApiAgent.idle`). */
export const IDLE_SUMMARY_SHARE = 0.5;
/**
 * What a request leaves free in the context: past `context - reserveTokens`, an answer waits for a
 * summary (pi-durable's blocking threshold, `compactionSettings`).
 */
export const reserveTokens = (context: number) => Math.min(16_384, Math.floor(context / 4));
/** A summary's length cap, in tokens: short enough to write in seconds on a local model. */
export const SUMMARY_TOKENS = 600;

type Block = { type: string; text?: string; id?: string; name?: string; arguments?: unknown };
type AnyMessage = Message & { content?: unknown; toolCallId?: string; toolName?: string; isError?: boolean };

/**
 * What a `read_screen` call read: the plugin, the screen, which copy (the person's, or the agent's
 * acting one) and which part of it (one row, a table, a page, a view). Two reads are the same read
 * only when all of these agree: a read of another row or page replaces nothing.
 */
function screenOf(args: unknown): string | null {
	const a = (args ?? {}) as Record<string, unknown>;
	if (typeof a.plugin !== "string") return null;
	const { plugin, screen, acting, format: _format, ...part } = a;
	return `${plugin}\n${typeof screen === "string" ? screen : ""}\n${acting === true ? "acting" : "view"}\n${stable(part)}`;
}

/** JSON with keys in order, so the same arguments in any order read the same. */
export function stable(value: unknown): string {
	if (Array.isArray(value)) return `[${value.map(stable).join(",")}]`;
	if (value && typeof value === "object") {
		const o = value as Record<string, unknown>;
		return `{${Object.keys(o)
			.sort()
			.map((k) => `${JSON.stringify(k)}:${stable(o[k])}`)
			.join(",")}}`;
	}
	return JSON.stringify(value) ?? "null";
}

/**
 * Requests leave out a screen read that a later read of the same thing (same plugin, screen, copy,
 * row, page and view) replaced within the same turn (before the person's next message): the newer
 * read shows it as of later. Agents often read a screen, act on it, and read it again in one turn.
 * A read of something else on the screen (another row, another page) replaces nothing: leaving one
 * row's read out when the next row is read makes a model read the two in turns until its steps run out.
 *
 * Only within a turn, because the decision must never change later: leaving a read out changes the
 * prompt from that read on, and the server then works through everything after it again once (a
 * whole long chat for a read far back). A read replaced in a later turn stays until the next summary.
 * Stored history keeps every read.
 */
export function pruneStaleReads(messages: readonly Message[]): Message[] {
	const reads = new Map<string, { screen: string; turn: number }>(); // tool call id → screen and turn
	let turn = 0;
	for (const m of messages as AnyMessage[]) {
		if (m.role === "user") turn++;
		if (m.role !== "assistant" || !Array.isArray(m.content)) continue;
		for (const b of m.content as Block[]) if (b.type === "toolCall" && b.name === "read_screen" && b.id) {
			const screen = screenOf(b.arguments);
			if (screen) reads.set(b.id, { screen, turn });
		}
	}
	const latest = new Map<string, string>(); // screen and turn → the call id of its newest read
	for (const m of messages as AnyMessage[]) {
		// A read that failed or wasn't sent again replaces nothing.
		const r = m.role === "toolResult" && m.toolCallId && !(m as { isError?: boolean }).isError ? reads.get(m.toolCallId) : undefined;
		if (r) latest.set(`${r.turn}\n${r.screen}`, m.toolCallId!);
	}
	let changed = false;
	const out = (messages as AnyMessage[]).map((m) => {
		const r = m.role === "toolResult" && m.toolCallId && !(m as { isError?: boolean }).isError ? reads.get(m.toolCallId) : undefined;
		if (!r || latest.get(`${r.turn}\n${r.screen}`) === m.toolCallId) return m;
		changed = true;
		const [plugin, name, copy] = r.screen.split("\n");
		return { ...m, content: [{ type: "text", text: `[An earlier read of ${plugin}${name ? ` › ${name}` : ""}${copy === "acting" ? " (your acting copy)" : ""}, left out: a later read of the same screen follows.]` }] } as AnyMessage;
	});
	return (changed ? out : messages) as Message[];
}

/**
 * The plugin maps the model read itself (`read_map` with a plugin, answered), oldest first. When a
 * summary replaces these messages, the agent moves the maps into the system prompt (`maps.ts`):
 * a summary can't hold one, and without it the model reads the map again.
 */
export function mapsRead(messages: readonly Message[]): { plugin: string; text: string }[] {
	const asked = new Map<string, string>(); // tool call id → plugin
	const maps: { plugin: string; text: string }[] = [];
	for (const m of messages as AnyMessage[]) {
		if (m.role === "assistant" && Array.isArray(m.content)) {
			for (const b of m.content as Block[]) {
				const plugin = (b.arguments as { plugin?: unknown } | undefined)?.plugin;
				if (b.type === "toolCall" && b.name === "read_map" && b.id && typeof plugin === "string") asked.set(b.id, plugin);
			}
		} else if (m.role === "toolResult" && m.toolCallId && !m.isError && asked.has(m.toolCallId)) {
			const text = typeof m.content === "string" ? m.content : Array.isArray(m.content) ? (m.content as Block[]).filter((b) => b.type === "text").map((b) => b.text ?? "").join("\n") : "";
			if (text.trim()) maps.push({ plugin: asked.get(m.toolCallId)!, text });
		}
	}
	return maps;
}

/** What the summarizer reads in place of a plugin's map: the agent keeps maps itself. */
export const MAP_LEFT_OUT = "(the plugin's map: the assistant keeps it whole, so leave it out)";

/** How pi-durable puts an earlier summary at the start of the context (its compaction entry's message). */
const EARLIER_SUMMARY = /^The conversation history before this point was compacted into the following summary:\s*<summary>\s*([\s\S]*?)\s*<\/summary>\s*$/;

/**
 * The conversation as a plain transcript for the summarizer: tool results cut short (a plugin's map
 * left out), thinking left out, and an earlier summary at its start marked as one, not as the person's words.
 */
export function transcript(messages: readonly Message[]): string {
	const lines: string[] = [];
	const text = (c: unknown) => (typeof c === "string" ? c : Array.isArray(c) ? (c as Block[]).filter((b) => b.type === "text").map((b) => b.text ?? "").join("\n") : "");
	for (const m of messages as AnyMessage[]) {
		const earlier = m.role === "user" && lines.length === 0 ? EARLIER_SUMMARY.exec(text(m.content)) : null;
		if (earlier) lines.push(`Summary of the conversation before this:\n${earlier[1]}`);
		else if (m.role === "user") lines.push(`Person: ${text(m.content)}`);
		else if (m.role === "assistant") {
			const said = text(m.content);
			if (said) lines.push(`Assistant: ${said}`);
			if (Array.isArray(m.content)) for (const b of m.content as Block[]) if (b.type === "toolCall") lines.push(`Assistant called ${b.name}(${JSON.stringify(b.arguments ?? {}).slice(0, 300)})`);
		} else if (m.role === "toolResult") {
			const r = m.toolName === "read_map" && !m.isError && text(m.content).startsWith("# Map of ") ? MAP_LEFT_OUT : text(m.content).replace(/\s+/g, " ");
			lines.push(`${m.toolName ?? "tool"} returned: ${r.length > 600 ? `${r.slice(0, 600)}…` : r}`);
		}
	}
	return lines.join("\n");
}

export const SUMMARY_PROMPT = `You keep notes for an assistant inside ToolBelt, a Mac app whose plugins show the person's tasks, software updates, processes and more. Summarize the conversation below so the assistant can carry on without it. Write at most 300 words of plain text, in this order:
- Facts and decisions: what the person said, decided or was told that they may ask about again, with every name, number, date and amount exactly as given ("we are 30 people", "Lakeside Lodge holds 40 and costs $3,800").
- Changes made in ToolBelt, a line each: the plugin, the row by its full title (with its number when it shows one, "#12 Renew passport") and what changed. Then what was refused or failed, and why.
- What the person is doing now, and anything left open.
Name rows by their titles, never by an id alone: the assistant finds a row again by its title. Leave out screen contents that can be read again, greetings and the assistant's phrasing.`;

/** A note's length cap, in tokens, like a summary's: notes go into every new session's first message. */
export const NOTES_TOKENS = SUMMARY_TOKENS;

/**
 * What the agent writes its notes with (`_toolbelt/notes`): the plugin's one ongoing conversation
 * (its experimental setting) starts a new session after a quiet spell, told only these notes and the
 * last few messages. Unlike a summary, notes are read hours or days later, by a session that starts
 * from them: what lasts comes first, and dates are written as dates.
 */
export const NOTES_PROMPT = `You keep notes for an assistant inside ToolBelt, a Mac app whose plugins show the person's tasks, software updates, processes and more. The person and the assistant have one conversation that goes on for days. When the person comes back after a break, the assistant sees only these notes and the last few messages, so write what it needs to carry on. The conversation below may start with earlier notes or a summary, and your current notes may follow it: build on the current notes, keeping their wording where it's still right, and fold in what came after; without them, keep what still matters from the earlier notes or summary. Write at most 300 words of plain text, in this order:
- The person: what they said about themselves, their work, people, places, plans and preferences, and how they like to be answered, with every name, number, date and amount exactly as given.
- Facts and decisions they may ask about again.
- Changes made in ToolBelt, a line each, the latest and most important first: the plugin, the row by its full title (with its number when it shows one, "#12 Renew passport") and what changed. Then what was refused or failed, and why.
- Anything left open or promised, with when it was said.
Write dates as dates ("on Monday, December 14"), never "today" or "yesterday": the notes are read days later. Name rows by their titles, never by an id alone. Leave out screen contents that can be read again, greetings and the assistant's phrasing, and drop what no longer matters to keep room for what does.`;

/**
 * The notes as they are, after the conversation in a notes request: the next ones build on them. The
 * person may have edited them on the plugin's Notes page; then what they changed or removed stays so,
 * even when older notes in the conversation say otherwise.
 */
export function currentNotes(text: string, edited: boolean): string {
	const said = edited ? "The person edited them: keep what they wrote, and don't bring back anything they changed or removed, even if older notes in the conversation have it. " : "";
	return `Your current notes, to bring up to date with the conversation above. ${said}Write the whole notes again.\n\n<notes>\n${text.trim()}\n</notes>`;
}
