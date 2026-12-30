// ToolBelt Assistant (this repo: toolbelt-agent): a floating plugin that talks to an ACP agent (Claude Code, Codex, Gemini CLI or
// another) about the person's tools, through ToolBelt's own MCP server.
import { rmSync } from "node:fs";
import { join } from "node:path";
import { existsSync } from "node:fs";
import { agentCommand, dataDir, definePlugin, payload, PERSON, type Context, type Message, type PluginDefinition } from "@toolbelt/sdk";
import { AGENTS, modelApiCommand, searchPath, which } from "./agents";
import { connection, resolveConnection, type Draft } from "./connections";
import { VoiceAudio, VoiceLog } from "./voicelog";
import { ModelKeeper, NOTIFY_AFTER, type KeepState } from "./keeper";
import { isLocal, listModels, pingModel, preset, readConfig, type Api, type Config } from "./model-api/config";
import { AgentSession, PREPARED_AGENT, sweepUnusedSessions, type SessionOptions } from "./session";
import { customId, exists, findCustom, isCustom, loadSettings, MODEL_API_DEFAULTS, MODEL_API_KEY, SECRET_KEY, saveSettings, secretPrefix, type BuiltInId, type ConnectionId, type ModelApiSettings, type Settings, type Var } from "./settings";
import { VISIBLE_TURNS, visibleOf } from "./chat";
import { HEARD, NOT_CALLED, Talk } from "./talk";
import { Standby } from "./standby";
import { newId, Threads, titleOf, type Keep } from "./threads";
import { carryOver, keepSince, Ongoing, ONGOING_TITLE, splitOff, trimConversation, turnsIn, type Retired } from "./ongoing";
import { actions, dirty, EARLIER_STEP, floating, FORMS, SUGGESTIONS, type ModelList, type Page, type SpeechModels, type TestResult } from "./ui";
import { IDLE_CLOSE, LONG_WAITS, SENSITIVITIES, SPEEDS, type VoiceSettings } from "./settings";
import { cleanPhrasing, defaultOf, parse as parseTuning, PHRASE_KINDS, tuningFor } from "./voice/tuning";
import type { Sensitivity } from "./voice/wake";

/** A call by the call word goes on with the chat on screen when it was used within this long, else in a new one. */
const CALL_CONTINUES_MS = 2 * 3_600_000;

const data = dataDir();
let settings: Settings = loadSettings(data);
let page: Page = { view: settings.active ? "chat" : "agents" };
let collapsed = false;
/** The person's messages and the agent's answers the chat shows; Show earlier adds more. */
let turns = VISIBLE_TURNS;
/**
 * The ongoing conversation's older parts brought back from its archive by "Load previous parts…"
 * (oldest first), and how many of the archive's parts they are, counted from its newest.
 */
let older: Message[] = [];
let loadedParts = 0;
/** The chat's messages to render: earlier ones on request where ToolBelt offers it, else a note. */
const shown = (c: Context) => {
	const { messages, hidden } = visibleOf(older.length ? [...older, ...session.chat.messages] : session.chat.messages, turns);
	const archive = archiveOf();
	if (c.capabilities.has("ui.conversation-more")) return { messages, earlier: hidden, previous: !!archive && archive.count > loadedParts };
	return { messages: hidden ? [{ role: "system" as const, text: `${hidden} earlier message${hidden === 1 ? "" : "s"} not shown` }, ...messages] : messages };
};
/** The archive of the conversation on screen, when it's the ongoing one and saved. */
const archiveOf = () => (thread && threads.get(thread)?.ongoing ? threads.archive(thread) : null);
/** A conversation comes on screen: from its last messages. */
function fromTheEnd() {
	turns = VISIBLE_TURNS;
	older = [];
	loadedParts = 0;
}

/**
 * "Show earlier" or, in the ongoing conversation, "Load previous parts…": the next earlier messages,
 * read from its archive (whole parts, newest first) once those on hand are all shown.
 */
function loadPrevious() {
	const archive = archiveOf();
	const { hidden } = visibleOf(older.length ? [...older, ...session.chat.messages] : session.chat.messages, turns);
	if (archive && hidden < EARLIER_STEP && archive.count > loadedParts) {
		const batch = archive.read(loadedParts, 20);
		const take: Message[][] = [];
		for (let i = batch.length - 1; i >= 0 && turnsIn(take.flat()) + hidden < EARLIER_STEP; i--) take.unshift(batch[i]!);
		older = [...take.flat(), ...older];
		loadedParts += take.length;
	}
	turns += EARLIER_STEP;
}
let found: Partial<Record<string, string | null>> = {};
/** Agents being edited: a custom agent's setup, a built-in agent's `vars`, or the Model API's settings. */
const drafts = new Map<ConnectionId, Draft>();
/** The Model API server's models, and for which server and key they were listed. */
let models: { for: string; list: ModelList } | null = null;
const tests: Partial<Record<ConnectionId, TestResult>> = {};
let ctx: Context | undefined;
const threads = new Threads(data);
threads.prune(settings.keep);
/** The saved chat on screen (null until a new chat's first question, or when chats aren't saved). */
let thread: string | null = null;
let search = "";
/** Checks the ongoing conversation once a minute: notes after a quiet spell, a new session after a longer one. */
let ticker: ReturnType<typeof setInterval> | null = null;

// While an answer streams, render about ten times a second at most.
let pending: ReturnType<typeof setTimeout> | null = null;
const changed = () => {
	if (pending) return;
	pending = setTimeout(() => {
		pending = null;
		ctx?.invalidate("floating");
	}, 100);
};

/** Secrets ToolBelt keeps in the Keychain for the plugin. */
const secret = async (name: string) => (ctx ? ctx.secrets.get(name) : null);

const options: Omit<SessionOptions, "resolve"> = {
	workdir: join(data, "workspace"),
	agentCommand: agentCommand(),
	path: () => searchPath(),
	changed,
	log: (line) => console.error(`[agent] ${line}`),
	// The plugin whose screen is under the window (capability `in-view`): null on Settings, History or an older ToolBelt.
	inView: () => ctx?.inView?.plugin ?? null,
	// A Model API session opened ahead of a question (or by Test) that was never asked anything.
	discarded: (agentId, sessionId) => {
		if (agentId === PREPARED_AGENT && /^[0-9a-f-]{36}$/.test(sessionId)) rmSync(join(data, "model-api", sessionId), { recursive: true, force: true });
	},
	// A new session in a conversation: the ongoing one carries over the agent's notes and the last
	// messages; a chat continued in a new session, its messages.
	recap: (earlier) => (settings.ongoing ? ongoing.recap(earlier) : carryOver(null, earlier)),
};

/** The conversation, always with the agent in use (its saved setup, never a draft). */
const session = new AgentSession({
	...options,
	resolve: async () => resolveConnection(connection(settings, settings.active ?? "claude")!, await searchPath(), secret, data),
	agentKey: () => settings.active,
});

/** The one ongoing conversation (experimental `Settings.ongoing`, see ongoing.ts): its notes and breaks. */
const ongoing = new Ongoing({
	session,
	saved: () => {
		persist();
		changed();
	},
	retire: (old) => retire(old),
	quiet: () => !talk.speaking && !talk.hearing,
});

/** The Direct agent's records of a session the ongoing conversation moved on from: nothing reopens it. */
function retire(old: Retired | null) {
	if (old?.agent === PREPARED_AGENT && /^[0-9a-f-]{36}$/.test(old.id)) rmSync(join(data, "model-api", old.id), { recursive: true, force: true });
}

/** The local model to keep loaded: the Model API agent's, when it's in use, on this Mac, and asked for. */
function keepTarget(): Config | null {
	return settings.modelApi.keepLoaded === "on" ? localModel() : null;
}

/** The Model API agent's model, when it's in use and on this Mac. */
function localModel(): Config | null {
	const m = settings.modelApi;
	if (ctx?.mode !== "active" || settings.active !== "model-api") return null;
	try {
		const c = readConfig({ TOOLBELT_MODEL_API_PRESET: m.preset, TOOLBELT_MODEL_API_URL: m.url, TOOLBELT_MODEL_API_API: m.api, TOOLBELT_MODEL_API_MODEL: m.model });
		return isLocal(c.url) ? c : null;
	} catch {
		return null;
	}
}

const keeper = new ModelKeeper({
	ping: async () => {
		const c = keepTarget();
		if (!c) throw new Error("The Direct settings changed.");
		return pingModel({ ...c, key: (await secret(MODEL_API_KEY).catch(() => null)) ?? "" });
	},
	busy: () => session.busy,
	changed: (next, previous) => keepChanged(next, previous),
});

/**
 * Says when keeping the model loaded fails for a while (not a single missed check: a server
 * restarting for an upgrade misses one) and when it works again; the badge stays meanwhile. Says
 * once when something keeps unloading the model.
 */
function keepChanged(next: KeepState, previous: KeepState) {
	const model = settings.modelApi.model;
	const told = (k: KeepState): k is Extract<KeepState, { state: "failed" }> => k.state === "failed" && k.attempts >= NOTIFY_AFTER;
	if (next.state === "failed") console.error(`[agent] couldn't keep ${model} loaded (try ${next.attempts}): ${next.text}`);
	if (told(next) && !told(previous)) {
		ctx?.toast(`Couldn't keep ${model} loaded: ${next.text} Trying again less and less often.`, "error");
		ctx?.badge("!");
	} else if (next.state === "ready" && told(previous)) {
		console.error(`[agent] ${model} is loaded again`);
		ctx?.toast(`${model} is loaded again.`, "success");
	}
	if (next.state === "ready" && next.loaded) console.error(`[agent] the server loaded ${model} for a keep-alive check, or was busy (${Math.round(next.ms / 1000)} s)`);
	if (next.state === "ready" && next.reloads === 1 && !(previous.state === "ready" && previous.reloads > 0))
		ctx?.toast(`Something keeps unloading ${model} (another model, or low memory). ToolBelt will check less often instead of loading it again every minute.`, "default");
	// ToolBelt keeps a badge across plugin restarts: clear it whenever nothing has been said.
	if (!told(next) && told(previous)) ctx?.badge(null);
	ctx?.invalidate("floating");
}

/** Starts, moves or stops keeping the model loaded after the settings changed. */
function syncKeeper() {
	const c = keepTarget();
	if (c) keeper.start(`${c.preset.id}|${c.url}|${c.api}|${c.model}`);
	else keeper.stop();
}

/** Opens the agent's next session ahead of the question (after the setup changed, it's opened afresh). */
async function prepare(fresh = false) {
	if (ctx?.mode !== "active" || !settings.active) return;
	if (fresh) await session.unprepare();
	void session.prepare();
}

/** Saves the chat on screen (creating it on its first question), unless chats aren't kept. */
function persist() {
	const messages = session.chat.messages;
	const first = messages.find((m) => m.role === "user");
	if (!first || (settings.keep === "off" && !thread)) return;
	const now = Date.now();
	const meta = thread ? threads.get(thread) : undefined;
	if (thread && !meta) return; // deleted while on screen
	// A new chat becomes the ongoing conversation while that's on and there isn't one yet.
	const isOngoing = meta ? meta.ongoing === true : settings.ongoing && !threads.ongoing();
	const id = thread ?? newId();
	if (isOngoing) {
		trimConversation(messages, settings.keep, now);
		// Its older parts go to the archive; on screen they stay, when earlier messages were asked for.
		const moved = splitOff(messages);
		if (moved.length) {
			threads.archive(id).append(moved);
			if (loadedParts || turns > VISIBLE_TURNS) {
				older = [...older, ...moved.flat()];
				loadedParts += moved.length;
			}
		}
		pruneArchive(id, now);
	}
	threads.save({
		id,
		title: meta?.title ?? (isOngoing ? ONGOING_TITLE : titleOf(first.text)),
		created: meta?.created ?? now,
		updated: now,
		pinned: meta?.pinned ?? false,
		agent: session.session?.agent ?? settings.active,
		agentName: settings.active ? (connection(settings, settings.active)?.name ?? "") : "",
		count: messages.filter((m) => m.role === "user" || m.role === "assistant").length,
		messages,
		sessionId: session.session?.id ?? null,
		...(isOngoing ? { ongoing: true, notes: ongoing.notes } : {}),
	});
	if (!thread) threads.prune(settings.keep, now);
	thread = id;
}

/** Deletes the ongoing conversation's archived parts older than the Keep chats period. */
function pruneArchive(id: string, now = Date.now()) {
	const since = keepSince(settings.keep, now);
	if (since === null) return;
	const archive = threads.archive(id);
	if (!archive.prune(since) || id !== thread || loadedParts <= archive.count) return;
	// Parts on screen were deleted: from the last messages again.
	older = [];
	loadedParts = 0;
}

/**
 * Tells the agent nobody is waiting, a moment after an answer (and, when talking, once the voice has
 * finished speaking): the Model API agent summarizes a long chat then, not while a question waits.
 */
let idleTimer: ReturnType<typeof setTimeout> | null = null;
/**
 * Tells the agent it's idle (it may summarize a long chat now) after `ms` without a question, the
 * voice speaking or the person talking. An answer that asks something usually gets a reply, so
 * after one the summary waits longer instead of slowing that reply down.
 */
function scheduleIdle(ms = 1500) {
	if (idleTimer) clearTimeout(idleTimer);
	const last = [...session.chat.messages].reverse().find((m) => m.role === "assistant");
	if (last && /\?[\s*_)"”’…]*$/.test(last.text.replace(/(\*\(interrupted[^)]*\)\*|⏸)$/, "").trim())) ms = Math.max(ms, 8000);
	idleTimer = setTimeout(() => {
		idleTimer = null;
		if (!session.busy && !talk.speaking && !talk.hearing) void session.idle();
	}, ms);
}

async function ask(text: string, spoken = false) {
	const before = settings.ongoing ? ongoing.before() : undefined;
	const answered = session.ask(text, { spoken, ...(before ? { before } : {}) });
	persist();
	await answered;
	persist();
	// Turned on while an answer was being written: the ongoing conversation comes on screen now.
	if (settings.ongoing) enterOngoing();
	scheduleIdle();
	// The model just answered: it's loaded, so a keeper backing off can check again now.
	if (!session.problem && keeper.state.state === "failed") keeper.retry();
	ctx?.invalidate("floating");
}

/** The Model API server's address and key: voice speaks through it too. */
async function speechServer() {
	const m = settings.modelApi;
	const url = (m.url.trim() || preset(m.preset).url).replace(/\/+$/, "");
	return { url, key: (await secret(MODEL_API_KEY).catch(() => null)) ?? "" };
}

/** Where the voice models and onnxruntime are: the package's payload, or the checkout's when developing. */
function voicePayload() {
	try {
		const p = payload("voice");
		if (existsSync(p)) return p;
	} catch {}
	return join(import.meta.dir, "..", "payload", "voice");
}

/** What happened in spoken conversations, for looking into them afterwards: words, decisions and timings, kept on this computer. */
const voiceLog = new VoiceLog(join(data, "voice", "log.jsonl"));
/** The microphone's audio of those conversations, when the person switched that on. Each log line says how much had arrived (`audioMs`). */
const voiceAudio = new VoiceAudio(join(data, "voice", "audio"));

/** Talking to the agent (capability `ui.voice`). */
const talk = new Talk({
	dir: join(data, "voice"),
	payload: voicePayload(),
	settings: () => settings.voice,
	server: speechServer,
	session,
	ask: (text) => {
		// Voice only keeps the window a bar while talking.
		if (settings.voice.show !== "voice") collapsed = false;
		page = { view: "chat" };
		return ask(text, true);
	},
	called: () => {
		// A call picks up the chat on screen while it's recent; the ongoing conversation always.
		const last = session.chat.messages.at(-1)?.at ?? (thread ? threads.get(thread)?.updated : undefined);
		if (!settings.ongoing && !session.busy && last && Date.now() - last > CALL_CONTINUES_MS) newChat();
		if (settings.voice.show !== "voice") collapsed = false;
		page = { view: "chat" };
		ctx?.invalidate("floating");
	},
	takeBack: async (asked) => {
		if (session.busy) session.stop();
		for (let i = 0; i < 60 && session.busy; i++) await Bun.sleep(50);
		if (session.busy) return;
		for (let i = 0; i < asked; i++) session.chat.retract();
		// The agent has heard it too: the next question goes to a new session, told only what's left.
		const old = session.session;
		session.renew();
		if (settings.ongoing) retire(old);
		const saved = thread ? threads.load(thread) : null;
		if (session.chat.messages.some((m) => m.role === "user")) persist();
		else if (saved?.ongoing) threads.save({ ...saved, count: 0, messages: session.chat.messages, sessionId: null });
		else if (thread) deleteThread(thread); // it was all there was
		void prepare();
		changed();
	},
	started: () => {
		if (settings.voice.show === "voice") collapsed = true;
	},
	changed,
	idle: () => scheduleIdle(2000),
	saveVoice: (voice) => save({ ...settings, voice }),
	log: (line) => console.error(`[agent] ${line}`),
	record: (event) => voiceLog.write(voiceAudio.ms === null ? event : { ...event, audioMs: voiceAudio.ms }),
	audio: voiceAudio,
	// Direct's model on this Mac loads on its first request: ask as the conversation starts.
	warm: async () => {
		const c = localModel();
		if (!c || session.busy) return null;
		return pingModel({ ...c, key: (await secret(MODEL_API_KEY).catch(() => null)) ?? "" });
	},
});

/** The server's speech models, for the voice settings. */
let speechModels: SpeechModels | null = null;
async function refreshSpeechModels() {
	speechModels = { state: "loading" };
	ctx?.invalidate("floating");
	try {
		const server = await speechServer();
		const { speechModels: list, voices, pickTts } = await import("./voice/speech");
		const models = await list(server);
		const tts = settings.voice.tts || pickTts(models.tts);
		speechModels = { state: "ok", ...models, voices: tts ? await voices(server, tts) : [] };
	} catch (e) {
		speechModels = { state: "failed", text: (e as Error).message };
	}
	ctx?.invalidate("floating");
}

/**
 * Puts the ongoing conversation on screen: the saved one, else the chat on screen becomes it (or the
 * next new one, when it isn't saved yet).
 */
function enterOngoing() {
	const saved = threads.ongoing();
	if (saved) {
		if (saved.id !== thread) openThread(saved.id);
	} else if (thread) threads.update(thread, { ongoing: true, title: ONGOING_TITLE });
}

function newChat() {
	persist();
	session.reset();
	ongoing.reset();
	thread = null;
	collapsed = false;
	fromTheEnd();
	void prepare();
}

/** Continues a saved chat; false when it's gone or an answer is still streaming. */
function openThread(id: string): boolean {
	if (session.busy) return false;
	const saved = threads.load(id);
	if (!saved) return false;
	persist();
	session.restore(saved.messages, { sessionId: saved.sessionId, agent: saved.agent });
	ongoing.reset(saved.notes ?? null);
	thread = id;
	collapsed = false;
	fromTheEnd();
	page = { view: "chat" };
	return true;
}

function deleteThread(id: string) {
	threads.remove(id);
	if (thread === id) {
		if (session.busy) session.stop();
		session.reset();
		ongoing.reset();
		thread = null;
		fromTheEnd();
		void prepare();
	}
}

const rowId = (payload: unknown) => String((payload as { rowId?: string; item?: string } | undefined)?.rowId ?? (payload as { item?: string } | undefined)?.item ?? "");

/** Where each built-in agent's command is, for the settings. */
async function detect() {
	const path = await searchPath();
	found = Object.fromEntries(AGENTS.map((a) => [a.id, a.bundled ? modelApiCommand()[1]! : which(a.command, path)]));
	ctx?.invalidate("floating");
}

function save(next: Settings) {
	const before = settings;
	settings = next;
	saveSettings(data, settings);
	syncKeeper();
	// The agent in use, or its setup, changed: a session opened ahead of time has the old one.
	const setup = (s: Settings) => (s.active ? JSON.stringify(connection(s, s.active)) : "");
	if (before.active !== next.active || setup(before) !== setup(next)) void prepare(true);
}

/**
 * Starts an agent as it's set up (its draft, for a custom one being edited) without asking it
 * anything, in its own process: the conversation in progress isn't touched. Remembers how it went.
 */
async function start(id: ConnectionId, use: boolean): Promise<boolean> {
	const c = connection(settings, id, drafts);
	if (!c || tests[id]?.state === "running") return false;
	tests[id] = { state: "running", use };
	ctx?.invalidate("floating");
	const probe = new AgentSession({ ...options, changed: () => {}, resolve: async () => resolveConnection(c, await searchPath(), secret, data) });
	let ok = false;
	try {
		tests[id] = { state: "ok", text: await probe.check() };
		ok = true;
	} catch (e) {
		const guide = (e as { guide?: string }).guide;
		tests[id] = { state: "failed", text: probe.problem?.text ?? (e as Error).message, ...(guide ? { guide } : {}) };
	}
	// What's remembered is about the saved setup, so a failed draft doesn't mark the saved one.
	if (!dirty({ settings, drafts }, id) || ok) save({ ...settings, tested: { ...settings.tested, [id]: { ok, at: Date.now(), text: (tests[id] as { text: string }).text } } });
	return ok;
}

/** Saves an agent's draft. */
function commit(id: ConnectionId) {
	const d = drafts.get(id);
	if (!d) return;
	drafts.delete(id);
	if (d.modelApi) return save({ ...settings, modelApi: d.modelApi });
	if (!isCustom(id)) return save({ ...settings, vars: { ...settings.vars, [id]: d.vars } });
	const agent = { id: d.id, name: d.name, command: d.command, vars: d.vars };
	const custom = findCustom(settings, id) ? settings.custom.map((c) => (customId(c.id) === id ? agent : c)) : [...settings.custom, agent];
	save({ ...settings, custom });
}

/**
 * Switches to an agent (saving its draft) once it started. If it doesn't start, the agent in use
 * stays, and so does its saved setup.
 */
async function use(id: ConnectionId) {
	const first = !settings.active;
	if (!(await start(id, true))) {
		if (page.view === "agents") page = { view: "agent", id };
		return;
	}
	const edited = drafts.has(id);
	commit(id);
	if (settings.active !== id || isCustom(id) || edited) {
		// The ongoing conversation goes on with the new agent, told it so far.
		if (settings.ongoing) {
			const old = session.session;
			session.renew();
			retire(old);
		} else session.close();
	}
	save({ ...settings, active: id });
	ctx?.toast(`Now using ${connection(settings, id)?.name}`, "success");
	if (first) page = { view: "chat" };
}

function newCustom(): ConnectionId {
	let n = 1;
	while (findCustom(settings, customId(String(n))) || drafts.has(customId(String(n)))) n++;
	const id = customId(String(n));
	drafts.set(id, { id: String(n), name: "", command: "", vars: [] });
	return id;
}

/** The connection a settings event is about: the agent page's, or a list row's. */
const target = (payload: unknown): ConnectionId | null => {
	const row = (payload as { rowId?: string } | undefined)?.rowId;
	if (row && row !== "connection") return exists(settings, row) || drafts.has(row as ConnectionId) ? (row as ConnectionId) : null;
	return page.view === "agent" ? page.id : null;
};

/** Variables from an `environment` field's event: ToolBelt already kept secret values in the Keychain. */
const varsFrom = (value: unknown): Var[] =>
	(Array.isArray(value) ? value : []).map((v: Partial<Var>) => ({ key: String(v.key ?? ""), value: v.secret ? "" : String(v.value ?? ""), selected: v.selected !== false, secret: v.secret === true }));

/** The Model API settings being edited (or saved). */
const modelApiDraft = (): ModelApiSettings => drafts.get("model-api")?.modelApi ?? settings.modelApi;

/** Lists the Model API server's models for the model field (again when the server or key changed). */
async function refreshModels(force = false) {
	const m = modelApiDraft();
	const p = preset(m.preset);
	const url = (m.url.trim() || p.url).replace(/\/+$/, "");
	const key = (await secret(MODEL_API_KEY).catch(() => null)) ?? "";
	const api = (m.api === "auto" || !m.api ? undefined : m.api) as Api | undefined;
	const id = `${p.id}|${url}|${api ?? "auto"}|${key.length}`;
	if (!url || (!force && models?.for === id && models.list.state !== "failed")) return;
	models = { for: id, list: { state: "loading" } };
	ctx?.invalidate("floating");
	let list: ModelList;
	try {
		const config = readConfig({ TOOLBELT_MODEL_API_PRESET: p.id, TOOLBELT_MODEL_API_URL: url, TOOLBELT_MODEL_API_MODEL: "x", ...(api ? { TOOLBELT_MODEL_API_API: api } : {}) });
		list = { state: "ok", list: await listModels({ url: config.url, api: config.api, key }) };
	} catch (e) {
		list = { state: "failed", text: (e as Error).message };
	}
	if (models?.for === id) models = { for: id, list };
	ctx?.invalidate("floating");
}

/**
 * Moves secret-looking variables that still have a value here (from an older version's lines)
 * into the Keychain, once, and says so.
 */
async function toKeychain(c: Context) {
	const moved: string[] = [];
	const move = async (id: ConnectionId, vars: Var[]): Promise<Var[]> => {
		const out: Var[] = [];
		for (const v of vars) {
			if (v.value && (v.secret || SECRET_KEY.test(v.key)) && /^[A-Za-z_][A-Za-z0-9_]*$/.test(v.key)) {
				try {
					await c.secrets.set(`${secretPrefix(id)}/${v.key}`, v.value);
					out.push({ ...v, value: "", secret: true });
					moved.push(v.key);
					continue;
				} catch (e) {
					console.error(`[agent] couldn't move ${v.key} into the Keychain: ${(e as Error).message}`);
				}
			}
			out.push(v);
		}
		return out;
	};
	const vars: Settings["vars"] = {};
	for (const [id, v] of Object.entries(settings.vars)) vars[id as BuiltInId] = await move(id as ConnectionId, v ?? []);
	const custom = [];
	for (const a of settings.custom) custom.push({ ...a, vars: await move(customId(a.id), a.vars) });
	if (!moved.length) return;
	save({ ...settings, vars, custom });
	const names = [...new Set(moved)].join(", ");
	session.chat.system(`Moved ${names} into your Mac's Keychain. ToolBelt keeps ${moved.length === 1 ? "it" : "them"} there now, not in the plugin's settings.`);
	c.toast(`Moved ${names} into your Mac's Keychain`, "success");
}

/** The recent chats' ids last declared (`thread:<id>` actions), so a render can tell they changed. */
let declared = "";

/**
 * The plugin; ToolBelt runs it over stdio, tests over the SDK's fake host. The window is the
 * person's (agents can't reach this plugin), so events from any other instance aren't handled.
 */
export const definition: PluginDefinition = {
	actions: () => actions({ settings, threads: threads.list() }),
	forms: FORMS,
	async start(c) {
		ctx = c;
		if (c.mode === "active") {
			talk.begin(c);
			void detect();
			await toKeychain(c).catch((e) => console.error(`[agent] ${(e as Error).message}`));
			sweepUnusedSessions(join(data, "model-api"));
			c.badge(null); // a failure badge from before a restart; keeping the model loaded sets it again
			syncKeeper();
			if (settings.ongoing) enterOngoing();
			const saved = threads.ongoing();
			if (saved) pruneArchive(saved.id);
			// After a break, the Direct agent's next session opens ahead of the question.
			ticker = setInterval(() => {
				if (settings.ongoing) void ongoing.tick().then((did) => (did === "break" ? prepare() : undefined));
			}, 60_000);
			void prepare();
		}
	},
	stop() {
		if (ticker) clearInterval(ticker);
		keeper.stop();
		talk.close();
		session.close();
	},
	voice: talk.handlers,
	render: {
		floating: (c) => {
			// The ask bar offers the recent chats as actions of their own: declare them before they show.
			const ids = Object.keys(actions({ settings, threads: threads.list() })).join("\n");
			if (ids !== declared) {
				declared = ids;
				c.declare();
			}
			return floating({
				settings,
				page,
				collapsed,
				status: session.status,
				problem: session.problem,
				...shown(c),
				lastAnswer: session.chat.lastAnswer(),
				found,
				drafts,
				models: models?.list ?? null,
				tests,
				threads: threads.list(),
				thread,
				notes: ongoing.notes,
				search,
				now: Date.now(),
				keep: keeper.state,
				waiting: session.chat.waiting,
				compacting: session.compacting,
				usage: session.usage,
				summarizing: session.summarizing,
				meter: c.capabilities.has("ui.floating-meter"),
				steps: c.capabilities.has("ui.conversation-steps"),
				...(c.capabilities.has("ui.voice") ? { voice: { composer: talk.composer(c), models: speechModels, hasVoiceprint: talk.hasVoiceprint, enroll: { composer: talk.enrollComposer(), step: talk.enrollStep() }, wake: { composer: talk.callWord.composer(), ...talk.callWord.view(), ...(Standby.offered(c) ? { standby: talk.standby.view() } : {}) } } } : {}),
			});
		},
	},
	/** Returns false for an event the window doesn't offer or whose chat or agent has gone. */
	async onEvent(_surface, name, payload, c, { instance }) {
		if (instance !== PERSON) return false;
		const suggestion = SUGGESTIONS.find((s) => s.id === name);
		if (name === "ask" || suggestion) {
			collapsed = false;
			page = { view: "chat" };
			void ask(suggestion ? suggestion.label : String((payload as { text?: string })?.text ?? ""));
		} else if (name === "stop") session.stop();
		else if (name === HEARD) talk.overrule();
		else if (name === NOT_CALLED) await talk.notCalled();
		else if (name === "voice-settings") {
			// Leaving the call word's page closes its microphone.
			talk.callWord.close();
			page = { view: "voice" };
			if (!speechModels || speechModels.state === "failed") void refreshSpeechModels();
		} else if (name === "voice-models") void refreshSpeechModels();
		else if (name === "voice-enroll") page = { view: "voice-enroll" };
		else if (name === "voice-forget") await talk.forget();
		else if (name === "voice-wake") {
			talk.callWord.keep();
			page = { view: "voice-wake" };
		} else if (name === "voice-wake-again") await talk.callWord.replace();
		else if (name === "voice-wake-forget") {
			await talk.callWord.forget();
			talk.standby.sync();
		}
		else if (name === "field" && (payload as { form?: string })?.form === "voice-wake") {
			const { field, value } = payload as { field: string; value: unknown };
			if (field === "standby" && typeof value === "boolean") {
				save({ ...settings, voice: { ...settings.voice, standby: value } });
				talk.standby.sync();
			} else if (field === "wake" && SENSITIVITIES.includes(value as Sensitivity)) save({ ...settings, voice: { ...settings.voice, wake: value as Sensitivity } });
			else return false;
		}
		else if (name === "voice-tuning-reset") {
			save({ ...settings, voice: { ...settings.voice, tuned: {}, phrases: {} } });
			talk.updated();
		} else if (name === "field" && String((payload as { form?: string })?.form).startsWith("voice-tuning-")) {
			const { field, value } = payload as { field: string; value: unknown };
			const t = tuningFor(field);
			if (!t) return false;
			const next = t.kind === "switch" ? (typeof value === "boolean" ? value : null) : parseTuning(t, String(value ?? ""));
			if (next === null) return false;
			const tuned = { ...settings.voice.tuned } as Record<string, number | boolean>;
			if (next === defaultOf(t)) delete tuned[t.key];
			else tuned[t.key] = next;
			save({ ...settings, voice: { ...settings.voice, tuned } });
			talk.updated();
		} else if (name === "field" && (payload as { form?: string })?.form === "voice-phrases") {
			const { field, value } = payload as { field: string; value: unknown };
			if (!PHRASE_KINDS.some((k) => k.kind === field)) return false;
			const phrases = cleanPhrasing({ ...settings.voice.phrases, [field]: String(value ?? "").split("\n") });
			if (!String(value ?? "").trim()) delete phrases[field as keyof typeof phrases];
			save({ ...settings, voice: { ...settings.voice, phrases } });
			talk.updated();
		}
		else if (name === "voice-record") return false;
		else if (name === "field" && ((payload as { form?: string })?.form === "voice" || (payload as { form?: string })?.form === "voice-only")) {
			const { field, value } = payload as { field: string; value: unknown };
			const v: VoiceSettings = { ...settings.voice };
			if (field === "on" || field === "onlyMe") v[field] = value === true;
			else if (field === "stt" || field === "tts" || field === "voice") v[field] = String(value ?? "");
			else if (field === "speed" && SPEEDS.includes(Number(value))) v.speed = Number(value);
			else if (field === "longWait" && LONG_WAITS.includes(Number(value))) v.longWait = Number(value);
			else if (field === "idle" && IDLE_CLOSE.includes(Number(value))) v.idle = Number(value);
			else if (field === "show" && (value === "chat" || value === "voice")) v.show = value;
			else return false;
			// Another voice model: its own voices.
			if (field === "tts") v.voice = "";
			save({ ...settings, voice: v });
			talk.updated();
			if (field === "tts") void refreshSpeechModels();
		}
		// One ongoing conversation: no other chats to start or open, and its notes to read and edit.
		else if (settings.ongoing && (name === "new-chat" || name === "history" || name === "open-thread" || name.startsWith("thread:"))) return false;
		else if (name === "notes") {
			if (!settings.ongoing) return false;
			page = { view: "notes" };
		} else if (name === "field" && (payload as { form?: string })?.form === "notes") {
			if (!settings.ongoing || (payload as { field?: string }).field !== "text") return false;
			ongoing.edit(String((payload as { value?: unknown }).value ?? ""));
		}
		else if (name === "new-chat") {
			newChat();
			page = { view: "chat" };
		} else if (name.startsWith("thread:")) {
			if (!openThread(name.slice("thread:".length))) return false;
		} else if (name === "history") {
			search = "";
			page = { view: "history" };
		} else if (name === "chat") page = { view: "chat" };
		else if (name === "open-thread") {
			if (!openThread(rowId(payload))) return false;
		} else if (name === "rename") {
			const title = String((payload as { text?: string })?.text ?? "").replace(/\s+/g, " ").trim();
			if (title) threads.update(rowId(payload), { title: title.slice(0, 120) });
		} else if (name === "pin" || name === "unpin") threads.update(rowId(payload), { pinned: name === "pin" });
		else if (name === "delete-thread") deleteThread(rowId(payload));
		else if (name === "clear-threads") {
			threads.clear();
			thread = null;
			fromTheEnd();
			// The ongoing conversation is one of them: it starts again empty, and so do its notes.
			if (settings.ongoing) {
				if (session.busy) session.stop();
				session.reset();
				ongoing.reset();
			}
		} else if (name === "field" && (payload as { form?: string })?.form === "history") search = String((payload as { value?: unknown }).value ?? "");
		else if (name === "field" && (payload as { form?: string })?.form === "conversations") {
			const { field, value } = payload as { field: string; value: unknown };
			if (field === "keep" && ["off", "30", "90", "forever"].includes(String(value))) {
				save({ ...settings, keep: value as Keep });
				threads.prune(settings.keep);
				if (thread && !threads.get(thread)) thread = null;
				// The ongoing conversation's older messages fall off instead.
				if (thread && threads.get(thread)?.ongoing && !session.busy) persist();
			} else if (field === "recent") save({ ...settings, recent: value === true });
			else if (field === "ongoing") {
				save({ ...settings, ongoing: value === true });
				if (settings.ongoing) enterOngoing();
			}
		} else if (name === "collapse") collapsed = true;
		else if (name === "expand") collapsed = false;
		else if (name === "earlier") loadPrevious();
		else if (name === "settings") {
			// From a problem in the chat, straight to the agent in use.
			page = (payload as { rowId?: string })?.rowId === "problem" && settings.active ? { view: "agent", id: settings.active } : { view: "agents" };
			void detect();
		} else if (name === "done") {
			if (settings.active) page = { view: "chat" };
		} else if (name === "back") page = { view: "agents" };
		else if (name === "open-agent") {
			const item = String((payload as { item?: string })?.item ?? "");
			if (item === "add") page = { view: "agent", id: newCustom() };
			else if (exists(settings, item) || drafts.has(item as ConnectionId)) page = { view: "agent", id: item as ConnectionId };
			// Listed afresh each time: the server's models may have changed since.
			if (item === "model-api") void refreshModels(true);
		} else if (name === "field" && page.view === "agent" && isCustom(page.id)) {
			const { field, value } = payload as { field: string; value: unknown };
			const id = page.id;
			const base = drafts.get(id) ?? findCustom(settings, id);
			if (base && (field === "name" || field === "command")) drafts.set(id, { ...base, [field]: String(value ?? "") });
			else if (base && field === "env") drafts.set(id, { ...base, vars: varsFrom(value) });
			delete tests[id];
		} else if (name === "field" && page.view === "agent" && page.id === "model-api") {
			const { form, field, value } = payload as { form: string; field: string; value: unknown };
			if (field === "key" && form === "model-api") {
				// ToolBelt saved or removed the key in the Keychain: the server may list other models, and a
				// session opened ahead of the question has the old key.
				delete tests["model-api"];
				void refreshModels(true);
				if (settings.active === "model-api") void prepare(true);
			} else if ((form === "model-api" || form === "model-api-advanced") && field in MODEL_API_DEFAULTS) {
				const next = { ...modelApiDraft(), [field]: field === "keepLoaded" ? (value === true ? "on" : "") : String(value ?? "") };
				// Another server: its own usual address.
				if (field === "preset") next.url = "";
				drafts.set("model-api", { id: "model-api", name: "", command: "", vars: [], modelApi: next });
				delete tests["model-api"];
				if (field === "preset" || field === "url" || field === "api") void refreshModels();
			}
		} else if (name === "field" && page.view === "agent") {
			const { field, value } = payload as { field: string; value: unknown };
			const id = page.id as BuiltInId;
			if (field === "env" && AGENTS.some((a) => a.id === id && a.env)) {
				drafts.set(id, { id, name: "", command: "", vars: varsFrom(value) });
				delete tests[id];
			}
		} else if (name === "refresh-models") void refreshModels(true);
		else if (name === "keep-retry") keeper.retry();
		else if (name === "discard") {
			const id = target(payload);
			if (!id) return false;
			drafts.delete(id);
			delete tests[id];
			if (!exists(settings, id)) page = { view: "agents" };
		} else if (name === "save") {
			const id = target(payload);
			if (!id) return false;
			commit(id);
		} else if (name === "delete") {
			const id = target(payload);
			if (!id || !isCustom(id) || id === settings.active) return false;
			drafts.delete(id);
			delete tests[id];
			const tested = { ...settings.tested };
			delete tested[id];
			save({ ...settings, custom: settings.custom.filter((x) => customId(x.id) !== id), tested });
			if (page.view === "agent" && page.id === id) page = { view: "agents" };
		} else if (name === "test") {
			const id = target(payload);
			if (!id) return false;
			await start(id, false);
		} else if (name === "use") {
			const id = target(payload);
			if (!id) return false;
			await use(id);
		} else return false;
		c.invalidate("floating");
	},
};

if (import.meta.main) definePlugin(definition);
