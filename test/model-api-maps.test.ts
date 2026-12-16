// The Direct agent with ToolBelt's interaction maps (ToolBelt 0.33.0 and newer): `change` is the
// tool that changes things, the map of the plugin in view starts in the system prompt, and a map
// stays through a long chat's summaries.
import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Message } from "@earendil-works/pi-ai";
import { APPROVAL_TOOLS } from "../src/chat";
import { LAST_PLUGIN } from "../src/model-api/agent";
import { ENV } from "../src/model-api/config";
import { MAP_LEFT_OUT, mapsRead, NOTES_PROMPT, transcript } from "../src/model-api/context";
import { fitMaps, listedPlugins, mapId, mapPlugin, MAPS_INTRO, mapsSection, MAX_MAPS, shownMaps, startingPlugin } from "../src/model-api/maps";
import { CHANGING } from "../src/model-api/prompt";
import { ModelApiServer } from "../src/model-api/server";
import { fakeMap, fakeMapMcp, fakeModelServer } from "./model-api-fakes";

const cleanup: (() => void | Promise<void>)[] = [];
afterEach(async () => {
	for (const c of cleanup.splice(0)) await c();
});

const MCP = [{ name: "toolbelt", command: "bun", args: ["toolbelt", "mcp"], env: [] }];
const ONTRACK = fakeMap("ontrack", "OnTrack", "1a2b3c4d");
const UPKEEP = fakeMap("upkeep", "Upkeep", "99887766", '## Screen "updates": Updates\nRow actions: Update');
const TWO = "- ontrack (OnTrack): Tasks. You can read and act. Screens: tasks (default).\n- upkeep (Upkeep): Software updates. You can read and act. Screens: updates (default).";

/** A Direct agent talking to a fake model server and a fake ToolBelt with maps. */
function direct(o: { maps?: Record<string, string>; plugins?: string; model?: Parameters<typeof fakeModelServer>[0]; env?: Record<string, string> } = {}) {
	const fake = fakeModelServer(o.model ?? { noTools: true });
	cleanup.push(fake.stop);
	const calls: { name: string; args: any }[] = [];
	const maps = o.maps ?? { ontrack: ONTRACK };
	const out: any[] = [];
	const log: string[] = [];
	const env = { [ENV.preset]: "omlx", [ENV.url]: fake.url, [ENV.model]: "small", [ENV.api]: "chat", ...o.env };
	const server = new ModelApiServer({ version: "test", env, send: (line) => out.push(JSON.parse(line)), startMcp: () => fakeMapMcp(calls, maps, o.plugins)(), log: (line) => log.push(line) });
	cleanup.push(() => server.close());
	let id = 0;
	const request = async (method: string, params: unknown) => {
		const n = ++id;
		await server.receive(JSON.stringify({ jsonrpc: "2.0", id: n, method, params }));
		const reply = out.find((m) => m.id === n);
		if (reply?.error) throw new Error(reply.error.message);
		return reply?.result;
	};
	const chat = async (meta?: unknown) => (await request("session/new", { cwd: "/tmp", mcpServers: MCP, ...(meta ? { _meta: meta } : {}) })).sessionId as string;
	const ask = (sessionId: string, text: string, meta?: unknown) => request("session/prompt", { sessionId, prompt: [{ type: "text", text }], ...(meta ? { _meta: meta } : {}) });
	/** The chat requests the model server got: each one's system prompt and the rest of its messages. */
	const requests = () => fake.seen.filter((s) => s.path === "/v1/chat/completions" && s.body.tools?.length).map((s) => ({ system: String(s.body.messages[0].content), rest: JSON.stringify(s.body.messages.slice(1)) }));
	const mapReads = () => calls.filter((c) => c.name === "read_map").map((c) => c.args.plugin);
	return { request, chat, ask, requests, mapReads, calls, maps, log, fake };
}

describe("change is the tool that changes things", () => {
	test("a change, by its name or one it replaced, starts reads over and may wait for the person", () => {
		for (const tool of ["change", "run_action", "fill_form", "run_batch"]) {
			expect(CHANGING.has(tool)).toBe(true);
			expect(APPROVAL_TOOLS.has(tool)).toBe(true);
		}
		expect(APPROVAL_TOOLS.has("show_screen")).toBe(true);
		for (const tool of ["read_map", "read_screen", "search_screens", "read_history", "toolbelt_status"]) expect(CHANGING.has(tool) || APPROVAL_TOOLS.has(tool)).toBe(false);
	});

	test("after a change the same read is sent again; without one it isn't", async () => {
		// The model asks for `change` each round: the read-again guard must not take it for a read.
		const d = direct({ model: { tool: "change", toolRounds: 3 }, maps: {} });
		await d.request("initialize", { protocolVersion: 1 });
		await d.ask(await d.chat(), "Mark all three done");
		expect(d.calls.filter((c) => c.name === "change")).toHaveLength(3);
	});
});

describe("what a map says of itself, and which plugin a chat starts with", () => {
	test("a map names its plugin and its id", () => {
		expect(mapPlugin(ONTRACK)).toBe("ontrack");
		expect(mapId(ONTRACK)).toBe("1a2b3c4d");
		expect(mapPlugin("OnTrack · Today")).toBeNull();
		expect(mapId("OnTrack · Today")).toBeNull();
	});

	test("ToolBelt's instructions list the plugins, and where the agent can act", () => {
		const instructions = `ToolBelt is a Mac app.\n\nPlugins now:\n${TWO}\n- ondisk (OnDisk): Disk space. Read only. Screens: disk (default).\n1 more plugin is kept from agents.`;
		expect(listedPlugins(instructions)).toEqual([{ id: "ontrack", act: true }, { id: "upkeep", act: true }, { id: "ondisk", act: false }]);
		expect(listedPlugins("ToolBelt is a Mac app.")).toEqual([]);
	});

	test("a chat starts with the plugin last worked in, else the only one to act in, else the only one", () => {
		const list = (plugins: string) => `Plugins now:\n${plugins}`;
		const readOnly = "- ondisk (OnDisk): Disk space. Read only. Screens: disk (default).";
		expect(startingPlugin(list(TWO), "upkeep")).toBe("upkeep");
		expect(startingPlugin(list(TWO), null)).toBeNull(); // two to act in: the model reads the map it needs
		expect(startingPlugin(list(TWO), "removed")).toBeNull();
		expect(startingPlugin(list(`${TWO.split("\n")[0]}\n${readOnly}`), null)).toBe("ontrack");
		expect(startingPlugin(list(readOnly), null)).toBe("ondisk");
		expect(startingPlugin(list("- none"), "ontrack")).toBeNull();
		expect(startingPlugin("An older ToolBelt's instructions.", "ontrack")).toBeNull();
	});

	test("the section holds the maps whole and reads back as the same maps", () => {
		expect(mapsSection([])).toBeUndefined();
		const section = mapsSection([{ plugin: "ontrack", text: ONTRACK }, { plugin: "upkeep", text: UPKEEP }])!;
		expect(section.startsWith(MAPS_INTRO)).toBe(true);
		expect(section).toContain(ONTRACK);
		expect(section).toContain(UPKEEP);
		// As pi-durable replays it for a reopened chat: tagged.
		expect(shownMaps(`<maps>\n${section}\n</maps>`)).toEqual([{ plugin: "ontrack", text: ONTRACK }, { plugin: "upkeep", text: UPKEEP }]);
		expect(shownMaps(undefined)).toEqual([]);
	});

	test("maps that don't fit make room, the plugin in view last", () => {
		const map = (plugin: string, size = 100) => ({ plugin, text: "x".repeat(size) });
		const many = ["a", "b", "c", "d", "e"].map((p) => map(p));
		expect(fitMaps(many, 10_000, "a").map((m) => m.plugin)).toEqual(["a", "d", "e"]);
		expect(fitMaps(many, 10_000, null)).toHaveLength(MAX_MAPS);
		expect(fitMaps([map("a"), map("b")], 150, "a").map((m) => m.plugin)).toEqual(["a"]);
		expect(fitMaps([map("a", 500)], 150, "a")).toEqual([]); // too long on its own
	});
});

describe("the map of the plugin in view starts in the system prompt", () => {
	test("a new chat reads the map once and every request carries it, after ToolBelt's instructions", async () => {
		const d = direct();
		await d.request("initialize", { protocolVersion: 1 });
		const id = await d.chat();
		await d.ask(id, "Add milk");
		await d.ask(id, "And bread");
		expect(d.mapReads()).toEqual(["ontrack"]); // not once per question
		const [first, second] = d.requests();
		expect(first!.system).toContain(ONTRACK);
		expect(first!.system.indexOf("Plugins now:")).toBeLessThan(first!.system.indexOf(MAPS_INTRO));
		expect(first!.system.trimEnd().endsWith("</maps>")).toBe(true); // last: what's before it stays cached
		expect(second!.system).toBe(first!.system);
	});

	test("with several plugins to act in and nothing saying which is open, none is read: the model has read_map", async () => {
		const d = direct({ maps: { ontrack: ONTRACK, upkeep: UPKEEP }, plugins: TWO });
		await d.request("initialize", { protocolVersion: 1 });
		await d.ask(await d.chat(), "Hi");
		expect(d.mapReads()).toEqual([]);
		expect(d.requests()[0]!.system).not.toContain("<maps>");
		expect(JSON.stringify(d.fake.seen.at(-1)!.body.tools)).toContain("read_map");
	});

	test("a map that can't be read is done without", async () => {
		const d = direct({ maps: {} });
		await d.request("initialize", { protocolVersion: 1 });
		await d.ask(await d.chat(), "Hi");
		expect(d.mapReads()).toEqual(["ontrack"]);
		expect(d.requests()[0]!.system).not.toContain("<maps>");
		expect(d.log.some((l) => l.startsWith("no map of ontrack"))).toBe(true);
	});

	test("the client says which plugin is open: its map, and another's when the person moves on", async () => {
		const d = direct({ maps: { ontrack: ONTRACK, upkeep: UPKEEP }, plugins: TWO });
		await d.request("initialize", { protocolVersion: 1 });
		const id = await d.chat({ toolbelt: { plugin: "upkeep" } });
		await d.ask(id, "What's out of date?", { toolbelt: { plugin: "upkeep" } });
		await d.ask(id, "Add milk", { toolbelt: { plugin: "ontrack" } });
		await d.ask(id, "And bread", { toolbelt: { plugin: "ontrack" } });
		expect(d.mapReads()).toEqual(["upkeep", "ontrack"]);
		const [first, second, third] = d.requests();
		expect(first!.system).toContain(UPKEEP);
		expect(first!.system).not.toContain(ONTRACK);
		expect(second!.system).toContain(ONTRACK);
		expect(second!.system).toContain(UPKEEP); // still kept: it fits
		expect(third!.system).toBe(second!.system);
	});

	test("the next new chat starts with the plugin the last one worked in, also after a restart", async () => {
		const state = mkdtempSync(join(tmpdir(), "model-api-maps-"));
		cleanup.push(() => rmSync(state, { recursive: true, force: true }));
		const options = { maps: { ontrack: ONTRACK, upkeep: UPKEEP }, plugins: TWO, env: { [ENV.state]: state } };
		const d = direct({ ...options, model: {} }); // the model reads a screen of "ontrack"
		await d.request("initialize", { protocolVersion: 1 });
		await d.ask(await d.chat(), "What's due?");
		expect(d.mapReads()).toEqual([]);
		expect(readFileSync(join(state, LAST_PLUGIN), "utf8")).toBe("ontrack");
		await d.ask(await d.chat(), "Add milk");
		expect(d.mapReads()).toEqual(["ontrack"]);

		const again = direct(options);
		await again.request("initialize", { protocolVersion: 1 });
		await again.ask(await again.chat(), "Add bread");
		expect(again.requests()[0]!.system).toContain(ONTRACK);
	});
});

describe("a map stays through a long chat", () => {
	const call = (id: string, name: string, args: unknown) => ({ role: "assistant", content: [{ type: "toolCall", id, name, arguments: args }] }) as unknown as Message;
	const result = (id: string, name: string, text: string, isError = false) => ({ role: "toolResult", toolCallId: id, toolName: name, isError, content: [{ type: "text", text }] }) as unknown as Message;

	test("the maps the model read are found in what a summary replaces", () => {
		const messages = [
			call("a", "read_map", {}), // the plugin list: not a map
			result("a", "read_map", "Plugins:\n- ontrack (OnTrack)"),
			call("b", "read_map", { plugin: "ontrack" }),
			result("b", "read_map", ONTRACK),
			call("c", "read_map", { plugin: "nope" }),
			result("c", "read_map", 'No plugin "nope" is available to agents.', true),
			call("d", "read_screen", { plugin: "upkeep" }),
			result("d", "read_screen", "Upkeep · Updates"),
		];
		expect(mapsRead(messages)).toEqual([{ plugin: "ontrack", text: ONTRACK }]);
	});

	test("the summarizer isn't given a map to shorten", () => {
		const t = transcript([call("b", "read_map", { plugin: "ontrack" }), result("b", "read_map", ONTRACK)]);
		expect(t).toContain(`read_map returned: ${MAP_LEFT_OUT}`);
		expect(t).not.toContain("New task");
	});

	// One question whose answer reads OnTrack's map, a second one, then the chat is idle and past half
	// its context (the fake model says so): it's summarized. The summary replaces the first exchange.
	const BIG = fakeMap("ontrack", "OnTrack", "1a2b3c4d", `## Screen "tasks": Tasks\n${"Row actions: Complete; Start working; Stall…\n".repeat(700)}`);
	async function summarized(d: ReturnType<typeof direct>, id: string) {
		await d.ask(id, "Add milk to the shopping list");
		await d.ask(id, "And bread");
		const before = d.requests().length;
		expect(await d.request("_toolbelt/idle", { sessionId: id })).toMatchObject({ summarized: true });
		return before;
	}

	test("a map the model read itself moves to the system prompt when a summary replaces its read", async () => {
		const d = direct({ maps: { ontrack: BIG, upkeep: UPKEEP }, plugins: TWO, model: { tool: "read_map", tokens: 20_000, answer: "Added." } });
		await d.request("initialize", { protocolVersion: 1 });
		const id = await d.chat();
		expect(d.mapReads()).toEqual([]); // two plugins to act in: none to start with
		const before = await summarized(d, id);
		expect(d.requests()[0]!.system).not.toContain("<maps>");
		expect(d.requests()[0]!.rest).not.toContain("# Map of OnTrack");
		await d.ask(id, "What did I add?");
		const after = d.requests().slice(before).at(-1)!;
		expect(after.system).toContain(BIG);
		// Whole in the prompt, and no longer in the conversation the summary shortened.
		expect(after.rest.split("# Map of OnTrack").length).toBeLessThanOrEqual(2);
	});

	test("the map a chat started with is still whole after a summary, and wasn't read again", async () => {
		const d = direct({ maps: { ontrack: BIG }, model: { tokens: 20_000, answer: "Added." } });
		await d.request("initialize", { protocolVersion: 1 });
		const id = await d.chat();
		await summarized(d, id);
		await d.ask(id, "What did I add?");
		const all = d.requests();
		expect(all.at(-1)!.system).toBe(all[0]!.system);
		expect(all[0]!.system).toContain(BIG);
		expect(d.mapReads()).toEqual(["ontrack"]);
	});

	test("a kept map isn't read again on a timer: an idle chat, however old its map, reads nothing", async () => {
		const d = direct();
		await d.request("initialize", { protocolVersion: 1 });
		const id = await d.chat();
		await d.ask(id, "Add milk");
		const realNow = Date.now;
		cleanup.push(() => void (Date.now = realNow));
		Date.now = () => realNow() + 60 * 60_000;
		d.maps.ontrack = fakeMap("ontrack", "OnTrack", "5e6f7a8b", '## Screen "tasks": Tasks\nToolbar actions: New task…; New label…');
		await d.request("_toolbelt/idle", { sessionId: id });
		await d.ask(id, "And bread");
		expect(d.mapReads()).toEqual(["ontrack"]);
		expect(d.requests().at(-1)!.system).toBe(d.requests()[0]!.system);
	});

	test("the kept map follows a newer one the model read itself, from the next question on", async () => {
		const d = direct({ model: { tool: "read_map", answer: "Done." } });
		await d.request("initialize", { protocolVersion: 1 });
		const id = await d.chat();
		const changed = fakeMap("ontrack", "OnTrack", "5e6f7a8b", '## Screen "tasks": Tasks\nToolbar actions: New task…; New label…');
		d.maps.ontrack = changed;
		await d.ask(id, "Add a label");
		expect(d.requests()[0]!.system).toContain("1a2b3c4d");
		await d.ask(id, "And another");
		const last = d.requests().at(-1)!.system;
		expect(last).toContain(changed);
		expect(last).not.toContain("1a2b3c4d");
	});

	test("a kept chat reopens with the maps it had", async () => {
		const state = mkdtempSync(join(tmpdir(), "model-api-maps-"));
		cleanup.push(() => rmSync(state, { recursive: true, force: true }));
		writeFileSync(join(state, LAST_PLUGIN), "ontrack");
		const options = { maps: { ontrack: ONTRACK, upkeep: UPKEEP }, plugins: TWO, env: { [ENV.state]: state } };
		const first = direct(options);
		await first.request("initialize", { protocolVersion: 1 });
		const id = await first.chat();
		await first.ask(id, "Add milk");
		expect(first.requests()[0]!.system).toContain(ONTRACK);

		const second = direct(options);
		await second.request("initialize", { protocolVersion: 1 });
		await second.request("session/load", { sessionId: id, cwd: "/tmp", mcpServers: MCP });
		await second.ask(id, "And bread");
		expect(second.mapReads()).toEqual([]); // as it was
		expect(second.requests()[0]!.system).toBe(first.requests()[0]!.system);
	});
});

describe("notes for the session after this one (_toolbelt/notes)", () => {
	/** The summarizer's requests: the ones without tools. */
	const written = (d: ReturnType<typeof direct>) => d.fake.seen.filter((x) => x.path === "/v1/chat/completions" && !x.body.tools?.length);

	test("written from the chat as it stands, with the notes prompt, and the chat isn't changed", async () => {
		const d = direct({ model: { noTools: true, answer: "Offsite for 30 people at Lakeside Lodge." } });
		await d.request("initialize", { protocolVersion: 1 });
		const id = await d.chat();
		expect(await d.request("_toolbelt/notes", { sessionId: id })).toEqual({ text: null });
		expect(written(d)).toHaveLength(0);
		await d.ask(id, "Plan the offsite for 30 people.");
		const notes = await d.request("_toolbelt/notes", { sessionId: id });
		expect(notes).toMatchObject({ text: "Offsite for 30 people at Lakeside Lodge." });
		const request = written(d).at(-1)!.body;
		expect(request.messages[0]).toMatchObject({ role: "system", content: NOTES_PROMPT });
		expect(JSON.stringify(request.messages[1])).toContain("Person: Plan the offsite for 30 people.");
		// The chat goes on as before: its next request still starts with the same conversation.
		const before = d.requests().length;
		await d.ask(id, "Book it.");
		expect(d.requests().slice(before)[0]!.rest).toContain("Plan the offsite for 30 people.");
		expect(d.requests().slice(before)[0]!.rest).not.toContain("Lakeside Lodge holds");
		await expect(d.request("_toolbelt/notes", { sessionId: "00000000-0000-0000-0000-000000000000" })).rejects.toThrow("Unknown chat.");
	});

	test("after a summary they start from it, marked as a summary rather than as the person's words", async () => {
		// A map big enough that the summary replaces the first exchange, which read it.
		const big = fakeMap("ontrack", "OnTrack", "1a2b3c4d", `## Screen "tasks": Tasks\n${"Row actions: Complete; Start working; Stall…\n".repeat(700)}`);
		const d = direct({ maps: { ontrack: big }, model: { tool: "read_map", tokens: 20_000, answer: "Added." } });
		await d.request("initialize", { protocolVersion: 1 });
		const id = await d.chat();
		await d.ask(id, "Add milk to the shopping list");
		await d.ask(id, "And bread");
		expect(await d.request("_toolbelt/idle", { sessionId: id })).toMatchObject({ summarized: true });
		await d.request("_toolbelt/notes", { sessionId: id });
		const text = JSON.stringify(written(d).at(-1)!.body.messages[1]);
		expect(text).toContain("Summary of the conversation before this:");
		expect(text).not.toContain("Person: The conversation history before this point");
	});

	test("they build on the notes as they are, keeping what the person changed", async () => {
		const d = direct({ model: { noTools: true, answer: "Offsite for 30 people at Lakeside Lodge, booked." } });
		await d.request("initialize", { protocolVersion: 1 });
		const id = await d.chat();
		await d.ask(id, "Book Lakeside Lodge.");
		await d.request("_toolbelt/notes", { sessionId: id, notes: "Offsite for 30 people.", edited: true });
		const text = JSON.stringify(written(d).at(-1)!.body.messages[1]);
		expect(text).toContain("Person: Book Lakeside Lodge.");
		expect(text).toContain("Your current notes, to bring up to date with the conversation above. The person edited them");
		expect(text).toContain("<notes>\\nOffsite for 30 people.\\n</notes>");
		await d.request("_toolbelt/notes", { sessionId: id, notes: "Offsite for 30 people.", edited: false });
		expect(JSON.stringify(written(d).at(-1)!.body.messages[1])).not.toContain("The person edited them");
	});
});
