// Keeping a local model's context small: superseded screen reads and the summarizer's transcript.
import { expect, test } from "bun:test";
import type { Message } from "@earendil-works/pi-ai";
import { pruneStaleReads, transcript } from "../src/model-api/context";

const call = (id: string, name: string, args: unknown) => ({ role: "assistant", content: [{ type: "toolCall", id, name, arguments: args }] }) as unknown as Message;
const result = (id: string, name: string, text: string) => ({ role: "toolResult", toolCallId: id, toolName: name, content: [{ type: "text", text }], isError: false }) as unknown as Message;
const user = (text: string) => ({ role: "user", content: text }) as unknown as Message;
const textOf = (m: Message) => ((m as unknown as { content: { text: string }[] }).content[0]!.text);

test("a screen read the agent read again in the same turn is left out; others stay", () => {
	const messages = [
		user("Make it due tomorrow."),
		call("a", "read_screen", { plugin: "ontrack", screen: "tasks", acting: true }),
		result("a", "read_screen", "acting copy v1"),
		call("b", "read_screen", { plugin: "upkeep", screen: "updates" }),
		result("b", "read_screen", "updates (long)"),
		call("c", "run_action", { plugin: "ontrack", action: "save" }),
		result("c", "run_action", "Done"),
		call("d", "read_screen", { plugin: "ontrack", screen: "tasks", acting: true }),
		result("d", "read_screen", "acting copy v2"),
		call("e", "read_screen", { plugin: "ontrack", screen: "tasks" }),
		result("e", "read_screen", "tasks (the person's view)"),
	];
	const pruned = pruneStaleReads(messages);
	expect(textOf(pruned[2]!)).toBe("[An earlier read of ontrack › tasks (your acting copy), left out: a later read of the same screen follows.]");
	expect(textOf(pruned[4]!)).toBe("updates (long)");
	expect(textOf(pruned[6]!)).toBe("Done");
	expect(textOf(pruned[8]!)).toBe("acting copy v2");
	expect(textOf(pruned[10]!)).toBe("tasks (the person's view)");
	expect(textOf(messages[2]!)).toBe("acting copy v1"); // the stored messages aren't touched
});

test("reads of other rows, pages or views of a screen replace nothing; a failed read neither", () => {
	const read = (id: string, args: object) => [call(id, "read_screen", { plugin: "ontrack", screen: "tasks", ...args }), result(id, "read_screen", `read ${id}`)];
	const refused = { ...result("f", "read_screen", "not sent again"), isError: true } as unknown as Message;
	const messages = [user("Settle both."), ...read("a", { row: "5" }), ...read("b", { row: "2" }), ...read("c", { offset: 50 }), ...read("d", { view: { search: "x" } }), call("f", "read_screen", { plugin: "ontrack", screen: "tasks", row: "5" }), refused];
	expect(pruneStaleReads(messages)).toBe(messages);
	// The same row again, in another order of arguments and as text or JSON: the earlier read goes.
	const again = [...messages, call("g", "read_screen", { row: "5", screen: "tasks", plugin: "ontrack", format: "text" }), result("g", "read_screen", "read g")];
	const pruned = pruneStaleReads(again);
	expect(textOf(pruned[2]!)).toContain("left out");
	expect(textOf(pruned[4]!)).toBe("read b");
});

test("a read replaced only in a later turn stays: the prompt before it never changes, so the cache keeps serving it", () => {
	const turn1 = [user("What's in OnTrack?"), call("a", "read_screen", { plugin: "ontrack", screen: "tasks" }), result("a", "read_screen", "tasks v1"), { role: "assistant", content: [{ type: "text", text: "Two tasks." }] } as unknown as Message];
	const turn2 = [user("And now?"), call("b", "read_screen", { plugin: "ontrack", screen: "tasks" }), result("b", "read_screen", "tasks v2")];
	const pruned = pruneStaleReads([...turn1, ...turn2]);
	expect(textOf(pruned[2]!)).toBe("tasks v1");
	// Nothing to leave out returns the same array.
	expect(pruneStaleReads(turn1)).toBe(turn1);
});

test("the summarizer reads a plain transcript with tool results cut short", () => {
	const t = transcript([user("Make it due tomorrow."), call("a", "fill_form", { form: "task-draft", values: { due: "2026-11-30" } }), result("a", "fill_form", "x".repeat(2000)), { role: "assistant", content: [{ type: "text", text: "Done." }] } as unknown as Message]);
	expect(t).toContain("Person: Make it due tomorrow.");
	expect(t).toContain('Assistant called fill_form({"form":"task-draft"');
	expect(t).toContain("fill_form returned: " + "x".repeat(600) + "…");
	expect(t).toContain("Assistant: Done.");
	expect(t.length).toBeLessThan(1000);
});
