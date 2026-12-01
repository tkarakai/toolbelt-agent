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
type AnyMessage = Message & { content?: unknown; toolCallId?: string; toolName?: string };

/** The screen a `read_screen` call read: plugin, screen and which copy (the person's, or the agent's acting one). */
function screenOf(args: unknown): string | null {
	const a = (args ?? {}) as { plugin?: unknown; screen?: unknown; acting?: unknown };
	if (typeof a.plugin !== "string") return null;
	return `${a.plugin}\n${typeof a.screen === "string" ? a.screen : ""}\n${a.acting === true ? "acting" : "view"}`;
}

/**
 * Requests leave out a screen read that a later read of the same screen (same plugin, screen and
 * copy) replaced within the same turn (before the person's next message): the newer read shows
 * everything as of later. Agents often read a screen, act on it, and read it again in one turn.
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
		const r = m.role === "toolResult" && m.toolCallId ? reads.get(m.toolCallId) : undefined;
		if (r) latest.set(`${r.turn}\n${r.screen}`, m.toolCallId!);
	}
	let changed = false;
	const out = (messages as AnyMessage[]).map((m) => {
		const r = m.role === "toolResult" && m.toolCallId ? reads.get(m.toolCallId) : undefined;
		if (!r || latest.get(`${r.turn}\n${r.screen}`) === m.toolCallId) return m;
		changed = true;
		const [plugin, name, copy] = r.screen.split("\n");
		return { ...m, content: [{ type: "text", text: `[An earlier read of ${plugin}${name ? ` › ${name}` : ""}${copy === "acting" ? " (your acting copy)" : ""}, left out: a later read of the same screen follows.]` }] } as AnyMessage;
	});
	return (changed ? out : messages) as Message[];
}

/** The conversation as a plain transcript for the summarizer: tool results cut short, thinking left out. */
export function transcript(messages: readonly Message[]): string {
	const lines: string[] = [];
	const text = (c: unknown) => (typeof c === "string" ? c : Array.isArray(c) ? (c as Block[]).filter((b) => b.type === "text").map((b) => b.text ?? "").join("\n") : "");
	for (const m of messages as AnyMessage[]) {
		if (m.role === "user") lines.push(`Person: ${text(m.content)}`);
		else if (m.role === "assistant") {
			const said = text(m.content);
			if (said) lines.push(`Assistant: ${said}`);
			if (Array.isArray(m.content)) for (const b of m.content as Block[]) if (b.type === "toolCall") lines.push(`Assistant called ${b.name}(${JSON.stringify(b.arguments ?? {}).slice(0, 300)})`);
		} else if (m.role === "toolResult") {
			const r = text(m.content).replace(/\s+/g, " ");
			lines.push(`${m.toolName ?? "tool"} returned: ${r.length > 600 ? `${r.slice(0, 600)}…` : r}`);
		}
	}
	return lines.join("\n");
}

export const SUMMARY_PROMPT = `You keep notes for an assistant inside ToolBelt, a Mac app whose plugins show the person's tasks, software updates, processes and more. Summarize the conversation below so the assistant can carry on without it. Write at most 250 words of plain text:
- What the person wants, in their words where it matters.
- What was done: changes made in ToolBelt (plugin, screen, row ids, values), and what was refused or failed.
- Facts found that are still needed (ids, names, counts), and open questions.
Don't include screen contents that can be read again, greetings or the assistant's phrasing.`;
