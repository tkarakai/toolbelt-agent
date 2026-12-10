import { describe, expect, test } from "bun:test";
import { decide, type Moment } from "../src/voice/decide";
import { INTENTS, type Intent, type IntentResult } from "../src/voice/intent";
import { heardAs } from "../src/voice/text";

const said = (label: Intent, p: number): IntentResult => ({ label, p, probs: Object.fromEntries(INTENTS.map((k) => [k, k === label ? p : (1 - p) / 10])) as IntentResult["probs"], ms: 1 });
const at = (o: Partial<Moment> = {}): Moment => ({ speaking: false, busy: false, asked: false, canRepeat: true, words: 2, ...o });
const kind = (text: string, label: Intent, p: number, o: Partial<Moment> = {}) => decide(heardAs(text, { asked: o.asked }), said(label, p), at(o)).kind;

describe("what to do with a turn", () => {
	test("without the classifier, the word rules decide", () => {
		expect(decide(heardAs("Yeah."), null, at()).kind).toBe("backchannel");
		expect(decide(heardAs("Shut up."), null, at({ speaking: true })).kind).toBe("request");
	});

	test("the stop words and silence are the rules', whatever the classifier says", () => {
		expect(kind("Stop.", "request", 0.99, { speaking: true })).toBe("stop");
		expect(decide(heardAs(""), said("request", 0.99), at()).kind).toBe("empty");
	});

	test("over its voice, pushing back stops it; a long request stays a request unless it's clearly a stop", () => {
		expect(kind("Shut up.", "stop", 0.45, { speaking: true, busy: true, words: 2 })).toBe("stop");
		expect(kind("No no no.", "deny", 0.6, { speaking: true, busy: true, words: 3 })).toBe("stop");
		expect(kind("Stop, I want to change the date to Friday.", "stop", 0.6, { speaking: true, busy: true, words: 9 })).toBe("request");
		expect(kind("Shut up, shut up, just listen to me.", "stop", 0.8, { speaking: true, busy: true, words: 7 })).toBe("stop");
		expect(kind("Okay, I get it, stop now.", "stop", 0.5, { speaking: true, busy: true, words: 6 })).toBe("stop");
		// "No" to a question it asked is an answer, even over its voice.
		expect(kind("No, don't.", "deny", 0.9, { speaking: true, busy: true, asked: true })).toBe("request");
	});

	test("“stop” with nothing going on is about something else", () => {
		expect(kind("Stop the timer.", "stop", 0.7)).toBe("request");
		expect(kind("Cancel it.", "stop", 0.7, { busy: true })).toBe("stop");
	});

	test("a request the rules hear needs a confident classifier to be dropped", () => {
		expect(kind("Kids, time for bed.", "aside", 0.6)).toBe("request");
		expect(kind("Kids, time for bed.", "aside", 0.7)).toBe("aside");
		expect(kind("I didn't get that.", "repeat", 0.55)).toBe("request");
		expect(kind("I didn't get that.", "repeat", 0.65)).toBe("repeat");
	});

	test("yes and no answer a question it asked; otherwise they're listening", () => {
		expect(kind("Yeah, go for it.", "affirm", 0.9, { asked: true })).toBe("request");
		expect(kind("Yeah, go for it.", "affirm", 0.9)).toBe("backchannel");
	});

	test("thanks and goodbye once it's done; while it works, both mean go on", () => {
		expect(kind("Thanks a lot.", "thanks", 0.9)).toBe("thanks");
		expect(kind("Thanks a lot.", "thanks", 0.9, { busy: true })).toBe("backchannel");
		expect(kind("That's all.", "closing", 0.9)).toBe("closing");
		expect(kind("That's all I had.", "closing", 0.55, { busy: true, words: 4 })).toBe("backchannel");
	});

	test("say that again, when there's something to say and it isn't working", () => {
		expect(kind("Say that again.", "repeat", 0.9)).toBe("repeat");
		expect(kind("Say that again.", "repeat", 0.9, { canRepeat: false })).toBe("request");
		expect(kind("Say that again.", "repeat", 0.9, { busy: true })).toBe("request");
	});

	test("calling it is a check-in; a confident request beats the rules' backchannel or check-in", () => {
		expect(kind("Listen to me.", "attention", 0.7, { speaking: true, busy: true })).toBe("check-in");
		expect(kind("Hello?", "request", 0.85)).toBe("request");
		expect(kind("Hello?", "request", 0.6)).toBe("check-in");
	});
});
