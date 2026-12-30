import { expect, test } from "bun:test";
import { validateTree } from "@toolbelt/sdk/validation";
import type { Message, Node } from "@toolbelt/sdk";
import { DEFAULTS, MODEL_API_DEFAULTS, type Settings } from "../src/settings";
import { PHRASE_KINDS, TUNING } from "../src/voice/tuning";
import { actions, askSuggestions, floating, FORMS, SUGGESTIONS, type ModelList, type ViewState } from "../src/ui";
import type { ThreadMeta } from "../src/threads";

const base: ViewState = {
	settings: { ...DEFAULTS, active: "claude" },
	page: { view: "chat" },
	collapsed: false,
	status: "idle",
	problem: null,
	messages: [],
	lastAnswer: null,
	found: { claude: "/bin/claude-agent-acp", codex: null, gemini: null },
	drafts: new Map(),
	tests: {},
	threads: [],
	thread: null,
	search: "",
	now: new Date(2026, 10, 26, 15).getTime(),
};
const view = (s: Partial<ViewState>) => {
	const tree = floating({ ...base, ...s });
	validateTree(tree);
	return tree as Extract<ReturnType<typeof floating>, { type: "floating" }>;
};
const list = (t: ReturnType<typeof view>) => t.children.find((c) => c.type === "list") as Extract<Node, { type: "list" }>;
const card = (t: ReturnType<typeof view>) => t.children.find((c) => c.type === "card") as Extract<Node, { type: "card" }>;

test("first run lists every agent, with no way back to a chat yet", () => {
	const t = view({ settings: DEFAULTS });
	expect(t).toMatchObject({ mode: "panel", subtitle: "Assistant settings", actions: [] });
	const items = list(t).items;
	expect(items.map((i) => i.title)).toEqual(["Direct", "Claude Code", "Codex", "Gemini CLI", "Add an ACP agent…"]);
	// The Model API agent needs a model before it can be used.
	expect(items[0]).toMatchObject({ subtitle: "oMLX · no model yet", actions: [] });
	expect(items[1]).toMatchObject({ subtitle: "Installed", actions: [{ id: "use", inline: true }] });
	expect(items[2]).toMatchObject({ subtitle: "Not installed", actions: [] });
});

test("the agents list marks the one in use and remembers each agent's last start", () => {
	const settings: Settings = {
		...DEFAULTS,
		active: "custom:1",
		custom: [{ id: "1", name: "oMLX", command: "codex-acp --profile local", vars: [] }],
		tested: { "custom:1": { ok: true, at: base.now - 5 * 60_000, text: "ok" }, claude: { ok: false, at: base.now, text: "Not logged in. Run claude." } },
	};
	const t = view({ settings, page: { view: "agents" } });
	expect(t.actions!.map((a) => a.id)).toEqual(["done"]);
	const items = list(t).items;
	const omlx = items.find((i) => i.id === "custom:1")!;
	expect(omlx).toMatchObject({ title: "oMLX", meta: "In use", subtitle: "Worked 5 min ago", actions: [] });
	const claude = items.find((i) => i.id === "claude")!;
	expect(claude.subtitle).toBe("Didn't start: Not logged in.");
	expect(claude.actions!.map((a) => a.id)).toEqual(["use"]);
});

test("an inactive custom agent can be deleted, after a confirmation", () => {
	const settings: Settings = { ...DEFAULTS, active: "claude", custom: [{ id: "2", name: "", command: "x --acp", vars: [] }], tested: {} };
	const row = list(view({ settings, page: { view: "agents" } })).items.find((i) => i.id === "custom:2")!;
	expect(row.title).toBe("Custom agent");
	expect(row.actions!.find((a) => a.id === "delete")).toMatchObject({ tone: "destructive", confirm: expect.stringContaining("Delete Custom agent?") });
});

test("a custom agent's page edits a draft; saving the one in use starts it first", () => {
	const settings: Settings = { ...DEFAULTS, active: "custom:1", custom: [{ id: "1", name: "Local", command: "a --acp", vars: [] }], tested: {} };
	const clean = view({ settings, page: { view: "agent", id: "custom:1" } });
	expect(clean).toMatchObject({ subtitle: "Local settings", actions: [{ id: "back" }] });
	expect((clean.children[0] as any).fields.map((f: any) => f.id)).toEqual(["name", "command", "env"]);
	expect(card(clean).actions!.map((a) => a.id)).toEqual(["test"]);
	const drafts = new Map([["custom:1" as const, { id: "1", name: "Local", command: "b --acp", vars: [] }]]);
	const edited = view({ settings, drafts, page: { view: "agent", id: "custom:1" } });
	expect((edited.children[0] as any).fields[1].value).toBe("b --acp");
	expect(card(edited).actions!.map((a) => a.id)).toEqual(["test", "discard", "use"]);
	expect(card(edited).description).toContain("If it doesn't start, the saved setup stays");
	expect(list(view({ settings, drafts, page: { view: "agents" } })).items.find((i) => i.id === "custom:1")!.subtitle).toBe("Unsaved changes");
});

test("another agent's page offers to use it, keeping the one in use if it fails", () => {
	const t = view({ page: { view: "agent", id: "codex" }, found: { ...base.found, codex: null } });
	expect((t.children[0] as any).text).toContain("npm install -g @agentclientprotocol/codex-acp");
	const use = card(t).actions!.find((a) => a.id === "use")!;
	expect(use).toMatchObject({ label: "Use Codex", primary: true, disabled: true });
	expect(card(t).description).toContain("you keep Claude Code");
	const failed = view({ page: { view: "agent", id: "codex" }, tests: { codex: { state: "failed", text: "Codex's ACP mode isn't installed." } } });
	expect(card(failed).children[0]).toEqual({ type: "text", text: "Codex's ACP mode isn't installed.", tone: "danger" });
	const running = view({ page: { view: "agent", id: "claude" }, settings: { ...DEFAULTS, active: "codex" }, tests: { claude: { state: "running", use: true } } });
	expect(card(running).actions!.find((a) => a.id === "use")).toMatchObject({ label: "Starting…", disabled: true });
});

test("an empty chat is an ask bar with suggestions", () => {
	const t = view({});
	expect(t).toMatchObject({ mode: "bar", subtitle: "via Claude Code", suggestions: SUGGESTIONS, busy: false });
	expect(t.children.map((c) => c.type)).toEqual(["composer"]);
});

test("a conversation is a panel; working shows Stop and disables the composer", () => {
	const messages = [{ role: "user" as const, text: "hi" }, { role: "assistant" as const, text: "Hello" }];
	const idle = view({ messages, lastAnswer: "Hello" });
	expect(idle).toMatchObject({ mode: "panel", busy: false });
	expect(idle.actions!.map((a) => a.id)).toEqual(["new-chat", "collapse", "settings"]);
	const busy = view({ messages, status: "working" });
	expect(busy).toMatchObject({ busy: true, subtitle: "via Claude Code · working…" });
	expect(busy.actions!.map((a) => a.id)).toEqual(["stop", "settings"]);
	expect((busy.children.at(-1) as any).action.disabled).toBe(true);
});

test("a long chat offers its earlier messages, a step at a time", () => {
	const messages = [{ role: "user" as const, text: "hi" }, { role: "assistant" as const, text: "Hello" }];
	const chat = (t: ReturnType<typeof view>) => t.children.find((c) => c.type === "conversation") as any;
	expect(chat(view({ messages })).more).toBeUndefined();
	expect(chat(view({ messages, earlier: 7 })).more).toEqual({ id: "earlier", label: "Show 7 earlier messages" });
	expect(chat(view({ messages, earlier: 95 })).more.label).toBe("Show 40 of 95 earlier messages");
	expect(actions({ settings: base.settings, threads: [] }).earlier).toEqual({ effect: "view" });
});

test("folded back, the bar shows the last answer's first line", () => {
	const t = view({ messages: [{ role: "assistant", text: "**You have 3 overdue tasks:**\n- a" }], lastAnswer: "**You have 3 overdue tasks:**\n- a", collapsed: true });
	expect(t.mode).toBe("bar");
	expect(t.children[0]).toEqual({ type: "text", text: "You have 3 overdue tasks:", tone: "muted" });
	expect(t.actions!.map((a) => a.id)).toEqual(["expand", "settings"]);
});

test("problems show with what to do", () => {
	const t = view({ messages: [{ role: "user", text: "hi" }], problem: { text: "Codex's ACP mode isn't installed.", install: "npm install -g @agentclientprotocol/codex-acp", settings: true } });
	const card = t.children.find((c) => c.type === "card") as any;
	expect(card.children[1].text).toContain("npm install -g @agentclientprotocol/codex-acp");
	expect(card.actions[0].id).toBe("settings");
});


test("on first run, an agent's page opens from the list", () => {
	const drafts = new Map([["custom:1" as const, { id: "1", name: "", command: "", vars: [] }]]);
	const t = view({ settings: DEFAULTS, drafts, page: { view: "agent", id: "custom:1" } });
	expect(t.subtitle).toBe("Custom agent settings");
	expect(card(t).actions!.map((a) => a.id)).toEqual(["test", "discard", "use"]);
	expect(card(t).actions!.find((a) => a.id === "use")!.disabled).toBe(true);
});

const thread = (id: string, hoursAgo: number, extra: Partial<ThreadMeta> = {}): ThreadMeta => ({ id, title: `Chat ${id}`, created: 0, updated: base.now - hoursAgo * 3_600_000, pinned: false, agent: "claude", agentName: "Claude Code", count: 2, ...extra });

test("the ask bar offers recent chats under Continue, then questions to try", () => {
	const threads = [thread("aaaaaa1", 1), thread("aaaaaa2", 30), thread("aaaaaa3", 50), thread("aaaaaa4", 90)];
	const t = view({ threads });
	expect(t.suggestions!.map((x) => [x.id, x.group])).toEqual([
		["thread:aaaaaa1", "Continue"],
		["thread:aaaaaa2", "Continue"],
		["thread:aaaaaa3", "Continue"],
		["history", "Continue"],
		...SUGGESTIONS.map((x) => [x.id, "Try asking"]),
	]);
	expect(t.suggestions![0].metaAt).toBe(threads[0].updated);
	expect(t.actions!.map((a) => a.id)).toEqual(["history", "settings"]);
	expect(askSuggestions({ settings: { ...base.settings, recent: false }, threads })).toEqual(SUGGESTIONS);
	expect(view({}).actions!.map((a) => a.id)).toEqual(["settings"]);
});

test("the history groups chats by when they were used, pinned first, and searches titles", () => {
	const threads = [thread("bbbbbb1", 1), thread("bbbbbb2", 20), thread("bbbbbb3", 24 * 40, { pinned: true, title: "Weekly cleanup" })];
	const t = view({ threads, thread: "bbbbbb1", page: { view: "history" } });
	expect(t).toMatchObject({ subtitle: "Chats · 3", actions: [{ id: "chat" }, { id: "new-chat" }] });
	const groups = t.children.filter((c) => c.type === "stack") as any[];
	expect(groups.map((c) => c.children[0].text)).toEqual(["Today", "Yesterday", "Pinned"]);
	const row = groups[0].children[1].items[0];
	expect(row).toMatchObject({ id: "bbbbbb1", dot: { color: "info" }, metaAt: threads[0].updated });
	expect(row.actions.map((a: any) => a.id)).toEqual(["rename", "pin", "delete-thread"]);
	expect(groups[2].children[1].items[0].actions[1].id).toBe("unpin");
	const found = view({ threads, page: { view: "history" }, search: "weekly" });
	expect((found.children.filter((c) => c.type === "stack") as any[]).map((c) => c.children[0].text)).toEqual(["Pinned"]);
	const none = view({ threads, page: { view: "history" }, search: "zzz" });
	expect(none.children.find((c) => c.type === "empty")).toMatchObject({ title: "No chats match" });
});

test("the agents settings say how long chats are kept and offer Delete all", () => {
	const t = view({ page: { view: "agents" }, threads: [thread("cccccc1", 1)] });
	const form = t.children.find((c) => c.type === "form") as any;
	expect(form.fields.map((f: any) => [f.id, f.value])).toEqual([["keep", "30"], ["recent", true], ["ongoing", false]]);
	expect((t.children.find((c) => c.type === "card" && (c as any).id === "saved") as any).actions[0]).toMatchObject({ id: "clear-threads", tone: "destructive" });
});

test("one ongoing conversation: notes instead of new chat and saved chats, and its settings say how it's kept", () => {
	const settings: Settings = { ...DEFAULTS, active: "claude", ongoing: true };
	const threads = [thread("cccccc1", 1), thread("cccccc2", 2)];
	const messages: Message[] = [
		{ role: "user", text: "What's overdue?", at: 1 },
		{ role: "assistant", text: "Three tasks.", at: 2 },
		{ role: "system", text: "Tuesday, November 24 at 9:05 AM", at: 3 },
		{ role: "user", text: "And today?", at: 4 },
	];
	const panel = view({ settings, threads, messages });
	expect(panel.actions!.map((a) => a.id)).toEqual(["notes", "collapse", "settings"]);
	expect(panel.actions![0]).toMatchObject({ label: "Notes", icon: "notebook-pen" });
	expect(view({ settings, threads, messages, status: "working" }).actions!.map((a) => a.id)).toEqual(["stop", "notes", "settings"]);
	// The date where a new session started shows as a note in the conversation.
	expect((panel.children[0] as any).messages[2]).toMatchObject({ role: "system", text: "Tuesday, November 24 at 9:05 AM" });
	const bar = view({ settings, threads, messages, collapsed: true });
	expect(bar.actions!.map((a) => a.id)).toEqual(["expand", "notes", "settings"]);
	expect(askSuggestions({ settings, threads })).toEqual(SUGGESTIONS);
	expect(Object.keys(actions({ settings, threads })).some((id) => id.startsWith("thread:"))).toBe(false);
	const form = view({ settings, threads, page: { view: "agents" } }).children.find((c) => c.type === "form") as any;
	expect(form.fields.map((f: any) => [f.id, f.value])).toEqual([["keep", "30"], ["ongoing", true]]);
	expect(form.fields[0].description).toContain("Parts of the conversation older than this are deleted");
	// Earlier parts, on hand or in the archive, load on request.
	const conversation = (s: Partial<ViewState>) => view({ settings, messages, ...s }).children[0] as any;
	expect(conversation({}).more).toBeUndefined();
	expect(conversation({ previous: true }).more).toEqual({ id: "earlier", label: "Load previous parts…" });
	expect(conversation({ earlier: 12 }).more).toEqual({ id: "earlier", label: "Load previous parts…" });
	// While the agent catches up on the conversation (a break's notes), the title bar says so.
	expect(view({ settings, messages, status: "starting", compacting: true }).subtitle).toBe("via Claude Code · catching up on the conversation…");
});

test("the ongoing conversation's notes: read and edited in the window, saying who wrote them", () => {
	const settings: Settings = { ...DEFAULTS, active: "model-api", ongoing: true };
	const page = { view: "notes" } as const;
	const notesOf = (s: Partial<ViewState>) => {
		const tree = view({ settings, page, ...s });
		expect(tree).toMatchObject({ mode: "panel", subtitle: "Notes", actions: [{ id: "chat" }] });
		return (tree.children.find((c) => c.type === "form") as any).fields[0];
	};
	expect(notesOf({ notes: null })).toMatchObject({ type: "textarea", id: "text", value: "", markdown: true, placeholder: "No notes yet." });
	expect(notesOf({ notes: null }).description).toStartWith("Direct writes them after ten minutes of quiet.");
	const NOW = new Date(2026, 11, 15, 9, 5).getTime();
	const written = notesOf({ notes: { text: "Offsite for 30 people.", at: NOW - 3_600_000 }, now: NOW });
	expect(written.value).toBe("Offsite for 30 people.");
	// In the Mac's time zone ("Tue, Dec 15 at 8:05 AM"; some ICU versions write "Dec 15, 8:05 AM").
	expect(written.description).toMatch(/^Written by the agent, covering the conversation up to \w{3}, \w{3} \d{1,2}(,| at) \d{1,2}:\d{2}\s[AP]M\. Saved when you click away or press ⌘↵\.$/);
	expect(notesOf({ notes: { text: "Mine.", at: 0, edited: NOW - 120_000 }, now: NOW }).description).toStartWith("Edited by you 2 min ago.");
	expect(notesOf({ settings: { ...settings, active: "claude" }, notes: null }).description).toStartWith("Only Direct writes notes. Notes you write here are used with any agent.");
	// Not without the ongoing conversation.
	expect(view({ settings: { ...settings, ongoing: false }, page }).subtitle).not.toBe("Notes");
	expect(FORMS.notes).toEqual({ effect: "write" });
});

const v = (key: string, value: string, secret = false) => ({ key, value, selected: true, secret });

test("Claude Code's page edits its environment variables as a draft, secret ones in the Keychain", () => {
	const settings: Settings = { ...DEFAULTS, active: "claude", vars: { claude: [v("ANTHROPIC_MODEL", "a"), v("ANTHROPIC_AUTH_TOKEN", "", true)] } };
	const clean = view({ settings, page: { view: "agent", id: "claude" } });
	const form = clean.children.find((c) => c.type === "form") as any;
	expect(form.fields).toMatchObject([{ type: "environment", id: "env", secretPrefix: "agents/claude/env", value: [v("ANTHROPIC_MODEL", "a"), v("ANTHROPIC_AUTH_TOKEN", "", true)] }]);
	expect(card(clean).actions!.map((a) => a.id)).toEqual(["test"]);
	const drafts = new Map([["claude" as const, { id: "claude", name: "", command: "", vars: [v("ANTHROPIC_MODEL", "b"), v("ANTHROPIC_AUTH_TOKEN", "", true)] }]]);
	const edited = view({ settings, drafts, page: { view: "agent", id: "claude" } });
	expect((edited.children.find((c) => c.type === "form") as any).fields[0].value[0].value).toBe("b");
	expect(card(edited).actions!.map((a) => a.id)).toEqual(["test", "discard", "use"]);
	expect(card(edited).actions!.find((a) => a.id === "use")!.label).toBe("Save");
	const row = list(view({ settings, drafts, page: { view: "agents" } })).items.find((i) => i.id === "claude")!;
	expect(row.subtitle).toBe("Unsaved changes");
	expect(list(view({ settings, drafts, page: { view: "agents" } })).items.map((i) => i.id)).toEqual(["model-api", "claude", "codex", "gemini", "add"]);
	// Agents that don't take environment lines have no form.
	expect(view({ page: { view: "agent", id: "gemini" } }).children.some((c) => c.type === "form")).toBe(false);
});

const modelApi = (m: Partial<typeof MODEL_API_DEFAULTS> = {}) => ({ ...MODEL_API_DEFAULTS, ...m });
const cardById = (t: ReturnType<typeof view>, id: string) => t.children.find((c) => c.type === "card" && (c as any).id === id) as any;

test("the Model API page: server, key in the Keychain, models, thinking, and where chats go", () => {
	const settings: Settings = { ...DEFAULTS, modelApi: modelApi({ preset: "omlx", model: "Qwen3.8-27B-4bit" }) };
	const t = view({ settings, page: { view: "agent", id: "model-api" }, models: { state: "ok", list: [{ id: "Qwen3.8-27B-4bit", context: 65536 }, { id: "small" }] } });
	expect(t.subtitle).toBe("Direct settings");
	expect(cardById(t, "server").actions).toMatchObject([{ id: "refresh-models", label: "Refresh models" }]);
	const server = cardById(t, "server");
	expect(server).toMatchObject({ title: "oMLX", description: "Stays on this Mac" });
	const fields = server.children[0].fields;
	expect(fields.map((f: any) => f.id)).toEqual(["preset", "url", "key", "model", "thinking", "keepLoaded"]);
	expect(fields[2]).toMatchObject({ type: "text", secret: "model-api/key", value: "" });
	expect(fields[3].options).toEqual([{ value: "Qwen3.8-27B-4bit", label: "Qwen3.8-27B-4bit", sub: "66k context" }, { value: "small", label: "small" }]);
	expect(cardById(t, "advanced")).toMatchObject({ collapsible: true, description: "Chat Completions (automatic) · up to 12 tool steps per answer" });
	expect(cardById(t, "guide")).toMatchObject({ collapsible: true, description: "Running a model on this Mac" });
	expect(cardById(t, "guide").open).toBeUndefined();
	// Hosted: where chats go, and a server without keys has no key field.
	const hosted = view({ settings: { ...DEFAULTS, modelApi: modelApi({ preset: "openrouter" }) }, page: { view: "agent", id: "model-api" } });
	expect(cardById(hosted, "server").description).toBe("Sends chats to openrouter.ai");
	expect(cardById(hosted, "guide").description).toBe("Using a hosted model");
	const ollama = view({ settings: { ...DEFAULTS, modelApi: modelApi({ preset: "ollama" }) }, page: { view: "agent", id: "model-api" } });
	expect(cardById(ollama, "server").children[0].fields.map((f: any) => f.id)).toEqual(["preset", "url", "model", "thinking", "keepLoaded"]);
	// Keeping the model loaded is only offered for a server on this Mac.
	expect(cardById(hosted, "server").children[0].fields.map((f: any) => f.id)).not.toContain("keepLoaded");
	expect(cardById(ollama, "guide").children[0].text).toContain("OLLAMA_CONTEXT_LENGTH");
});

test("keeping the model loaded: the switch, how it's going, and a warning above the composer when it fails", () => {
	const settings: Settings = { ...DEFAULTS, active: "model-api", modelApi: modelApi({ model: "Qwen3.8-27B-4bit", keepLoaded: "on" }) };
	const page = { view: "agent", id: "model-api" } as const;
	const at = base.now - 2 * 60_000;
	const fields = (t: ReturnType<typeof view>) => cardById(t, "server").children[0].fields;
	const off = view({ settings: { ...settings, modelApi: modelApi({ model: "q" }) }, page });
	expect(fields(off).find((f: any) => f.id === "keepLoaded")).toMatchObject({ type: "switch", value: false });
	expect(cardById(off, "server").children).toHaveLength(1);

	const ready = view({ settings, page, keep: { state: "ready", at, ms: 38_000, loaded: true, since: at, reloads: 0, next: at + 60_000 } });
	expect(fields(ready).find((f: any) => f.id === "keepLoaded").value).toBe(true);
	expect(cardById(ready, "server").children[1]).toMatchObject({ type: "text", tone: "success", text: "Kept loaded: checked 2 min ago. The server loaded it for the last check (38 s), or was busy." });
	expect(cardById(ready, "server").actions.map((a: any) => a.id)).toEqual(["refresh-models"]);
	const fought = view({ settings, page, keep: { state: "ready", at, ms: 30_000, loaded: true, since: at, reloads: 2, next: at + 4 * 60_000 } });
	expect(cardById(fought, "server").children[1]).toMatchObject({ tone: "warning", text: expect.stringContaining("for the last 3 checks: something else keeps unloading it") });

	// One failed check (a server restarting) is shown in the settings only.
	const once = { state: "failed", at, text: "Couldn't reach http://127.0.0.1:8000/v1: is the server running?", since: at, attempts: 1, next: at + 60_000 } as const;
	expect(cardById(view({ settings, page, keep: once }), "server").children[1]).toMatchObject({ tone: "danger", text: expect.stringContaining("Next try at") });
	expect(view({ settings, keep: once }).children.some((c: any) => c.tone === "danger")).toBe(false);
	const failed = { ...once, attempts: 5, next: at + 15 * 60_000 } as const;
	const failing = view({ settings, page, keep: failed });
	expect(cardById(failing, "server").children[1]).toMatchObject({ tone: "danger", text: expect.stringContaining("waiting longer after each try. Turn this off if you stopped using this server.") });
	expect(cardById(failing, "server").actions[0]).toMatchObject({ id: "keep-retry", label: "Try now" });
	const bar = view({ settings, keep: failed });
	expect(bar.mode).toBe("bar");
	expect(bar.children.at(-2)).toMatchObject({ type: "text", tone: "danger", text: "The model isn't loaded: Couldn't reach http://127.0.0.1:8000/v1: is the server running?" });
	// Another agent in use: nothing about the Model API's model in the chat.
	expect(view({ settings: { ...settings, active: "claude" }, keep: failed }).children.some((c: any) => c.tone === "danger")).toBe(false);
});

test("a model name the server doesn't list is pointed out, and a substituted answer opens its guide item", () => {
	const page = { view: "agent", id: "model-api" } as const;
	const models: ModelList = { state: "ok", list: [{ id: "lfm3-1.7b-mlx@8bit" }, { id: "qwen3.5-4b-mlx" }] };
	const field = (t: ReturnType<typeof view>) => cardById(t, "server").children[0].fields.find((f: any) => f.id === "model");
	const typo = view({ settings: { ...DEFAULTS, modelApi: modelApi({ preset: "lmstudio", model: "qwen3.5-4b" }) }, page, models });
	expect(field(typo).description).toBe('2 models on the server. "qwen3.5-4b" isn\'t one of them: check the name.');
	const listed = view({ settings: { ...DEFAULTS, modelApi: modelApi({ preset: "lmstudio", model: "lfm3-1.7b-mlx" }) }, page, models });
	expect(field(listed).description).toBe("2 models on the server. Choose one that handles tool calls.");
	const failed = view({ settings: { ...DEFAULTS, modelApi: modelApi({ preset: "lmstudio", model: "qwen3.5-4b" }) }, page, tests: { "model-api": { state: "failed", text: "LM Studio answered with …", guide: "substituted" } } });
	expect(cardById(failed, "guide").children[0].text).toStartWith("**The server answered with another model.**");
});

test("a failed Model API test opens “Before you start” at what went wrong", () => {
	const settings: Settings = { ...DEFAULTS, modelApi: modelApi({ model: "tiny" }) };
	const t = view({ settings, page: { view: "agent", id: "model-api" }, tests: { "model-api": { state: "failed", text: "tiny answered without calling a tool.", guide: "tools" } } });
	expect(cardById(t, "guide").open).toBe(true);
	expect(cardById(t, "guide").children[0].text).toStartWith("**The model answered without calling a tool.**");
	expect(cardById(t, "connection").children[0]).toMatchObject({ tone: "danger", text: expect.stringContaining("See “Before you start”") });
	// The model list's state shows under the model field.
	const failed = view({ settings, page: { view: "agent", id: "model-api" }, models: { state: "failed", text: "The server refused the API key." } });
	expect(cardById(failed, "server").children[0].fields.find((f: any) => f.id === "model").description).toContain("refused the API key");
});
test("while a ToolBelt call waits for the person's approval, the chat's title says so", () => {
	const messages = [{ role: "user" as const, text: "Mark it done" }, { role: "tool" as const, text: "Waiting for your approval in ToolBelt…", tool: { name: "run_action" } }];
	expect(view({ status: "working", messages, waiting: true })).toMatchObject({ busy: true, subtitle: "via Claude Code · waiting for your approval…" });
	expect(view({ status: "working", messages, waiting: false }).subtitle).toBe("via Claude Code · working…");
});

// ── voice (capability `ui.voice`) ──
const voiceView = (over: Partial<NonNullable<ViewState["voice"]>> = {}): NonNullable<ViewState["voice"]> => ({ hasVoiceprint: false, enroll: { composer: { only: true, label: "Record" }, step: null }, wake: { saved: false, doing: null, again: false, count: 0, note: null, heard: [], calls: 0, composer: { only: true, label: "Record" } }, ...over });
const composerOf = (t: ReturnType<typeof view>) => t.children.find((c) => c.type === "composer") as Extract<Node, { type: "composer" }>;

test("voice: the composer takes voice only when it's on, and stays usable while talking", () => {
	expect(composerOf(view({})).voice).toBeUndefined();
	expect(composerOf(view({ voice: voiceView() })).voice).toBeUndefined();
	const on = composerOf(view({ voice: voiceView({ composer: { label: "Talk" } }) }));
	expect(on.voice).toEqual({ label: "Talk" });
	// While an answer is spoken the strip shows; the box isn't disabled under it.
	const talking = composerOf(view({ status: "working", messages: [{ role: "user", text: "hi" }], voice: voiceView({ composer: { label: "Talk", state: "speaking" } }) }));
	expect(talking).toMatchObject({ voice: { state: "speaking" }, action: { disabled: false } });
});

test("voice: the agents list offers Voice beside the agents, on hosts that take it", () => {
	const lists = (t: ReturnType<typeof view>) => t.children.filter((c) => c.type === "list") as Extract<Node, { type: "list" }>[];
	expect(lists(view({ page: { view: "agents" } })).map((l) => l.id)).toEqual(["agents"]);
	const withVoice = lists(view({ page: { view: "agents" }, voice: voiceView() }));
	expect(withVoice.map((l) => l.id)).toEqual(["agents", "voice"]);
	expect(withVoice[1]!.items[0]).toMatchObject({ id: "voice", title: "Voice", subtitle: expect.stringContaining("Off") });
	const on = lists(view({ page: { view: "agents" }, settings: { ...base.settings, voice: { ...DEFAULTS.voice, on: true, onlyMe: true } }, voice: voiceView() }));
	expect(on[1]!.items[0]!.subtitle).toBe("On · ⌘⇧K starts talking · only answers you");
});

test("voice settings: models from the server, the speed, pauses, the quiet spell, and only answering you", () => {
	const t = view({ page: { view: "voice" }, voice: voiceView({ models: { state: "ok", stt: ["parakeet-tdt-0.6b-v3"], tts: ["Kokoro-82M-bf16"], voices: ["af_heart", "am_adam"] } }) });
	expect(t.subtitle).toBe("Voice settings");
	const form = t.children.find((c) => c.type === "form") as Extract<Node, { type: "form" }>;
	expect(form.fields.map((f) => f.id)).toEqual(["on", "stt", "tts", "voice", "speed", "longWait", "idle", "show"]);
	const speed = form.fields[4] as { value: string; options: { value: string; label: string }[] };
	expect(speed.value).toBe("1");
	expect(speed.options.map((o) => o.label)).toEqual(["0.8×", "0.9×", "1.0× (normal)", "1.1×", "1.2×", "1.3×", "1.4×", "1.5×"]);
	expect((form.fields[3] as { options: { value: string; label: string }[] }).options.map((o) => o.label)).toEqual(["Best available (Heart)", "Heart"]); // am_adam is graded F+
	expect((form.fields[1] as { options: { value: string }[] }).options.map((o) => o.value)).toEqual(["", "parakeet-tdt-0.6b-v3"]);
	expect(card(t)).toMatchObject({ id: "only-me", actions: [{ id: "voice-enroll", label: "Record my voice" }], children: [] });
	const enrolled = view({ page: { view: "voice" }, voice: voiceView({ hasVoiceprint: true }) });
	expect(card(enrolled)).toMatchObject({ actions: [{ label: "Record again" }, { id: "voice-forget", tone: "destructive" }], children: [{ type: "form", id: "voice-only" }] });
	const vibe = view({ page: { view: "voice" }, voice: voiceView({ models: { state: "ok", stt: [], tts: ["VibeVoice-Realtime-0.5B-fp16"], voices: ["de-Spk0_man", "en-Emma_woman"] } }) });
	const vibeVoices = (vibe.children.find((c) => c.type === "form") as Extract<Node, { type: "form" }>).fields[3] as { options: { value: string; label: string }[] };
	expect(vibeVoices.options.map((o) => o.label)).toEqual(["Best available (Emma)", "Emma", "German male"]);
	const empty = view({ page: { view: "voice" }, voice: voiceView({ models: { state: "ok", stt: [], tts: [], voices: [] } }) });
	expect(empty.children.some((c) => c.type === "text" && String(c.text).includes("Parakeet"))).toBe(true);
});

test("voice settings: the Advanced card groups every timing, shows defaults and changes, and can reset", () => {
	const adv = (settings: typeof base.settings) => {
		const t = view({ page: { view: "voice" }, settings, voice: voiceView() });
		return t.children.find((c) => c.type === "card" && c.id === "voice-advanced") as Extract<Node, { type: "card" }>;
	};
	const plain = adv(base.settings);
	expect(plain).toMatchObject({ title: "Advanced", collapsible: true, actions: [] });
	const groups = plain.children as Extract<Node, { type: "card" }>[];
	expect(groups.map((g) => g.id)).toEqual(["voice-adv-fillers", "voice-adv-turns", "voice-adv-over", "voice-adv-echo", "voice-adv-wording"]);
	const forms = groups.flatMap((g) => g.children).filter((c) => c.type === "form") as Extract<Node, { type: "form" }>[];
	const fields = forms.flatMap((f) => f.fields);
	// Every tuning and every phrase kind has a field; the forms are declared.
	expect(fields.length).toBe(TUNING.length + PHRASE_KINDS.length);
	for (const f of forms) expect(FORMS[f.id]).toBeDefined();
	const ack = fields.find((f) => f.id === "ackAfterMs") as { value: string; options: { value: string; label: string }[]; freeform?: boolean };
	expect(ack).toMatchObject({ value: "700 ms", freeform: true });
	expect(ack.options.find((o) => o.value === "700 ms")!.label).toBe("700 ms (default)");
	expect(fields.find((f) => f.id === "ack")).toMatchObject({ type: "switch", value: true });
	const changed = adv({ ...base.settings, voice: { ...DEFAULTS.voice, tuned: { ackAfterMs: 1234, ack: false }, phrases: { ack: ["Hm."] } } });
	expect(changed.description).toContain("3 changed");
	expect(changed.actions).toMatchObject([{ id: "voice-tuning-reset", confirm: expect.any(String) }]);
	const after = (changed.children as Extract<Node, { type: "card" }>[]).flatMap((g) => g.children).flatMap((c) => (c.type === "form" ? c.fields : []));
	const custom = after.find((f) => f.id === "ackAfterMs") as { value: string; options: { value: string }[]; description: string };
	expect(custom.value).toBe("1.234 s");
	expect(custom.options.map((o) => o.value)).toContain("1.234 s");
	expect(custom.description).toContain("the default is 700 ms");
	expect(after.find((f) => f.id === "ack")).toMatchObject({ value: false });
	expect(after.find((f) => f.id === "ack" && f.type === "textarea")).toMatchObject({ value: "Hm." });
});

test("voice only: while talking, the window stays a bar with what the agent is doing", () => {
	const messages = [{ role: "user" as const, text: "Add bread" }, { role: "tool" as const, text: "Running New task in OnTrack › Tasks", tool: { name: "run_action" } }];
	const talking = voiceView({ composer: { label: "Talk", state: "thinking" }, models: null });
	const settings = { ...base.settings, voice: { ...base.settings.voice, show: "voice" as const } };
	const t = view({ settings, messages, collapsed: true, status: "working", voice: talking });
	expect(t).toMatchObject({ mode: "bar", busy: true });
	expect(t.actions!.map((a) => a.id)).toEqual(["stop", "expand", "settings"]);
	expect(t.children[0]).toEqual({ type: "text", text: "Running New task in OnTrack › Tasks", tone: "muted" });
	// Showing the chat, or the chat setting: the panel as usual.
	expect(view({ settings, messages, collapsed: false, status: "working", voice: talking }).mode).toBe("panel");
	expect(view({ messages, collapsed: true, status: "working", voice: talking }).mode).toBe("panel");
});

test("enrolling: one sentence at a time on a strip-only composer", () => {
	const t = view({ page: { view: "voice-enroll" }, voice: voiceView({ enroll: { composer: { only: true, state: "listening", hint: "Read sentence 2 of 3" }, step: 1 } }) });
	expect(t.subtitle).toBe("Only answer me");
	expect(composerOf(t)).toMatchObject({ id: "enroll", voice: { only: true, state: "listening" } });
	expect(t.children.find((c) => c.type === "markdown")).toMatchObject({ text: expect.stringContaining("Homebrew") });
});

test("the call word: its card, recording it, and trying it with every verdict and score", () => {
	const wake = voiceView().wake;
	const cardOf = (saved: boolean) => view({ page: { view: "voice" }, voice: voiceView({ wake: { ...wake, saved } }) }).children.find((c) => c.type === "card" && c.id === "call-word") as Extract<Node, { type: "card" }>;
	expect(cardOf(false)).toMatchObject({ title: "Call word (experimental)", actions: [{ id: "voice-wake", label: "Record a call word" }] });
	expect(cardOf(true).actions!.map((a) => a.id)).toEqual(["voice-wake", "voice-wake-forget"]);
	const page = (over: Partial<typeof wake>, onlyMe = false) => view({ page: { view: "voice-wake" }, settings: { ...base.settings, voice: { ...DEFAULTS.voice, onlyMe } }, voice: voiceView({ hasVoiceprint: onlyMe, wake: { ...wake, ...over } }) });
	const recording = page({ doing: "recording", count: 2, note: { text: "That was too short.", tone: "warning" } });
	expect(recording.subtitle).toBe("Call word");
	expect(composerOf(recording)).toMatchObject({ id: "wake", voice: { only: true } });
	expect(recording.children.find((c) => c.type === "progress")).toMatchObject({ label: "2 of 4 recorded", value: 0.5 });
	expect(recording.children.some((c) => c.type === "form")).toBe(false);
	const heard = { cutoff: 0.5, voice: null, atMs: 0, checks: 3, at: 1 };
	const trying = page({ saved: true, doing: "trying", calls: 1, heard: [{ ...heard, kind: "call", score: 0.31, voice: { score: 0.6, needs: 0.4 } }, { ...heard, kind: "not-me", score: 0.4, voice: { score: 0.1, needs: 0.4 } }, { ...heard, kind: "other", score: 0.55 }, { ...heard, kind: "other", score: 0.9 }] }, true);
	const list = trying.children.find((c) => c.type === "list") as Extract<Node, { type: "list" }>;
	expect(list.items.map((i) => i.title)).toEqual(["Your call word", "Your call word, but not your voice", "Close, but not your call word", "Something else"]);
	expect(list.items[0]!.subtitle).toBe("distance 0.31 of 0.50 · voice 0.60, needs 0.40");
	expect(new Set(list.items.map((i) => i.id)).size).toBe(4);
	expect(trying.children.find((c) => c.type === "form")).toMatchObject({ id: "voice-wake", fields: [{ id: "wake", value: "normal" }] });
	expect(trying.children.at(-1)).toMatchObject({ type: "composer", id: "wake" });
	expect(JSON.stringify(trying.children)).toContain("so it must be your voice too");
	expect(trying.actions!.map((a) => a.id)).toEqual(["voice-settings", "voice-wake-again", "voice-wake-forget"]);
	// Recording again: the saved one is kept meanwhile, and there's nothing to press twice.
	expect(page({ saved: true, again: true }).actions!.map((a) => a.id)).toEqual(["voice-settings"]);
});

test("listening for the call word: the switch where ToolBelt can, and whether it listens", () => {
	const wake = { ...voiceView().wake, saved: true };
	const rows = (standby: typeof wake.standby, voice: Partial<typeof DEFAULTS.voice> = {}, hasVoiceprint = false) => (view({ page: { view: "voice" }, settings: { ...base.settings, voice: { ...DEFAULTS.voice, on: true, ...voice } }, voice: voiceView({ hasVoiceprint, wake: { ...wake, standby } }) }).children.find((c) => c.type === "card" && c.id === "call-word") as Extract<Node, { type: "card" }>).children;
	expect(rows(undefined)).toMatchObject([{ type: "text", text: expect.stringContaining("Update ToolBelt") }]);
	expect(rows({ state: null, problem: null }, { on: false })).toMatchObject([{ type: "text", text: expect.stringContaining("Talk to the assistant") }]);
	expect(rows({ state: null, problem: null })).toMatchObject([{ type: "form", id: "voice-wake", fields: [{ id: "standby", value: false }] }]);
	expect(rows({ state: "listening", problem: null }, { standby: true })).toMatchObject([{ type: "form" }, { tone: "success" }, { text: expect.stringContaining("Anyone") }]);
	expect(rows({ state: "asking", problem: null }, { standby: true, onlyMe: true }, true)).toMatchObject([{ type: "form" }, { tone: "warning", text: expect.stringContaining("asks you first") }]);
	expect(rows({ state: null, problem: "no model" }, { standby: true })[1]).toMatchObject({ text: "Not listening: no model", tone: "warning" });
});

test("the chat's title says when the agent is catching up on the conversation", () => {
	const t = view({ status: "working", compacting: true, messages: [{ role: "user", text: "hi" }] });
	expect(t.subtitle).toBe("via Claude Code · catching up on the conversation…");
});

test("the chat's title shows how full the agent's context is, once an answer reported it", () => {
	const messages = [{ role: "user" as const, text: "hi" }, { role: "assistant" as const, text: "Hello." }];
	expect(view({ messages }).subtitle).toBe("via Claude Code");
	expect(view({ messages, usage: { used: 12_100, size: 32_000 } }).subtitle).toBe("via Claude Code · context 38%");
	expect(view({ messages, usage: { used: 40_000, size: 32_000 } }).subtitle).toBe("via Claude Code · context 100%");
	// The bar too; while working, the title says what it's doing instead.
	expect(view({ messages, collapsed: true, usage: { used: 16_000, size: 32_000 } }).subtitle).toBe("via Claude Code · context 50%");
	expect(view({ messages, status: "working", usage: { used: 16_000, size: 32_000 } }).subtitle).toBe("via Claude Code · working…");
});

test("a problem shows in the bar too (voice only keeps the window a bar)", () => {
	const t = view({ messages: [{ role: "user", text: "hi" }], collapsed: true, problem: { text: "Agents can't reach ToolBelt yet." } });
	expect(t.mode).toBe("bar");
	expect(t.children).toContainEqual({ type: "text", text: "Agents can't reach ToolBelt yet.", tone: "danger" });
});

test("with a ToolBelt that draws a meter, the context is a ring: filled, amber then red near the limits, moving while summarizing", () => {
	const messages = [{ role: "user" as const, text: "hi" }, { role: "assistant" as const, text: "Hello." }];
	const api = { ...DEFAULTS, active: "model-api" as const };
	const ring = (s: Partial<ViewState>) => view({ settings: api, messages, meter: true, ...s });
	expect(ring({}).meter).toBeUndefined();
	const low = ring({ usage: { used: 9_600, size: 32_000 } });
	expect(low.subtitle).toBe("via Direct (oMLX)");
	expect(low.meter).toEqual({ value: 0.3, label: "Context 30% full", detail: "9.6k of 32k tokens · summarized past 50%, when you're not waiting", tone: "default" });
	expect(ring({ usage: { used: 14_000, size: 32_000 } }).meter?.tone).toBe("warning");
	expect(ring({ usage: { used: 21_000, size: 32_000 } }).meter?.tone).toBe("danger");
	// A bigger window waits later (16k reserved), so red starts later.
	expect(ring({ usage: { used: 80_000, size: 128_000 } }).meter?.tone).toBe("warning");
	expect(ring({ usage: { used: 100_000, size: 128_000 } }).meter?.tone).toBe("danger");
	// Summarizing: idle, or an answer waiting for it (the ring moves either way).
	expect(ring({ usage: { used: 17_000, size: 32_000 }, summarizing: true }).meter).toMatchObject({ busy: true, label: "Summarizing the chat" });
	expect(ring({ status: "working", compacting: true, usage: null }).meter).toMatchObject({ value: 0, busy: true, detail: "The answer continues once it's done" });
	expect(ring({ usage: { used: 0, size: 32_000, summarized: true } }).meter).toMatchObject({ value: 0, label: "Context: just summarized" });
	// The bar shows it too; another agent gets plain token counts and later colors.
	expect(ring({ collapsed: true, usage: { used: 9_600, size: 32_000 } }).meter?.value).toBe(0.3);
	const other = view({ messages, meter: true, usage: { used: 140_000, size: 200_000 } });
	expect(other.meter).toEqual({ value: 0.7, label: "Context 70% full", detail: "140k of 200k tokens", tone: "warning" });
});

test("with a ToolBelt that shows steps, the chat sends thoughts, tool status and whether it's working; otherwise neither", () => {
	const messages: Message[] = [
		{ role: "user", text: "What's due?", at: 1 },
		{ role: "thought", text: "Check OnTrack.", at: 2 },
		{ role: "tool", text: "ontrack · running…", at: 3, tool: { name: "read_screen", status: "running", detail: "{}" } },
	];
	const chat = (t: ReturnType<typeof view>) => t.children.find((c) => c.type === "conversation") as { messages: Message[]; working?: boolean };
	const steps = chat(view({ messages, status: "working", steps: true }));
	expect(steps.working).toBe(true);
	expect(steps.messages).toEqual(messages);
	const older = chat(view({ messages, status: "working" }));
	expect(older.working).toBeUndefined();
	expect(older.messages.map((m) => m.role)).toEqual(["user", "tool"]);
	expect(older.messages[1]!.tool).toEqual({ name: "read_screen", detail: "{}" });
});
