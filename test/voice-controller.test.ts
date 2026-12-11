import { describe, expect, test } from "bun:test";
import { DECISIONS, HISTORY_LINES, heardFrom, parse, pickDecisionModel, request, stateText, type Decision, type DecisionLabel } from "../src/voice/controller";

const decision = (label: DecisionLabel, p = 0.8): Decision => ({ label, p, probabilities: Object.fromEntries(DECISIONS.map((d) => [d, d === label ? p : 0])) as Decision["probabilities"], ms: 1 });

describe("the conversation controller's request", () => {
	test("the state says what the voice is doing and what the person said", () => {
		expect(stateText({ history: [], doing: { kind: "idle" }, said: "Add a task." })).toBe('Now: The assistant is listening. Nothing has been said yet.\nThe person says: "Add a task."');
		expect(stateText({ history: ["Person: Add a task called dentist."], doing: { kind: "working" }, said: "for the garden project." })).toBe(
			'Conversation so far:\nPerson: Add a task called dentist.\n\nNow: The assistant is working on the person\'s last request and hasn\'t answered yet.\nThe person says: "for the garden project."',
		);
		expect(stateText({ history: ["Assistant: Which project?"], doing: { kind: "idle" }, said: "The garden one." })).toContain("Now: The assistant finished speaking and is listening.");
		expect(stateText({ history: [], doing: { kind: "speaking", said: "I found three lists." }, said: "Hang on." })).toContain('So far it has said: "I found three lists."');
	});

	test("only the last lines go, and long ones are cut: the model rereads it all each time", () => {
		const history = Array.from({ length: 10 }, (_, i) => `Person: line ${i} ${"x".repeat(400)}`);
		const lines = stateText({ history, doing: { kind: "idle" }, said: "Okay." }).split("\n").filter((l) => l.startsWith("Person: line"));
		expect(lines).toHaveLength(HISTORY_LINES);
		expect(lines[0]).toStartWith("Person: line 6");
		expect(Math.max(...lines.map((l) => l.length))).toBeLessThan(310);
	});

	test("one choice question with every decision as an option", () => {
		const r = request("d3-mini", { history: [], doing: { kind: "idle" }, said: "Hello." });
		expect(r.model).toBe("d3-mini");
		expect(r.questions.turn.type).toBe("choice");
		expect(Object.keys(r.questions.turn.criteria)).toEqual([...DECISIONS]);
	});

	test("reads a System One answer, and refuses anything else", () => {
		const d = parse({ answers: { turn: { choice: "wait", probabilities: { wait: 0.7, act: 0.2 } } } }, 12);
		expect(d).toMatchObject({ label: "wait", p: 0.7, ms: 12 });
		expect(d.probabilities.stop).toBe(0);
		expect(() => parse({ answers: { turn: { choice: "dance", probabilities: {} } } }, 1)).toThrow();
		expect(() => parse({ error: "no" }, 1)).toThrow();
	});

	test("picks d3-mini among the server's models, or none", () => {
		expect(pickDecisionModel(["Qwen3.8-27B-4bit", "d3-edge-oQ8e", "d3-mini-oQ8e"])).toBe("d3-mini-oQ8e");
		expect(pickDecisionModel(["someone/d3-mini-8bit"])).toBe("someone/d3-mini-8bit");
		expect(pickDecisionModel(["Qwen3.8-27B-4bit", "d1-2B-MLX-8bit"])).toBeNull();
	});
});

describe("what the engine does with a decision", () => {
	const c = { canRepeat: true, speaking: false };
	test("each decision has its outcome", () => {
		expect(heardFrom(decision("act"), c)).toEqual({ kind: "request" });
		expect(heardFrom(decision("wait"), c)).toEqual({ kind: "request" });
		expect(heardFrom(decision("amend"), c)).toEqual({ kind: "request", joins: true });
		expect(heardFrom(decision("stop"), c)).toEqual({ kind: "stop" });
		expect(heardFrom(decision("ignore"), c)).toEqual({ kind: "backchannel" });
		expect(heardFrom(decision("checkin"), c)).toEqual({ kind: "check-in" });
		expect(heardFrom(decision("repeat"), c)).toEqual({ kind: "repeat" });
		expect(heardFrom(decision("repeat"), { ...c, canRepeat: false })).toEqual({ kind: "request" });
		expect(heardFrom(decision("thanks"), c)).toEqual({ kind: "thanks" });
		expect(heardFrom(decision("bye"), c)).toEqual({ kind: "closing" });
	});
	test("“hold on” takes the floor while it talks, and is nothing to answer otherwise", () => {
		expect(heardFrom(decision("hold"), { ...c, speaking: true })).toEqual({ kind: "check-in", hold: true });
		expect(heardFrom(decision("hold"), c)).toEqual({ kind: "backchannel", hold: true });
	});
	test("when it isn't sure of anything that would leave the words unanswered, the agent gets them", () => {
		for (const label of ["stop", "ignore", "hold", "repeat", "thanks", "bye", "checkin"] as const) expect(heardFrom(decision(label, 0.7), c)).toEqual({ kind: "request", unsure: true });
		expect(heardFrom(decision("act", 0.2), c)).toEqual({ kind: "request" });
		expect(heardFrom(decision("amend", 0.2), c)).toEqual({ kind: "request", joins: true });
	});
});
