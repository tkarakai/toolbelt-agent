// The floating window, as a pure function of the plugin's state: an ask bar until there's a
// conversation (or when the person folds it back), a chat panel, and the settings that take over
// the window from its gear button (and open by themselves on first run).
import type { Action, ActionDeclaration, ComposerVoice, Field, FormDeclaration, Message, Meter, Node, Suggestion } from "@toolbelt/sdk";
import type { AgentKind } from "./agents";
import { WAKE_COMPOSER, WAKE_TIMES, type CallWordView, type Heard } from "./callword";
import { connection, connections, type Connection, type Draft } from "./connections";
import { API_NAMES, autoApi, destination, isLocal, preset, PRESETS, sameModel, type Preset } from "./model-api/config";
import { IDLE_SUMMARY_SHARE, reserveTokens } from "./model-api/context";
import { NOTIFY_AFTER, type KeepState } from "./keeper";
import type { Problem, Status, Usage } from "./session";
import { findCustom, IDLE_CLOSE, isCustom, LONG_WAITS, MODEL_API_KEY, SPEEDS, secretPrefix, type ConnectionId, type ModelApiSettings, type Settings, type Var, type VoiceSettings } from "./settings";
import type { StandbyView } from "./standby";
import { ENROLL_COMPOSER, ENROLL_SENTENCES, HEARD, NOT_CALLED } from "./talk";
import type { Notes } from "./ongoing";
import type { ThreadMeta } from "./threads";
import { defaultOf, format, GROUPS, PHRASE_KINDS, phraseDefaults, TUNING, type Tuning } from "./voice/tuning";
import { GOOD_VOICES, pickVoice, voiceChoices, voiceName } from "./voice/voices";

export const DOCS = "https://github.com/tkarakai/toolbelt-agent/blob/main/docs/other-agents.md";
export const LOCAL_DOCS = "https://github.com/tkarakai/toolbelt-agent/blob/main/docs/local-models.md";

export const SUGGESTIONS: Suggestion[] = [
	{ id: "suggest:attention", label: "What needs my attention?", icon: "bell", group: "Try asking" },
	{ id: "suggest:updates", label: "Anything I should update?", icon: "package", group: "Try asking" },
	{ id: "suggest:tools", label: "What can you see in ToolBelt?", icon: "eye", group: "Try asking" },
];
/** How many recent chats the ask bar offers under Continue. */
export const RECENT = 3;

/**
 * What each action does, for every action id the window uses (protocol 3). The plugin is
 * `agent.access: "none"`, so this tells ToolBelt (its resolver and change journal), not agents.
 * Asking, stopping, testing and using an agent, and talking to the Model API server, reach outside
 * the plugin (`external`); renaming and pinning chats and saving a setup are `write`; deleting is
 * `destructive`; moving around the window is `view`.
 */
const EFFECTS: Record<string, ActionDeclaration> = {
	ask: { effect: "external", describe: "Sends the question to the AI agent in use" },
	...Object.fromEntries(SUGGESTIONS.map((s): [string, ActionDeclaration] => [s.id, { effect: "external", describe: "Sends this question to the AI agent in use" }])),
	stop: { effect: "external", describe: "Stops the agent's answer" },
	"new-chat": { effect: "view" },
	history: { effect: "view" },
	notes: { effect: "view" },
	chat: { effect: "view" },
	"open-thread": { effect: "view" },
	collapse: { effect: "view" },
	expand: { effect: "view" },
	earlier: { effect: "view" },
	settings: { effect: "view" },
	done: { effect: "view" },
	back: { effect: "view" },
	"open-agent": { effect: "view" },
	rename: { effect: "write" },
	pin: { effect: "write" },
	unpin: { effect: "write" },
	"delete-thread": { effect: "destructive" },
	"clear-threads": { effect: "destructive" },
	"refresh-models": { effect: "external", describe: "Lists the model server's models" },
	"keep-retry": { effect: "external", describe: "Asks the model server's model for a one-word answer" },
	test: { effect: "external", describe: "Starts the agent and connects it to ToolBelt" },
	use: { effect: "external", describe: "Starts the agent, saves its setup and makes it the agent in use" },
	save: { effect: "write" },
	discard: { effect: "view" },
	delete: { effect: "destructive" },
	[HEARD]: { effect: "external", describe: "Answers what ToolBelt didn't take for your voice" },
	[NOT_CALLED]: { effect: "write", describe: "Ends a conversation the call word opened by mistake, and takes back what it asked" },
	"voice-settings": { effect: "view" },
	"voice-enroll": { effect: "view" },
	"voice-record": { effect: "view" },
	"voice-models": { effect: "external", describe: "Lists the model server's speech models" },
	"voice-forget": { effect: "destructive", describe: "Deletes your voiceprint" },
	"voice-wake": { effect: "view" },
	"voice-wake-again": { effect: "view" },
	"voice-wake-forget": { effect: "destructive", describe: "Deletes the recorded call word" },
	"voice-tuning-reset": { effect: "write", describe: "Puts the advanced voice timings and phrases back to their defaults" },
};

/** The window's actions: `EFFECTS`, and each recent chat the ask bar offers (`thread:<id>`). */
export function actions(s: Pick<ViewState, "settings" | "threads">): Record<string, ActionDeclaration> {
	return { ...EFFECTS, ...Object.fromEntries(recentThreads(s).map((t): [string, ActionDeclaration] => [`thread:${t.id}`, { effect: "view" }])) };
}

/** Chats' search and agents' setups are drafts in the window (`view`); the chats settings save as they change. */
export const FORMS: Record<string, FormDeclaration> = {
	history: { effect: "view" },
	conversations: { effect: "write" },
	notes: { effect: "write" },
	agent: { effect: "view" },
	"model-api": { effect: "view" },
	"model-api-advanced": { effect: "view" },
	voice: { effect: "write" },
	"voice-only": { effect: "write" },
	"voice-wake": { effect: "write" },
	"voice-phrases": { effect: "write" },
	...Object.fromEntries(GROUPS.map((g) => [`voice-tuning-${g.id}`, { effect: "write" as const }])),
};

/** The recent chats the ask bar offers under Continue: none in the one ongoing conversation. */
const recentThreads = (s: Pick<ViewState, "settings" | "threads">) => (s.settings.recent && !s.settings.ongoing ? s.threads.slice(0, RECENT) : []);

/** `guide`: what a failed Model API test was about (`server`, `tools`, `model`, `substituted`), which opens "Before you start". */
export type TestResult = { state: "running"; use?: boolean } | { state: "ok"; text: string } | { state: "failed"; text: string; guide?: string };

/** The Model API server's models, for the model field: listed for one address and key. */
export type ModelList = { state: "loading" } | { state: "ok"; list: { id: string; context?: number }[] } | { state: "failed"; text: string };

/** What the window shows: the chat (or ask bar), saved chats, the list of agents, or one agent's setup. */
export type Page = { view: "chat" } | { view: "history" } | { view: "notes" } | { view: "agents" } | { view: "agent"; id: ConnectionId } | { view: "voice" } | { view: "voice-enroll" } | { view: "voice-wake" };

/** The Model API server's speech models and the chosen model's voices, for the voice settings. */
export type SpeechModels = { state: "loading" } | { state: "ok"; stt: string[]; tts: string[]; voices: string[] } | { state: "failed"; text: string };

/** Voice (capability `ui.voice`): what the window needs to offer it. Absent on hosts without voice. */
export type VoiceView = {
	/** The chat composer's voice (absent while voice is off). */
	composer?: ComposerVoice;
	models?: SpeechModels | null;
	hasVoiceprint: boolean;
	/** The enrollment composer's voice, and which sentence it's on (null: not recording). */
	enroll: { composer: ComposerVoice; step: number | null };
	/** The call word: whether one is saved, and its page's microphone. */
	wake: CallWordView & { composer: ComposerVoice; /** Listening for it while no conversation is on; absent on a ToolBelt that can't. */ standby?: StandbyView };
};

export type ViewState = {
	settings: Settings;
	page: Page;
	/** The person folded the chat back into the ask bar. */
	collapsed: boolean;
	status: Status;
	problem: Problem | null;
	messages: Message[];
	/** The person's messages and the agent's answers left out before `messages` (Show earlier adds them). */
	earlier?: number;
	/** The ongoing conversation has older parts in its archive, not loaded yet ("Load previous parts…"). */
	previous?: boolean;
	/** The ongoing conversation's notes (the Notes page). */
	notes?: Notes | null;
	lastAnswer: string | null;
	/** Built-in agent id → where its command was found, or null. */
	found: Partial<Record<string, string | null>>;
	/** Agents being edited (and new custom ones not saved yet). */
	drafts: Map<ConnectionId, Draft>;
	/** The Model API server's models, once asked. */
	models?: ModelList | null;
	/** Starts from the settings in progress or just finished, this run. */
	tests: Partial<Record<ConnectionId, TestResult>>;
	/** Saved chats, newest first. */
	threads: ThreadMeta[];
	/** The saved chat on screen, if it's saved. */
	thread: string | null;
	/** What the history is filtered by (titles; the person presses return to search). */
	search: string;
	now: number;
	/** Keeping the Model API agent's local model loaded (when that's on). */
	keep?: KeepState;
	/** A ToolBelt call is waiting for the person's approval in ToolBelt. */
	waiting?: boolean;
	/** The agent is summarizing the chat before it answers. */
	compacting?: boolean;
	/** How full the agent's context is, from its last answer. */
	usage?: Usage | null;
	/** An idle summary is being written. */
	summarizing?: boolean;
	/** ToolBelt draws a floating window's `meter` (`ui.floating-meter`): the context shows as a ring, not text. */
	meter?: boolean;
	/** ToolBelt shows thoughts, tool status and `working` (`ui.conversation-steps`). */
	steps?: boolean;
	voice?: VoiceView;
};

/** How many earlier messages each "Show earlier" adds (the chat's `VISIBLE_TURNS`). */
export const EARLIER_STEP = 40;

const ACTIONS = {
	settings: { id: "settings", label: "Settings", icon: "settings" },
	done: { id: "done", label: "Done", icon: "check" },
	back: { id: "back", label: "All agents", icon: "arrow-left" },
	newChat: { id: "new-chat", label: "New chat", icon: "square-pen" },
	collapse: { id: "collapse", label: "Back to the ask bar", icon: "chevrons-down-up" },
	expand: { id: "expand", label: "Show the chat", icon: "chevrons-up-down" },
	stop: { id: "stop", label: "Stop", icon: "square" },
	history: { id: "history", label: "Chats", icon: "rotate-ccw-clock" },
	notes: { id: "notes", label: "Notes", icon: "notebook-pen" },
	chat: { id: "chat", label: "Back to the chat", icon: "arrow-left" },
} satisfies Record<string, Action>;

export function floating(s: ViewState): Node {
	if (s.page.view === "voice" && s.voice) return voiceView(s, s.voice);
	if (s.page.view === "voice-enroll" && s.voice) return enrollView(s.voice);
	if (s.page.view === "voice-wake" && s.voice) return wakeView(s.settings.voice, s.voice);
	if (s.page.view === "agent") {
		const c = connection(s.settings, s.page.id, s.drafts);
		if (c) return agentView(s, c);
	}
	const active = s.settings.active ? connection(s.settings, s.settings.active) : undefined;
	if (active && s.page.view === "history") return historyView(s);
	if (active && s.page.view === "notes" && s.settings.ongoing) return notesView(s);
	if (!active || s.page.view !== "chat") return agentsView(s);
	// "Direct (oMLX)", "Claude Code": shown as "Assistant  via Direct (oMLX)" in the title bar.
	const name = active.modelApi ? `${active.name} (${preset(active.modelApi.preset).name})` : active.name;
	const via = `via ${name}`;
	const busy = s.status !== "idle";
	const composer: Node = {
		type: "composer",
		id: "ask",
		single: true,
		placeholder: busy ? "Working on it…" : s.messages.length ? "Ask a follow-up…" : "Ask ToolBelt about your tools…",
		action: { id: "ask", label: "Ask", icon: "sparkles", disabled: busy && !s.voice?.composer?.state },
		...(s.voice?.composer ? { voice: s.voice.composer } : {}),
	};
	// Voice only: while talking, the window stays a bar with what the agent is doing.
	const voiceOnly = s.settings.voice.show === "voice" && !!s.voice?.composer?.state;
	if (!s.messages.length || (s.collapsed && (!busy || voiceOnly))) {
		const last = s.lastAnswer?.replace(/[*_`#>]/g, "").split("\n").find((l) => l.trim());
		const step = busy ? s.messages.at(-1) : undefined;
		const line = busy ? (s.waiting ? "Waiting for your approval in ToolBelt" : s.compacting ? "Catching up on the conversation…" : step?.role === "tool" ? step.text : step?.role === "thought" ? "Thinking…" : undefined) : last;
		return {
			type: "floating",
			mode: "bar",
			subtitle: busy || s.meter ? via : withUsage(via, s.usage),
			...meterOf(s),
			busy,
			suggestions: s.messages.length ? [] : askSuggestions(s),
			actions: [...(busy ? [ACTIONS.stop] : []), ...(s.messages.length ? [ACTIONS.expand] : []), ...(s.settings.ongoing ? [ACTIONS.notes] : s.threads.length ? [ACTIONS.history] : []), ACTIONS.settings],
			children: [...(line ? [{ type: "text", text: line, tone: "muted" } as Node] : []), ...(s.problem ? [{ type: "text", text: s.problem.text, tone: "danger" } as Node] : []), ...keepWarning(s), composer],
		};
	}
	// The ongoing conversation loads its earlier parts (some from its archive) a step at a time.
	const more = s.settings.ongoing && (s.earlier || s.previous) ? { more: { id: "earlier", label: "Load previous parts…" } } : s.earlier ? { more: { id: "earlier", label: `Show ${s.earlier > EARLIER_STEP ? `${EARLIER_STEP} of ${s.earlier}` : s.earlier} earlier message${s.earlier === 1 ? "" : "s"}` } } : {};
	const children: Node[] = [{ type: "conversation", id: "chat", messages: s.steps ? s.messages : withoutSteps(s.messages), empty: "Ask about your tools.", ...more, ...(s.steps ? { working: busy } : {}) }];
	if (s.problem) children.push(problemCard(s.problem));
	children.push(...keepWarning(s), composer);
	return {
		type: "floating",
		mode: "panel",
		subtitle: busy ? `${via} · ${s.compacting ? "catching up on the conversation…" : s.status === "starting" ? "starting…" : s.waiting ? "waiting for your approval…" : "working…"}` : s.meter ? via : withUsage(via, s.usage),
		...meterOf(s),
		busy,
		// One ongoing conversation (experimental): no new chat and no other chats to open, but its notes.
		actions: busy ? [ACTIONS.stop, ...(s.settings.ongoing ? [ACTIONS.notes] : []), ACTIONS.settings] : [...(s.settings.ongoing ? [ACTIONS.notes] : [ACTIONS.newChat, ...(s.threads.length ? [ACTIONS.history] : [])]), ACTIONS.collapse, ACTIONS.settings],
		children,
	};
}

/**
 * The title bar's clue to how full the agent's context is ("Model API · context 38%"): past
 * about half, the Model API agent summarizes the chat when nobody is waiting.
 */
/** For a ToolBelt without `ui.conversation-steps`: no thoughts, and tool calls without their status. */
export function withoutSteps(messages: Message[]): Message[] {
	return messages.filter((m) => m.role !== "thought").map((m) => (m.tool?.status ? { ...m, tool: { name: m.tool.name, ...(m.tool.detail !== undefined ? { detail: m.tool.detail } : {}) } } : m));
}

export function withUsage(name: string, usage: ViewState["usage"]): string {
	if (!usage || usage.summarized) return name;
	return `${name} · context ${Math.min(100, Math.round((usage.used / usage.size) * 100))}%`;
}

/**
 * The context as a ring in the title bar (with a ToolBelt that draws `meter`): filled to how full
 * it is, amber nearing the point where it's summarized, red nearing the point where an answer has
 * to wait for a summary, and moving while a summary is written. Shown once an answer reported it.
 */
function meterOf(s: ViewState): { meter?: Meter } {
	const busy = !!(s.compacting || s.summarizing);
	if (!s.meter || (!s.usage && !busy)) return {};
	const u = s.usage;
	const share = u && !u.summarized ? Math.min(1, u.used / u.size) : 0;
	const pct = Math.round(share * 100);
	const modelApi = s.settings.active === "model-api";
	const tone = share >= contextLimits(modelApi, u?.size).danger ? "danger" : share >= contextLimits(modelApi, u?.size).warning ? "warning" : "default";
	const tokens = u && !u.summarized ? `${kTokens(u.used)} of ${kTokens(u.size)} tokens` : undefined;
	let label: string;
	let detail: string | undefined;
	if (s.compacting) [label, detail] = ["Summarizing the chat", "The answer continues once it's done"];
	else if (s.summarizing) [label, detail] = ["Summarizing the chat", "While you're not waiting, so your next question doesn't"];
	else if (u?.summarized) [label, detail] = ["Context: just summarized", "How full it is shows again after the next answer"];
	else [label, detail] = [`Context ${pct}% full`, modelApi ? `${tokens} · summarized past ${Math.round(IDLE_SUMMARY_SHARE * 100)}%, when you're not waiting` : tokens];
	return { meter: { value: share, label, ...(detail ? { detail } : {}), tone, ...(busy ? { busy: true } : {}) } };
}

/**
 * Where the ring turns amber and red. Model API summarizes an idle chat past `IDLE_SUMMARY_SHARE`
 * and makes an answer wait for a summary past its blocking threshold (the context less
 * `reserveTokens`); other agents summarize near full.
 */
export function contextLimits(modelApi: boolean, size = 32_000): { warning: number; danger: number } {
	if (!modelApi) return { warning: 0.6, danger: 0.8 };
	const blocking = 1 - reserveTokens(size) / size;
	return { warning: IDLE_SUMMARY_SHARE - 0.1, danger: blocking - 0.1 };
}

const kTokens = (n: number) => (n >= 1000 ? `${Math.round(n / 100) / 10}k`.replace(".0k", "k") : String(n));

/** When the model couldn't be kept loaded: said above the composer, since the next answer will wait or fail. */
function keepWarning(s: ViewState): Node[] {
	if (s.keep?.state !== "failed" || s.keep.attempts < NOTIFY_AFTER || s.settings.active !== "model-api") return [];
	return [{ type: "text", tone: "danger", text: `The model isn't loaded: ${s.keep.text}` }];
}

/** How keeping the model loaded is going, under the Model API settings. */
export function keepText(k: KeepState | undefined, now: number): Node | null {
	if (!k || k.state === "off") return null;
	if (k.state === "checking") return { type: "text", tone: "muted", text: "Keeping the model loaded: checking it now…" };
	if (k.state === "failed") {
		const since = k.attempts > 1 ? ` Failing since ${clock(k.since)}; waiting longer after each try.` : "";
		const off = k.attempts >= NOTIFY_AFTER ? " Turn this off if you stopped using this server." : "";
		return { type: "text", tone: "danger", text: `Couldn't keep the model loaded: ${k.text} Next try at ${clock(k.next)}.${since}${off}` };
	}
	if (k.reloads > 0)
		return { type: "text", tone: "warning", text: `The server had to load the model again for the last ${k.reloads + 1} checks: something else keeps unloading it (another model, or low memory). Next check at ${clock(k.next)}; checks slow down until it stays loaded.` };
	const loaded = k.loaded ? ` The server loaded it for the last check (${Math.round(k.ms / 1000)} s), or was busy.` : "";
	return { type: "text", tone: "success", text: `Kept loaded: checked ${relative(k.at, now)}.${loaded}` };
}

const clock = (at: number) => new Date(at).toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit" });

/** The ask bar's suggestions: recent chats to continue (when the person wants them), then questions to try. */
export function askSuggestions(s: Pick<ViewState, "settings" | "threads">): Suggestion[] {
	if (!s.settings.recent || s.settings.ongoing || !s.threads.length) return SUGGESTIONS;
	const recent: Suggestion[] = recentThreads(s).map((t) => ({ id: `thread:${t.id}`, label: t.title, icon: t.pinned ? "pin" : "message-square", group: "Continue", metaAt: t.updated }));
	if (s.threads.length > RECENT) recent.push({ id: "history", label: `All ${s.threads.length} chats…`, icon: "rotate-ccw-clock", group: "Continue" });
	return [...recent, ...SUGGESTIONS];
}

const DAY = 86_400_000;

/** Which heading a chat goes under in the history. */
function period(t: ThreadMeta, now: number): string {
	if (t.pinned) return "Pinned";
	const start = new Date(now);
	start.setHours(0, 0, 0, 0);
	const today = start.getTime();
	if (t.updated >= today) return "Today";
	if (t.updated >= today - DAY) return "Yesterday";
	if (t.updated >= today - 6 * DAY) return "Earlier this week";
	if (t.updated >= today - 29 * DAY) return "This month";
	return "Older";
}

export const keepLabel = (keep: Settings["keep"]) => (keep === "off" ? "Chats aren't saved" : keep === "forever" ? "Kept until you delete them" : `Kept for ${keep} days`);

function historyView(s: ViewState): Node {
	const query = s.search.trim().toLowerCase();
	const shown = query ? s.threads.filter((t) => t.title.toLowerCase().includes(query)) : s.threads;
	const children: Node[] = [{ type: "form", id: "history", fields: [{ type: "text", id: "search", label: "Search", value: s.search, placeholder: "Search chat titles, then press return" }] }];
	const groups = new Map<string, ThreadMeta[]>();
	for (const t of shown) groups.set(period(t, s.now), [...(groups.get(period(t, s.now)) ?? []), t]);
	for (const [heading, threads] of groups)
		children.push({
			type: "stack",
			gap: 1,
			children: [
				{ type: "text", tone: "muted", text: heading },
				{
					type: "list",
					id: `threads-${heading}`,
					open: { id: "open-thread", label: "Continue" },
					items: threads.map((t) => ({
						id: t.id,
						title: t.title,
						icon: t.pinned ? "pin" : "message-square",
						subtitle: `${t.agentName || "Agent"} · ${t.count} message${t.count === 1 ? "" : "s"}`,
						metaAt: t.updated,
						...(t.id === s.thread ? { dot: { color: "info" as const, label: "On screen" } } : {}),
						actions: [
							{ id: "rename", label: "Rename", icon: "pencil", input: { placeholder: t.title } },
							{ id: t.pinned ? "unpin" : "pin", label: t.pinned ? "Unpin" : "Pin", icon: t.pinned ? "pin-off" : "pin" },
							{ id: "delete-thread", label: "Delete", icon: "trash", tone: "destructive", confirm: `Delete “${t.title}”? It's removed from this Mac.` },
						],
					})),
				},
			],
		});
	if (!shown.length) children.push({ type: "empty", icon: query ? "search-x" : "rotate-ccw-clock", title: query ? "No chats match" : "No saved chats", description: query ? "Search looks at chat titles." : keepLabel(s.settings.keep) });
	children.push({ type: "text", tone: "muted", text: `${keepLabel(s.settings.keep)}${s.settings.keep === "off" ? "" : ", pinned ones until you delete them"}. Change it in Agents settings.` });
	return {
		type: "floating",
		mode: "panel",
		subtitle: `Chats · ${s.threads.length}`,
		actions: [ACTIONS.chat, ACTIONS.newChat],
		children,
	};
}

/**
 * The ongoing conversation's notes, to read and change: what a new session after a break starts from,
 * with the last messages. The person's version is kept, and the agent's next notes build on it. Saved
 * when the field loses focus (or ⌘↵).
 */
function notesView(s: ViewState): Node {
	const n = s.notes;
	const direct = s.settings.active === "model-api";
	const when = n?.edited ? `Edited by you ${relative(n.edited, s.now)}.` : n ? `Written by the agent${n.at ? `, covering the conversation up to ${dateTime(n.at)}` : ""}.` : direct ? "Direct writes them after ten minutes of quiet." : "Only Direct writes notes. Notes you write here are used with any agent.";
	return {
		type: "floating",
		mode: "panel",
		subtitle: "Notes",
		actions: [ACTIONS.chat],
		children: [
			{ type: "text", tone: "muted", text: "What the agent picks up from after a break, with your last messages. Correct or remove anything: it goes by your version from now on." },
			{ type: "form", id: "notes", fields: [{ type: "textarea", id: "text", label: "Notes", value: n?.text ?? "", placeholder: "No notes yet.", rows: 8, markdown: true, description: `${when} Saved when you click away or press ⌘↵.` }] },
		],
	};
}

const dateTime = (at: number) => new Date(at).toLocaleString("en-US", { weekday: "short", month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });

function problemCard(p: Problem): Node {
	const children: Node[] = [{ type: "text", text: p.text }];
	if (p.install) children.push({ type: "markdown", text: `Install it in a terminal, then ask again:\n\n\`\`\`sh\n${p.install}\n\`\`\`` });
	return { type: "card", id: "problem", tone: "warning", children, actions: p.settings ? [{ id: "settings", label: "Open settings", icon: "settings" }] : [] };
}

const relative = (at: number, now: number) => {
	const m = Math.round((now - at) / 60_000);
	if (m < 1) return "just now";
	if (m < 60) return `${m} min ago`;
	const h = Math.round(m / 60);
	if (h < 24) return `${h} h ago`;
	return `${Math.round(h / 24)} d ago`;
};

const firstSentence = (t: string) => t.replace(/\s+/g, " ").match(/^.*?[.!?](\s|$)/)?.[0].trim() ?? t;

const sameVars = (a: Var[], b: Var[]) => JSON.stringify(a.map(({ key, value, selected, secret }) => [key, secret ? "" : value, selected, secret])) === JSON.stringify(b.map(({ key, value, selected, secret }) => [key, secret ? "" : value, selected, secret]));

/** Whether an agent has edits that aren't saved (or, for a custom one, was never saved). */
export function dirty(s: Pick<ViewState, "settings" | "drafts">, id: ConnectionId): boolean {
	const d = s.drafts.get(id);
	if (!d) return false;
	if (d.modelApi) return JSON.stringify(d.modelApi) !== JSON.stringify(s.settings.modelApi);
	if (!isCustom(id)) return !sameVars(d.vars, s.settings.vars[id] ?? []);
	const saved = findCustom(s.settings, id);
	return !saved || saved.name !== d.name || saved.command !== d.command || !sameVars(saved.vars, d.vars);
}

/** Whether an agent can be started as it's set up (installed, a Model API with a model, or a custom agent with a command). */
const startable = (s: ViewState, c: Connection) => (c.modelApi ? !!c.modelApi.model.trim() : c.kind ? !!s.found[c.kind.id] : !!c.custom?.command.trim());

/** The last start from the settings: this run's, or the remembered one. */
function lastStart(s: ViewState, id: ConnectionId): TestResult | null {
	const t = s.tests[id];
	if (t) return t;
	const remembered = s.settings.tested[id];
	return remembered ? { state: remembered.ok ? "ok" : "failed", text: remembered.text } : null;
}

function statusLine(s: ViewState, c: Connection): string {
	const t = s.tests[c.id];
	if (t?.state === "running") return "Starting…";
	if (dirty(s, c.id)) return c.kind || findCustom(s.settings, c.id) ? "Unsaved changes" : "New, not saved";
	const last = lastStart(s, c.id);
	if (last?.state === "failed") return `Didn't start: ${firstSentence(last.text)}`;
	if (c.kind && !c.kind.bundled && !s.found[c.kind.id]) return s.found[c.kind.id] === undefined ? "Looking for it…" : "Not installed";
	const ok = s.settings.tested[c.id];
	if (c.modelApi) {
		const p = preset(c.modelApi.preset);
		const where = `${p.name} · ${c.modelApi.model.trim() || "no model yet"}`;
		return ok?.ok ? `${where} · worked ${relative(ok.at, s.now)}` : where;
	}
	if (ok?.ok) return `Worked ${relative(ok.at, s.now)}`;
	if (c.kind) return "Installed";
	return c.custom?.command.trim() || "No command yet";
}

function agentsView(s: ViewState): Node {
	const first = !s.settings.active;
	const items: Extract<Node, { type: "list" }>["items"] = connections(s.settings, s.drafts).map((c) => {
		const t = s.tests[c.id];
		const inUse = c.id === s.settings.active;
		const last = lastStart(s, c.id);
		const actions: Action[] = [];
		if (!inUse && startable(s, c)) actions.push({ id: "use", label: t?.state === "running" ? "Starting…" : "Use", inline: true, disabled: t?.state === "running" });
		if (c.custom && !inUse) actions.push({ id: "delete", label: "Delete", icon: "trash", tone: "destructive", confirm: `Delete ${c.name}? Its setup is removed; your chats stay.` });
		return {
			id: c.id,
			title: c.name,
			icon: c.icon,
			subtitle: statusLine(s, c),
			...(inUse ? { meta: "In use" } : {}),
			...(t?.state === "running" ? { dot: { color: "info" as const, pulse: true, label: "Starting" } } : inUse ? { dot: { color: "success" as const, label: "In use" } } : last?.state === "failed" ? { dot: { color: "danger" as const, label: "Didn't start" } } : {}),
			actions,
		};
	});
	items.push({ id: "add", title: "Add an ACP agent…", icon: "plus", subtitle: "Any agent that speaks ACP" });
	const v = s.settings.voice;
	const voice: Node[] = s.voice
		? [{ type: "list", id: "voice", items: [{ id: "voice", title: "Voice", icon: "mic", subtitle: v.on ? `On · ⌘⇧K starts talking${v.onlyMe ? " · only answers you" : ""}` : "Off · talk to the assistant instead of typing", ...(v.on ? { dot: { color: "success" as const, label: "On" } } : {}) }], open: { id: "voice-settings", label: "Set up" } }]
		: [];
	return {
		type: "floating",
		mode: "panel",
		subtitle: "Assistant settings",
		actions: first ? [] : [ACTIONS.done],
		children: [
			{ type: "text", tone: "muted", text: first ? "Choose the agent you talk to: Direct for a model of your choice (on this Mac or hosted), or an agent you use already, with your own login." : "Each agent keeps its own setup, so you can switch back any time. ToolBelt switches once the new one starts." },
			{ type: "list", id: "agents", items, open: { id: "open-agent", label: "Set up" } },
			...voice,
			{
				type: "form",
				id: "conversations",
				title: "Chats",
				fields: [
					{ type: "select", id: "keep", label: "Keep chats", value: s.settings.keep, options: [{ value: "off", label: "Don't save chats" }, { value: "30", label: "For 30 days" }, { value: "90", label: "For 90 days" }, { value: "forever", label: "Until I delete them" }], description: s.settings.ongoing ? "Parts of the conversation older than this are deleted, oldest first; until then they stay behind Load previous parts. Chats can include what the agent read from your screens, and stay on this Mac." : "Since a chat was last used. Pinned chats stay until you delete them. Chats can include what the agent read from your screens, and stay on this Mac." },
					...(s.settings.ongoing ? [] : [{ type: "switch", id: "recent", label: "Recent chats in the ask bar", value: s.settings.recent, description: "Under Continue, when you press ⌘K. Turn off while you share your screen." } as Field]),
					{ type: "switch", id: "ongoing", label: "One ongoing conversation (experimental)", value: s.settings.ongoing, description: "Keep talking in one conversation instead of starting new chats. After two hours of quiet the agent picks up from its notes (Notes, in the title bar) and your last messages, so it stays quick. Earlier parts load when you ask. Your other chats wait until you turn this off." },
				],
			},
			{
				type: "card",
				id: "saved",
				title: `${s.threads.length} saved chat${s.threads.length === 1 ? "" : "s"}`,
				description: "Deleting removes them from this Mac. An agent may keep its own record of a session (Claude Code does, in ~/.claude).",
				actions: s.threads.length ? [{ id: "clear-threads", label: "Delete all", icon: "trash", tone: "destructive", confirm: `Delete all ${s.threads.length} saved chats, pinned ones too?` }] : [],
				children: [],
			},
			{ type: "markdown", text: `**What agents can see.** The screens of the plugins ToolBelt's Settings → Agent Access lets them read. They ask before showing you a screen, and here they have no files, shell or web. [Local models](${LOCAL_DOCS}) · [Other agents](${DOCS})` },
		],
	};
}

function agentView(s: ViewState, c: Connection): Node {
	const inUse = c.id === s.settings.active;
	const t = s.tests[c.id];
	const running = t?.state === "running";
	const isDirty = dirty(s, c.id);
	const saved = !!c.kind || !!findCustom(s.settings, c.id);
	const children: Node[] = [];
	if (c.modelApi) children.push(...modelApiView(s, c.modelApi));
	else if (c.kind) {
		children.push({ type: "markdown", text: kindStatus(c.kind, s.found[c.kind.id]) });
		if (c.kind.env) children.push({ type: "form", id: "agent", fields: [envField(c, c.kind.env.description)] });
	} else
		children.push({
			type: "form",
			id: "agent",
			fields: [
				{ type: "text", id: "name", label: "Name", value: c.custom!.name, placeholder: "My agent" },
				{ type: "text", id: "command", label: "Command", value: c.custom!.command, placeholder: "my-agent --acp", description: "Starts it in ACP mode (stdin and stdout). No shell runs it, so use full paths outside your PATH." },
				envField(c, "Variables for the agent's environment. Values with the lock are kept in your Mac's Keychain."),
			],
		});
	const actions: Action[] = [{ id: "test", label: running && !t.use ? "Testing…" : "Test", icon: "plug", disabled: running }];
	if (isDirty && saved) actions.push({ id: "discard", label: "Discard changes", disabled: running });
	if (isDirty && !saved) actions.push({ id: "discard", label: "Discard", disabled: running });
	if (inUse && isDirty) actions.push({ id: "use", label: running && t.use ? "Starting…" : "Save", icon: "check", primary: true, disabled: running });
	else if (!inUse) {
		if (isDirty && saved) actions.push({ id: "save", label: "Save", disabled: running });
		actions.push({ id: "use", label: running && t.use ? "Starting…" : `Use ${c.name}`, primary: true, disabled: running || !startable(s, c) });
	}
	children.push({
		type: "card",
		id: "connection",
		title: inUse ? "In use" : "Connection",
		description: inUse && isDirty ? "Saving starts it with the changes first. If it doesn't start, the saved setup stays." : inUse ? "This is the agent you're talking to." : `It starts once before ToolBelt switches to it. ${s.settings.active ? `If it doesn't, you keep ${connection(s.settings, s.settings.active)?.name}.` : ""}`.trim(),
		actions,
		children: [startText(s, c.id)],
	});
	return { type: "floating", mode: "panel", subtitle: `${c.name} settings`, actions: [ACTIONS.back], children };
}

/** An agent's environment variables, secret ones kept in the Keychain by ToolBelt. */
function envField(c: Connection, description: string): Extract<Node, { type: "form" }>["fields"][number] {
	return { type: "environment", id: "env", label: "Environment", value: (c.vars ?? []).map((v) => ({ key: v.key, value: v.secret ? "" : v.value, selected: v.selected, secret: v.secret })), secretPrefix: secretPrefix(c.id), description };
}

const THINKING = [
	{ value: "off", label: "Off" },
	{ value: "low", label: "Low" },
	{ value: "medium", label: "Medium" },
	{ value: "high", label: "High" },
];

/** The Model API agent's setup: the server and model, advanced settings, and what to check first. */
function modelApiView(s: ViewState, m: ModelApiSettings): Node[] {
	const p = preset(m.preset);
	const url = (m.url.trim() || p.url).replace(/\/+$/, "");
	const api = m.api === "auto" || !m.api ? autoApi(p, url) : (m.api as keyof typeof API_NAMES);
	const models = s.models;
	const listed = models?.state === "ok" ? models.list : [];
	const modelNote =
		models?.state === "loading" ? "Asking the server for its models…" : models?.state === "failed" ? `Couldn't list the server's models: ${models.text}` : models?.state === "ok" ? `${listed.length} model${listed.length === 1 ? "" : "s"} on the server.` : "Choose one that handles tool calls.";
	// A typed name the server doesn't list: some servers (LM Studio) then answer with another model.
	const unlisted = models?.state === "ok" && m.model.trim() && listed.length && !listed.some((x) => sameModel(x.id, m.model)) ? ` "${m.model.trim()}" isn't one of them: check the name.` : "";
	const test = s.tests["model-api"];
	const guide = test?.state === "failed" && test.guide ? test.guide : null;
	const note = models?.state === "ok" ? `${modelNote}${unlisted || " Choose one that handles tool calls."}` : modelNote;
	const fields: Extract<Node, { type: "form" }>["fields"] = [
		{ type: "select", id: "preset", label: "Server", value: p.id, options: PRESETS.map((x) => ({ value: x.id, label: x.name })) },
		{ type: "text", id: "url", label: "Address", value: m.url, placeholder: p.url || "https://…/v1", description: p.url ? `Leave empty for ${p.name}'s usual address.` : "The server's address, ending in its API version, such as /v1." },
	];
	if (p.key !== "none")
		fields.push({ type: "text", id: "key", label: "API key", value: "", secret: MODEL_API_KEY, placeholder: p.key === "required" ? "Required" : "If the server has one", description: "Kept in your Mac's Keychain by ToolBelt." });
	fields.push(
		{ type: "combobox", id: "model", label: "Model", value: m.model, options: listed.map((x) => ({ value: x.id, label: x.id, ...(x.context ? { sub: `${Math.round(x.context / 1000)}k context` } : {}) })), freeform: true, placeholder: "Choose or type a model", description: note },
		{ type: "select", id: "thinking", label: "Thinking", value: m.thinking || "off", options: THINKING, description: "Off answers about twice as fast on a model on this Mac." },
	);
	// Only for a server on this Mac: a hosted one keeps its models loaded, and checks would cost money.
	if (isLocal(url))
		fields.push({
			type: "switch",
			id: "keepLoaded",
			label: "Keep the model loaded",
			value: m.keepLoaded === "on",
			description: `While ToolBelt runs, asks the model for a one-word answer every minute, so the server loads it again if it dropped it and a chat's first answer doesn't wait for loading. The model's memory stays in use.${s.settings.active === "model-api" ? "" : " Works while Direct is the agent in use."}`,
		});
	const keep = s.settings.active === "model-api" ? keepText(s.keep, s.now) : null;
	return [
		{
			type: "card",
			id: "server",
			title: p.name,
			description: destination(url),
			// The server's models change (a model added or deleted): list them again.
			actions: [
				...(keep && s.keep?.state === "failed" ? [{ id: "keep-retry", label: "Try now", icon: "rotate-cw" }] : []),
				{ id: "refresh-models", label: models?.state === "loading" ? "Listing models…" : "Refresh models", icon: "refresh-cw", disabled: models?.state === "loading" },
			],
			children: [{ type: "form", id: "model-api", fields }, ...(keep ? [keep] : [])],
		},
		{
			type: "card",
			id: "advanced",
			title: "Advanced",
			description: `${API_NAMES[api]}${m.api === "auto" || !m.api ? " (automatic)" : ""} · up to ${m.maxSteps.trim() || "12"} tool steps per answer`,
			collapsible: true,
			children: [
				{
					type: "form",
					id: "model-api-advanced",
					fields: [
						{ type: "select", id: "api", label: "API", value: m.api || "auto", options: [{ value: "auto", label: `Automatic: ${API_NAMES[autoApi(p, url)]}` }, ...Object.entries(API_NAMES).map(([value, label]) => ({ value, label }))] },
						{ type: "text", id: "maxOutput", label: "Max answer length", value: m.maxOutput, placeholder: "4096", description: "Tokens per answer. Limits cost on a paid server." },
						{ type: "text", id: "context", label: "Context size", value: m.context, placeholder: String(p.context), description: `The context to work within, in tokens, so long chats are summarized in time. Empty: ${p.context}, or the model's window if the server reports a smaller one.` },
						{ type: "text", id: "maxSteps", label: "Tool steps per answer", value: m.maxSteps, placeholder: "12", description: "Stops a confused model from looping." },
						{
							type: "combobox",
							id: "summaryModel",
							label: "Model for summaries",
							value: m.summaryModel,
							options: [{ value: "", label: "The chat's own model" }, ...(s.models?.state === "ok" ? s.models.list.filter((x) => x.id !== m.model).map((x) => ({ value: x.id, label: x.id })) : [])],
							freeform: true,
							placeholder: "The chat's own model",
							description: "Long chats are summarized when you're not waiting. A small, fast model on the same server makes it quicker.",
						},
						{ type: "textarea", id: "instructions", label: "Extra instructions", value: m.instructions, placeholder: "Answer in Hungarian.", rows: 2, description: "Added after ToolBelt's own." },
						{ type: "textarea", id: "extra", label: "Extra request fields", value: m.extra, placeholder: '{"top_k": 20}', rows: 2, description: "A JSON object added to every request, for server-specific options. It can't set the model, messages or tools. A model on this Mac with thinking off answers at temperature 0 unless you set one here." },
					],
				},
			],
		},
		{
			type: "card",
			id: "guide",
			title: "Before you start",
			description: isLocal(url) ? "Running a model on this Mac" : "Using a hosted model",
			collapsible: true,
			// Opened by a failed Test; left to the person otherwise.
			...(guide ? { open: true } : {}),
			children: [{ type: "markdown", text: guideText(p, url, guide) }],
		},
	];
}

/** What to set up on the server's side: for a model on this Mac, or a hosted one; a failed Test's item first. */
export function guideText(p: Preset, url: string, failed: string | null): string {
	const first =
		failed === "substituted"
			? "**The server answered with another model.** It doesn't have the one chosen, or couldn't load it. Choose one of its models; in LM Studio, turn on just-in-time loading or load the model yourself.\n\n"
			: failed === "tools"
			? "**The model answered without calling a tool.** It would answer without reading ToolBelt. Choose a model that handles tool calls (larger ones usually do), or turn thinking on.\n\n"
			: failed === "server" || failed === "model"
				? "**ToolBelt couldn't use the server.** Check that it's running, its address, the API key and the model's name.\n\n"
				: "";
	if (isLocal(url)) {
		const specific: Record<string, string> = {
			omlx: "- **oMLX:** turn thinking off for the model (or add a profile with thinking off), keep its context at 32k or more and leave the cache on.",
			llamacpp: "- **llama.cpp:** start `llama-server` with `--jinja` (tool calls) and `-c 32768` or more.",
			ollama: "- **Ollama:** raise the context with `OLLAMA_CONTEXT_LENGTH=32768`, and keep the model loaded with `OLLAMA_KEEP_ALIVE`. Use a model tagged *tools*.",
			lmstudio: "- **LM Studio:** load the model with a context of 32k or more (or turn on just-in-time loading) and start its server. A model it doesn't have is answered by whichever one is loaded: ToolBelt stops such answers.",
		};
		return `${first}${[
			specific[p.id] ?? "",
			"- **The model calls tools.** Small models often answer without calling any.",
			"- **A context of 32k tokens or more.** Reading a busy screen can bring a chat past 15k.",
			"- **Thinking off by default** on the server, or answers take about twice as long.",
			"- **The prompt cache on**, and the model kept loaded between questions.",
			"- **Chats stay on this Mac**: ToolBelt only talks to this address.",
		]
			.filter(Boolean)
			.join("\n")}\n\n[More about local models](${LOCAL_DOCS})`;
	}
	const hosted: Record<string, string> = {
		openrouter: "- **OpenRouter:** choose a model that lists tool support. Its privacy settings decide which providers may keep your chats.",
		openai: "- **OpenAI:** a key from platform.openai.com. Its data controls decide what's kept.",
		anthropic: "- **Anthropic:** a key from console.anthropic.com.",
		gemini: "- **Gemini:** a key from Google AI Studio.",
	};
	return `${first}${[
		hosted[p.id] ?? "",
		"- **An API key**, ideally with a spending limit.",
		"- **A model that supports tool calls.**",
		`- **Chats are sent to ${destination(url).replace(/^Sends chats to /, "")}.** What the provider keeps is up to its settings, not ToolBelt.`,
	]
		.filter(Boolean)
		.join("\n")}\n\n[More about models and servers](${LOCAL_DOCS})`;
}

function kindStatus(kind: AgentKind, found: string | null | undefined): string {
	if (kind.bundled) return kind.note;
	if (found) return `Found \`${found}\`. ${kind.note}`;
	if (found === undefined) return `Looking for ${kind.name}… ${kind.note}`;
	return `${kind.name}'s ACP mode isn't installed. Install it in a terminal:\n\n\`\`\`sh\n${kind.install}\n\`\`\`\n\n${kind.note}`;
}

function startText(s: ViewState, id: ConnectionId): Node {
	const t = lastStart(s, id);
	const at = s.settings.tested[id]?.at;
	if (!t) return { type: "text", text: id === "model-api" ? "Test starts the agent, connects it to ToolBelt and asks the model one small question with a tool." : "Test starts the agent and connects it to ToolBelt, without asking anything.", tone: "muted" };
	if (t.state === "running") return { type: "progress", label: "Starting the agent…" };
	const when = !s.tests[id] && at ? ` (${relative(at, s.now)})` : "";
	if (t.state === "ok") return { type: "text", text: t.text + when, tone: "success" };
	if (t.state === "failed" && t.guide) return { type: "text", text: `${t.text}${when} See “Before you start”.`, tone: "danger" };
	return { type: "text", text: t.text + when, tone: "danger" };
}

const FORGET_WAKE: Action = { id: "voice-wake-forget", label: "Forget", icon: "trash", tone: "destructive", confirm: "Delete your call word?" };

/** Voice settings: on or off, the speech models and voice, pauses, the quiet spell, and only answering you. */
function voiceView(s: ViewState, v: VoiceView): Node {
	const vs = s.settings.voice;
	const m = v.models;
	const choices = (list: string[], value: string, best: string) => [{ value: "", label: best }, ...[...new Set([...(value ? [value] : []), ...list])].map((id) => ({ value: id, label: id }))];
	const list = m?.state === "ok" ? m : { stt: [], tts: [], voices: [] };
	const voices: string[] = list.voices;
	const children: Node[] = [
		{
			type: "form",
			id: "voice",
			fields: [
				{ type: "switch", id: "on", label: "Talk to the assistant", value: vs.on, description: "Adds a microphone beside the box; ⌘⇧K starts talking. Speech runs on the model server Direct uses, like the model." },
				{ type: "select", id: "stt", label: "Speech-to-text", value: vs.stt, options: choices(list.stt, vs.stt, "Best available (Parakeet)") },
				{ type: "select", id: "tts", label: "Voice model", value: vs.tts, options: choices(list.tts, vs.tts, "Best available (Kokoro)") },
				{
					type: "combobox",
					id: "voice",
					label: "Voice",
					value: vs.voice,
					options: [{ value: "", label: voices.length ? `Best available (${voiceName(pickVoice(voices))})` : "The model's usual voice" }, ...voiceChoices(voices, vs.voice)],
					...(voices.some((id) => id in GOOD_VOICES) ? { description: "Kokoro's voices graded C+ or better (A is best), best first." } : {}),
				},
				{
					type: "select",
					id: "speed",
					label: "Speech speed",
					value: String(vs.speed),
					options: SPEEDS.map((n) => ({ value: String(n), label: n === 1 ? "1.0× (normal)" : `${n.toFixed(1)}×` })),
					description: "For any voice model. Kokoro speaks faster or slower itself; with others the assistant speeds up or slows down the audio, keeping its pitch.",
				},
				{ type: "select", id: "longWait", label: "Wait through pauses up to", value: String(vs.longWait), options: LONG_WAITS.map((ms) => ({ value: String(ms), label: `${ms / 1000} s` })), description: "When you stop mid-sentence (“…due in the…”). Finished sentences are answered at once." },
				{ type: "select", id: "idle", label: "End after quiet", value: String(vs.idle), options: IDLE_CLOSE.map((sec) => ({ value: String(sec), label: sec ? `${sec} seconds` : "Never" })) },
				{
					type: "select",
					id: "show",
					label: "While talking",
					value: vs.show,
					options: [
						{ value: "chat", label: "Show the chat" },
						{ value: "voice", label: "Voice only" },
					],
					description: "Voice only keeps the window small: what it heard and what it's doing, while you watch your screens change. The chat is still saved; Show the chat opens it.",
				},
			],
		},
	];
	if (m?.state === "failed") children.push({ type: "text", tone: "danger", text: `Couldn't list the server's speech models: ${m.text}` });
	else if (m?.state === "ok" && (!m.stt.length || !m.tts.length)) children.push({ type: "text", tone: "warning", text: "Your model server has no speech models yet. In oMLX, add Parakeet (speech-to-text) and Kokoro (text-to-speech)." });
	children.push({
		type: "card",
		id: "only-me",
		title: "Only answer me",
		description: v.hasVoiceprint ? "A voiceprint of your voice (512 numbers, no audio) is on this Mac. Other voices, and its own echo, get no answer; anyone can still say “stop”." : "Record three sentences so the assistant answers only your voice, not other people or the TV.",
		actions: [{ id: "voice-enroll", label: v.hasVoiceprint ? "Record again" : "Record my voice", icon: "mic" }, ...(v.hasVoiceprint ? [{ id: "voice-forget", label: "Forget", icon: "trash", tone: "destructive" as const, confirm: "Delete your voiceprint? The assistant answers any voice again. Your call word stays, but not whose voice it is." }] : [])],
		children: v.hasVoiceprint ? [{ type: "form", id: "voice-only", fields: [{ type: "switch", id: "onlyMe", label: "Only answer my voice", value: vs.onlyMe }] }] : [],
	});
	children.push({
		type: "card",
		id: "call-word",
		title: "Call word (experimental)",
		description: v.wake.saved
			? "Say it to start talking without touching the Mac. It's kept on this Mac as numbers, not audio."
			: "Record a name to call the assistant by, in any language: it goes by the sound, not the spelling. Then you can start talking without touching the Mac.",
		actions: [{ id: "voice-wake", label: v.wake.saved ? "Try it" : "Record a call word", icon: "mic" }, ...(v.wake.saved ? [FORGET_WAKE] : [])],
		children: v.wake.saved ? standbyRows(vs, v) : [],
	});
	children.push(advancedCard(vs));
	return { type: "floating", mode: "panel", subtitle: "Voice settings", actions: [ACTIONS.back, { id: "voice-models", label: "List the server's models again", icon: "refresh-cw" }], children };
}

/**
 * Advanced: every timing and spoken extra of the voice, one card for what the person would want
 * to try ("While it works", "Taking turns", …), each field saying what it does and its default.
 * A time is a combobox: pick a usual value or type one (“0.7 s”, “700 ms”).
 */
function advancedCard(vs: VoiceSettings): Node {
	const changed = Object.keys(vs.tuned).length + Object.keys(vs.phrases).length;
	const field = (t: Tuning): Field => {
		const base = defaultOf(t);
		const was = t.key in vs.tuned;
		if (t.kind === "switch") {
			const on = (vs.tuned[t.key] as boolean | undefined) ?? (base as boolean);
			return { type: "switch", id: t.key, label: t.label, value: on, description: `${t.description}${was ? ` Changed; the default is ${base ? "on" : "off"}.` : ""}` };
		}
		const value = format(t, (vs.tuned[t.key] as number | undefined) ?? (base as number));
		const options = [...new Set([...t.presets, base as number])].sort((a, b) => a - b).map((v) => ({ value: format(t, v), label: v === base ? `${format(t, v)} (default)` : format(t, v) }));
		const custom = vs.tuned[t.key] as number | undefined;
		if (custom !== undefined && !options.some((o) => o.value === value)) options.push({ value, label: value });
		return { type: "combobox", id: t.key, label: t.label, value, options, freeform: true, description: `${t.description}${was ? ` Changed; the default is ${format(t, base as number)}.` : ""}` };
	};
	const groups: Node[] = GROUPS.map((g) => ({
		type: "card",
		id: `voice-adv-${g.id}`,
		title: g.title,
		description: g.description,
		collapsible: true,
		children: [{ type: "form", id: `voice-tuning-${g.id}`, fields: TUNING.filter((t) => t.group === g.id).map(field) }],
	}));
	const wording: Node = {
		type: "card",
		id: "voice-adv-wording",
		title: "What it says",
		description: "Your own wording for what it says by itself. One phrase per line, picked at random; empty keeps the built-in ones.",
		collapsible: true,
		children: [
			{
				type: "form",
				id: "voice-phrases",
				fields: PHRASE_KINDS.map((k) => ({ type: "textarea", id: k.kind, label: k.label, value: (vs.phrases[k.kind] ?? []).join("\n"), placeholder: phraseDefaults(k.kind).join("\n"), rows: 3, description: k.description })),
			},
		],
	};
	return {
		type: "card",
		id: "voice-advanced",
		title: "Advanced",
		description: changed ? `${changed} changed from the defaults. Takes effect at once, even in a conversation.` : "Timings and what it says by itself, to try. Takes effect at once, even in a conversation.",
		collapsible: true,
		actions: changed ? [{ id: "voice-tuning-reset", label: "Reset to defaults", icon: "rotate-ccw", confirm: "Put every advanced voice setting and phrase back to its default?" }] : [],
		children: [...groups, wording],
	};
}

/** Recording a voiceprint: read three sentences, one at a time. */
function enrollView(v: VoiceView): Node {
	const step = v.enroll.step;
	const n = Math.min(step ?? 0, ENROLL_SENTENCES.length - 1);
	return {
		type: "floating",
		mode: "panel",
		subtitle: "Only answer me",
		actions: [{ id: "voice-settings", label: "Back to voice settings", icon: "arrow-left" }],
		children: [
			{ type: "text", tone: "muted", text: step === null ? "Tap the microphone, then read each sentence as you'd normally talk, at your usual distance: about 20 seconds in all." : `Sentence ${n + 1} of ${ENROLL_SENTENCES.length}: read it as you'd normally talk.` },
			{ type: "markdown", text: `> ${ENROLL_SENTENCES[n]}` },
			{ type: "composer", id: ENROLL_COMPOSER, single: true, placeholder: "Tap the microphone to start", action: { id: "voice-record", label: "Record" }, voice: v.enroll.composer },
		],
	};
}

/** Listening for the call word: the switch, and whether ToolBelt listens now or why not. */
function standbyRows(vs: VoiceSettings, v: VoiceView): Node[] {
	const s = v.wake.standby;
	if (!s) return [{ type: "text", tone: "muted", text: "Update ToolBelt to call the assistant with it. Until then you can try how well it's recognized." }];
	if (!vs.on) return [{ type: "text", tone: "muted", text: "Turn on “Talk to the assistant” to use it." }];
	const rows: Node[] = [{ type: "form", id: "voice-wake", fields: [{ type: "switch", id: "standby", label: "Listen for it", value: vs.standby, description: "The Mac's microphone stays on while nothing else uses it, and only listens for your call word. After a minute in which you say nothing to it, the assistant goes back to sleep." }] }];
	if (!vs.standby) return rows;
	const [text, tone] = standbyWords(s);
	rows.push({ type: "text", text, tone });
	if (!(vs.onlyMe && v.hasVoiceprint)) rows.push({ type: "text", tone: "muted", text: "Anyone who says it is answered. With “Only answer me” on, it must be your voice." });
	return rows;
}

/** Whether ToolBelt listens, in the person's words. ToolBelt's menu bar window says the same, and has Pause. */
export function standbyWords(s: StandbyView): [text: string, tone: "success" | "warning" | "muted"] {
	if (s.problem) return [`Not listening: ${s.problem}`, "warning"];
	switch (s.state) {
		case "listening": return ["Listening for your call word.", "success"];
		case "asking": return ["ToolBelt asks you first: allow it there.", "warning"];
		case "off": return ["ToolBelt doesn't let the assistant listen. Allow it in ToolBelt's Settings → Listening.", "warning"];
		case "not-allowed": return ["macOS doesn't let ToolBelt use the microphone. Allow it in System Settings → Privacy & Security → Microphone.", "warning"];
		case "no-microphone": return ["Not listening: there's no microphone to listen with. A Bluetooth headset doesn't count.", "warning"];
		case "no-sound": return ["Not listening: no sound comes from the microphone.", "warning"];
		case "lid-closed": return ["Not listening while the lid is closed: that turns the Mac's microphone off. A wired microphone works.", "muted"];
		case "battery": return ["Not listening on battery. ToolBelt's Settings → Listening can change that.", "muted"];
		case "locked": return ["Not listening while the Mac is locked.", "muted"];
		case "in-use": return ["Not listening while another app uses a microphone.", "muted"];
		case "paused": return ["Paused in ToolBelt's menu bar window.", "muted"];
		case "talking": return ["Listens again after this conversation.", "muted"];
		default: return ["Starting…", "muted"];
	}
}

/** One thing heard while trying the call word, with the scores that decided it. */
function heardItem(h: Heard, i: number): Extract<Node, { type: "list" }>["items"][number] {
	const close = h.kind === "other" && h.score <= h.cutoff * 1.15;
	const scores = [`distance ${h.score.toFixed(2)} of ${h.cutoff.toFixed(2)}`, ...(h.voice ? [`voice ${h.voice.score.toFixed(2)}, needs ${h.voice.needs.toFixed(2)}`] : [])].join(" · ");
	const [title, icon, color, label] =
		h.kind === "call" ? (["Your call word", "check", "success", "Would wake"] as const) : h.kind === "not-me" ? (["Your call word, but not your voice", "user-x", "warning", "Ignored"] as const) : close ? (["Close, but not your call word", "circle-minus", "warning", "Ignored"] as const) : (["Something else", "circle-minus", "muted", "Ignored"] as const);
	return { id: `${h.at}-${i}`, title, icon, subtitle: scores, dot: { color, label }, metaAt: h.at };
}

/** The call word's page: say it four times, then try it on the same open microphone. */
function wakeView(vs: VoiceSettings, v: VoiceView): Node {
	const w = v.wake;
	const recording = w.doing === "recording" || (!w.doing && (!w.saved || w.again));
	const children: Node[] = [];
	if (recording) {
		children.push({ type: "text", tone: "muted", text: `Say what you want to call the assistant, ${WAKE_TIMES} times, with a short pause after each. Say it as you would across the room. “Hey” and an unusual name works best: names that sound alike, such as “buddy” and “bunny”, are hard to tell apart.${w.standby ? " Record it at the Mac if you can: that's the microphone that will listen for it." : ""}` });
		if (w.doing) children.push({ type: "progress", label: `${w.count} of ${WAKE_TIMES} recorded`, value: w.count / WAKE_TIMES });
		if (w.again) children.push({ type: "text", tone: "muted", text: "Your saved call word stays until the new one is complete." });
	} else {
		children.push({ type: "text", tone: "muted", text: w.doing ? "Say it alone, mid-sentence and from across the room. Say names like it too, and let the TV talk." : "Tap the microphone to try it. Nothing you say is written down or sent anywhere." });
		if (vs.onlyMe && v.hasVoiceprint) children.push({ type: "text", tone: "muted", text: "“Only answer me” is on, so it must be your voice too." });
	}
	if (w.note) children.push({ type: "text", tone: w.note.tone, text: w.note.text });
	if (!recording) {
		if (w.heard.length) children.push({ type: "text", text: w.calls === 1 ? "Heard your call word once" : `Heard your call word ${w.calls} times`, tone: w.calls ? "success" : "muted" }, { type: "list", id: "wake-heard", items: w.heard.map(heardItem) });
		children.push({
			type: "form",
			id: "voice-wake",
			fields: [
				{
					type: "select",
					id: "wake",
					label: "Sensitivity",
					value: vs.wake,
					options: [
						{ value: "strict", label: "Strict" },
						{ value: "normal", label: "Normal" },
						{ value: "relaxed", label: "Relaxed" },
					],
					description: `Strict wakes less on names that sound alike; Relaxed misses fewer calls. It takes effect at once, so change it while you try. Distance is how far what you said was from your recordings, and the most that wakes it. Voice is how much it sounded like you, and what “Only answer me” needs: less if your recordings sounded less alike.`,
				},
			],
		});
	}
	// Last, so ToolBelt keeps it at the bottom of the window while the list grows.
	children.push({ type: "composer", id: WAKE_COMPOSER, single: true, placeholder: recording ? "Tap the microphone to start" : "Tap the microphone to try it", action: { id: "voice-record", label: recording ? "Record" : "Try it" }, voice: w.composer });
	return {
		type: "floating",
		mode: "panel",
		subtitle: "Call word",
		actions: [{ id: "voice-settings", label: "Back to voice settings", icon: "arrow-left" }, ...(w.saved && !recording ? [{ id: "voice-wake-again", label: "Record again", icon: "rotate-ccw" }, FORGET_WAKE] : [])],
		children,
	};
}
