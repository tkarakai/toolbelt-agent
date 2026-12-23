import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { autoApi, destination, ENV, extraFields, fitContext, isLocal, listModels, pingModel, preset, readConfig, sameModel, substitution } from "../src/model-api/config";
import { piModel, requestDefaults, serverFetch } from "../src/model-api/models";
import { ModelApiServer } from "../src/model-api/server";
import { REPEATED, stable } from "../src/model-api/agent";
import { ASKED_FIRST } from "../src/model-api/ask";
import { ALREADY_READ, CLAIMED, claimsChange, looksBack, NO_STEPS_LEFT, NOT_CHANGED, outOfSteps, ownsUp, PARTLY_DONE, ranOut, ROLE, STUCK, toolsForModel } from "../src/model-api/prompt";
import { sweepUnusedSessions } from "../src/session";
import { fakeMcp, fakeModelServer } from "./model-api-fakes";

const cleanup: (() => void | Promise<void>)[] = [];
afterEach(async () => {
	for (const c of cleanup.splice(0)) await c();
});

/** A server and a client talking to it, collecting what it sends. */
function client(env: Record<string, string>, calls: { name: string; args: unknown }[] = [], progress?: string, fails?: string, more: string[] = []) {
	const out: any[] = [];
	const server = new ModelApiServer({ version: "test", env, send: (line) => out.push(JSON.parse(line)), startMcp: () => fakeMcp(calls, progress, fails, more)() });
	cleanup.push(() => server.close());
	let id = 0;
	const request = async (method: string, params: unknown) => {
		const n = ++id;
		await server.receive(JSON.stringify({ jsonrpc: "2.0", id: n, method, params }));
		const reply = out.find((m) => m.id === n);
		if (reply?.error) throw new Error(reply.error.message);
		return reply?.result;
	};
	const updates = () => out.filter((m) => m.method === "session/update").map((m) => m.params.update);
	return { request, updates, out, server };
}

const MCP = [{ name: "toolbelt", command: "bun", args: ["toolbelt", "mcp"], env: [] }];

function env(url: string, extra: Record<string, string> = {}) {
	return { [ENV.preset]: "omlx", [ENV.url]: url, [ENV.model]: "small", [ENV.key]: "secret-key", ...extra };
}

describe("settings", () => {
	test("presets pick their API; another address is guessed from its host", () => {
		expect(readConfig({ [ENV.preset]: "anthropic", [ENV.model]: "claude" }).api).toBe("messages");
		expect(readConfig({ [ENV.preset]: "openai", [ENV.model]: "gpt" }).api).toBe("responses");
		expect(readConfig({ [ENV.preset]: "ollama", [ENV.model]: "qwen" }).api).toBe("chat");
		expect(autoApi(preset("other"), "https://api.anthropic.com/v1")).toBe("messages");
		expect(autoApi(preset("other"), "https://example.com/v1")).toBe("chat");
		expect(readConfig({ [ENV.preset]: "anthropic", [ENV.model]: "claude", [ENV.api]: "chat" }).api).toBe("chat");
	});

	test("explains what's missing or wrong", () => {
		expect(() => readConfig({ [ENV.preset]: "omlx" })).toThrow(/No model/);
		expect(() => readConfig({ [ENV.preset]: "other", [ENV.model]: "m" })).toThrow(/No server address/);
		expect(() => readConfig({ [ENV.preset]: "omlx", [ENV.model]: "m", [ENV.url]: "localhost:8000" })).toThrow(/http/);
		expect(() => readConfig({ [ENV.preset]: "omlx", [ENV.model]: "m", [ENV.thinking]: "max" })).toThrow(/Thinking/);
		expect(() => readConfig({ [ENV.preset]: "omlx", [ENV.model]: "m", [ENV.maxSteps]: "0" })).toThrow(/Tool steps/);
		expect(() => extraFields("[1]")).toThrow(/JSON object/);
		expect(() => extraFields('{"messages": []}')).toThrow(/can't set messages/);
		expect(extraFields('{"top_k": 20}')).toEqual({ top_k: 20 });
	});

	test("says where chats go", () => {
		expect(isLocal("http://127.0.0.1:8000/v1")).toBe(true);
		expect(isLocal("http://localhost:11434/v1")).toBe(true);
		expect(isLocal("http://[::1]:8080/v1")).toBe(true);
		expect(isLocal("http://10.0.0.5:8000/v1")).toBe(false);
		expect(destination("http://127.0.0.1:8000/v1")).toBe("Stays on this Mac");
		expect(destination("https://openrouter.ai/api/v1")).toBe("Sends chats to openrouter.ai");
		expect(destination("https://api.openai.com/v1")).toBe("Sends chats to openai.com");
	});

	test("switches thinking the way each server expects", () => {
		const omlx = piModel(readConfig({ [ENV.preset]: "omlx", [ENV.model]: "m" })) as any;
		expect(omlx.compat.thinkingFormat).toBe("chat-template");
		const openai = piModel(readConfig({ [ENV.preset]: "openai", [ENV.model]: "m", [ENV.api]: "chat" })) as any;
		expect(openai.compat).toMatchObject({ thinkingFormat: "openai", maxTokensField: "max_completion_tokens", supportsDeveloperRole: true });
		const anthropic = piModel(readConfig({ [ENV.preset]: "anthropic", [ENV.model]: "m" })) as any;
		expect(anthropic.baseUrl).toBe("https://api.anthropic.com");
	});

	test("lists the server's models", async () => {
		const fake = fakeModelServer();
		cleanup.push(fake.stop);
		expect(await listModels({ url: fake.url, api: "chat", key: "k" })).toEqual([{ id: "small", context: 65536 }, { id: "big" }, { id: "mlx-community/tiny-4bit", context: 8192 }]);
		expect(fake.seen[0]!.headers.authorization).toBe("Bearer k");
		await listModels({ url: fake.url, api: "messages", key: "k" });
		expect(fake.seen[1]!.headers["x-api-key"]).toBe("k");
	});

	test("works with the server's context window when it's smaller than the preset's, unless one is set", async () => {
		const fake = fakeModelServer();
		cleanup.push(fake.stop);
		const fit = (model: string, env: Record<string, string> = {}) => fitContext(readConfig({ [ENV.preset]: "omlx", [ENV.url]: fake.url, [ENV.model]: model, ...env }));
		expect(await fit("tiny-4bit")).toBe(8192); // max_model_len, under the server's longer name
		expect(await fit("small")).toBe(32_768); // 64k on the server: the preset's 32k
		expect(await fit("big")).toBe(32_768); // no window reported
		expect(await fit("tiny-4bit", { [ENV.context]: "16384" })).toBe(16_384); // the person's choice
		const seen = fake.seen.length;
		expect(await fit("tiny-4bit", { [ENV.context]: "16384" })).toBe(16_384);
		expect(fake.seen.length).toBe(seen); // without asking the server
		expect(await fitContext(readConfig({ [ENV.preset]: "omlx", [ENV.url]: "http://127.0.0.1:9/v1", [ENV.model]: "tiny-4bit" }))).toBe(32_768); // unreachable
	});
});

describe("keeping the model loaded (pingModel)", () => {
	test.each([
		["chat", "/v1/chat/completions", { max_tokens: 1, stream: false }],
		["messages", "/v1/messages", { max_tokens: 1 }],
		["responses", "/v1/responses", { max_output_tokens: 16 }],
	] as const)("asks for a one-token answer over %s", async (api, path, limits) => {
		const fake = fakeModelServer();
		cleanup.push(fake.stop);
		const { ms } = await pingModel({ url: fake.url, api, key: "secret-key", model: "small" });
		expect(ms).toBeGreaterThanOrEqual(0);
		expect(fake.seen).toHaveLength(1);
		expect(fake.seen[0]).toMatchObject({ path, body: { model: "small", ...limits } });
		if (api === "messages") expect(fake.seen[0]!.headers["x-api-key"]).toBe("secret-key");
		else expect(fake.seen[0]!.headers.authorization).toBe("Bearer secret-key");
	});

	test("a server that answers with another model (LM Studio, for a model it doesn't have) isn't keeping this one", async () => {
		const server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => Response.json({ model: "lfm3-1.7b-mlx@8bit", choices: [] }) });
		cleanup.push(() => server.stop(true));
		const url = `http://127.0.0.1:${server.port}/v1`;
		await expect(pingModel({ url, api: "chat", key: "", model: "nope-model" })).rejects.toThrow('The server answered with "lfm3-1.7b-mlx@8bit" instead of "nope-model"');
		await expect(pingModel({ url, api: "chat", key: "", model: "lfm3-1.7b-mlx" })).resolves.toMatchObject({ ms: expect.any(Number) });
		expect(sameModel("qwen3:latest", "qwen3")).toBe(true);
		expect(sameModel("Qwen/Qwen3-0.6B-GGUF:Q8_0", "Qwen/Qwen3-0.6B-GGUF:Q8_0")).toBe(true);
		expect(sameModel("Qwen3.8-27B-4bit", "qwen3.8-27b-4bit")).toBe(true);
		expect(sameModel("lfm3-1.7b-mlx@8bit", "qwen3.5-4b-mlx")).toBe(false);
	});

	test("says why it failed: no server, a refused key, an unknown model, a slow server", async () => {
		await expect(pingModel({ url: "http://127.0.0.1:9/v1", api: "chat", key: "", model: "m" })).rejects.toThrow("Couldn't reach http://127.0.0.1:9/v1: is the server running?");
		for (const [status, message] of [
			[401, "The server refused the API key."],
			[404, 'The server doesn\'t know the model "m" (nope).'],
			[507, "The server answered 507: nope."],
		] as const) {
			const fake = fakeModelServer({ fail: status });
			cleanup.push(fake.stop);
			await expect(pingModel({ url: fake.url, api: "chat", key: "", model: "m" })).rejects.toThrow(message);
		}
		const slow = fakeModelServer({ delayMs: 200 });
		cleanup.push(slow.stop);
		await expect(pingModel({ url: slow.url, api: "chat", key: "", model: "m" }, fetch, 50)).rejects.toThrow("didn't answer within 0 s");
	});
});

describe("only the configured server", () => {
	test("adds the extra fields and refuses other addresses", async () => {
		const seen: { url: string; body: string }[] = [];
		const inner = (async (input: string | URL | Request, init?: RequestInit) => {
			seen.push({ url: String(input), body: String(init?.body) });
			return new Response("{}");
		}) as typeof fetch;
		const f = serverFetch(readConfig({ [ENV.preset]: "omlx", [ENV.model]: "m", [ENV.extra]: '{"top_k": 20, "max_tokens": 1}' }), inner);
		await f("http://127.0.0.1:8000/v1/chat/completions", { method: "POST", body: JSON.stringify({ model: "m", max_tokens: 500 }) });
		// A model on this Mac that isn't thinking also gets the agent's temperature.
		expect(JSON.parse(seen[0]!.body)).toEqual({ temperature: 0, top_k: 20, max_tokens: 500, model: "m" });
		await expect(f("https://api.anthropic.com/v1/messages", { method: "POST", body: "{}" })).rejects.toThrow(/only talks to http:\/\/127.0.0.1:8000/);
		expect(seen).toHaveLength(1);
	});

	test("temperature 0 for a model on this Mac that isn't thinking, unless the person sets one", () => {
		const local = { [ENV.preset]: "omlx", [ENV.model]: "m" };
		expect(requestDefaults(readConfig(local))).toEqual({ temperature: 0 });
		expect(requestDefaults(readConfig({ ...local, [ENV.thinking]: "medium" }))).toEqual({});
		expect(requestDefaults(readConfig({ [ENV.preset]: "other", [ENV.url]: "https://openrouter.ai/api/v1", [ENV.model]: "m" }))).toEqual({});
		const f = serverFetch(readConfig({ ...local, [ENV.extra]: '{"temperature": 0.6}' }), (async (_i: unknown, init?: RequestInit) => new Response(String(init?.body))) as typeof fetch);
		return f("http://127.0.0.1:8000/v1/chat/completions", { method: "POST", body: "{}" }).then(async (r) => expect(await r.json()).toEqual({ temperature: 0.6 }));
	});
});

describe.each([
	["chat", "/v1/chat/completions"],
	["responses", "/v1/responses"],
	["messages", "/v1/messages"],
] as const)("a conversation over %s", (api, path) => {
	test("calls ToolBelt's tool, streams the answer and ends the turn", async () => {
		const fake = fakeModelServer();
		cleanup.push(fake.stop);
		const calls: { name: string; args: unknown }[] = [];
		const c = client(env(fake.url, { [ENV.api]: api }), calls);
		const hello = await c.request("initialize", { protocolVersion: 1, clientCapabilities: {} });
		expect(hello).toMatchObject({ protocolVersion: 1, agentInfo: { name: "toolbelt-model-api", title: "Direct" }, agentCapabilities: { loadSession: false } });
		const { sessionId } = await c.request("session/new", { cwd: "/tmp", mcpServers: MCP });
		const result = await c.request("session/prompt", { sessionId, prompt: [{ type: "text", text: "What's due today?" }] });
		expect(result).toEqual({ stopReason: "end_turn" });
		expect(calls).toEqual([{ name: "read_screen", args: { plugin: "ontrack" } }]);

		const updates = c.updates();
		const tool = updates.find((u) => u.sessionUpdate === "tool_call");
		expect(tool).toMatchObject({ title: "toolbelt.read_screen", status: "in_progress", rawInput: { plugin: "ontrack" } });
		expect(updates.find((u) => u.sessionUpdate === "tool_call_update")).toMatchObject({ toolCallId: tool.toolCallId, status: "completed" });
		const answer = updates.filter((u) => u.sessionUpdate === "agent_message_chunk").map((u) => u.content.text).join("");
		expect(answer).toBe("You have 2 tasks due today.");
		// How full the context is, after each request (ACP's usage_update).
		const usage = updates.filter((u) => u.sessionUpdate === "usage_update");
		expect(usage.length).toBeGreaterThan(0);
		expect(usage.at(-1).used).toBeGreaterThan(0);
		expect(usage.at(-1).size).toBeGreaterThan(usage.at(-1).used);

		const requests = fake.seen.filter((s) => s.path === path);
		expect(requests).toHaveLength(2);
		const first = JSON.stringify(requests[0]!.body);
		expect(first).toContain("Read a screen before answering"); // ToolBelt's instructions
		expect(first).toContain("You are the assistant inside ToolBelt"); // and the plugin's, before them
		expect(first.indexOf("You are the assistant inside ToolBelt")).toBeLessThan(first.indexOf("Read a screen before answering"));
		expect(first).toContain("read_screen");
		if (api === "messages") expect(requests[0]!.headers["x-api-key"]).toBe("secret-key");
		else expect(requests[0]!.headers.authorization).toBe("Bearer secret-key");
		if (api === "chat") expect(requests[0]!.body.chat_template_kwargs).toEqual({ enable_thinking: false });
	});
});

describe("conversations", () => {
	// A small model made the same refused call three times running; each one cost the person a wait.
	test("a call that failed isn't sent again with the same arguments: the model is told to change it", async () => {
		const rounds = { toolRounds: 3 };
		const fake = fakeModelServer(rounds);
		cleanup.push(fake.stop);
		const calls: { name: string; args: unknown }[] = [];
		const refusal = 'Tags has no value "Done". Nothing was done.';
		const c = client(env(fake.url, { [ENV.api]: "chat" }), calls, undefined, refusal);
		await c.request("initialize", { protocolVersion: 1, clientCapabilities: {} });
		const { sessionId } = await c.request("session/new", { cwd: "/tmp", mcpServers: MCP });
		expect(await c.request("session/prompt", { sessionId, prompt: [{ type: "text", text: "Mark it done." }] })).toEqual({ stopReason: "end_turn" });
		expect(calls).toHaveLength(1); // the second and third never reached ToolBelt
		const results = c.updates().filter((u) => u.sessionUpdate === "tool_call_update" && u.status === "failed").map((u) => u.rawOutput as string);
		expect(results).toHaveLength(3);
		expect(results[0]).toBe(refusal);
		expect(results[1]).toBe(`${refusal}\n\n${REPEATED}`);
		// The model reads why, too.
		expect(JSON.stringify(fake.seen.at(-1)!.body.messages)).toContain("wasn't sent again");

		// The next question starts over: the person may have changed something.
		rounds.toolRounds = 4;
		await c.request("session/prompt", { sessionId, prompt: [{ type: "text", text: "Try again." }] });
		expect(calls).toHaveLength(2);
	});

	// A model made a refused call ten more times, to its step limit, and answered nothing. Then the
	// person heard ToolBelt's refusal word for word; now the model says where things stand itself.
	test("an answer that keeps repeating a refused call is stopped, and the model says what was in the way", async () => {
		const fake = fakeModelServer({ toolRounds: 9, wrapAnswer: "I couldn't filter by project: there's no such filter. Tell me the label instead." });
		cleanup.push(fake.stop);
		const calls: { name: string; args: unknown }[] = [];
		const refusal = 'This screen has no filter "Project [label:1]".';
		const c = client(env(fake.url, { [ENV.api]: "chat" }), calls, undefined, refusal);
		await c.request("initialize", { protocolVersion: 1, clientCapabilities: {} });
		const { sessionId } = await c.request("session/new", { cwd: "/tmp", mcpServers: MCP });
		expect(await c.request("session/prompt", { sessionId, prompt: [{ type: "text", text: "Show my Finance tasks." }] })).toEqual({ stopReason: "end_turn" });
		expect(calls).toHaveLength(1);
		// The first call and three repeats, not nine.
		expect(c.updates().filter((u) => u.sessionUpdate === "tool_call").length).toBeLessThanOrEqual(4);
		// The request that asked it to say so: ToolBelt's words, for that request alone.
		expect(JSON.stringify(fake.seen.at(-1)!.body.messages.at(-1))).toContain(STUCK.slice(0, 60));
		const said = c.updates().filter((u) => u.sessionUpdate === "agent_message_chunk").map((u) => (u.content as { text: string }).text).join("");
		expect(said).toBe("I couldn't filter by project: there's no such filter. Tell me the label instead.");
	});

	test("a model that can't say where it's stuck leaves the person with what ToolBelt said", async () => {
		const fake = fakeModelServer({ toolRounds: 9, wrap: "tools" });
		cleanup.push(fake.stop);
		const calls: { name: string; args: unknown }[] = [];
		const refusal = 'This screen has no filter "Project [label:1]".';
		const c = client(env(fake.url, { [ENV.api]: "chat" }), calls, undefined, refusal);
		await c.request("initialize", { protocolVersion: 1, clientCapabilities: {} });
		const { sessionId } = await c.request("session/new", { cwd: "/tmp", mcpServers: MCP });
		expect(await c.request("session/prompt", { sessionId, prompt: [{ type: "text", text: "Show my Finance tasks." }] })).toEqual({ stopReason: "end_turn" });
		expect(calls).toHaveLength(1);
		// The first call, three repeats and the one it made instead of answering: not nine.
		expect(c.updates().filter((u) => u.sessionUpdate === "tool_call").length).toBeLessThanOrEqual(5);
		const said = c.updates().filter((u) => u.sessionUpdate === "agent_message_chunk").map((u) => (u.content as { text: string }).text).join("");
		expect(said).toContain(`I couldn't do that: ToolBelt refused what I tried, and I had nothing else to try. It said: ${refusal}`);
	});

	// A local model answered "I've added the Visa from Summit Bank to World." without calling a tool.
	test("an answer that says it changed something, with no change made, is sent back once", async () => {
		const fake = fakeModelServer({ noTools: true, answer: "I've added the card to World." });
		cleanup.push(fake.stop);
		const calls: { name: string; args: unknown }[] = [];
		const c = client(env(fake.url, { [ENV.api]: "chat" }), calls);
		await c.request("initialize", { protocolVersion: 1, clientCapabilities: {} });
		const { sessionId } = await c.request("session/new", { cwd: "/tmp", mcpServers: MCP });
		expect(await c.request("session/prompt", { sessionId, prompt: [{ type: "text", text: "It's a Visa from Summit Bank." }] })).toEqual({ stopReason: "end_turn" });
		// One more request, with ToolBelt's words as its last message; not a loop.
		const requests = fake.seen.filter((x) => x.path === "/v1/chat/completions");
		expect(requests).toHaveLength(2);
		expect(JSON.stringify(requests[1]!.body.messages.at(-1))).toContain(CLAIMED.slice(0, 60));
		// It said so again and changed nothing: the person hears what is true.
		const said = c.updates().filter((u) => u.sessionUpdate === "agent_message_chunk").map((u) => (u.content as { text: string }).text).join("");
		expect(said.endsWith(NOT_CHANGED)).toBe(true);
	});

	// The model, told so, said it hadn't and asked what it needed: the person hears that, once.
	test("told it changed nothing, a model that says so and asks is heard", async () => {
		const fake = fakeModelServer({ noTools: true, answer: "I've added the card to World.", claimedAnswer: "I haven't added it yet. Which bank issued it?" });
		cleanup.push(fake.stop);
		const c = client(env(fake.url, { [ENV.api]: "chat" }), []);
		await c.request("initialize", { protocolVersion: 1, clientCapabilities: {} });
		const { sessionId } = await c.request("session/new", { cwd: "/tmp", mcpServers: MCP });
		await c.request("session/prompt", { sessionId, prompt: [{ type: "text", text: "I got a new card." }] });
		const said = c.updates().filter((u) => u.sessionUpdate === "agent_message_chunk").map((u) => (u.content as { text: string }).text).join("");
		expect(said).toBe("I've added the card to World.\n\nI haven't added it yet. Which bank issued it?");
	});

	// "Added. The card is in World with its limit." again after "No, that's all": the changes were earlier
	// messages'. What the model says to ToolBelt about that isn't for the person to hear.
	test("a summary of what earlier messages changed stands as it is", async () => {
		const o: Parameters<typeof fakeModelServer>[0] = { tool: "change", answer: "Added. The card is in World.", claimedAnswer: "Nothing new to change. The card was saved earlier." };
		const fake = fakeModelServer(o);
		cleanup.push(fake.stop);
		const calls: { name: string; args: unknown }[] = [];
		const c = client(env(fake.url, { [ENV.api]: "chat" }), calls, undefined, undefined, ["change"]);
		await c.request("initialize", { protocolVersion: 1, clientCapabilities: {} });
		const { sessionId } = await c.request("session/new", { cwd: "/tmp", mcpServers: MCP });
		await c.request("session/prompt", { sessionId, prompt: [{ type: "text", text: "Add my Visa from Summit Bank." }] });
		expect(calls).toHaveLength(1);
		const before = c.updates().length;
		o.noTools = true;
		await c.request("session/prompt", { sessionId, prompt: [{ type: "text", text: "No, that's all." }] });
		const after = c.updates().slice(before);
		expect(after.filter((u) => u.sessionUpdate === "agent_message_chunk").map((u) => (u.content as { text: string }).text).join("")).toBe("Added. The card is in World.");
		// Shown as working talk, not said.
		expect(after.filter((u) => u.sessionUpdate === "agent_thought_chunk").map((u) => (u.content as { text: string }).text).join("")).toContain("Nothing new to change.");
		// With no change in the whole chat, the same words aren't believed.
		const fresh = await c.request("session/new", { cwd: "/tmp", mcpServers: MCP });
		const start = c.updates().length;
		await c.request("session/prompt", { sessionId: fresh.sessionId, prompt: [{ type: "text", text: "No, that's all." }] });
		expect(c.updates().slice(start).filter((u) => u.sessionUpdate === "agent_message_chunk").map((u) => (u.content as { text: string }).text).join("").endsWith(NOT_CHANGED)).toBe(true);
	});

	test("an answer that claims no change isn't sent back", async () => {
		const fake = fakeModelServer({ noTools: true, answer: "What's the card called, and which bank issued it?" });
		cleanup.push(fake.stop);
		const c = client(env(fake.url, { [ENV.api]: "chat" }), []);
		await c.request("initialize", { protocolVersion: 1, clientCapabilities: {} });
		const { sessionId } = await c.request("session/new", { cwd: "/tmp", mcpServers: MCP });
		await c.request("session/prompt", { sessionId, prompt: [{ type: "text", text: "I got a new credit card." }] });
		expect(fake.seen.filter((x) => x.path === "/v1/chat/completions")).toHaveLength(1);
	});

	test("what counts as saying something was changed", () => {
		for (const yes of ["I've added the Visa from Summit Bank to World.", "Done. The card is in.", "Added. The limit is eight thousand dollars.", "All set.", "I have updated the rent.", "The lease is now recorded with its rent."]) expect(claimsChange(yes)).toBe(true);
		for (const no of ["What's the card called?", "I couldn't add it: World has no such kind.", "Want me to add the limit too?", "You have 2 tasks due today.", "Nothing was changed.", "I haven't added it yet. Which bank is it?", ""]) expect(claimsChange(no)).toBe(false);
	});

	// A refused batch was answered from memory though the batch between had made what it lacked.
	test("ToolBelt's words for a batch that stopped part-way are known", () => {
		expect(PARTLY_DONE.test("Step 1 ran and stays done (the person can revert it in ToolBelt's History): don't send it again, only step 2, corrected.")).toBe(true);
		expect(PARTLY_DONE.test("Steps 1 to 4 ran and stay done (the person can revert them in ToolBelt's History)")).toBe(true);
		expect(PARTLY_DONE.test("Step 2 of 2 couldn't be prepared, so nothing was asked and no step that changes your data ran")).toBe(false);
	});

	test("what a model says when told it changed nothing: owning up, or meaning an earlier change", () => {
		for (const yes of ["I haven't added it yet. Which bank issued it?", "Sorry, that wasn't saved.", "What is the limit?"]) expect(ownsUp(yes)).toBe(true);
		for (const no of ["Nothing new to change. The card was saved earlier.", "Done. The card is in World."]) expect(ownsUp(no)).toBe(false);
		for (const yes of ["Nothing new to add. The card is already set up.", "That was done in the previous message.", "No changes were needed."]) expect(looksBack(yes)).toBe(true);
		expect(looksBack("Done. I've added the card.")).toBe(false);
	});

	// A model read two rows in turns until its steps ran out, with no answer.
	test("a read made again though nothing changed isn't sent: the model is told to use what it has", async () => {
		const rounds = { toolRounds: 3 };
		const fake = fakeModelServer(rounds);
		cleanup.push(fake.stop);
		const calls: { name: string; args: unknown }[] = [];
		const c = client(env(fake.url, { [ENV.api]: "chat" }), calls);
		await c.request("initialize", { protocolVersion: 1, clientCapabilities: {} });
		const { sessionId } = await c.request("session/new", { cwd: "/tmp", mcpServers: MCP });
		expect(await c.request("session/prompt", { sessionId, prompt: [{ type: "text", text: "What's overdue?" }] })).toEqual({ stopReason: "end_turn" });
		expect(calls).toHaveLength(1);
		const again = c.updates().filter((u) => u.sessionUpdate === "tool_call_update" && u.status === "failed").map((u) => u.rawOutput as string);
		expect(again).toEqual([ALREADY_READ, ALREADY_READ]);
		// The next question reads again: things may have changed.
		rounds.toolRounds = 4;
		await c.request("session/prompt", { sessionId, prompt: [{ type: "text", text: "And now?" }] });
		expect(calls).toHaveLength(2);
	});

	test("the model's tools leave out the parameters it has no use for", () => {
		const tools = [
			{ name: "read_screen", inputSchema: { type: "object", properties: { plugin: { type: "string" }, format: { type: "string" } }, required: ["plugin", "format"] } },
			{ name: "toolbelt_status", inputSchema: { type: "object", properties: {} } },
		];
		const [read, status] = toolsForModel(tools);
		expect(read!.inputSchema).toEqual({ type: "object", properties: { plugin: { type: "string" } }, required: ["plugin"] });
		expect(status).toBe(tools[1]!);
		expect(ROLE).toContain("write nothing before a tool call");
		// A local model read a screen once per workflow state, six reads where one would do.
		expect(ROLE).toContain("Never read a screen once per filter value");
		expect(ROLE).toContain("pass rows to change");
	});

	test("the same arguments in another order are the same call", () => {
		expect(stable({ b: [1, { d: 2, c: 3 }], a: "x" })).toBe(stable({ a: "x", b: [1, { c: 3, d: 2 }] }));
		expect(stable({ a: [1, 2] })).not.toBe(stable({ a: [2, 1] }));
	});

	test("a model error reads as something to act on", async () => {
		const fake = fakeModelServer({ fail: 401 });
		cleanup.push(fake.stop);
		const c = client(env(fake.url));
		await c.request("initialize", { protocolVersion: 1 });
		const { sessionId } = await c.request("session/new", { cwd: "/tmp", mcpServers: MCP });
		await expect(c.request("session/prompt", { sessionId, prompt: [{ type: "text", text: "Hi" }] })).rejects.toThrow(/refused the API key/);
	});

	test("every new chat starts with the same system prompt and tools, so the server's prompt cache serves them", async () => {
		const fake = fakeModelServer({ noTools: true });
		cleanup.push(fake.stop);
		const c = client(env(fake.url));
		await c.request("initialize", { protocolVersion: 1 });
		for (const text of ["First chat", "Second chat"]) {
			const { sessionId } = await c.request("session/new", { cwd: "/tmp", mcpServers: MCP });
			await c.request("session/prompt", { sessionId, prompt: [{ type: "text", text }] });
			await Bun.sleep(5); // a later moment: nothing time-dependent may reach the system prompt
		}
		const [a, b] = fake.seen.filter((s) => s.path === "/v1/chat/completions").map((s) => s.body);
		expect(a.messages[0].role).toBe("system");
		expect(b.messages[0]).toEqual(a.messages[0]);
		expect(b.tools).toEqual(a.tools);
		expect(JSON.stringify(a.messages[0])).not.toMatch(/\b20\d\d\b/); // no date in it
	});

	test("the person's extra instructions follow ToolBelt's", async () => {
		const fake = fakeModelServer({ noTools: true });
		cleanup.push(fake.stop);
		const c = client(env(fake.url, { [ENV.instructions]: "Answer in one sentence." }));
		await c.request("initialize", { protocolVersion: 1 });
		const { sessionId } = await c.request("session/new", { cwd: "/tmp", mcpServers: MCP });
		await c.request("session/prompt", { sessionId, prompt: [{ type: "text", text: "Hi" }] });
		const system = JSON.stringify(fake.seen.find((s) => s.path === "/v1/chat/completions")!.body.messages[0]);
		expect(system).toContain("Answer in one sentence.");
		expect(system.indexOf("Read a screen before answering")).toBeLessThan(system.indexOf("Answer in one sentence."));
	});

	test.each([
		["chat", "/v1/chat/completions"],
		["messages", "/v1/messages"],
	] as const)("a server on this Mac answering with another model stops the answer, without running its tools (%s)", async (api, path) => {
		const fake = fakeModelServer({ respondAs: "lfm3-1.7b-mlx@8bit" });
		cleanup.push(fake.stop);
		const calls: { name: string; args: unknown }[] = [];
		const c = client(env(fake.url, { [ENV.preset]: "lmstudio", [ENV.api]: api, [ENV.model]: "qwen3.5-4b-mlx" }), calls);
		await c.request("initialize", { protocolVersion: 1 });
		const { sessionId } = await c.request("session/new", { cwd: "/tmp", mcpServers: MCP });
		await expect(c.request("session/prompt", { sessionId, prompt: [{ type: "text", text: "What's due?" }] })).rejects.toThrow(
			'LM Studio answered with "lfm3-1.7b-mlx@8bit" instead of "qwen3.5-4b-mlx": it doesn\'t have that model, or couldn\'t load it. Choose one of its models in the Direct settings, or turn on just-in-time loading',
		);
		expect(calls).toEqual([]);
		expect(c.updates().some((u) => u.sessionUpdate === "agent_message_chunk")).toBe(false);
		expect(fake.seen.filter((s) => s.path === path)).toHaveLength(1);
		// The same name, as the server spells a variant of it, is the chosen model.
		const same = fakeModelServer({ respondAs: "qwen3.5-4b-mlx@4bit" });
		cleanup.push(same.stop);
		const d = client(env(same.url, { [ENV.preset]: "lmstudio", [ENV.api]: api, [ENV.model]: "qwen3.5-4b-mlx" }));
		await d.request("initialize", { protocolVersion: 1 });
		const s2 = (await d.request("session/new", { cwd: "/tmp", mcpServers: MCP })).sessionId;
		expect(await d.request("session/prompt", { sessionId: s2, prompt: [{ type: "text", text: "What's due?" }] })).toEqual({ stopReason: "end_turn" });
	});

	test("a hosted server's other name for the model isn't a substitution", async () => {
		expect(substitution({ ...readConfig({ [ENV.preset]: "openai", [ENV.model]: "gpt-5" }) }, "gpt-5-2026-08-07")).toBeNull();
		expect(substitution(readConfig({ [ENV.preset]: "ollama", [ENV.model]: "qwen3" }), "qwen3:latest")).toBeNull();
		expect(substitution(readConfig({ [ENV.preset]: "omlx", [ENV.model]: "a" }), "b")).toStartWith('oMLX answered with "b" instead of "a"');
	});

	test("settings problems are reported for the session, and without ToolBelt there's no session", async () => {
		const c = client({ [ENV.preset]: "omlx" });
		await c.request("initialize", { protocolVersion: 1 });
		await expect(c.request("session/new", { cwd: "/tmp", mcpServers: MCP })).rejects.toThrow(/No model/);
		const d = client(env("http://127.0.0.1:9/v1"));
		await expect(d.request("session/new", { cwd: "/tmp", mcpServers: [] })).rejects.toThrow(/No ToolBelt MCP server/);
		await expect(d.request("session/fork", {})).rejects.toThrow(/Not offered/);
	});

	test("at start, kept chats that were never asked anything are removed; asked ones stay", async () => {
		const fake = fakeModelServer();
		cleanup.push(fake.stop);
		const state = mkdtempSync(join(tmpdir(), "model-api-"));
		cleanup.push(() => rmSync(state, { recursive: true, force: true }));
		const c = client(env(fake.url, { [ENV.state]: state }));
		await c.request("initialize", { protocolVersion: 1 });
		const asked = (await c.request("session/new", { cwd: "/tmp", mcpServers: MCP })).sessionId;
		await c.request("session/prompt", { sessionId: asked, prompt: [{ type: "text", text: "What's due today?" }] });
		const unused = (await c.request("session/new", { cwd: "/tmp", mcpServers: MCP })).sessionId;
		await c.server.close();
		mkdirSync(join(state, "not-a-chat"));
		writeFileSync(join(state, "not-a-chat", "main.jsonl"), "{}");
		expect(existsSync(join(state, unused, "main.jsonl"))).toBe(true);
		sweepUnusedSessions(state);
		// Beside the chats: the plugin the asked chat read, for the next new chat (`LAST_PLUGIN`).
		expect(readdirSync(state).sort()).toEqual([asked, "last-plugin", "not-a-chat"].sort());
		sweepUnusedSessions(join(state, "missing")); // no folder yet: nothing to do
	});

	test("a kept chat reopens with its history, in a new process", async () => {
		const fake = fakeModelServer();
		cleanup.push(fake.stop);
		const state = mkdtempSync(join(tmpdir(), "model-api-"));
		cleanup.push(() => rmSync(state, { recursive: true, force: true }));
		const first = client(env(fake.url, { [ENV.state]: state }));
		expect(await first.request("initialize", { protocolVersion: 1 })).toMatchObject({ agentCapabilities: { loadSession: true } });
		const { sessionId } = await first.request("session/new", { cwd: "/tmp", mcpServers: MCP });
		await first.request("session/prompt", { sessionId, prompt: [{ type: "text", text: "What's due today?" }] });
		await first.server.close();

		const second = client(env(fake.url, { [ENV.state]: state }));
		await second.request("initialize", { protocolVersion: 1 });
		expect(await second.request("session/load", { sessionId, cwd: "/tmp", mcpServers: MCP })).toEqual({});
		const history = second.updates();
		expect(history[0]).toEqual({ sessionUpdate: "user_message_chunk", content: { type: "text", text: "What's due today?" } });
		expect(history.at(-1)).toEqual({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "You have 2 tasks due today." } });
		await expect(second.request("session/load", { sessionId: "00000000-0000-0000-0000-000000000000", cwd: "/tmp", mcpServers: MCP })).rejects.toThrow(/isn't kept/);
	});
});

// The person asked for several things at once and the answer stopped at its last step: nothing was
// said, and a person listening heard silence and asked "are you there?" five times.
describe("stopping at a question", () => {
	const ask = async (o: Parameters<typeof fakeModelServer>[0]) => {
		const fake = fakeModelServer({ tool: "change", ...o });
		cleanup.push(fake.stop);
		const calls: { name: string; args: unknown }[] = [];
		const c = client(env(fake.url, { [ENV.api]: "chat" }), calls, undefined, undefined, ["change"]);
		await c.request("initialize", { protocolVersion: 1, clientCapabilities: {} });
		const { sessionId } = await c.request("session/new", { cwd: "/tmp", mcpServers: MCP });
		const reply = await c.request("session/prompt", { sessionId, prompt: [{ type: "text", text: "Delete the cookie task." }] });
		const said = c.updates().filter((u) => u.sessionUpdate === "agent_message_chunk").map((u) => (u.content as { text: string }).text).join("");
		const failed = c.updates().filter((u) => u.sessionUpdate === "tool_call_update" && u.status === "failed").map((u) => u.rawOutput as string);
		return { reply, calls, said, failed, fake };
	};
	const sure = { choice: "asks", probabilities: { asks: 0.93, offers: 0.04, tells: 0.03 } };

	// Qwen with thinking off asked whether a task's subtasks go too, then deleted it in the same answer.
	test("a change after the answer asked the person something isn't sent: the question ends the answer", async () => {
		const r = await ask({ say: "It has 4 subtasks. Should they go too, or stay?", decision: sure, answer: "Deleted it and its subtasks." });
		expect(r.reply).toEqual({ stopReason: "end_turn" });
		expect(r.calls.filter((c) => c.name === "change")).toHaveLength(0);
		expect(r.failed).toEqual([ASKED_FIRST]);
		expect(r.said).toBe("It has 4 subtasks. Should they go too, or stay?");
		// The decision model read what the person said and what the answer wrote.
		const judged = r.fake.seen.find((s) => s.path.endsWith("/systemone"))!;
		expect(judged.body.state).toContain("Delete the cookie task.");
		expect(judged.body.state).toContain("Should they go too, or stay?");
	});

	// Qwen opened a task's Delete dialog, then asked about its subtasks beside the call that filled it:
	// the question was shown as working talk and the person got an empty answer.
	test("a question written beside a later call, which then waits, is the answer", async () => {
		const r = await ask({ say: "It has 4 subtasks. Should they go too, or stay?", sayFrom: 1, toolRounds: 2, decision: sure, answer: "Deleted it and its subtasks." });
		expect(r.reply).toEqual({ stopReason: "end_turn" });
		expect(r.calls.filter((c) => c.name === "change")).toHaveLength(1);
		expect(r.failed).toEqual([ASKED_FIRST]);
		expect(r.said).toBe("It has 4 subtasks. Should they go too, or stay?");
	});

	test("a change after text that asks nothing is sent", async () => {
		const r = await ask({ say: "Deleting it now.", decision: { choice: "tells", probabilities: { asks: 0.02, offers: 0.01, tells: 0.97 } } });
		expect(r.calls.filter((c) => c.name === "change")).toHaveLength(1);
		expect(r.failed).toEqual([]);
	});

	test("without a decision model on the server, a question at the end of the text stops it", async () => {
		expect((await ask({ say: "Should its subtasks go too?" })).calls.filter((c) => c.name === "change")).toHaveLength(0);
		expect((await ask({ say: "Deleting it now." })).calls.filter((c) => c.name === "change")).toHaveLength(1);
	});

	test("a change with no text before it isn't judged", async () => {
		const r = await ask({ decision: sure });
		expect(r.calls.filter((c) => c.name === "change")).toHaveLength(1);
		expect(r.fake.seen.some((s) => s.path.endsWith("/systemone"))).toBe(false);
	});
});

describe("running out of steps", () => {
	async function session(o: Parameters<typeof fakeModelServer>[0], steps: number) {
		const fake = fakeModelServer({ distinct: true, ...o });
		cleanup.push(fake.stop);
		const calls: { name: string; args: unknown }[] = [];
		const c = client(env(fake.url, { [ENV.api]: "chat", [ENV.maxSteps]: String(steps) }), calls);
		await c.request("initialize", { protocolVersion: 1, clientCapabilities: {} });
		const { sessionId } = await c.request("session/new", { cwd: "/tmp", mcpServers: MCP });
		const ask = async (text: string) => {
			const before = c.updates().length;
			const result = await c.request("session/prompt", { sessionId, prompt: [{ type: "text", text }] });
			const updates = c.updates().slice(before);
			const said = updates.filter((u) => u.sessionUpdate === "agent_message_chunk").map((u) => u.content.text).join("");
			return { result, updates, said };
		};
		const requests = () => fake.seen.filter((s) => s.path === "/v1/chat/completions").map((s) => s.body);
		return { ask, calls, requests };
	}

	test("the model says what it did and what's left, and asks whether to carry on", async () => {
		const s = await session({ toolRounds: 99, wrapAnswer: "I read 3 of the 5 screens; 2 are left. Want me to carry on?" }, 3);
		const { result, said } = await s.ask("Read all five screens.");
		expect(result).toEqual({ stopReason: "end_turn" });
		expect(said).toBe("I read 3 of the 5 screens; 2 are left. Want me to carry on?");
		expect(s.calls).toHaveLength(3);
		const requests = s.requests();
		expect(requests).toHaveLength(4); // three steps, then the account
		const last = requests.at(-1)!;
		// Asked at the end, so the server's cache of everything before still serves it; and the tools
		// are still offered, since taking them away would change the cached prompt.
		expect(last.messages.at(-1)).toEqual({ role: "user", content: outOfSteps(3) });
		expect(JSON.stringify(last.messages.slice(0, requests[2]!.messages.length))).toBe(JSON.stringify(requests[2]!.messages));
		expect(last.tools).toEqual(requests[0]!.tools);
		expect(last.messages[0]).toEqual(requests[0]!.messages[0]);
	});

	test("the account stays in the chat, the note asking for it doesn't, and the next message has all its steps", async () => {
		const s = await session({ toolRounds: 99 }, 2);
		await s.ask("Read all five screens.");
		expect(s.calls).toHaveLength(2);
		await s.ask("Yes, carry on.");
		expect(s.calls).toHaveLength(4); // two more steps, not one
		const next = s.requests()[3]!; // the second message's first request
		const text = JSON.stringify(next.messages);
		expect(text).toContain("2 are left. Want me to carry on?");
		expect(text).not.toContain("can't call tools now");
		expect(next.messages.at(-1).content).toContain("Yes, carry on.");
	});

	test("a model that calls a tool anyway isn't let through: the plugin says where things stand", async () => {
		const s = await session({ toolRounds: 99, wrap: "tools" }, 2);
		const { result, said, updates } = await s.ask("Read all five screens.");
		expect(result).toEqual({ stopReason: "end_turn" });
		expect(s.calls).toHaveLength(2); // the call after the last step never reached ToolBelt
		const refused = updates.filter((u) => u.sessionUpdate === "tool_call_update" && u.status === "failed").map((u) => u.rawOutput);
		expect(refused).toEqual([NO_STEPS_LEFT]);
		expect(said).toBe(ranOut(0));
		expect(s.requests()).toHaveLength(3); // one try at the account, not a loop
		// And the next message has all its steps again.
		await s.ask("Carry on.");
		expect(s.calls).toHaveLength(4);
	});

	test("what the plugin says counts the changes made, and ends with the question", () => {
		expect(ranOut(0)).toBe("I ran out of steps before I could finish. Want me to carry on?");
		expect(ranOut(1)).toBe("I ran out of steps after one change, before I could finish. Want me to carry on?");
		expect(ranOut(5)).toBe("I ran out of steps after 5 changes, before I could finish. Want me to carry on?");
		expect(outOfSteps(10)).toContain("all 10 tool steps");
	});

	test("an answer within its steps is untouched", async () => {
		const s = await session({ toolRounds: 2 }, 3);
		const { said } = await s.ask("Read two screens.");
		expect(said).toBe("You have 2 tasks due today.");
		expect(JSON.stringify(s.requests())).not.toContain("can't call tools now");
	});
});

describe("cancelling", () => {
	test("a cancelled answer ends the turn as cancelled", async () => {
		const fake = fakeModelServer({ delayMs: 400 });
		cleanup.push(fake.stop);
		const c = client(env(fake.url));
		await c.request("initialize", { protocolVersion: 1 });
		const { sessionId } = await c.request("session/new", { cwd: "/tmp", mcpServers: MCP });
		const answering = c.request("session/prompt", { sessionId, prompt: [{ type: "text", text: "What's due today?" }] });
		await Bun.sleep(100);
		await c.server.receive(JSON.stringify({ jsonrpc: "2.0", method: "session/cancel", params: { sessionId } }));
		expect(await answering).toEqual({ stopReason: "cancelled" });
	});
});

// The bundle too: bundling once left a lazily imported module uninitialized.
describe.each(["source", "bundle"])("the agent process (%s)", (kind) => {
	test("starts ToolBelt's MCP server, answers over ACP, and gives the MCP server no API key", async () => {
		const fake = fakeModelServer();
		cleanup.push(fake.stop);
		let entry = join(import.meta.dir, "../src/model-api/main.ts");
		if (kind === "bundle") {
			const dir = mkdtempSync(join(tmpdir(), "model-api-bundle-"));
			cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
			const built = await Bun.build({ entrypoints: [entry], target: "bun", minify: true });
			if (!built.success || built.outputs.length !== 1) throw new AggregateError(built.logs, "bundle failed");
			entry = join(dir, "model-api.js");
			await Bun.write(entry, built.outputs[0]!);
		}
		const proc = Bun.spawn(["bun", entry], {
			env: { PATH: process.env.PATH!, HOME: process.env.HOME!, ...env(fake.url), FAKE_SCREEN: "OnTrack" },
			stdin: "pipe",
			stdout: "pipe",
			stderr: "pipe",
		});
		cleanup.push(() => void proc.kill());
		const lines: any[] = [];
		const reader = (async () => {
			const decoder = new TextDecoder();
			let buffer = "";
			for await (const chunk of proc.stdout) {
				buffer += decoder.decode(chunk, { stream: true });
				for (let at; (at = buffer.indexOf("\n")) >= 0; buffer = buffer.slice(at + 1)) lines.push(JSON.parse(buffer.slice(0, at)));
			}
		})();
		const send = (m: unknown) => {
			proc.stdin.write(JSON.stringify(m) + "\n");
			proc.stdin.flush();
		};
		const reply = async (id: number) => {
			for (let i = 0; i < 200 && !lines.some((l) => l.id === id); i++) await Bun.sleep(25);
			return lines.find((l) => l.id === id);
		};
		send({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: 1 } });
		expect((await reply(1)).result.protocolVersion).toBe(1);
		const mcp = [{ name: "toolbelt", command: "bun", args: [join(import.meta.dir, "fake-mcp-server.ts")], env: [] }];
		send({ jsonrpc: "2.0", id: 2, method: "session/new", params: { cwd: "/tmp", mcpServers: mcp } });
		const sessionId = (await reply(2)).result.sessionId;
		send({ jsonrpc: "2.0", id: 3, method: "session/prompt", params: { sessionId, prompt: [{ type: "text", text: "What's due today?" }] } });
		expect((await reply(3)).result).toEqual({ stopReason: "end_turn" });
		const toolResult = lines.find((l) => l.params?.update?.sessionUpdate === "tool_call_update");
		expect(toolResult.params.update.rawOutput).toBe("OnTrack: 2 tasks today (key: none)");
		proc.stdin.end();
		expect(await proc.exited).toBe(0);
		await reader;
	});
});

describe("probe (the settings' Test)", () => {
	test.each(["chat", "responses", "messages"] as const)("over %s: the model called a tool", async (api) => {
		const fake = fakeModelServer();
		cleanup.push(fake.stop);
		const c = client(env(fake.url, { [ENV.api]: api }));
		await c.request("initialize", { protocolVersion: 1 });
		const probe = await c.request("_toolbelt/probe", {});
		expect(probe).toMatchObject({ ok: true });
		expect(probe.text).toContain("called a tool");
		expect(JSON.stringify(fake.seen.at(-1)!.body)).toContain("ping");
	});

	test("a model that answers without tools, and a refused key", async () => {
		const quiet = fakeModelServer({ noTools: true });
		cleanup.push(quiet.stop);
		expect(await client(env(quiet.url)).request("_toolbelt/probe", {})).toMatchObject({ ok: false, reason: "tools" });
		const refused = fakeModelServer({ fail: 401 });
		cleanup.push(refused.stop);
		const r = await client(env(refused.url)).request("_toolbelt/probe", {});
		expect(r).toMatchObject({ ok: false, reason: "server" });
		expect(r.text).toMatch(/refused the API key/);
	});

	test.each(["chat", "messages"] as const)("over %s: a server on this Mac that answered with another model fails Test", async (api) => {
		const fake = fakeModelServer({ respondAs: "lfm3-1.7b-mlx@8bit" });
		cleanup.push(fake.stop);
		const r = await client(env(fake.url, { [ENV.preset]: "lmstudio", [ENV.api]: api, [ENV.model]: "qwen3.5-4b-mlx" })).request("_toolbelt/probe", {});
		expect(r).toMatchObject({ ok: false, reason: "substituted", text: expect.stringContaining('answered with "lfm3-1.7b-mlx@8bit" instead of "qwen3.5-4b-mlx"') });
	});
});

test("ToolBelt's progress while a call waits for the person's approval is relayed on the tool call", async () => {
	const fake = fakeModelServer();
	cleanup.push(fake.stop);
	const c = client(env(fake.url, { [ENV.api]: "chat" }), [], "Waiting for your approval in ToolBelt");
	await c.request("initialize", { protocolVersion: 1, clientCapabilities: {} });
	const { sessionId } = await c.request("session/new", { cwd: "/tmp", mcpServers: MCP });
	await c.request("session/prompt", { sessionId, prompt: [{ type: "text", text: "What's due today?" }] });
	const updates = c.updates().filter((u) => u.sessionUpdate === "tool_call" || u.sessionUpdate === "tool_call_update");
	expect(updates.map((u) => [u.sessionUpdate, u.status, u._meta?.toolbelt?.progress])).toEqual([
		["tool_call", "in_progress", undefined],
		["tool_call_update", "in_progress", "Waiting for your approval in ToolBelt"],
		["tool_call_update", "completed", undefined],
	]);
});

test("no summaries in the background: idle ones instead, with the threshold as a safety net", async () => {
	const { compactionSettings, oneToken } = await import("../src/model-api/agent");
	expect(compactionSettings(32_768)).toEqual({ enabled: true, reserveTokens: 8192, keepRecentTokens: 4096, backgroundTokens: 0 });
	expect(compactionSettings(200_000).reserveTokens).toBe(16_384);
	// A warm-up asks for one token, in each API's own field.
	expect(oneToken("openai-completions", { model: "m", max_tokens: 4096 })).toEqual({ model: "m", max_tokens: 1 });
	expect(oneToken("openai-completions", { max_completion_tokens: 4096 })).toEqual({ max_completion_tokens: 1 });
	expect(oneToken("anthropic-messages", { max_tokens: 4096 })).toEqual({ max_tokens: 1 });
	expect(oneToken("openai-responses", {})).toEqual({ max_output_tokens: 16 });
	const { warmUp } = await import("../src/model-api/agent");
	const messages = [{ role: "system" }, { role: "user", content: "Q" }, { role: "assistant", content: "A" }, { role: "user", content: "(warm-up)" }];
	expect(warmUp("openai-completions", { messages, max_tokens: 300 })).toEqual({ messages: messages.slice(0, -1), max_tokens: 1 });
});
