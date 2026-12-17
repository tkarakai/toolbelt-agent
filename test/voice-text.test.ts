import { describe, expect, test } from "bun:test";
import { echoes, heardAs, PhraseSplitter, textCompleteness, waitAfterPause, wer } from "../src/voice/text";
import { speakable } from "../src/voice/speakable";

test("WER ignores case, punctuation and number words", () => {
	expect(wer("Is anything running on port three thousand?", "is anything running on port 3 thousand")).toBe(0);
	expect(wer("What's overdue in OnTrack?", "what's overdue in on track")).toBe(0);
	expect(wer("What plugins does ToolBelt have installed?", "What plug-ins does tool belt have installed?")).toBe(0);
	expect(wer("twenty one tasks", "21 tasks")).toBe(0);
	expect(wer("What's overdue in OnTrack?", "What's overdoing on track?")).toBeCloseTo(2 / 4);
});

test("phrases start early and break at sentences and clauses", () => {
	const s = new PhraseSplitter();
	const out: string[] = [];
	for (const tok of "Sure. You have three overdue tasks, and the oldest one is the tax filing from last Monday. Want the list?".split(/(?<= )/)) out.push(...s.push(tok));
	out.push(...s.flush());
	expect(out[0]).toBe("Sure.");
	expect(out).toContain("Want the list?");
	expect(out.join(" ")).toBe("Sure. You have three overdue tasks, and the oldest one is the tax filing from last Monday. Want the list?");
});

test("decimals and abbreviations don't end a phrase", () => {
	const s = new PhraseSplitter({ firstMinChars: 1 });
	const out = [...s.push("Version 3.5 is out, e.g. for Bun users. "), ...s.flush()];
	expect(out[0]).toBe("Version 3.5 is out, e.g. for Bun users.");
});

test("speakable text drops markdown", () => {
	expect(speakable("**Three** tasks:\n- `tax` filing\n- [docs](http://x)")).toBe("Three tasks: tax filing, docs");
});

test("\"No.\" before a number doesn't end a phrase, even before the number has streamed in", () => {
	const s = new PhraseSplitter({ firstMinChars: 1 });
	const out = [...s.push("Fine. A fresh No. "), ...s.push("2 is ready. "), ...s.flush()];
	expect(out).toEqual(["Fine.", "A fresh No. 2 is ready."]);
	const t = new PhraseSplitter({ firstMinChars: 1 });
	expect([...t.push("I said No. Then left. "), ...t.flush()]).toEqual(["I said No.", "Then left."]);
});

describe("heardAs", () => {
	const kind = (t: string, ctx = {}) => heardAs(t, ctx).kind;
	test("fillers and backchannels from the lab are not requests", () => {
		for (const t of ["Um", "Mm.", "Mm-hmm.", "Ha ha.", "Yeah.", "Well yeah.", "Sure.", "Right.", "Sorry.", "That's cool.", "Oui.", "Okay."]) expect([t, kind(t)]).not.toEqual([t, "request"]);
	});
	test("lone words and cut-off fragments", () => {
		expect(kind("Thing.")).toBe("fragment");
		expect(kind("If I")).toBe("fragment");
		expect(kind("And M")).toBe("fragment"); // Parakeet's take on a synthetic "mm-hmm"
		expect(kind("OnTrack?", { names: ["OnTrack", "Upkeep"] })).toBe("request");
	});
	test("answers count after a question", () => {
		expect(kind("Yes please.", { asked: true })).toBe("request");
		expect(kind("Yeah.", { asked: true })).toBe("request");
		expect(kind("Yeah.", { asked: false })).toBe("backchannel");
	});
	test("stop words", () => {
		expect(kind("Stop.")).toBe("stop");
		expect(kind("Okay, stop.")).toBe("stop");
		expect(kind("Wait")).toBe("stop");
	});
	test("real requests pass, in any language", () => {
		for (const t of ["What are my tasks?", "Highest priority.", "Can you tell me the time?", "What is it?", "Hogyan lehet ez megállítani?", "Keep going.", "Once more please."]) expect([t, kind(t)]).toEqual([t, "request"]);
	});
});

describe("textCompleteness", () => {
	test("the lab's cut-offs read as unfinished", () => {
		expect(textCompleteness("Yeah, the Dayton property tax please. What")).toBe("incomplete");
		expect(textCompleteness("If I")).toBe("incomplete");
		expect(textCompleteness("Show me the tasks that are due, um.")).toBe("incomplete");
		expect(textCompleteness("Which processes are using the")).toBe("incomplete");
		expect(textCompleteness("I want to check OnTrack and")).toBe("incomplete");
		expect(textCompleteness("Writing my resume. That's the first task. The second task would be")).toBe("incomplete");
		expect(textCompleteness("The second one would be.")).toBe("doubtful");
		expect(textCompleteness("Ez azért van, mert")).toBe("incomplete");
		expect(textCompleteness("So the thing I'm looking for is")).toBe("incomplete");
	});
	test("doubtful: a full stop after an auxiliary, or only “okay” so far", () => {
		expect(textCompleteness("So the thing I'm looking for is.")).toBe("doubtful");
		expect(textCompleteness("Okay.")).toBe("doubtful");
		expect(textCompleteness("Okay, so.")).toBe("doubtful");
		expect(textCompleteness("I think those two items are in that Costco shopping list. So.")).toBe("doubtful");
		expect(textCompleteness("Yes.")).toBe("complete"); // an answer: no wait
		expect(textCompleteness("Um.")).toBe("incomplete");
	});
	test("whole sentences read as finished, prepositions at the end included", () => {
		for (const t of ["Priority equals high.", "What's overdue in OnTrack?", "What is it about?", "Okay, thanks, that's all.", "Yes.", "Hogyan lehet ez megállítani?"]) expect([t, textCompleteness(t)]).toEqual([t, "complete"]);
	});
	test("no punctuation on an ordinary word: unknown", () => {
		expect(textCompleteness("show me the tasks")).toBe("unknown");
	});
});

describe("waitAfterPause", () => {
	const o = { shortWaitMs: 600, maxSilenceMs: 2500, longWaitMs: 4500 };
	test("both say finished: answer now", () => expect(waitAfterPause(0.9, "complete", o).waitMs).toBe(0));
	test("sounds finished but trails off: hold", () => expect(waitAfterPause(0.98, "incomplete", o).waitMs).toBe(4500));
	test("sounds unfinished but reads whole: short wait", () => expect(waitAfterPause(0.3, "complete", o).waitMs).toBe(600));
	test("clearly unfinished but reads whole: 1.5 s", () => expect(waitAfterPause(0.03, "complete", o).waitMs).toBe(1500));
	test("sounds finished, words doubtful: 1.5 s", () => expect(waitAfterPause(0.9, "doubtful", o).waitMs).toBe(1500));
	test("clearly unfinished: long wait", () => expect(waitAfterPause(0.05, null, o).waitMs).toBe(4500));
	test("unsure: the usual 2.5 s", () => expect(waitAfterPause(0.35, "unknown", o).waitMs).toBe(2500));
});

describe("check-ins", () => {
	test("“are you still there?” and the like are check-ins, not requests", () => {
		for (const t of ["Are you still there?", "Are you still thinking?", "You there?", "Hello?", "Still working?", "What's taking so long?", "Um, are you still here?", "Is anyone there?", "Can you hear me?"]) expect(heardAs(t).kind).toBe("check-in");
		for (const t of ["Are you able to set a due date?", "Is there anything overdue?", "Hello, what's overdue today?", "Still waiting on the roofer task?"]) expect(heardAs(t).kind).not.toBe("check-in");
	});
});

describe("echoes", () => {
	const said = "No, you have no snoozed tasks right now. Your ongoing tasks are split between six in the Inbox, one working on (Costco), and three settled.";
	test("the voice's own words, as speech-to-text heard them back, are its echo", () => {
		expect(echoes("No, you have no snoozed", said)).toBe(true);
		expect(echoes("one working on Costco and three settled", said)).toBe(true);
	});
	test("a person repeating a few of its words, or saying something else, isn't", () => {
		expect(echoes("And the snoozed ones?", said)).toBe(false);
		expect(echoes("Okay, what's in the Inbox?", said)).toBe(false);
		expect(echoes("open them on my screen", "Want me to open them on your screen?")).toBe(false);
		expect(echoes("three settled", said)).toBe(false); // too short to tell
	});
});
