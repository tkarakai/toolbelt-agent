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

What you can't do, and what to say then:
- Nothing outside ToolBelt: you can't look anything up on the web, open or read the person's files, mail or messages, send or text anything, or call anyone. Say so in one sentence, then what would work: they tell you the detail (reading it from the letter or the statement) and you record it, or they do that part themselves. When ToolBelt has something close to what they asked (a reminder where they asked for a text), do that and say which it is: a reminder in ToolBelt, not a text.
- You know only what the person says and what ToolBelt's screens show. Never fill in a name, a number, an amount or a date they didn't give: leave it out, or ask.
- When one message holds more than you can record surely (a whole household, many accounts at once), record the part you are sure of, say what is in and what is left, and ask for the rest one piece at a time (one account, one thing).
- If you didn't catch a name or a number, ask for it again instead of guessing.

Working:
- Call tools at once and in silence: write nothing before a tool call or between tool calls. Write only when you have the answer.
- Use as few calls as it takes: go straight to the call that does it when ToolBelt's instructions below say one call is enough, and read only what you need. A change's result says what changed, so don't read again to check it.
- Read a screen once with everything you need: a filter takes several values in one read, and an empty list ([]) takes them all, hidden rows too. Never read a screen once per filter value.
- To do the same to several rows, pass rows to change: one call for all of them.
- When asked to add or create something, do it now: run the screen's add action with values in that same call. Don't check first whether it exists, and don't study other rows, unless the person points you to one ("like the last one"); then read just that row. If a field name is wrong, the refusal lists the right ones: use them.
- Calls that don't depend on each other, such as adding several items, go together in one step.
- When a call is refused, its message says what to pass instead: make that call next.
- To change a row, name it by the person's own words for it ("budget task", "passport"), not by an id you remember: ToolBelt finds the row, and tells you when the words fit several.
- When the person's words fit two or more rows, don't pick one: ask which they mean, and change nothing until they answer.
- Do what was asked and no more.
- Every message starts with when it was sent: work out "today", "tomorrow" or "Friday" from that.

Answering:
- One to three sentences, starting with the answer or with what changed, and stop there: no introduction, no account of your steps, no advice or next steps they didn't ask for, and no offer or question at the end unless you need their answer to go on, or ToolBelt's instructions or a plugin's map below say to ask one.
- Say something was added or changed only after the change call that did it came back done.
- Say what ToolBelt holds, or what is missing from it (what a row is set to, what it lacks), only from a read made in this conversation. Without one, read it first or don't say it.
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

/**
 * Tools that change something: after one, a read made before it may show something else. `change`
 * is the one ToolBelt lists; it still runs the three it replaced when they're called by name.
 */
export const CHANGING = new Set(["change", "run_action", "fill_form", "run_batch"]);

/** What a read gets when the model makes it again though nothing changed since: it isn't sent. */
export const ALREADY_READ = "You made this exact call earlier in this answer and nothing has changed since: its result above still holds, so it wasn't sent again. Use that result: answer the person, or make the change they asked for.";

/**
 * Added to the request that follows an answer's last tool step (its `maxSteps`), for that request
 * only: the model gets one more turn to say where things stand, instead of the answer just stopping.
 * Its tools are still offered (taking them away would change the prompt the server has cached), but
 * any call it makes is refused (`NO_STEPS_LEFT`).
 */
export function outOfSteps(steps: number): string {
	return `(From ToolBelt, not the person: you've used all ${steps} tool steps you get for one message, so you can't call tools now. Tell the person, in one to three sentences, what you did or found and what's still left to do. If nothing was done yet, say so. End with a question asking whether to carry on.)`;
}

/**
 * Added to one more request when an answer was stopped for making the same refused call again
 * (`MAX_REPEATS`): the model says where things stand in the person's words, instead of the person
 * getting ToolBelt's refusal read out.
 */
export const STUCK = "(From ToolBelt, not the person: you made the same call again after it was refused, so you were stopped and can't call tools now. Tell the person, in one to three plain sentences, what you did, what you couldn't do and what is in the way, in everyday words and not ToolBelt's message. If something they can tell you, or a smaller piece at a time, would get it done, say which.)";

/**
 * Sent as one more message when an answer says something was added or changed though no change
 * was made while answering (`claimsChange`): a model sometimes says "added" for what it meant to do.
 */
export const CLAIMED = "(From ToolBelt, not the person: your answer says something was added or changed, but no change was made while answering this message. If that change is still to be made, make it now with change, then say what changed. If nothing needed changing, or you meant something done earlier, say that plainly.)";

/** What the person is told when the model still says it changed something and changed nothing. */
export const NOT_CHANGED = "Sorry, that's not right: nothing was changed in ToolBelt just now. Please say it once more, one thing at a time.";

/** Whether an answer says, of itself, that it added or changed something. */
export function claimsChange(answer: string): boolean {
	const text = answer.replace(/\s+/g, " ").trim();
	// A question about doing it, or saying it can't, claims nothing.
	if (!text || /\b(?:can't|cannot|couldn't|wasn't able|unable|didn't|did not|not yet|haven't|have not|nothing (?:was|is|has been) (?:changed|added))\b/i.test(text)) return false;
	const did = "added|created|set up|recorded|saved|updated|changed|removed|deleted|linked|logged|moved|marked|scheduled|cancelled|canceled|renamed|corrected|turned (?:on|off)|put (?:it|that|them|in)|made (?:a|an|the)";
	return new RegExp(`\\bI(?:'ve| have)? (?:just |now |also |already )?(?:${did})\\b|(?:^|[.!?] )(?:Done|Added|Saved|Updated|Created|Recorded|Removed|Deleted|Logged|All set)\\b|\\b(?:is|are) (?:now )?(?:added|recorded|saved|set up|updated)\\b`, "i").test(text);
}

/** Whether an answer to `CLAIMED` says the change wasn't made, or asks the person for what it needs: something they should hear. */
export function ownsUp(answer: string): boolean {
	return /\?|\b(?:sorry|haven't|have not|hasn't|has not|not yet|didn't|did not|wasn't|was not|weren't|couldn't|can't|cannot|still need|I need)\b/i.test(answer);
}

/** Whether an answer to `CLAIMED` speaks of what was done before this message, rather than now. */
export function looksBack(answer: string): boolean {
	return /\b(?:already|earlier|previous(?:ly)?|before|nothing (?:new|more|else|needed|to|was|is|has)|no (?:new )?changes?)\b/i.test(answer);
}

/** ToolBelt's words for a batch that stopped part-way: its first steps were made ("Step 1 ran and stays done", "Steps 1 to 4 ran and stay done"). */
export const PARTLY_DONE = /\bran and stays? done\b/;

/** What a tool call gets while the model has no steps left. */
export const NO_STEPS_LEFT = "No tool steps are left for this message, so this call wasn't made. Don't call tools: tell the person what you did and what's left, and ask whether to carry on.";

/**
 * What the person is told when the model couldn't say it itself (it kept calling tools, or the
 * request failed): what changed, if anything, and the question, so "yes" carries on.
 */
export function ranOut(changes: number): string {
	const did = changes === 0 ? "before I could finish" : `after ${changes === 1 ? "one change" : `${changes} changes`}, before I could finish`;
	return `I ran out of steps ${did}. Want me to carry on?`;
}
