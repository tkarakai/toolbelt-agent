// The conversation controller: at a pause in the person's speech, a decision model on the person's
// model server (a Jev-style "System One" model, such as Decision 3.0's d3-mini in oMLX) says what
// they just did, given what the voice is doing: a whole request, an unfinished one, more detail
// for the request in progress, "hold on", "stop", talk that isn't for it, "say that again",
// thanks, goodbye, or "are you there?". It returns a probability per option and writes no text.
//
// Pure of the engine: it builds the request and reads the answer. The wording is part of the
// model's input and was chosen by measurement: asking what the person said scored far better than
// asking what the assistant should do. Change it only with the evaluation at hand.
import type { SpeechServer } from "./speech.ts";

export const DECISIONS = ["act", "wait", "amend", "hold", "stop", "ignore", "repeat", "thanks", "bye", "checkin"] as const;
export type DecisionLabel = (typeof DECISIONS)[number];

/** What the voice is doing as the person pauses. */
export type Doing = { kind: "idle" } | { kind: "working" } | { kind: "speaking"; said: string };
/** The moment to judge: the last lines of the conversation ("Person: …", "Assistant: …"), what the voice is doing, the person's words so far. */
export type Moment = { history: string[]; doing: Doing; said: string };
export type Decision = { label: DecisionLabel; p: number; probabilities: Record<DecisionLabel, number>; ms: number };
export type Controller = { decide(m: Moment, signal?: AbortSignal): Promise<Decision> };

const INSTRUCTIONS = "A person is talking to a voice assistant that manages their tasks, lists and projects. The words come from speech recognition and may have errors. Which best describes what the person just said?";
const CRITERIA: Record<DecisionLabel, string> = {
	act: "A complete request or question, or a complete answer to the assistant's question",
	wait: "Unfinished: the sentence trails off, something essential is missing (a task with no name), or it only leads up to what they'll say next",
	amend: "More detail for the request the assistant is working on right now",
	hold: "Telling the assistant to wait, be quiet or listen",
	stop: "Cancelling or rejecting what the assistant is doing or saying",
	ignore: "Not meant for the assistant: mm-hm or okay while it talks, words to someone else, the assistant's own words echoed back, or nonsense from mishearing",
	repeat: "Didn't hear the assistant's last answer and wants it said again",
	thanks: "Thanking the assistant, with nothing more to ask right now",
	bye: "Ending the conversation: goodbye, that's all, they're done",
	checkin: "Asking whether the assistant is there, heard them, or what it is doing",
};

/** How much of the conversation the model reads. It rereads everything on every call (about 1 ms a token), and more history didn't make it more accurate. */
export const HISTORY_LINES = 4;
const LINE_CHARS = 300;

const clip = (s: string) => (s.length > LINE_CHARS ? `${s.slice(0, LINE_CHARS)}…` : s);

/** The state the model reads. */
export function stateText(m: Moment): string {
	const history = m.history.slice(-HISTORY_LINES).map(clip);
	const last = history.at(-1);
	const doing =
		m.doing.kind === "working"
			? "The assistant is working on the person's last request and hasn't answered yet."
			: m.doing.kind === "speaking"
				? `The assistant is speaking right now. So far it has said: "${clip(m.doing.said)}"`
				: !history.length
					? "The assistant is listening. Nothing has been said yet."
					: last!.startsWith("Assistant:")
						? "The assistant finished speaking and is listening."
						: "The assistant is listening.";
	return `${history.length ? `Conversation so far:\n${history.join("\n")}\n\n` : ""}Now: ${doing}\nThe person says: "${m.said}"`;
}

export function request(model: string, m: Moment) {
	return { model, state: stateText(m), questions: { turn: { type: "choice", instructions: INSTRUCTIONS, criteria: CRITERIA } } };
}

/** Reads a System One answer; throws when it isn't one. */
export function parse(body: unknown, ms: number): Decision {
	const a = (body as { answers?: { turn?: { choice?: string; probabilities?: Record<string, number> } } })?.answers?.turn;
	const label = a?.choice as DecisionLabel | undefined;
	if (!a || !label || !DECISIONS.includes(label) || !a.probabilities) throw new Error("The decision model's answer wasn't a decision.");
	const probabilities = Object.fromEntries(DECISIONS.map((d) => [d, a.probabilities![d] ?? 0])) as Record<DecisionLabel, number>;
	return { label, p: probabilities[label], probabilities, ms };
}

/** A controller on the model server's /v1/systemone. */
export function serverController(s: SpeechServer, model: string, timeoutMs = 2500): Controller {
	return {
		async decide(m, signal) {
			const t0 = performance.now();
			const r = await fetch(`${s.url}/systemone`, {
				method: "POST",
				headers: { "Content-Type": "application/json", ...(s.key ? { Authorization: `Bearer ${s.key}` } : {}) },
				body: JSON.stringify(request(model, m)),
				signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]) : AbortSignal.timeout(timeoutMs),
			});
			if (!r.ok) throw new Error(`The model server answered ${r.status} for the decision model.`);
			return parse(await r.json(), performance.now() - t0);
		},
	};
}

/** The decision model to use among the server's models: d3-mini (the one measured), else none. */
export function pickDecisionModel(ids: string[]): string | null {
	return ids.find((id) => /^d3-mini\b/i.test(id)) ?? ids.find((id) => /(^|[/_-])d3-mini/i.test(id)) ?? null;
}

export async function decisionModel(s: SpeechServer): Promise<string | null> {
	const r = await fetch(`${s.url}/models`, { headers: s.key ? { Authorization: `Bearer ${s.key}` } : {}, signal: AbortSignal.timeout(5000) });
	if (!r.ok) return null;
	const j = (await r.json()) as { data?: { id?: string }[] };
	return pickDecisionModel((j.data ?? []).map((m) => m.id ?? "").filter(Boolean));
}

/**
 * Below this, a decision that would leave the person's words unanswered (stop, ignore, hold,
 * repeat, thanks, bye, checkin) isn't gone by: the agent gets the words. A wrong "thanks" or
 * "goodbye" drops what the person said, and in real conversations the model was this unsure
 * (0.26–0.72) nearly every time it did that; the agent can tell thanks from a request.
 */
export const SURE = 0.75;

type Outcome = { kind: "request" | "stop" | "backchannel" | "repeat" | "thanks" | "closing" | "check-in"; joins?: true; hold?: true; /** Not sure enough of something else: sent to the agent. */ unsure?: true };

/**
 * What the engine does with a decision. `joins`: the words go with the request in progress.
 * `hold`: the voice stops talking and listens. A turn that ended while the model still said
 * "wait" (a long silence) goes to the agent, which asks for what's missing.
 */
export function heardFrom(d: Decision, c: { canRepeat: boolean; speaking: boolean }): Outcome {
	if (d.label === "act" || d.label === "wait") return { kind: "request" };
	if (d.label === "amend") return { kind: "request", joins: true };
	if (d.p < SURE) return { kind: "request", unsure: true };
	switch (d.label) {
		case "hold":
			return c.speaking ? { kind: "check-in", hold: true } : { kind: "backchannel", hold: true };
		case "stop":
			return { kind: "stop" };
		case "ignore":
			return { kind: "backchannel" };
		case "repeat":
			return c.canRepeat ? { kind: "repeat" } : { kind: "request" };
		case "thanks":
			return { kind: "thanks" };
		case "bye":
			return { kind: "closing" };
		case "checkin":
			return { kind: "check-in" };
	}
}
