// What to do with a turn, from what the word rules make of it (`heardAs`), what the turn classifier
// says it is (`intent.ts`) and the moment: whether the voice is talking, the agent is working, the
// voice just asked a question. Pure. The classifier is trusted only when it's confident, and more so
// before it drops what the rules take for a request: a request missed is worse than a stray answer.
import type { Intent, IntentResult } from "./intent.ts";
import type { Heard } from "./text.ts";

export type Moment = {
	/** The voice is talking (or the speech began over it). */
	speaking: boolean;
	/** The agent is working on a turn. */
	busy: boolean;
	/** The voice's last words the person heard ended in a question. */
	asked: boolean;
	/** There's an answer to say again. */
	canRepeat: boolean;
	/** How many words the turn has. */
	words: number;
};

/** How sure the classifier must be to overrule the rules' "request", by kind. */
export const OVERRULE: Record<Exclude<Intent, "request">, number> = {
	stop: 0.6,
	attention: 0.6,
	affirm: 0.55,
	deny: 0.55,
	backchannel: 0.6,
	thanks: 0.7,
	closing: 0.6,
	repeat: 0.6,
	aside: 0.85,
	filler: 0.6,
};
/** Over its voice, how sure it must be that a turn pushes back to stop it: a short one, any. */
export const PUSHBACK_SHORT = 0.4;
/** A short turn: "Okay, I get it, stop." */
export const SHORT_WORDS = 6;
export const PUSHBACK_SURE = 0.75;
/** How sure it must be to act on a kind the rules didn't call a request (they said "um", "yeah", a lone word). */
export const CONFIDENT = 0.5;

export function decide(rules: Heard, m: IntentResult | null, at: Moment): Heard {
	// Nothing heard, or a word that always stops: the rules have it.
	if (!m || rules.kind === "empty" || rules.kind === "stop") return rules;
	const label = m.label;
	const why = (kind: Heard["kind"], reason: string): Heard => ({ kind, reason: `${reason} (${label} ${m.p.toFixed(2)})` });
	if (label === "request") {
		// The rules' doubts about a lone word or a cut-off phrase stand; a confident request beats
		// their "acknowledges" or "checks in" ("Okay, add bread" isn't a backchannel).
		if ((rules.kind === "backchannel" || rules.kind === "check-in") && m.p >= 0.8) return why("request", "asks something");
		return rules;
	}
	// Talking over the voice, pushing back stops it: stopping is harmless, talking on isn't. A short
	// turn needs less certainty ("Hush now."); a longer turn the rules take for a request is one
	// unless the classifier is sure ("Stop, I want Friday" is answered, which stops it too).
	const pushback = label === "stop" || label === "closing" || (label === "deny" && !at.asked);
	if (at.speaking && pushback) return m.p >= PUSHBACK_SURE || (at.words <= SHORT_WORDS && m.p >= PUSHBACK_SHORT) || (rules.kind !== "request" && m.p >= CONFIDENT) ? why("stop", "pushes back while it talks") : rules;
	// While it works, a few words of thanks or "that's everything" mean go on: taken for a request,
	// they'd stop its work to start over.
	if (at.busy && !at.speaking && (label === "closing" || label === "thanks") && at.words <= 4 && m.p >= CONFIDENT) return why("backchannel", "done talking, it works on");
	const bar = rules.kind === "request" ? OVERRULE[label] : CONFIDENT;
	if (m.p < bar) return rules;
	switch (label) {
		case "stop":
			// Nothing to stop: it's about something else ("Stop the timer").
			return at.busy ? why("stop", "means stop") : rules;
		case "attention":
			return why("check-in", "wants its attention");
		case "affirm":
		case "deny":
		case "backchannel":
			// Yes or no to a question it heard is an answer; otherwise it's just listening.
			return at.asked ? why("request", "answers the question asked") : why("backchannel", "acknowledges, asks nothing");
		case "thanks":
			return at.busy ? why("backchannel", "thanks while it works") : why("thanks", "says thanks");
		case "closing":
			// "That's all I've got" while it works means go ahead, not goodbye.
			return at.busy ? why("backchannel", "done talking, it works on") : why("closing", "is done");
		case "repeat":
			return at.canRepeat && !at.busy ? why("repeat", "asks to hear it again") : rules;
		case "aside":
			return why("aside", "said to someone else");
		case "filler":
			return why("filler", "thinks aloud");
	}
}
