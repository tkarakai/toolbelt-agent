// Fakes for the Model API agent's tests: a model server that speaks each API (it asks for one tool
// call, then answers from the tool's result) and ToolBelt's MCP server in memory.
import type { McpTransport } from "../src/model-api/mcp";

export type Seen = { path: string; body: any; headers: Record<string, string> };

const sse = (events: unknown[]) => events.map((e) => `data: ${JSON.stringify(e)}\n\n`).join("");
const named = (events: [string, unknown][]) => events.map(([event, data]) => `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`).join("");

/** Whether the request already carries the tool's result. */
function hasToolResult(body: any): boolean {
	const text = JSON.stringify(body.messages ?? body.input ?? []);
	return /"role":"tool"|function_call_output|"tool_result"/.test(text);
}

export function fakeModelServer(o: { /** Over the chat API: `say` is written only once this many calls were answered. */ sayFrom?: number; /** Over the chat API: the tool the model asks for (`read_screen` by default). */ tool?: string; /** Over the chat API: the tokens an answer says its request took. */ tokens?: number; answer?: string; fail?: number; delayMs?: number; noTools?: boolean; respondAs?: string; /** Over the chat API: ask for the tool this many times before answering. */ toolRounds?: number; /** Over the chat API: each call reads another plugin, so none repeats one. */ distinct?: boolean; /** Over the chat API, when the request says the steps ran out: answer (default), or call a tool anyway. */ wrap?: "answer" | "tools"; wrapAnswer?: string; /** Over the chat API: text the model writes in the message that asks for the tool. */ say?: string; /** Over the chat API: what the model answers when told it said it changed something and didn't (`CLAIMED`). */ claimedAnswer?: string; /** The server has a decision model (d3-mini), answering `/systemone` with this choice. */ decision?: { choice: string; probabilities: Record<string, number> } } = {}) {
	const seen: Seen[] = [];
	const plain = o.answer ?? "You have 2 tasks due today.";
	const server = Bun.serve({
		port: 0,
		hostname: "127.0.0.1",
		async fetch(req) {
			const url = new URL(req.url);
			// Answer only what a model client sends. Other programs on the machine may probe a new
			// local port (a GET of `/`, say); those must neither crash the fake nor count as seen.
			const listing = req.method === "GET" && url.pathname.endsWith("/models");
			if (!listing && req.method !== "POST") return new Response("not found", { status: 404 });
			const body = req.method === "POST" ? await req.json() : null;
			seen.push({ path: url.pathname, body, headers: Object.fromEntries(req.headers) });
			if (o.delayMs && req.method === "POST") await Bun.sleep(o.delayMs);
			if (o.fail) return new Response(JSON.stringify({ error: { message: "nope" } }), { status: o.fail, headers: { "content-type": "application/json" } });
			if (url.pathname.endsWith("/models")) return Response.json({ data: [{ id: "small", context_length: 65536 }, { id: "big" }, { id: "mlx-community/tiny-4bit", max_model_len: 8192 }, ...(o.decision ? [{ id: "d3-mini-oQ8e" }] : [])] });
			if (url.pathname.endsWith("/systemone")) return o.decision ? Response.json({ answers: { kind: o.decision } }) : new Response("not found", { status: 404 });
			const stream = (text: string) => new Response(text, { headers: { "content-type": "text/event-stream" } });
			const rounds = (JSON.stringify(body?.messages ?? []).match(/"role":"tool"/g) ?? []).length;
			// The plugin says the steps ran out at the end of the request (`outOfSteps`).
			const wrapping = /can't call tools now/.test(JSON.stringify((body?.messages ?? []).at(-1) ?? {}));
			// A request without tools is the summarizer's: it gets text. Otherwise a tool is asked for once
			// per question (or `toolRounds` times), then the answer follows.
			const asked = (body?.messages ?? []).findLastIndex((m: any) => m.role === "user");
			const answeredNow = (body?.messages ?? []).slice(asked + 1).some((m: any) => m.role === "tool");
			const claimed = o.claimedAnswer !== undefined && /your answer says something was added or changed/.test(JSON.stringify((body?.messages ?? []).at(-1) ?? {}));
			const done = wrapping ? o.wrap !== "tools" : claimed || o.noTools || !body?.tools?.length && url.pathname.endsWith("/chat/completions") || (o.toolRounds ? rounds >= o.toolRounds : o.tool ? answeredNow : hasToolResult(body));
			const answer = wrapping ? (o.wrapAnswer ?? "I read 3 screens; 2 are left. Want me to carry on?") : claimed ? o.claimedAnswer! : plain;
			const args = o.distinct ? `{"plugin":"ontrack-${rounds}"}` : '{"plugin":"ontrack"}';
			if (url.pathname.endsWith("/chat/completions")) {
				const base = { id: "c1", object: "chat.completion.chunk", created: 1, model: o.respondAs ?? body.model };
				return stream(
					sse(
						done
							? [
									{ ...base, choices: [{ index: 0, delta: { role: "assistant", content: answer.slice(0, 9) } }] },
									{ ...base, choices: [{ index: 0, delta: { content: answer.slice(9) } }] },
									{ ...base, choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: (o.tokens ?? 58) - 8, completion_tokens: 8, total_tokens: o.tokens ?? 58 } },
								]
							: [
									...(o.say && rounds >= (o.sayFrom ?? 0) ? [{ ...base, choices: [{ index: 0, delta: { role: "assistant", content: o.say } }] }] : []),
									{ ...base, choices: [{ index: 0, delta: { role: "assistant", tool_calls: [{ index: 0, id: "t1", type: "function", function: { name: o.tool ?? "read_screen", arguments: "" } }] } }] },
									{ ...base, choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: args } }] } }] },
									{ ...base, choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }], usage: { prompt_tokens: 40, completion_tokens: 5, total_tokens: 45 } },
								],
					) + "data: [DONE]\n\n",
				);
			}
			if (url.pathname.endsWith("/responses")) {
				const resp = { id: "r1", object: "response", model: body.model, status: "in_progress", output: [] as unknown[] };
				const usage = { input_tokens: 40, output_tokens: 5, total_tokens: 45, input_tokens_details: { cached_tokens: 0 }, output_tokens_details: { reasoning_tokens: 0 } };
				if (!done) {
					const item = { type: "function_call", id: "fc1", call_id: "t1", name: "read_screen", arguments: '{"plugin":"ontrack"}', status: "completed" };
					return stream(
						named([
							["response.created", { type: "response.created", sequence_number: 0, response: resp }],
							["response.output_item.added", { type: "response.output_item.added", sequence_number: 1, output_index: 0, item: { ...item, arguments: "", status: "in_progress" } }],
							["response.function_call_arguments.delta", { type: "response.function_call_arguments.delta", sequence_number: 2, item_id: "fc1", output_index: 0, delta: item.arguments }],
							["response.function_call_arguments.done", { type: "response.function_call_arguments.done", sequence_number: 3, item_id: "fc1", output_index: 0, arguments: item.arguments }],
							["response.output_item.done", { type: "response.output_item.done", sequence_number: 4, output_index: 0, item }],
							["response.completed", { type: "response.completed", sequence_number: 5, response: { ...resp, status: "completed", output: [item], usage } }],
						]),
					);
				}
				const msg = { type: "message", id: "m1", role: "assistant", status: "completed", content: [{ type: "output_text", text: answer, annotations: [] }] };
				return stream(
					named([
						["response.created", { type: "response.created", sequence_number: 0, response: resp }],
						["response.output_item.added", { type: "response.output_item.added", sequence_number: 1, output_index: 0, item: { ...msg, content: [], status: "in_progress" } }],
						["response.content_part.added", { type: "response.content_part.added", sequence_number: 2, item_id: "m1", output_index: 0, content_index: 0, part: { type: "output_text", text: "", annotations: [] } }],
						["response.output_text.delta", { type: "response.output_text.delta", sequence_number: 3, item_id: "m1", output_index: 0, content_index: 0, delta: answer }],
						["response.output_text.done", { type: "response.output_text.done", sequence_number: 4, item_id: "m1", output_index: 0, content_index: 0, text: answer }],
						["response.content_part.done", { type: "response.content_part.done", sequence_number: 5, item_id: "m1", output_index: 0, content_index: 0, part: msg.content[0] }],
						["response.output_item.done", { type: "response.output_item.done", sequence_number: 6, output_index: 0, item: msg }],
						["response.completed", { type: "response.completed", sequence_number: 7, response: { ...resp, status: "completed", output: [msg], usage } }],
					]),
				);
			}
			if (url.pathname.endsWith("/messages")) {
				const start = { type: "message_start", message: { id: "msg1", type: "message", role: "assistant", model: o.respondAs ?? body.model, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 40, output_tokens: 1 } } };
				return stream(
					named(
						done
							? [
									["message_start", start],
									["content_block_start", { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } }],
									["content_block_delta", { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: answer } }],
									["content_block_stop", { type: "content_block_stop", index: 0 }],
									["message_delta", { type: "message_delta", delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 8 } }],
									["message_stop", { type: "message_stop" }],
								]
							: [
									["message_start", start],
									["content_block_start", { type: "content_block_start", index: 0, content_block: { type: "tool_use", id: "t1", name: "read_screen", input: {} } }],
									["content_block_delta", { type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: '{"plugin":"ontrack"}' } }],
									["content_block_stop", { type: "content_block_stop", index: 0 }],
									["message_delta", { type: "message_delta", delta: { stop_reason: "tool_use", stop_sequence: null }, usage: { output_tokens: 5 } }],
									["message_stop", { type: "message_stop" }],
								],
					),
				);
			}
			return new Response("not found", { status: 404 });
		},
	});
	return { url: `http://127.0.0.1:${server.port}/v1`, seen, stop: () => server.stop(true) };
}

/** A plugin's map as ToolBelt's `read_map` writes it: the plugin on its first line, the map's id on its second. */
export function fakeMap(plugin: string, name: string, id: string, body = "## Screen \"tasks\": Tasks\nToolbar actions: New task… (opens a dialog: Title (text); Due (a date))"): string {
	return `# Map of ${name} (plugin "${plugin}") 1.0.0. What it's for.\nMap ${id}: it stays right until this plugin's labels, settings or version change.\nHow to change things: change.\n\n${body}`;
}

/**
 * ToolBelt's MCP server with maps (ToolBelt 0.33.0 and newer), in memory: `read_screen`, `read_map`
 * and `change`, and instructions that end with the plugins. `maps` gives each plugin's map as it is
 * now (change it to change the map); a plugin without one is refused.
 */
export function fakeMapMcp(calls: { name: string; args: any }[], maps: Record<string, string>, plugins = "- ontrack (OnTrack): Tasks. You can read and act. Screens: tasks (default)."): () => McpTransport {
	return () => {
		let onLine: (line: string) => void = () => {};
		const reply = (id: unknown, result: unknown) => queueMicrotask(() => onLine(JSON.stringify({ jsonrpc: "2.0", id, result })));
		const plugin = { type: "object", properties: { plugin: { type: "string" } } };
		return {
			write(line) {
				const m = JSON.parse(line);
				if (m.method === "initialize") reply(m.id, { protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "toolbelt" }, instructions: `ToolBelt shows the person's plugins. A map you already have needs no read_map.\n\nPlugins now:\n${plugins}` });
				else if (m.method === "tools/list") reply(m.id, { tools: ["read_map", "read_screen", "change"].map((name) => ({ name, description: name, inputSchema: plugin })) });
				else if (m.method === "tools/call") {
					calls.push({ name: m.params.name, args: m.params.arguments });
					const map = maps[m.params.arguments?.plugin];
					if (m.params.name !== "read_map") reply(m.id, { content: [{ type: "text", text: "OnTrack · Today: Budget review (due 3 PM)" }] });
					else reply(m.id, map ? { content: [{ type: "text", text: map }] } : { content: [{ type: "text", text: `No plugin "${m.params.arguments?.plugin}" is available to agents.` }], isError: true });
				}
			},
			listen(l) {
				onLine = l;
			},
			close() {},
		};
	};
}

/**
 * ToolBelt's MCP server, in memory: one tool, `read_screen`. With `progress`, a call that asks for
 * progress hears it first, as ToolBelt reports a call waiting for the person's approval. With
 * `fails`, every call is refused with that message.
 */
export function fakeMcp(calls: { name: string; args: unknown }[] = [], progress?: string, fails?: string, /** More tools it offers, beside read_screen (such as change). */ more: string[] = []): () => McpTransport {
	return () => {
		let onLine: (line: string) => void = () => {};
		const reply = (id: unknown, result: unknown) => queueMicrotask(() => onLine(JSON.stringify({ jsonrpc: "2.0", id, result })));
		return {
			write(line) {
				const m = JSON.parse(line);
				if (m.method === "initialize") reply(m.id, { protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "toolbelt" }, instructions: "ToolBelt shows the person's plugins. Read a screen before answering." });
				else if (m.method === "tools/list") reply(m.id, { tools: ["read_screen", ...more].map((name) => ({ name, description: name === "read_screen" ? "Reads a plugin's screen." : `The ${name} tool.`, inputSchema: { type: "object", properties: { plugin: { type: "string" } }, required: ["plugin"] } })) });
				else if (m.method === "tools/call") {
					calls.push({ name: m.params.name, args: m.params.arguments });
					const token = m.params._meta?.progressToken;
					if (progress && token !== undefined) queueMicrotask(() => onLine(JSON.stringify({ jsonrpc: "2.0", method: "notifications/progress", params: { progressToken: token, progress: 0, total: 60, message: progress } })));
					reply(m.id, fails ? { content: [{ type: "text", text: fails }], isError: true } : { content: [{ type: "text", text: "OnTrack · Today: Budget review (due 3 PM), Sign contract (due 5 PM)" }] });
				}
			},
			listen(l) {
				onLine = l;
			},
			close() {},
		};
	};
}
