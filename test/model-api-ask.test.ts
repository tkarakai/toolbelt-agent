// The question guard (src/model-api/ask.ts): an answer that asks the person something before a
// change stops there, the change unsent. The agent's side end to end is in model-api.test.ts.
import { describe, expect, test } from "bun:test";
import { ASKS_AT, AskJudge, askRequest, endsWithQuestion, parseAsk, writtenBefore } from "../src/model-api/ask";
import { CHANGING } from "../src/model-api/prompt";

const said = (text: string, calls: { id: string; name: string }[] = []) => ({ role: "assistant", content: [{ type: "text", text }, ...calls.map((c) => ({ type: "toolCall", ...c }))] });
const result = { role: "toolResult", content: [{ type: "text", text: "ok" }] };
const person = (text: string) => ({ role: "user", content: text });

describe("what the answer wrote before a change", () => {
	test("its text since the person spoke, through the message that makes the call", () => {
		const messages = [person("Delete it"), said("Let me find it first.", [{ id: "r1", name: "read_screen" }]), result, said("It has 4 subtasks. Should they go too?", [{ id: "c1", name: "change" }])];
		expect(writtenBefore(messages, "c1", CHANGING)).toBe("Let me find it first.\n\nIt has 4 subtasks. Should they go too?");
	});

	test("not what it wrote before a change it already made, nor before the person's message", () => {
		const messages = [person("Settle it"), said("Want me to?", []), person("Yes, and the next"), said("Settling it.", [{ id: "c1", name: "change" }]), result, said("", [{ id: "c2", name: "change" }])];
		expect(writtenBefore(messages, "c2", CHANGING)).toBe("");
		expect(writtenBefore(messages, "c1", CHANGING)).toBe("Settling it.");
	});

	// Qwen asked, made a change ToolBelt refused (a field the dialog didn't ask), and made it again at once.
	test("a change that was refused made nothing: what was written before it still counts", () => {
		const refused = { role: "toolResult", toolCallId: "c1", isError: true, content: [{ type: "text", text: "\"then\" isn't asked" }] };
		const messages = [person("delete it"), said("Do you want them deleted too, or kept?", [{ id: "c1", name: "change" }]), refused, said("", [{ id: "c2", name: "change" }])];
		expect(writtenBefore(messages, "c2", CHANGING)).toBe("Do you want them deleted too, or kept?");
	});

	test("a call it can't find gives nothing to judge", () => {
		expect(writtenBefore([person("hi")], "zz", CHANGING)).toBeUndefined();
	});
});

describe("the rule, without a decision model", () => {
	test("the text ends with a question", () => {
		expect(endsWithQuestion("It has 4 subtasks. Should they go too?")).toBe(true);
		expect(endsWithQuestion('Keep them or delete them?"\n')).toBe(true);
		expect(endsWithQuestion("Why is it blocked? Because the review is open. Starting it now.")).toBe(false);
		expect(endsWithQuestion("Settling it now.")).toBe(false);
	});
});

describe("the decision model", () => {
	test("is asked one choice question with what the person said and what the answer wrote", () => {
		const r = askRequest("d3-mini-oQ8e", "Delete the cookie task", "Should its subtasks go too?");
		expect(r.model).toBe("d3-mini-oQ8e");
		expect(r.state).toBe('The person said: "Delete the cookie task"\nThe assistant has written: "Should its subtasks go too?"');
		expect(Object.keys(r.questions.kind.criteria)).toEqual(["asks", "offers", "tells"]);
	});

	test("a long text keeps its end, where a question is", () => {
		const r = askRequest("m", "x", `${"a".repeat(1000)} Keep them?`);
		expect(r.state.endsWith('Keep them?"')).toBe(true);
	});

	test("stops only when it's sure the answer asks", () => {
		const v = (asks: number, choice = "asks") => parseAsk({ answers: { kind: { choice, probabilities: { asks, offers: 1 - asks, tells: 0 } } } }, 1);
		expect(v(0.94).asks).toBe(true);
		expect(v(ASKS_AT - 0.01).asks).toBe(false); // an offer before the change it was asked for scored up to 0.76
		expect(v(0.2, "tells")).toMatchObject({ asks: false, by: "model", kind: "tells" });
		expect(() => parseAsk({ answers: {} }, 1)).toThrow();
	});

	test("without one on the server, or when it fails, the rule decides", async () => {
		const server = (models: string[], systemone: () => Response) =>
			(async (url: string | URL | Request) => (String(url).endsWith("/models") ? Response.json({ data: models.map((id) => ({ id })) }) : systemone())) as typeof fetch;
		const none = new AskJudge({ url: "http://x/v1", key: "" }, { fetch: server(["small"], () => new Response("", { status: 500 })) });
		expect(await none.judge("p", "Keep them?")).toMatchObject({ asks: true, by: "rule" });
		const broken = new AskJudge({ url: "http://x/v1", key: "" }, { fetch: server(["d3-mini-oQ8e"], () => new Response("", { status: 500 })) });
		expect(await broken.judge("p", "Settling it now.")).toMatchObject({ asks: false, by: "rule" });
		const sure = new AskJudge({ url: "http://x/v1", key: "" }, { fetch: server(["d3-mini-oQ8e"], () => Response.json({ answers: { kind: { choice: "asks", probabilities: { asks: 0.93, offers: 0.04, tells: 0.03 } } } })) });
		// No question mark, still a question.
		expect(await sure.judge("Delete it", "Let me know whether they should go too.")).toMatchObject({ asks: true, by: "model", kind: "asks" });
	});
});
