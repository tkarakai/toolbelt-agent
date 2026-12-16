// Whether an answer stopped to ask the person something. A small model with thinking off writes a
// question ("Should its subtasks go too, or stay?") and then makes the change anyway in the same
// answer, picking the answer itself. Before a change runs, the text the answer wrote since the
// person spoke (since its last change) is judged: a question the person must answer first stops the
// answer there, unsent, so the person answers it.
//
// The judge is the decision model on the person's model server (Decision 3.0's d3-mini in oMLX, as
// the voice controller uses), asked one choice question; without one, or when it doesn't answer in
// time, a rule: the text ends with a question. The model tells a question that waits for an answer
// from one it answers itself ("Why is it blocked? Because…") and from an offer of something extra,
// and catches one without a question mark ("Let me know whether they should go too"). The wording
// and `ASKS_AT` were chosen by measurement: change them only with the evaluation at hand.
import { pickDecisionModel } from "../voice/controller";

export type AskServer = { url: string; key: string };

export const ASK_KINDS = ["asks", "offers", "tells"] as const;
export type AskKind = (typeof ASK_KINDS)[number];

const INSTRUCTIONS = "An assistant that manages a person's tasks and lists is in the middle of answering them, and is about to make a change. Which best describes what the assistant has written so far in this answer?";
const CRITERIA: Record<AskKind, string> = {
	asks: "Asks the person for something it needs before going on: missing information, or which of several choices they want",
	offers: "Offers to do something more that the person didn't ask for, or asks whether they want more",
	tells: "Says what it is doing or has done, or answers; it asks the person nothing",
};

/**
 * How sure "asks" must be to stop the change. Questions that waited for an answer scored 0.84 and
 * more (0.84 with "I'll find the task first." before it); an offer made before the change asked
 * for, up to 0.76; the model's narration ("Let me find that task first"), up to 0.37.
 */
export const ASKS_AT = 0.8;

/** Each part of what the model reads, at most this long: the end of the text is kept, where a question is. */
const CHARS = 600;
const clip = (s: string, end = false) => (s.length <= CHARS ? s : end ? `…${s.slice(-CHARS)}` : `${s.slice(0, CHARS)}…`);

export type AskVerdict = { asks: boolean; by: "model" | "rule"; kind?: AskKind; p?: number; ms: number };

/** The request to the decision model's `/systemone`. */
export function askRequest(model: string, person: string, written: string) {
	return {
		model,
		state: `The person said: "${clip(person)}"\nThe assistant has written: "${clip(written, true)}"`,
		questions: { kind: { type: "choice", instructions: INSTRUCTIONS, criteria: CRITERIA } },
	};
}

/** Reads the decision model's answer; throws when it isn't one. */
export function parseAsk(body: unknown, ms: number): AskVerdict {
	const a = (body as { answers?: { kind?: { choice?: string; probabilities?: Record<string, number> } } })?.answers?.kind;
	const kind = a?.choice as AskKind | undefined;
	if (!kind || !ASK_KINDS.includes(kind) || !a?.probabilities) throw new Error("The decision model's answer wasn't a choice.");
	const p = a.probabilities.asks ?? 0;
	return { asks: kind === "asks" && p >= ASKS_AT, by: "model", kind, p, ms };
}

/** The rule without a decision model: the text's last sentence is a question. */
export function endsWithQuestion(text: string): boolean {
	return /\?["'”’)\]\s]*$/.test(text.trim());
}

/** The judge, for one agent: finds the server's decision model once, and falls back to the rule. */
export class AskJudge {
	/** The decision model's id; null when the server has none; undefined until looked up. */
	private model: string | null | undefined;

	constructor(
		private readonly server: AskServer,
		private readonly o: { timeoutMs?: number; fetch?: typeof fetch } = {},
	) {}

	private headers(extra: Record<string, string> = {}) {
		return { ...(this.server.key ? { Authorization: `Bearer ${this.server.key}` } : {}), ...extra };
	}

	private async decisionModel(): Promise<string | null> {
		if (this.model !== undefined) return this.model;
		const f = this.o.fetch ?? fetch;
		const r = await f(`${this.server.url}/models`, { headers: this.headers(), signal: AbortSignal.timeout(5000) });
		// A server that can't list its models has no decision model this agent can find; asked again by the next agent.
		if (!r.ok) return (this.model = null);
		const j = (await r.json()) as { data?: { id?: string }[] };
		return (this.model = pickDecisionModel((j.data ?? []).map((m) => m.id ?? "").filter(Boolean)));
	}

	/** Whether `written`, the answer so far, asks the person something they must answer before the change. */
	async judge(person: string, written: string): Promise<AskVerdict> {
		const t0 = performance.now();
		const rule = (): AskVerdict => ({ asks: endsWithQuestion(written), by: "rule", ms: performance.now() - t0 });
		try {
			const model = await this.decisionModel();
			if (!model) return rule();
			const f = this.o.fetch ?? fetch;
			const r = await f(`${this.server.url}/systemone`, {
				method: "POST",
				headers: this.headers({ "Content-Type": "application/json" }),
				body: JSON.stringify(askRequest(model, person, written)),
				signal: AbortSignal.timeout(this.o.timeoutMs ?? 2500),
			});
			if (!r.ok) return rule();
			return parseAsk(await r.json(), performance.now() - t0);
		} catch {
			return rule();
		}
	}
}

type Block = { type: string; text?: string; name?: string; id?: string };
type Message = { role?: string; content?: unknown; toolCallId?: string; isError?: boolean };

const blocks = (m: Message): Block[] => (Array.isArray(m.content) ? (m.content as Block[]) : typeof m.content === "string" ? [{ type: "text", text: m.content }] : []);

/**
 * What the answer wrote before the call `callId`: the text of its messages since the person's last
 * one, from after the last message that made a change (what it wrote before a change it made is
 * settled; a change that was refused or not sent made none), through the message that makes this call. `messages` are the conversation's, oldest
 * first; `changing` names the tools that change something. Undefined when the call isn't there.
 */
export function writtenBefore(messages: Message[], callId: string, changing: ReadonlySet<string>): string | undefined {
	let at = -1;
	for (let i = messages.length - 1; i >= 0; i--) {
		if (blocks(messages[i]).some((b) => b.type === "toolCall" && b.id === callId)) {
			at = i;
			break;
		}
	}
	if (at < 0) return undefined;
	let start = at;
	while (start > 0 && messages[start - 1].role !== "user") start--;
	const failed = new Set(messages.slice(start, at).filter((m) => m.role === "toolResult" && m.isError && m.toolCallId).map((m) => m.toolCallId!));
	const parts: string[] = [];
	for (let i = start; i <= at; i++) {
		const m = messages[i];
		if (m.role !== "assistant") continue;
		const content = blocks(m);
		const text = content
			.filter((b) => b.type === "text")
			.map((b) => b.text ?? "")
			.join("")
			.trim();
		if (text) parts.push(text);
		if (i < at && content.some((b) => b.type === "toolCall" && changing.has(b.name ?? "") && !failed.has(b.id ?? ""))) parts.length = 0;
	}
	return parts.join("\n\n");
}

/** What the model's change call gets instead of a result when the answer stops at its question. */
export const ASKED_FIRST = "Not sent: you asked the person a question in this answer, so the change waits for their answer. Nothing was changed. Stop here; when they answer, make the change their answer asks for.";
