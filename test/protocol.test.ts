// Protocol 3 through the SDK's fake host, which checks what ToolBelt checks: every message is
// valid and every render uses only declared action and form ids. The plugin runs in this process in
// probe mode (no agent is started, nothing is looked up) over a temporary data folder with a saved
// custom agent and four saved chats.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fakeHost } from "@toolbelt/sdk/testing";
import { parseSettings, saveSettings } from "../src/settings";
import { Threads } from "../src/threads";

const root = mkdtempSync(join(tmpdir(), "agent-protocol-"));
const env = { TOOLBELT_DATA_DIR: root, TOOLBELT_LIFECYCLE_MODE: "probe", HOME: root };
const saved = Object.fromEntries(Object.keys(env).map((k) => [k, process.env[k]]));
const IDS = ["chatone1", "chattwo2", "chatthree3", "chatfour4"];
let host: ReturnType<typeof fakeHost>;

beforeAll(async () => {
	// The Model API's address is the discard port: listing its models fails at once.
	saveSettings(root, parseSettings({ active: "custom:1", custom: [{ id: "1", name: "Fake", command: "/nonexistent/fake-agent", vars: [] }], modelApi: { url: "http://127.0.0.1:9/v1" } }));
	const threads = new Threads(root);
	IDS.forEach((id, i) =>
		threads.save({
			id,
			title: `Chat ${i + 1}`,
			created: 1000 + i,
			updated: Date.now() - i * 60_000,
			pinned: false,
			agent: "custom:1",
			agentName: "Fake",
			count: 2,
			messages: [
				{ role: "user", author: "You", text: `Question ${i + 1}`, at: 1000 },
				{ role: "tool", text: "done", tool: { name: "read_screen", detail: "{}" } },
				{ role: "assistant", text: `Answer ${i + 1}`, at: 1001 },
			],
			sessionId: null,
		}),
	);
	Object.assign(process.env, env);
	// The plugin reads its data folder when it loads.
	const { definition } = await import("../src/index");
	host = fakeHost(definition);
	await host.hello();
	await host.open("floating");
});

afterAll(() => {
	host.send({ type: "shutdown" });
	host.close();
	for (const [k, v] of Object.entries(saved)) v === undefined ? delete process.env[k] : (process.env[k] = v);
	rmSync(root, { recursive: true, force: true });
});

const tree = () => host.tree("floating") as any;
const clean = () => {
	expect(host.rejected).toEqual([]);
	expect(host.invalid).toEqual([]);
};

describe("declarations", () => {
	test("the ask bar offers the three recent chats, each a declared action", () => {
		expect(tree()).toMatchObject({ type: "floating", mode: "bar" });
		const ids = tree().suggestions.map((s: { id: string }) => s.id);
		expect(ids.slice(0, 4)).toEqual(["thread:chatone1", "thread:chattwo2", "thread:chatthree3", "history"]);
		for (const id of ids) expect(host.declarations.actions[id]).toBeDefined();
		expect(host.declarations.actions["thread:chatfour4"]).toBeUndefined();
		clean();
	});

	test("each action says what it does", () => {
		const effect = (id: string) => host.declarations.actions[id]?.effect;
		for (const id of ["ask", "suggest:attention", "stop", "test", "use", "refresh-models", "keep-retry"]) expect(effect(id)).toBe("external");
		for (const id of ["rename", "pin", "unpin", "save"]) expect(effect(id)).toBe("write");
		for (const id of ["delete-thread", "clear-threads", "delete"]) expect(effect(id)).toBe("destructive");
		for (const id of ["new-chat", "history", "notes", "settings", "open-agent", "open-thread", "discard", "earlier", "thread:chatone1"]) expect(effect(id)).toBe("view");
		expect(host.declarations.forms).toEqual({
			history: { effect: "view" },
			conversations: { effect: "write" },
			notes: { effect: "write" },
			agent: { effect: "view" },
			"model-api": { effect: "view" },
			"model-api-advanced": { effect: "view" },
			voice: { effect: "write" },
			"voice-wake": { effect: "write" },
			"voice-only": { effect: "write" },
			"voice-phrases": { effect: "write" },
			"voice-tuning-fillers": { effect: "write" },
			"voice-tuning-turns": { effect: "write" },
			"voice-tuning-over": { effect: "write" },
			"voice-tuning-echo": { effect: "write" },
		});
		expect(effect("voice-heard")).toBe("external");
		expect(effect("voice-forget")).toBe("destructive");
		expect(effect("voice-wake-forget")).toBe("destructive");
	});
});

describe("every page renders with declared ids, and events answer", () => {
	test("a recent chat opens as the chat panel", async () => {
		expect(await host.event("floating", "thread:chattwo2")).toMatchObject({ handled: true });
		expect(tree()).toMatchObject({ mode: "panel", subtitle: "via Fake" });
		expect(JSON.stringify(tree())).toContain("Answer 2");
		expect(await host.event("floating", "collapse")).toMatchObject({ handled: true });
		expect(tree().mode).toBe("bar");
		expect(await host.event("floating", "expand")).toMatchObject({ handled: true });
		clean();
	});

	test("saved chats: rename and pin are handled; a chat that's gone isn't", async () => {
		expect(await host.event("floating", "history")).toMatchObject({ handled: true });
		expect(tree().subtitle).toBe("Chats · 4");
		expect(await host.event("floating", "field", { form: "history", field: "search", value: "Chat" })).toMatchObject({ handled: true });
		expect(await host.event("floating", "rename", { rowId: "chatone1", text: "Renamed" })).toMatchObject({ handled: true });
		expect(await host.event("floating", "pin", { rowId: "chatthree3" })).toMatchObject({ handled: true });
		expect(await host.event("floating", "open-thread", { list: "threads-Pinned", item: "gonegone" })).toMatchObject({ handled: false });
		clean();
	});

	test("deleting a recent chat declares the next one before the ask bar offers it", async () => {
		expect(await host.event("floating", "delete-thread", { rowId: "chattwo2" })).toMatchObject({ handled: true });
		expect(await host.event("floating", "new-chat")).toMatchObject({ handled: true });
		expect(tree().mode).toBe("bar");
		const ids = tree().suggestions.map((s: { id: string }) => s.id);
		expect(ids).toContain("thread:chatfour4");
		expect(ids).not.toContain("thread:chattwo2");
		expect(host.declarations.actions["thread:chatfour4"]).toBeDefined();
		expect(host.declarations.actions["thread:chattwo2"]).toBeUndefined();
		clean();
	});

	test("the agents list and each kind of agent page", async () => {
		expect(await host.event("floating", "settings")).toMatchObject({ handled: true });
		expect(tree().subtitle).toBe("Assistant settings");
		expect(await host.event("floating", "field", { form: "conversations", field: "recent", value: true })).toMatchObject({ handled: true });
		for (const item of ["custom:1", "claude", "codex", "model-api", "add"]) {
			expect(await host.event("floating", "open-agent", { list: "agents", item })).toMatchObject({ handled: true });
			expect(tree().mode).toBe("panel");
			clean();
			expect(await host.event("floating", "back")).toMatchObject({ handled: true });
		}
		// On the agents list, Discard has no agent to discard.
		expect(await host.event("floating", "discard")).toMatchObject({ handled: false });
		expect(await host.event("floating", "done")).toMatchObject({ handled: true });
		clean();
	});

	test("the call word's page and its sensitivity", async () => {
		expect(await host.event("floating", "voice-wake")).toMatchObject({ handled: true });
		expect(await host.event("floating", "field", { form: "voice-wake", field: "wake", value: "strict" })).toMatchObject({ handled: true });
		expect(JSON.parse(readFileSync(join(root, "settings.json"), "utf8")).voice.wake).toBe("strict");
		expect(await host.event("floating", "field", { form: "voice-wake", field: "wake", value: "loud" })).toMatchObject({ handled: false });
		expect(await host.event("floating", "field", { form: "voice-wake", field: "standby", value: true })).toMatchObject({ handled: true });
		expect(JSON.parse(readFileSync(join(root, "settings.json"), "utf8")).voice.standby).toBe(true);
		expect(await host.event("floating", "field", { form: "voice-wake", field: "standby", value: "yes" })).toMatchObject({ handled: false });
		expect(await host.event("floating", "voice-settings")).toMatchObject({ handled: true });
		expect(await host.event("floating", "back")).toMatchObject({ handled: true });
		expect(await host.event("floating", "done")).toMatchObject({ handled: true });
		clean();
	});

	test("one ongoing conversation: a saved chat on screen becomes it, and other chats can't be started or opened", async () => {
		// An older part of it, in its archive.
		const at = Date.now() - 86_400_000;
		writeFileSync(join(root, "threads", "chatthree3.parts.jsonl"), `${JSON.stringify({ end: at + 1, messages: [{ role: "user", text: "Archived question", at }, { role: "assistant", text: "Archived answer", at: at + 1 }] })}\n`);
		expect(await host.event("floating", "thread:chatthree3")).toMatchObject({ handled: true });
		expect(await host.event("floating", "field", { form: "conversations", field: "ongoing", value: true })).toMatchObject({ handled: true });
		expect(new Threads(root).ongoing()).toMatchObject({ id: "chatthree3", title: "Ongoing conversation" });
		expect(await host.event("floating", "done")).toMatchObject({ handled: true });
		expect(tree()).toMatchObject({ mode: "panel" });
		expect(tree().actions.map((a: { id: string }) => a.id)).toEqual(["notes", "collapse", "settings"]);
		// Its earlier parts load on request, from the archive.
		const conversation = () => tree().children.find((c: { type: string }) => c.type === "conversation");
		expect(conversation().more).toEqual({ id: "earlier", label: "Load previous parts…" });
		expect(JSON.stringify(conversation().messages)).not.toContain("Archived question");
		expect(await host.event("floating", "earlier")).toMatchObject({ handled: true });
		expect(conversation().messages.map((m: { text: string }) => m.text).slice(0, 3)).toEqual(["Archived question", "Archived answer", "Question 3"]);
		expect(conversation().more).toBeUndefined();
		// Its notes, read and edited.
		expect(await host.event("floating", "notes")).toMatchObject({ handled: true });
		expect(tree()).toMatchObject({ subtitle: "Notes" });
		expect(await host.event("floating", "field", { form: "notes", field: "text", value: "Offsite for 30 people." })).toMatchObject({ handled: true });
		expect(JSON.parse(readFileSync(join(root, "threads", "chatthree3.json"), "utf8")).notes).toMatchObject({ text: "Offsite for 30 people.", at: 0, edited: expect.any(Number) });
		expect(await host.event("floating", "field", { form: "notes", field: "other", value: "x" })).toMatchObject({ handled: false });
		expect(await host.event("floating", "chat")).toMatchObject({ handled: true });
		for (const name of ["new-chat", "history", "thread:chatone1"]) expect(await host.event("floating", name)).toMatchObject({ handled: false });
		expect(await host.event("floating", "open-thread", { rowId: "chatone1" })).toMatchObject({ handled: false });
		expect(await host.event("floating", "collapse")).toMatchObject({ handled: true });
		expect(tree().suggestions.some((s: { id: string }) => s.id.startsWith("thread:"))).toBe(false);
		expect(await host.event("floating", "expand")).toMatchObject({ handled: true });
		// Turned off, the chats are back, the ongoing conversation among them.
		expect(await host.event("floating", "field", { form: "conversations", field: "ongoing", value: false })).toMatchObject({ handled: true });
		expect(await host.event("floating", "history")).toMatchObject({ handled: true });
		expect(JSON.stringify(tree())).toContain("Ongoing conversation");
		expect(await host.event("floating", "notes")).toMatchObject({ handled: false });
		expect(await host.event("floating", "chat")).toMatchObject({ handled: true });
		clean();
	});

	test("an event the window doesn't know, or from an instance that isn't the person's, isn't handled", async () => {
		expect(await host.event("floating", "nonsense")).toMatchObject({ handled: false });
		expect(await host.event("floating", "thread:nosuchchat")).toMatchObject({ handled: false });
		expect(await host.event("floating", "new-chat", undefined, { instance: "agent:x", origin: "agent", agent: "test" })).toMatchObject({ handled: false });
	});
});
