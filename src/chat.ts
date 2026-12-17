// The conversation as the floating window shows it: the person's questions, the agent's answers
// as they stream in, its thoughts, and its tool calls with their state and when they started.
// Pure: it only turns ACP session updates into `Message`s. (A ToolBelt without
// `ui.conversation-steps` gets them without thoughts or tool status: `ui.ts`.)
import type { Message, ToolStatus } from "@toolbelt/sdk";
import type { SessionUpdate, ToolCall } from "./acp";

/**
 * The person's messages and the agent's answers shown at first, and how many more each "Show
 * earlier" adds: the steps between them don't count. Long chats stay small to render.
 */
export const VISIBLE_TURNS = 40;
const DETAIL_LIMIT = 4000;

/** What a tool call shows while ToolBelt waits for the person to answer its approval dialog. */
export const WAITING = "Waiting for your approval in ToolBelt";
/**
 * ToolBelt's tools that may ask the person first (a change, something outside ToolBelt, or showing a
 * screen without a grant). `change` is the one ToolBelt lists; the three it replaced still run when
 * an agent calls them by name.
 */
export const APPROVAL_TOOLS = new Set(["change", "run_action", "fill_form", "run_batch", "show_screen"]);

/** The waiting message an update relays from ToolBelt's MCP progress (`_meta.toolbelt.progress`), if any. */
function progressOf(update: unknown): string | null {
	const p = (update as { _meta?: { toolbelt?: { progress?: unknown } } })?._meta?.toolbelt?.progress;
	return typeof p === "string" && p.trim() ? p.trim().slice(0, 200) : null;
}

export class Chat {
	readonly messages: Message[];
	/** A chat to continue, with its saved messages. */
	constructor(messages: Message[] = []) {
		this.messages = messages.map((m) => ({ ...m, ...(m.tool ? { tool: { ...m.tool } } : {}) }));
	}
	/**
	 * Tool call id → its message, what's known about the call so far, and, while ToolBelt waits for
	 * the person's approval, what to show instead of "running…".
	 */
	private tools = new Map<string, { message: Message; call: ToolCall; waiting?: string }>();
	/** The answer being streamed, if any. */
	private answer: Message | null = null;
	/** The thought being streamed, if any. */
	private thought: Message | null = null;

	/** The person's question; `spoken` when they said it out loud (voice). */
	user(text: string, spoken = false) {
		this.answer = null;
		this.messages.push({ role: "user", author: spoken ? "You · spoken" : "You", text, at: Date.now() });
	}

	/**
	 * An answer the person cut short by talking over it (voice): what they heard stays as it was,
	 * then a ⏸ where they cut in, then what wasn't said, in italics, to read back. `spoken` is what
	 * the voice said of the turn, which can start in an earlier message (before a tool call). The
	 * agent keeps its full answer in its own history.
	 */
	cut(spoken: string) {
		const last = [...this.messages].reverse().find((m) => m.role === "assistant" || m.role === "user");
		if (!last || last.role !== "assistant") return;
		this.answer = null;
		const text = last.text.trim();
		if (!text) {
			last.text = "*(interrupted before it spoke)*";
			return;
		}
		const at = spokenUpTo(text, spoken);
		const heard = text.slice(0, at).trimEnd();
		const rest = text.slice(at).trim();
		const unsaid = rest.split("\n").map((line) => (line.trim() ? `*${line.trim()}*` : "")).join("\n");
		last.text = [heard, "⏸", unsaid].filter(Boolean).join(rest.includes("\n") && heard ? "\n\n" : " ");
	}

	/** Takes back the person's last question and what followed it (voice: they carried on, so it's asked again whole). */
	retract() {
		let at = -1;
		for (let i = this.messages.length - 1; i >= 0; i--) if (this.messages[i]!.role === "user") {
			at = i;
			break;
		}
		if (at < 0) return;
		this.messages.splice(at);
		this.answer = null;
	}

	system(text: string) {
		this.answer = null;
		this.messages.push({ role: "system", text });
	}

	/** A notice just before the person's last question (where a new session starts), else at the end. */
	noteBefore(m: Message) {
		if (this.messages.at(-1)?.role === "user") this.messages.splice(this.messages.length - 1, 0, m);
		else this.messages.push(m);
	}

	/** Applies one `session/update`. Returns whether anything visible changed. */
	apply(update: SessionUpdate): boolean {
		switch (update.sessionUpdate) {
			case "agent_message_chunk": {
				const text = textOf((update as { content?: unknown }).content);
				if (!text) return false;
				this.thought = null;
				if (!this.answer) {
					this.answer = { role: "assistant", text: "", at: Date.now() };
					this.messages.push(this.answer);
				}
				this.answer.text += text;
				return true;
			}
			case "agent_thought_chunk": {
				const text = textOf((update as { content?: unknown }).content);
				if (!text) return false;
				this.answer = null;
				if (!this.thought) {
					this.thought = { role: "thought", text: "", at: Date.now() };
					this.messages.push(this.thought);
				}
				this.thought.text += text;
				return true;
			}
			case "tool_call": {
				const call = update as unknown as ToolCall;
				this.answer = null;
				this.thought = null;
				const waiting = progressOf(update) ?? undefined;
				const message: Message = { role: "tool", text: summary(call, waiting), at: Date.now(), tool: { name: toolName(call), ...detail(call), status: statusOf(call, waiting) } };
				this.tools.set(call.toolCallId, { message, call: { ...call }, ...(waiting ? { waiting } : {}) });
				this.messages.push(message);
				return true;
			}
			case "tool_call_update": {
				const call = update as unknown as ToolCall;
				const known = this.tools.get(call.toolCallId);
				if (!known) return false;
				known.call = { ...known.call, ...strip(call) };
				known.waiting = settled(known.call) ? undefined : (progressOf(update) ?? known.waiting);
				known.message.text = summary(known.call, known.waiting);
				known.message.tool = { name: toolName(known.call), ...detail(known.call), status: statusOf(known.call, known.waiting) };
				return true;
			}
			default:
				return false; // plans, usage: not shown
		}
	}

	/** The answer is complete: the next chunk starts a new message. Nothing waits any more. */
	settle() {
		this.answer = null;
		this.thought = null;
		for (const known of this.tools.values()) {
			if (!known.waiting) continue;
			known.waiting = undefined;
			known.message.text = summary(known.call);
			known.message.tool = { ...known.message.tool!, status: statusOf(known.call) };
		}
	}

	/**
	 * A ToolBelt call that may need the person's approval (`APPROVAL_TOOLS`) is still running:
	 * for agents that don't relay ToolBelt's progress, it shows as waiting for their approval.
	 * Returns whether anything visible changed.
	 */
	markWaiting(toolCallId: string): boolean {
		const known = this.tools.get(toolCallId);
		if (!known || known.waiting || settled(known.call) || !APPROVAL_TOOLS.has(toolName(known.call))) return false;
		known.waiting = WAITING;
		known.message.text = summary(known.call, known.waiting);
		known.message.tool = { ...known.message.tool!, status: "waiting" };
		return true;
	}

	/** Whether a tool call is waiting for the person's approval in ToolBelt. */
	get waiting(): boolean {
		for (const known of this.tools.values()) if (known.waiting) return true;
		return false;
	}

	/**
	 * What to render: the last `turns` messages from the person or the agent, with the steps
	 * between them, and how many such messages come before (`hidden`).
	 */
	visible(turns = VISIBLE_TURNS): { messages: Message[]; hidden: number } {
		return visibleOf(this.messages, turns);
	}

	/** The last thing the agent said, for the ask bar's one-line summary. */
	lastAnswer(): string | null {
		for (let i = this.messages.length - 1; i >= 0; i--) if (this.messages[i].role === "assistant" && this.messages[i].text.trim()) return this.messages[i].text;
		return null;
	}

	/**
	 * The conversation so far as plain text, for an agent that can't reopen its own session: the
	 * person's questions and the answers, newest kept when it's longer than `limit` characters.
	 */
	transcript(limit = 8000): string {
		const lines: string[] = [];
		let size = 0;
		for (let i = this.messages.length - 1; i >= 0; i--) {
			const m = this.messages[i];
			if (m.role !== "user" && m.role !== "assistant") continue;
			const when = m.at ? ` (${new Date(m.at).toLocaleString("en-US", { weekday: "short", month: "short", day: "numeric", hour: "numeric", minute: "2-digit" })})` : "";
			const line = `${m.role === "user" ? "Person" : "You"}${when}: ${m.text.trim()}`;
			if (size + line.length > limit) {
				if (!lines.length) lines.unshift(`${line.slice(0, limit)}…`);
				break;
			}
			lines.unshift(line);
			size += line.length + 2;
		}
		return lines.join("\n\n");
	}

	get empty() {
		return this.messages.length === 0;
	}
}

/** `Chat.visible` of any messages (the ongoing conversation's, with older parts loaded before them). */
/**
 * Where what was said ends in `text`: after the most of its first words that are the last words of
 * `spoken` (which can start in an earlier message). 0 when none of it was said here.
 */
export function spokenUpTo(text: string, spoken: string): number {
	const key = (w: string) => w.toLowerCase().replace(/[^\p{L}\p{N}]/gu, "");
	const tokens = [...text.matchAll(/\S+/g)].map((m) => ({ key: key(m[0]), end: m.index + m[0].length }));
	const words = tokens.filter((w) => w.key);
	const said = (spoken.match(/\S+/g) ?? []).map(key).filter(Boolean);
	for (let k = Math.min(words.length, said.length); k > 0; k--) {
		if (!words.slice(0, k).every((w, i) => w.key === said[said.length - k + i])) continue;
		// A dash or ellipsis right after the last word was said with it.
		let i = tokens.indexOf(words[k - 1]!);
		while (tokens[i + 1] && !tokens[i + 1]!.key) i++;
		return tokens[i]!.end;
	}
	return 0;
}

export function visibleOf(messages: readonly Message[], turns = VISIBLE_TURNS): { messages: Message[]; hidden: number } {
	const copy = (m: Message): Message => ({ ...m, ...(m.tool ? { tool: { ...m.tool } } : {}) });
	const isTurn = (m: Message) => m.role === "user" || m.role === "assistant";
	let from = messages.length;
	for (let seen = 0; from > 0 && seen < turns; ) if (isTurn(messages[--from]!)) seen++;
	const hidden = messages.slice(0, from).filter(isTurn).length;
	return { messages: (hidden ? messages.slice(from) : messages).map(copy), hidden };
}

function strip(call: ToolCall): Partial<ToolCall> {
	return Object.fromEntries(Object.entries(call).filter(([k, v]) => v !== undefined && v !== null && k !== "sessionUpdate")) as Partial<ToolCall>;
}

function textOf(content: unknown): string {
	const c = content as { type?: string; text?: string } | undefined;
	return c?.type === "text" && typeof c.text === "string" ? c.text : "";
}

/** `mcp__toolbelt__read_screen` → `read_screen`: the agent's tool, without its server prefix. */
export function toolName(call: Partial<ToolCall>): string {
	const raw = call.name || call.title || call.kind || "tool";
	return raw.replace(/^mcp__toolbelt__/, "").replace(/^toolbelt[.:/]/, "");
}

const settled = (call: Partial<ToolCall>) => call.status === "completed" || call.status === "failed";

/** A call's state for the chat: waiting for the person's approval, running, done or failed. */
function statusOf(call: Partial<ToolCall>, waiting?: string): ToolStatus {
	if (call.status === "failed") return "failed";
	if (call.status === "completed") return "done";
	return waiting ? "waiting" : "running";
}

/** What a ToolBelt call was about, from its input: "ontrack · today", "overdue roofer". */
const ABOUT = ["plugin", "screen", "query", "action", "form"];
function about(call: Partial<ToolCall>): string {
	const input = call.rawInput;
	if (!input || typeof input !== "object") return "";
	const values = ABOUT.map((k) => (input as Record<string, unknown>)[k]).filter((v): v is string => typeof v === "string" && !!v.trim());
	return values.join(" · ").slice(0, 120);
}

function summary(call: Partial<ToolCall>, waiting?: string): string {
	const parts: string[] = [];
	const title = call.title && call.title !== call.name ? call.title.replace(/^mcp__toolbelt__/, "") : "";
	const hint = about(call);
	if (hint) parts.push(hint);
	else if (title && title !== toolName(call)) parts.push(title);
	if (call.status === "failed") parts.push("failed");
	else if (call.status === "completed") parts.push("done");
	else parts.push(waiting ? `${waiting.replace(/[.…]+$/, "")}…` : "running…");
	return parts.join(" · ");
}

function detail(call: Partial<ToolCall>): { detail?: string } {
	const sections: string[] = [];
	if (call.rawInput !== undefined && call.rawInput !== null) sections.push(stringify(call.rawInput));
	const output = call.rawOutput ?? contentText(call.content);
	if (output) sections.push(`→ ${typeof output === "string" ? output : stringify(output)}`);
	const text = sections.join("\n");
	return text ? { detail: text.length > DETAIL_LIMIT ? `${text.slice(0, DETAIL_LIMIT)}…` : text } : {};
}

function contentText(content: unknown[] | null | undefined): string {
	if (!Array.isArray(content)) return "";
	return content
		.map((c) => {
			const inner = (c as { content?: unknown }).content ?? c;
			return textOf(inner);
		})
		.filter(Boolean)
		.join("\n");
}

function stringify(value: unknown): string {
	if (typeof value === "string") return value;
	try {
		return JSON.stringify(value, null, 2);
	} catch {
		return String(value);
	}
}
