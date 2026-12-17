import { expect, test } from "bun:test";
import { Chat, VISIBLE_TURNS, WAITING, toolName } from "../src/chat";

test("streams an answer into one message and settles it", () => {
	const chat = new Chat();
	chat.user("What's overdue?");
	expect(chat.apply({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "You have " } })).toBe(true);
	chat.apply({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "3 tasks." } });
	expect(chat.messages.map((m) => [m.role, m.text])).toEqual([["user", "What's overdue?"], ["assistant", "You have 3 tasks."]]);
	chat.settle();
	chat.apply({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "More." } });
	expect(chat.messages).toHaveLength(3);
	expect(chat.lastAnswer()).toBe("More.");
});

test("thoughts stream into their own message, between the answer's parts", () => {
	const chat = new Chat();
	chat.user("What's overdue?");
	expect(chat.apply({ sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "Check " } })).toBe(true);
	chat.apply({ sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "OnTrack." } });
	expect(chat.apply({ sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "" } })).toBe(false); // Direct's compacting signal
	chat.apply({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Three." } });
	chat.apply({ sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "Anything else?" } });
	expect(chat.messages.map((m) => [m.role, m.text])).toEqual([["user", "What's overdue?"], ["thought", "Check OnTrack."], ["assistant", "Three."], ["thought", "Anything else?"]]);
	expect(chat.messages[1]!.at).toBeNumber();
	expect(chat.lastAnswer()).toBe("Three.");
});

test("tool calls are rows that update in place, named without the server prefix", () => {
	const chat = new Chat();
	chat.apply({ sessionUpdate: "tool_call", toolCallId: "t1", title: "mcp__toolbelt__read_screen", status: "pending", rawInput: { plugin: "ontrack" } });
	expect(chat.messages[0]).toMatchObject({ role: "tool", text: "ontrack · running…", tool: { name: "read_screen", status: "running" } });
	expect(chat.messages[0]!.at).toBeNumber();
	chat.apply({ sessionUpdate: "tool_call_update", toolCallId: "t1", status: "completed", content: [{ type: "content", content: { type: "text", text: "3 rows" } }] });
	expect(chat.messages[0].text).toBe("ontrack · done");
	expect(chat.messages[0].tool?.status).toBe("done");
	expect(chat.messages[0].tool?.detail).toContain('"plugin": "ontrack"');
	expect(chat.messages[0].tool?.detail).toContain("→ 3 rows");
	expect(chat.apply({ sessionUpdate: "tool_call_update", toolCallId: "nope", status: "failed" })).toBe(false);
	expect(toolName({ name: "toolbelt.show_screen" })).toBe("show_screen");
});

test("long conversations show the recent messages, steps between them not counted, and how many come before", () => {
	const chat = new Chat();
	for (let i = 0; i < VISIBLE_TURNS + 5; i++) {
		chat.user(`q${i}`);
		chat.apply({ sessionUpdate: "tool_call", toolCallId: `t${i}`, title: "read_screen", status: "completed" } as never);
	}
	const shown = chat.visible();
	expect(shown.hidden).toBe(5);
	expect(shown.messages.filter((m) => m.role === "user")).toHaveLength(VISIBLE_TURNS);
	expect(shown.messages[0]!.text).toBe("q5");
	expect(shown.messages.at(-1)!.role).toBe("tool");
	// Earlier ones on request, down to the first.
	expect(chat.visible(VISIBLE_TURNS * 2)).toMatchObject({ hidden: 0 });
	expect(chat.visible(VISIBLE_TURNS * 2).messages[0]!.text).toBe("q0");
});

test("a ToolBelt call waiting for the person's approval says so until it settles", () => {
	const c = new Chat();
	c.apply({ sessionUpdate: "tool_call", toolCallId: "r", name: "mcp__toolbelt__read_screen", status: "in_progress" } as never);
	c.apply({ sessionUpdate: "tool_call", toolCallId: "a", name: "mcp__toolbelt__fill_form", status: "in_progress" } as never);
	// Only calls that may ask the person wait for an approval.
	expect(c.markWaiting("r")).toBe(false);
	expect(c.markWaiting("a")).toBe(true);
	expect(c.markWaiting("a")).toBe(false);
	expect(c.messages.map((m) => m.text)).toEqual(["running…", `${WAITING}…`]);
	expect(c.waiting).toBe(true);
	c.apply({ sessionUpdate: "tool_call_update", toolCallId: "a", status: "failed", rawOutput: "The person refused" } as never);
	expect(c.messages[1]!.text).toBe("failed");
	expect(c.waiting).toBe(false);
	expect(c.markWaiting("a")).toBe(false);
});

test("ToolBelt's progress relayed by the agent shows at once, for any tool, and a settled answer clears it", () => {
	const c = new Chat();
	c.apply({ sessionUpdate: "tool_call", toolCallId: "s", name: "toolbelt.show_screen", status: "in_progress" } as never);
	c.apply({ sessionUpdate: "tool_call_update", toolCallId: "s", status: "in_progress", _meta: { toolbelt: { progress: "Waiting for your approval in ToolBelt" } } } as never);
	expect(c.messages[0]!.text).toBe(`${WAITING}…`);
	expect(c.waiting).toBe(true);
	c.settle();
	expect(c.messages[0]!.text).toBe("running…");
	expect(c.waiting).toBe(false);
});

test("an interrupted answer keeps what wasn't said, after a ⏸ where the person cut in", () => {
	const chat = new Chat();
	chat.user("How's my list?", true);
	chat.apply({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Your list is fine — number 1 is settled. A fresh number 2 is in your Inbox." } });
	chat.cut("Your list is fine —");
	expect(chat.messages.at(-1)!.text).toBe("Your list is fine — ⏸ *number 1 is settled. A fresh number 2 is in your Inbox.*");
});

test("a cut answer: all of it said, none of it, no answer yet, and words said before a tool call", () => {
	const answer = (text: string, spoken: string, before?: string) => {
		const chat = new Chat();
		chat.user("What's overdue?", true);
		if (before) {
			chat.apply({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: before } });
			chat.apply({ sessionUpdate: "tool_call", toolCallId: "1", title: "read_screen", status: "in_progress" });
		}
		if (text) chat.apply({ sessionUpdate: "agent_message_chunk", content: { type: "text", text } });
		chat.cut(spoken);
		return chat.messages.at(-1)!.text;
	};
	expect(answer("Three tasks are overdue.", "Three tasks are overdue.")).toBe("Three tasks are overdue. ⏸");
	expect(answer("Three tasks are overdue.", "")).toBe("⏸ *Three tasks are overdue.*");
	expect(answer("", "")).toBe("What's overdue?"); // no answer to mark: the chat is left as it was
	expect(answer("Three are overdue. The first is the report.", "Let me look. Three are overdue.", "Let me look.")).toBe("Three are overdue. ⏸ *The first is the report.*");
	expect(answer("Three are overdue.\n\nThe first is the report.\nThe second is the bill.", "Three are overdue.")).toBe("Three are overdue.\n\n⏸\n\n*The first is the report.*\n*The second is the bill.*");
});
