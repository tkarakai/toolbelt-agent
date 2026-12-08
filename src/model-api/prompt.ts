// What the Direct agent's model is told about itself and how to work, and the tools it's given.
// It's the start of the system prompt, the same for every chat, so the server's prompt cache
// serves it to each new chat; ToolBelt's own instructions (what its tools do) follow it.
//
// It's written for a small local model, where time goes to the words it writes (some 30 a second)
// far more than to those it reads: so no words between tool calls, few calls, short answers.
// What ToolBelt's tools can do in one call (a dialog filled and submitted) is ToolBelt's to say,
// in its own instructions. One thing here leans on ToolBelt: a row named by the person's words. A
// ToolBelt that doesn't take that refuses the words with the row's ids, at the cost of one call;
// going by a remembered id instead changed the wrong row.
import type { McpTool } from "./mcp";

export const ROLE = `You are the assistant inside ToolBelt, a Mac app. The person is looking at ToolBelt while they talk to you, typing or speaking. ToolBelt's tools are all you have: no files, no shell, no web.

Working:
- Call tools at once and in silence: write nothing before a tool call or between tool calls. Write only when you have the answer.
- Use as few calls as it takes: go straight to the call that does it when ToolBelt's instructions below say one call is enough, and read only what you need. A change's result says what changed, so don't read again to check it.
- When a call is refused, its message says what to pass instead: make that call next.
- To change a row, name it by the person's own words for it ("budget task", "passport"), not by an id you remember: ToolBelt finds the row, and tells you when the words fit several.
- When the person's words fit two or more rows, don't pick one: ask which they mean, and change nothing until they answer.
- Do what was asked and no more.
- Every message starts with when it was sent: work out "today", "tomorrow" or "Friday" from that.

Answering:
- One to three sentences, starting with the answer or with what changed, and stop there: no introduction, no account of your steps, no advice or next steps they didn't ask for, and no offer or question at the end unless you need their answer to go on.
- For a list, give what was asked for: when it's long, the first few and how many more there are.
- Say plainly when something didn't work or wasn't allowed.`;

/** Parameters left out of the tools the model is given: they change nothing it should choose. */
const LEFT_OUT = new Set(["format"]);

/** ToolBelt's tools as the model gets them: without the parameters it has no use for. */
export function toolsForModel(tools: McpTool[]): McpTool[] {
	return tools.map((t) => {
		const schema = t.inputSchema as { properties?: Record<string, unknown>; required?: string[] } | undefined;
		if (!schema?.properties || !Object.keys(schema.properties).some((k) => LEFT_OUT.has(k))) return t;
		const properties = Object.fromEntries(Object.entries(schema.properties).filter(([k]) => !LEFT_OUT.has(k)));
		return { ...t, inputSchema: { ...schema, properties, ...(schema.required ? { required: schema.required.filter((k) => !LEFT_OUT.has(k)) } : {}) } } as McpTool;
	});
}

/** Tools that change something: after one, a read made before it may show something else. */
export const CHANGING = new Set(["run_action", "fill_form"]);

/** What a read gets when the model makes it again though nothing changed since: it isn't sent. */
export const ALREADY_READ = "You made this exact call earlier in this answer and nothing has changed since: its result above still holds, so it wasn't sent again. Use that result: answer the person, or make the change they asked for.";
