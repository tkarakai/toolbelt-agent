import { afterAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AgentSession, CLAUDE_ISOLATION, PREAMBLE, isToolbeltTool, sentAt, usageOf, type SessionOptions } from "../src/session";
import { FakeAgent, type Turn } from "./fake-agent";

const root = mkdtempSync(join(tmpdir(), "agent-session-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));
const socket = join(root, "agent.sock");
writeFileSync(socket, "");

const NOW = new Date(2026, 10, 27, 14, 3);
const SENT = sentAt(NOW);

function session(turn?: Turn, options: Partial<SessionOptions> = {}) {
	const agent = new FakeAgent(turn);
	let changes = 0;
	let spawned: { command: string[]; env: Record<string, string> } | null = null;
	const s = new AgentSession({
		resolve: async () => ({ ok: true, id: "claude", name: "Claude Code", command: ["/bin/claude-agent-acp"], env: {} }),
		workdir: join(root, "workspace"),
		agentCommand: ["/bun", "/app/cli.js", "--socket", socket],
		path: async () => "/usr/bin:/bin",
		changed: () => changes++,
		transport: (command, o) => ((spawned = { command, env: o.env }), agent.transport()),
		env: { HOME: "/Users/me", SECRET_TOKEN: "x" },
		now: () => NOW,
		...options,
	});
	return { s, agent, changes: () => changes, spawned: () => spawned };
}

test("the first question starts the agent with ToolBelt's MCP server only, isolated, and streams the answer", async () => {
	const prompts: unknown[] = [];
	const { s, agent, spawned } = session(async (a, id, prompt) => {
		prompts.push(prompt);
		if (prompts.length === 1) a.update(id, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Three tasks." } });
	});
	await s.ask("What's overdue?");
	expect(spawned()!.command).toEqual(["/bin/claude-agent-acp"]);
	// Only what agents need from ToolBelt's environment; no stray secrets.
	expect(spawned()!.env).toEqual({ HOME: "/Users/me", TERM: "dumb", PATH: "/usr/bin:/bin" });
	expect(agent.newSession.mcpServers).toEqual([{ name: "toolbelt", command: "/bun", args: ["/app/cli.js", "--socket", socket, "mcp", "--client", "Assistant via Claude Code"], env: [] }]);
	expect(agent.newSession._meta).toEqual(CLAUDE_ISOLATION);
	expect(agent.newSession.cwd).toBe(join(root, "workspace"));
	expect(prompts[0]).toEqual([{ type: "text", text: PREAMBLE }, { type: "text", text: `${SENT}\n\nWhat's overdue?` }]);
	expect(s.chat.messages.map((m) => m.text)).toEqual(["What's overdue?", "Three tasks."]);
	expect(s.status).toBe("idle");
	// Follow-ups reuse the session and skip the preamble.
	await s.ask("And today?");
	expect(agent.sent.filter((m) => m.method === "session/new")).toHaveLength(1);
	expect(prompts[1]).toEqual([{ type: "text", text: `${SENT}\n\nAnd today?` }]);
});

test("only ToolBelt's tools are allowed; anything else is refused and said so", async () => {
	const answers: any[] = [];
	const { s } = session(async (a, id) => {
		const options = [{ optionId: "allow", name: "Allow", kind: "allow_once" }, { optionId: "deny", name: "Deny", kind: "reject_once" }];
		answers.push((await a.ask("session/request_permission", { sessionId: id, toolCall: { toolCallId: "1", name: "mcp__toolbelt__show_screen" }, options })).result);
		answers.push((await a.ask("session/request_permission", { sessionId: id, toolCall: { toolCallId: "2", title: "Bash", kind: "execute" }, options })).result);
		answers.push((await a.ask("session/request_permission", { sessionId: id, toolCall: { toolCallId: "3", name: "mcp__gmail__send" }, options })).result);
	});
	await s.ask("Show me");
	expect(answers).toEqual([{ outcome: { outcome: "selected", optionId: "allow" } }, { outcome: { outcome: "selected", optionId: "deny" } }, { outcome: { outcome: "selected", optionId: "deny" } }]);
	expect(s.chat.messages.filter((m) => m.role === "system").map((m) => m.text)).toEqual(["Refused Bash: here the agent may only use ToolBelt.", "Refused gmail__send: here the agent may only use ToolBelt.".replace("gmail__send", "mcp__gmail__send")]);
	expect(isToolbeltTool({ sessionId: "s", options: [], toolCall: { toolCallId: "x", name: "mcp__toolbelt_evil__x" } })).toBe(false);
});

test("problems say what to do: agents off in ToolBelt, an agent that isn't installed, an agent that quits", async () => {
	const off = session(undefined, { agentCommand: ["/bun", "/cli.js", "--socket", join(root, "missing.sock")] });
	await off.s.ask("hi");
	expect(off.s.problem?.text).toContain("Settings → Agent Access");
	expect(off.s.status).toBe("idle");

	const missing = session(undefined, { resolve: async () => ({ ok: false, id: "codex", name: "Codex", reason: "Codex's ACP mode isn't installed.", install: "npm install -g @agentclientprotocol/codex-acp" }) });
	await missing.s.ask("hi");
	expect(missing.s.problem).toEqual({ text: "Codex's ACP mode isn't installed.", install: "npm install -g @agentclientprotocol/codex-acp", settings: true });

	const quits = session(async (a) => a.exit());
	await quits.s.ask("hi");
	expect(quits.s.problem?.text).toBe("The agent stopped (exit code 1)");
	expect(quits.s.status).toBe("idle");
});

test("stop cancels the turn, and a new chat starts a fresh session", async () => {
	let release: () => void = () => {};
	const { s, agent } = session(async (a, id) => {
		a.update(id, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Working" } });
		await new Promise<void>((r) => (release = r));
		return "cancelled";
	});
	const asking = s.ask("Long question");
	await Bun.sleep(10);
	expect(s.status).toBe("working");
	s.stop();
	expect(agent.sent.at(-1)).toEqual({ jsonrpc: "2.0", method: "session/cancel", params: { sessionId: "s1" } });
	release();
	await asking;
	s.reset();
	expect(s.chat.empty).toBe(true);
	expect(agent.closed).toBe(true);
});

test("every message says when it was sent", () => {
	expect(sentAt(NOW)).toMatch(/^\(Sent Friday, November 27, 2026 at 2:03 PM, .+\.\)$/);
});

test("Test connection starts the agent and its session, and closes them", async () => {
	const { s, agent } = session();
	expect(await s.check()).toBe("Fake Agent 9.9 started and connected to ToolBelt.");
	expect(agent.closed).toBe(true);
	expect(agent.sent.some((m) => m.method === "session/prompt")).toBe(false);
});

test("Test asks the Model API agent's model one question with a tool, and says what failed", async () => {
	const modelApi = { resolve: async () => ({ ok: true as const, id: "model-api" as const, name: "Model API", command: ["/bun", "/pkg/model-api.js"], env: {} }) };
	const good = session(undefined, modelApi);
	good.agent.probe = { ok: true, text: "qwen answered in 1.2 s and called a tool." };
	expect(await good.s.check()).toBe("Fake Agent 9.9 started and connected to ToolBelt. qwen answered in 1.2 s and called a tool.");
	const quiet = session(undefined, modelApi);
	quiet.agent.probe = { ok: false, reason: "tools", text: "tiny answered without calling a tool." };
	const failed = await quiet.s.check().catch((e) => e);
	expect(failed).toMatchObject({ message: "tiny answered without calling a tool.", guide: "tools" });
	expect(quiet.agent.closed).toBe(true);
	// Other agents aren't asked anything.
	const claude = session();
	await claude.s.check();
	expect(claude.agent.sent.some((m) => m.method === "_toolbelt/probe")).toBe(false);
});

const saved = [
	{ role: "user" as const, text: "What's overdue?" },
	{ role: "assistant" as const, text: "Three tasks." },
];

test("a saved chat with the same agent reopens its session, without repeating its history", async () => {
	const prompts: any[] = [];
	const { s, agent } = session(async (_a, _id, prompt) => void prompts.push(prompt), { agentKey: () => "claude" });
	agent.loadable = [{ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Three tasks." } }];
	s.restore(saved, { sessionId: "old-1", agent: "claude" });
	await s.ask("And tomorrow?");
	expect(agent.loadSession).toMatchObject({ sessionId: "old-1", _meta: CLAUDE_ISOLATION });
	expect(agent.newSession).toBeNull();
	expect(prompts[0]).toEqual([{ type: "text", text: `${SENT}\n\nAnd tomorrow?` }]);
	expect(s.chat.messages.map((m) => m.text)).toEqual(["What's overdue?", "Three tasks.", "And tomorrow?"]);
	expect(s.session).toEqual({ id: "old-1", agent: "claude" });
});

test("another agent (or one that can't reopen sessions) gets a recap in a new session", async () => {
	const prompts: any[] = [];
	const { s, agent } = session(async (_a, _id, prompt) => void prompts.push(prompt), { agentKey: () => "codex" });
	agent.loadable = [];
	s.restore(saved, { sessionId: "old-1", agent: "claude" });
	await s.ask("And tomorrow?");
	expect(agent.loadSession).toBeNull();
	expect(prompts[0].map((p: any) => p.text)).toEqual([PREAMBLE, expect.stringContaining("Person: What's overdue?\n\nYou: Three tasks."), `${SENT}\n\nAnd tomorrow?`]);
	expect(s.chat.messages.map((m) => m.role)).toEqual(["user", "assistant", "system", "user"]);
	expect(s.session).toEqual({ id: "s1", agent: "codex" });
});

test("Claude Code with environment lines (a local model) is still isolated and gets them", async () => {
	const { s, agent, spawned } = session(undefined, { resolve: async () => ({ ok: true, id: "claude", name: "Claude Code", command: ["/bin/claude-agent-acp"], env: { ANTHROPIC_BASE_URL: "http://127.0.0.1:8000" } }) });
	await s.ask("Hi");
	expect(spawned()!.env).toMatchObject({ HOME: "/Users/me", ANTHROPIC_BASE_URL: "http://127.0.0.1:8000" });
	expect(agent.newSession._meta).toEqual(CLAUDE_ISOLATION);
});

const AUTO = { currentModeId: "auto", availableModes: [{ id: "auto" }, { id: "default" }, { id: "plan" }] };

test("Claude Code leaves the person's Auto mode for its default mode, which asks before each tool", async () => {
	const { s, agent } = session();
	agent.modes = AUTO;
	await s.ask("Hi");
	expect(agent.setMode).toEqual([{ sessionId: "s1", modeId: "default" }]);
	// Before the first question.
	expect(agent.sent.findIndex((m) => m.method === "session/set_mode")).toBeLessThan(agent.sent.findIndex((m) => m.method === "session/prompt"));
});

test("a reopened Claude Code session also leaves Auto; other agents' modes and a default session are left alone", async () => {
	const reopened = session(undefined, { agentKey: () => "claude" });
	reopened.agent.loadable = [];
	reopened.agent.modes = AUTO;
	reopened.s.restore(saved, { sessionId: "old-1", agent: "claude" });
	await reopened.s.ask("And tomorrow?");
	expect(reopened.agent.setMode).toEqual([{ sessionId: "old-1", modeId: "default" }]);

	const already = session();
	already.agent.modes = { ...AUTO, currentModeId: "default" };
	await already.s.ask("Hi");
	expect(already.agent.setMode).toEqual([]);

	const codex = session(undefined, { resolve: async () => ({ ok: true, id: "codex", name: "Codex", command: ["/bin/codex-acp"], env: {} }) });
	codex.agent.modes = AUTO;
	await codex.s.ask("Hi");
	expect(codex.agent.setMode).toEqual([]);
});

const MODEL_API = async () => ({ ok: true as const, id: "model-api" as const, name: "Model API", command: ["/bun", "/plugin/model-api.js"], env: {} });

test("prepare opens the Model API agent's session before the first question, which then reuses it", async () => {
	const prompts: unknown[] = [];
	const discarded: string[] = [];
	const { s, agent } = session(async (_a, _id, prompt) => void prompts.push(prompt), { resolve: MODEL_API, discarded: (a, id) => discarded.push(`${a}/${id}`) });
	await s.prepare();
	expect(agent.sent.map((m) => m.method)).toEqual(["initialize", "session/new"]);
	expect(s.status).toBe("idle");
	expect(s.chat.messages).toEqual([]);
	await s.ask("What's overdue?");
	expect(agent.sent.filter((m) => m.method === "session/new")).toHaveLength(1);
	// No preamble: the Model API agent's system prompt says who it is and how to work.
	expect(prompts[0]).toEqual([{ type: "text", text: `${SENT}\n\nWhat's overdue?` }]);
	// A session that was asked something is kept: the saved chat reopens it.
	s.reset();
	expect(discarded).toEqual([]);
});

test("the Direct agent is told the plugin in view with a new session and with every question; other agents aren't", async () => {
	let inView: string | null = "ontrack";
	const { s, agent } = session(undefined, { resolve: MODEL_API, inView: () => inView });
	await s.prepare();
	expect(agent.newSession._meta).toEqual({ toolbelt: { plugin: "ontrack" } });
	// The person moved on before asking, then to Settings: no plugin's screen, so nothing is said
	// and the agent keeps the plugin it has.
	inView = "upkeep";
	await s.ask("What's out of date?");
	inView = null;
	await s.ask("And now?");
	inView = "ontrack";
	await s.ask("Add milk");
	expect(agent.sent.filter((m) => m.method === "session/prompt").map((m) => m.params._meta)).toEqual([{ toolbelt: { plugin: "upkeep" } }, undefined, { toolbelt: { plugin: "ontrack" } }]);

	// A ToolBelt that doesn't say (older, or the capability not granted): the agent's own guess.
	const silent = session(undefined, { resolve: MODEL_API });
	await silent.s.ask("Hi");
	expect(silent.agent.newSession._meta).toBeUndefined();
	expect(silent.agent.sent.find((m) => m.method === "session/prompt").params._meta).toBeUndefined();

	// Claude Code keeps its own `_meta`, and its questions carry none.
	const claude = session(undefined, { inView: () => "ontrack" });
	await claude.s.ask("Hi");
	expect(claude.agent.newSession._meta).toEqual(CLAUDE_ISOLATION);
	expect(claude.agent.sent.find((m) => m.method === "session/prompt").params._meta).toBeUndefined();
});

test("a question asked while the agent is being prepared waits for it instead of starting another", async () => {
	const { s, agent } = session(undefined, { resolve: MODEL_API });
	const prepared = s.prepare();
	await s.ask("Hi");
	await prepared;
	expect(agent.sent.filter((m) => m.method === "initialize")).toHaveLength(1);
	expect(agent.sent.filter((m) => m.method === "session/new")).toHaveLength(1);
});

test("other agents aren't prepared: they'd keep a process running and might record an empty session", async () => {
	const { s, spawned } = session();
	await s.prepare();
	expect(spawned()).toBeNull();
});

test("an unused prepared session is discarded when the setup changes or the chat is replaced", async () => {
	const discarded: string[] = [];
	const { s, agent } = session(undefined, { resolve: MODEL_API, discarded: (a, id) => discarded.push(`${a}/${id}`) });
	await s.prepare();
	await s.unprepare();
	expect(agent.closed).toBe(true);
	expect(discarded).toEqual(["model-api/s1"]);
	// Prepared again, then a saved chat is opened instead: that one is continued, not the prepared one.
	await s.prepare();
	s.restore([{ role: "user", text: "Earlier" }], { sessionId: "old", agent: "model-api" });
	expect(discarded).toEqual(["model-api/s1", "model-api/s1"]);
});

test("a prepare overtaken by a saved chat gives up and doesn't take its place", async () => {
	const discarded: string[] = [];
	let release: () => void = () => {};
	const gate = new Promise<void>((r) => (release = r));
	const { s } = session(undefined, {
		resolve: async () => (await gate, MODEL_API()),
		discarded: (a, id) => discarded.push(`${a}/${id}`),
	});
	const prepared = s.prepare();
	s.restore([{ role: "user", text: "Earlier" }], { sessionId: "old", agent: "model-api" });
	release();
	await prepared;
	expect(s.session).toEqual({ id: "old", agent: "model-api" });
	expect((s as unknown as { client: unknown }).client).toBeNull();
});

test("a failed prepare stays quiet: the question reports it", async () => {
	const { s } = session(undefined, { resolve: async () => ({ ok: false, id: "model-api", name: "Model API", reason: "No model chosen." }) as never });
	await s.prepare();
	expect(s.problem).toBeNull();
	await s.ask("Hi");
	expect(s.problem?.text).toBe("No model chosen.");
});

test("ToolBelt's acting tools are allowed like its other tools: ToolBelt's own approvals guard them", async () => {
	const answers: any[] = [];
	const { s } = session(async (a, id) => {
		const options = [{ optionId: "allow", name: "Allow", kind: "allow_once" }, { optionId: "deny", name: "Deny", kind: "reject_once" }];
		for (const name of ["mcp__toolbelt__change", "mcp__toolbelt__read_map", "mcp__toolbelt__run_action", "mcp__toolbelt__fill_form", "mcp__toolbelt__list_plugins", "toolbelt.change"])
			answers.push((await a.ask("session/request_permission", { sessionId: id, toolCall: { toolCallId: name, name }, options })).result);
	});
	await s.ask("Mark it done");
	expect(answers.every((r) => r.outcome.optionId === "allow")).toBe(true);
	expect(s.chat.messages.some((m) => m.role === "system")).toBe(false);
});

test("the preamble agrees with ToolBelt's instructions: acting asks the person in ToolBelt", () => {
	for (const tool of ["read_map", "change", "read_screen", "show_screen"]) expect(PREAMBLE).toContain(`\`${tool}\``);
	expect(PREAMBLE).toContain("ask the person in ToolBelt");
	expect(PREAMBLE).toContain("read-only");
});

test("a change that runs past a second shows as waiting for the person's approval in ToolBelt", async () => {
	let release: () => void = () => {};
	const shown: string[] = [];
	let waitingSeen = false;
	const { s } = session(async (a, id) => {
		a.update(id, { sessionUpdate: "tool_call", toolCallId: "t1", title: "mcp__toolbelt__read_screen", status: "in_progress" });
		a.update(id, { sessionUpdate: "tool_call_update", toolCallId: "t1", status: "completed" });
		a.update(id, { sessionUpdate: "tool_call", toolCallId: "t2", title: "mcp__toolbelt__change", status: "in_progress", rawInput: { plugin: "ontrack", action: "complete" } });
		await new Promise<void>((r) => (release = r));
		a.update(id, { sessionUpdate: "tool_call_update", toolCallId: "t2", status: "completed", rawOutput: "Done" });
	}, { changed: () => { shown.push(...s.chat.messages.filter((m) => m.role === "tool").map((m) => m.text)); waitingSeen ||= s.chat.waiting; } });
	const answered = s.ask("Mark it done");
	await Bun.sleep(1150);
	const tools = () => s.chat.messages.filter((m) => m.role === "tool");
	expect(tools().map((m) => m.text)).toEqual(["done", "ontrack · complete · Waiting for your approval in ToolBelt…"]);
	expect(tools().map((m) => m.tool?.status)).toEqual(["done", "waiting"]);
	expect(s.chat.waiting).toBe(true);
	expect(waitingSeen).toBe(true);
	release();
	await answered;
	expect(tools().map((m) => m.text)).toEqual(["done", "ontrack · complete · done"]);
	expect(tools().map((m) => m.tool?.status)).toEqual(["done", "done"]);
	expect(s.chat.waiting).toBe(false);
	expect(shown).toContain("ontrack · complete · Waiting for your approval in ToolBelt…");
});

test("how full the context is comes from the agent's usage_update, and a new chat forgets it", async () => {
	const { s } = session(async (a, id) => {
		a.update(id, { sessionUpdate: "usage_update", used: 12_000, size: 32_000 } as never);
		a.update(id, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Done." } });
	});
	expect(s.usage).toBeNull();
	await s.ask("What's overdue?");
	expect(s.usage).toEqual({ used: 12_000, size: 32_000 });
	s.reset();
	expect(s.usage).toBeNull();
	expect(usageOf({ sessionUpdate: "usage_update", used: 5, size: 0 } as never)).toBeNull();
	expect(usageOf({ sessionUpdate: "usage_update", used: "5", size: 10 } as never)).toBeNull();
	expect(usageOf({ sessionUpdate: "agent_message_chunk" } as never)).toBeNull();
});

test("an idle summary marks the chat as summarizing while it runs, when the context was past half", async () => {
	const { s } = session(undefined, { resolve: async () => ({ ok: true, id: "model-api", name: "Model API", command: ["/bin/model-api"], env: {} }) });
	const seen: boolean[] = [];
	const ext = (s as unknown as { client: { ext: unknown } | null });
	await s.ask("hi");
	s.usage = { used: 20_000, size: 32_000 };
	expect(ext.client).not.toBeNull();
	ext.client!.ext = async () => {
		seen.push(s.summarizing);
		return { summarized: true, ms: 10, tokens: 20_000 };
	};
	(s as unknown as { unused: boolean }).unused = false;
	await s.idle();
	expect(seen).toEqual([true]);
	expect(s.summarizing).toBe(false);
	expect(s.usage).toEqual({ used: 0, size: 32_000, summarized: true });
});

test("renew keeps the conversation and opens a new session, told it first (the recap the plugin gives)", async () => {
	const prompts: any[] = [];
	const told: string[] = [];
	const { s, agent } = session(async (a, id, prompt) => {
		prompts.push(prompt);
		a.update(id, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Three tasks." } });
	}, { recap: (earlier) => (told.push(earlier.transcript()), "NOTES AND LAST MESSAGES") });
	await s.ask("What's overdue?");
	expect(prompts[0].map((p: any) => p.text)).toEqual([PREAMBLE, `${SENT}\n\nWhat's overdue?`]);
	s.renew();
	expect(agent.closed).toBe(true);
	expect(s.renewed).toBe(true);
	expect(s.session).toBeNull();
	await s.ask("And tomorrow?");
	expect(s.renewed).toBe(false);
	// A new session: the preamble again, the recap of everything but the question, then the question.
	expect(prompts[1].map((p: any) => p.text)).toEqual([PREAMBLE, "NOTES AND LAST MESSAGES", `${SENT}\n\nAnd tomorrow?`]);
	expect(told).toHaveLength(1);
	expect(told[0]).toContain("Person");
	expect(told[0]).not.toContain("And tomorrow?");
	// The conversation is whole: no notice of its own (the plugin shows when the person came back).
	expect(s.chat.messages.map((m) => m.text)).toEqual(["What's overdue?", "Three tasks.", "And tomorrow?", "Three tasks."]);
	// The next question is a follow-up in that session.
	await s.ask("Thanks");
	expect(prompts[2].map((p: any) => p.text)).toEqual([`${SENT}\n\nThanks`]);
	// An empty conversation has nothing to carry over.
	s.reset();
	s.renew();
	expect(s.renewed).toBe(false);
});

test("a renewed Direct session is opened ahead of the question, and the question still carries the recap", async () => {
	const prompts: any[] = [];
	const { s, agent } = session(async (_a, _id, prompt) => void prompts.push(prompt), { resolve: MODEL_API, recap: () => "RECAP" });
	await s.ask("What's overdue?");
	s.renew();
	await s.prepare();
	expect(agent.sent.filter((m) => m.method === "session/new")).toHaveLength(2);
	expect(s.status).toBe("idle");
	await s.ask("And tomorrow?");
	expect(agent.sent.filter((m) => m.method === "session/new")).toHaveLength(2);
	expect(prompts[1].map((p: any) => p.text)).toEqual(["RECAP", `${SENT}\n\nAnd tomorrow?`]);
});

test("without a recap of its own, a renewed session is told the conversation so far", async () => {
	const prompts: any[] = [];
	const { s } = session(async (a, id, prompt) => {
		prompts.push(prompt);
		a.update(id, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Three tasks." } });
	});
	await s.ask("What's overdue?");
	s.renew();
	await s.ask("And tomorrow?");
	expect(prompts[1][1].text).toStartWith("This continues an earlier conversation with the person.");
	expect(prompts[1][1].text).toContain("What's overdue?");
});

test("notes come from the Direct agent's `_toolbelt/notes`, reopening its saved session after a restart", async () => {
	const { s, agent } = session(undefined, { resolve: MODEL_API, agentKey: () => "model-api" });
	agent.loadable = [];
	agent.notes = { text: "  The person plans an offsite for 30 people.  ", ms: 5 };
	s.restore(saved, { sessionId: "old-1", agent: "model-api" });
	expect(await s.notes(1000)).toBe("The person plans an offsite for 30 people.");
	expect(agent.loadSession).toMatchObject({ sessionId: "old-1" });
	expect(agent.sent.find((m) => m.method === "_toolbelt/notes").params).toEqual({ sessionId: "old-1" });
	// The notes as they are go along, for the new ones to build on.
	expect(await s.notes(1000, { text: "Offsite.", edited: 5 })).toBe("The person plans an offsite for 30 people.");
	expect(agent.sent.filter((m) => m.method === "_toolbelt/notes").at(-1).params).toEqual({ sessionId: "old-1", notes: "Offsite.", edited: true });
	// The reopened session is the conversation's: the next question goes to it, without a recap.
	const prompts: any[] = [];
	(agent as unknown as { turn: Turn }).turn = async (_a, _id, prompt) => void prompts.push(prompt);
	await s.ask("And tomorrow?");
	expect(agent.newSession).toBeNull();
	expect(prompts[0]).toEqual([{ type: "text", text: `${SENT}\n\nAnd tomorrow?` }]);
});

test("notes are null for other agents, a session nobody asked anything, a failure, or no answer in time", async () => {
	const other = session();
	await other.s.ask("What's overdue?");
	other.agent.notes = { text: "notes" };
	expect(await other.s.notes(1000)).toBeNull();
	expect(other.agent.sent.some((m) => m.method === "_toolbelt/notes")).toBe(false);
	// Claude Code's saved session isn't started just to learn that it writes none.
	const saved2 = session(undefined, { agentKey: () => "claude" });
	saved2.s.restore(saved, { sessionId: "old-1", agent: "claude" });
	expect(await saved2.s.notes(1000)).toBeNull();
	expect(saved2.spawned()).toBeNull();
	// A Direct session that was only prepared has nothing to write notes on.
	const prepared = session(undefined, { resolve: MODEL_API });
	prepared.agent.notes = { text: "notes" };
	await prepared.s.prepare();
	expect(await prepared.s.notes(1000)).toBeNull();
	// No answer in time, or none at all.
	const slow = session(undefined, { resolve: MODEL_API });
	await slow.s.ask("What's overdue?");
	slow.agent.notes = new Promise(() => {});
	expect(await slow.s.notes(20)).toBeNull();
	const empty = session(undefined, { resolve: MODEL_API });
	await empty.s.ask("What's overdue?");
	empty.agent.notes = { text: null };
	expect(await empty.s.notes(1000)).toBeNull();
});

test("what a question waits for first shows as catching up, and voice hears it", async () => {
	const { s } = session();
	const heard: unknown[] = [];
	s.listen((u) => heard.push((u as any)._meta?.toolbelt?.compacting));
	const during: boolean[] = [];
	await s.ask("What's overdue?", {
		before: async () => {
			during.push(s.compacting, s.busy);
			s.chat.noteBefore({ role: "system", text: "Tuesday, December 15 at 9:05 AM" });
		},
	});
	expect(during).toEqual([true, true]);
	expect(heard.slice(0, 2)).toEqual([true, false]);
	expect(s.compacting).toBe(false);
	expect(s.chat.messages.map((m) => m.text)).toEqual(["Tuesday, December 15 at 9:05 AM", "What's overdue?"]);
});

test("what the session is told goes with its next question, unless that question opens a new session with a recap", async () => {
	const { s, agent } = session();
	const prompts: any[] = [];
	(agent as unknown as { turn: Turn }).turn = async (_a, _id, prompt) => void prompts.push(prompt);
	await s.ask("What's overdue?");
	s.tell("The person edited your notes.");
	s.tell("The person edited your notes again.");
	await s.ask("And tomorrow?");
	expect(prompts[1].map((b: { text: string }) => b.text)).toEqual(["The person edited your notes again.", `${SENT}\n\nAnd tomorrow?`]);
	await s.ask("And next week?");
	expect(prompts[2]).toHaveLength(1);
	// A new session's recap says it anyway.
	s.tell("The person edited your notes.");
	s.renew();
	await s.ask("And after that?");
	expect(prompts[3].map((b: { text: string }) => b.text).join("\n")).not.toContain("edited your notes");
	expect(prompts[3].at(-2).text).toStartWith("This continues an earlier conversation");
});
