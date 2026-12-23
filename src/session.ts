// One conversation with an agent: starts it on the first question, gives it ToolBelt's MCP server
// and nothing else, streams its answer into the chat, and refuses its permission requests for
// anything but ToolBelt's tools. Closing it (a new chat, other settings) stops the agent.
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { AcpClient, AgentError, spawnTransport, type McpServer, type Modes, type PermissionOutcome, type PermissionRequest, type ToolCall, type Transport, type SessionUpdate } from "./acp";
import type { Resolved } from "./agents";
import type { Message } from "@toolbelt/sdk";
import { APPROVAL_TOOLS, Chat, toolName } from "./chat";
import { IDLE_SUMMARY_SHARE } from "./model-api/context";
import { carryOver } from "./ongoing";

export type Status = "idle" | "starting" | "working";
export type Problem = { text: string; install?: string; settings?: boolean };

export const CLIENT = { name: "toolbelt-agent", title: "ToolBelt Assistant", version: "0.21.0" };

/**
 * What the agent is told before the person's first question. It agrees with ToolBelt's own MCP
 * server instructions: acting asks the person in ToolBelt, and elsewhere access is read-only.
 */
export const PREAMBLE = `You are the assistant inside ToolBelt, a macOS app whose plugins show screens (tasks, software updates, processes and more). The person is looking at ToolBelt while they talk to you.

Answer from ToolBelt's screens with the \`toolbelt\` MCP tools: \`toolbelt_status\` says what needs the person now, \`read_map\` lists the plugins and gives one plugin's map (its screens and filters, its actions, the dialogs they open and a row's fields), \`read_screen\` reads a screen with your own search, filters and sort, \`search_screens\` searches across them, and \`show_screen\` puts a screen on the person's display, after they allow it. Show them what you found when it helps.

In plugins the person lets agents act on, \`change\` makes a change as the plugin's map names it (an action by its label, or a row's fields), in your own copy of the screen: read a plugin's map once, before your first change in it. Changes ask the person in ToolBelt and wait up to a minute for their answer: make them only when the person asked for them or agreed, say what you are about to do, and never retry a refusal unless they ask. In other plugins access is read-only: describe what the person can do in ToolBelt rather than claiming to have done it.

You have no other tools here: no files, no shell, no web. Keep answers short and concrete.`;

/**
 * What an agent is told before the person's first question: `PREAMBLE`, except for the Direct
 * agent (`model-api`), whose own system prompt says it (`model-api/prompt.ts`), where the
 * server's prompt cache keeps it for every chat.
 */
export function introFor(agent: string | null): string {
	return agent === "model-api" ? "" : PREAMBLE;
}

/**
 * What a spoken question carries for the agent (voice, `ui.voice`): the words were transcribed and
 * the answer is read aloud, so it should be short and written as it's heard. Whatever still comes
 * through written is said in words before the voice model gets it (voice/speakable.ts).
 */
export const SPOKEN = "(Said out loud and transcribed; your answer is read aloud, so write it as it should be heard. Lead with the answer and keep it short: short sentences, each item in a sentence of its own rather than several joined with commas. Use only words and plain punctuation: no Markdown, lists, tables, headings, code, links, emoji, symbols or dashes. Say numbers as they're spoken: \"number 2\" or \"task 79\", not \"No. 2\" or \"#79\"; \"20 percent\", \"9 AM\", \"December 13\". No abbreviations, and never read out URLs or IDs. Round numbers, and mention at most three items, then say how many more there are.)";

/**
 * How long a ToolBelt call that may ask the person (\`APPROVAL_TOOLS\`) runs before it shows as
 * waiting for their approval, for agents that don't relay ToolBelt's progress.
 */
export const WAIT_MS = 1000;

export type SessionOptions = {
	/** The agent to start, resolved when the conversation starts. */
	resolve: () => Promise<Resolved>;
	/** The empty folder the agent runs in. */
	workdir: string;
	/** `[bun, cli, --socket, path]` from ToolBelt, or undefined. */
	agentCommand?: string[];
	/** The PATH agents run with. */
	path: () => Promise<string>;
	/** Something visible changed. */
	changed: () => void;
	log?: (line: string) => void;
	/** Starts the agent's process; tests pass a fake. */
	transport?: (command: string[], options: { cwd: string; env: Record<string, string> }) => Transport;
	env?: Record<string, string | undefined>;
	/** Which of the person's agents this is (its settings id), kept with saved chats. */
	agentKey?: () => string | null;
	/** The clock, for when messages were sent (tests pass a fixed one). */
	now?: () => Date;
	/** A session that was opened but never asked anything was closed: its agent's records of it can go. */
	discarded?: (agentId: string, sessionId: string) => void;
	/**
	 * The id of the plugin whose screen the person has open under the Assistant's window, as
	 * ToolBelt says it (`ctx.inView`); null when it shows none or ToolBelt doesn't say.
	 */
	inView?: () => string | null;
	/**
	 * What a new session in a conversation that already has messages is told first: the agent can't
	 * reopen the chat's own session, or the conversation started a new one (`renew`). By default the
	 * conversation so far (`carryOver` without notes); the ongoing conversation adds the agent's notes.
	 */
	recap?: (earlier: Chat) => string | null;
};

/** Agents told which plugin is in view (`_meta.toolbelt.plugin` of `session/new` and `session/prompt`): the Direct agent keeps that plugin's map in its system prompt. */
export const IN_VIEW_AGENTS: ReadonlySet<string> = new Set(["model-api"]);

/** The agent whose session is opened ahead of the first question (see `AgentSession.prepare`). */
export const PREPARED_AGENT = "model-api";

/**
 * The agent that writes notes on a conversation for the session after it (`_toolbelt/notes`, see
 * `AgentSession.notes`): the Direct agent. Other agents' sessions are carried over with more of the
 * last messages instead.
 */
export const NOTES_AGENT = "model-api";

export class AgentSession {
	chat = new Chat();
	status: Status = "idle";
	problem: Problem | null = null;
	/** The agent's name once it started ("Claude Code"). */
	agentName: string | null = null;
	/** The agent last started (its kind: `model-api`, `claude`, …, or `custom`). */
	agentId: string | null = null;
	private client: AcpClient | null = null;
	private sessionId: string | null = null;
	private told = false;
	/** The session the conversation's agent has open, and whose agent it is: what a saved chat keeps. */
	session: { id: string; agent: string | null } | null = null;
	/** A saved chat being continued: reopen its session if the same agent offers that, otherwise
	 *  start a new one that's told the conversation so far. */
	private resume: { sessionId: string | null; agent: string | null } | null = null;
	/** The agent is replaying a reopened session: its updates are already in the chat. */
	private loading = false;
	/** Sent before the next question when the agent couldn't reopen its session. */
	private recap: string | null = null;
	/** The open session is a new one that hasn't been asked anything yet. */
	private unused = false;
	/** `prepare` in progress. */
	private preparing: Promise<void> | null = null;
	/** Counts closes, so a prepare that something else overtook (a new chat, a saved one) gives up. */
	private epoch = 0;
	/**
	 * The conversation goes on in a new session (`renew`): its first question carries the recap. Kept
	 * through `close`, so a session opened ahead of the question (`prepare`) still gets it.
	 */
	private renewing = false;
	/** Said before the next question in this session (`tell`), unless it opens a new one with a recap. */
	private aside: string | null = null;

	/** The Model API agent is summarizing the chat and the answer waits for it (`_meta.toolbelt.compacting`). */
	compacting = false;
	/**
	 * How full the agent's context is, from its last answer (ACP's `usage_update`: tokens used of
	 * the window); null until an answer reports it, and again once the chat is summarized.
	 */
	usage: Usage | null = null;
	/** An idle summary is (most likely) being written: the context was past half when it was asked. */
	summarizing = false;
	/** Who else hears the session's updates (voice speaks the answer as it streams). */
	private listeners = new Set<(update: SessionUpdate) => void>();

	constructor(private readonly o: SessionOptions) {}

	/** What tells the agent which plugin is in view, for the agents that take it; undefined when none is. */
	private inViewMeta(agent: string | null): Record<string, unknown> | undefined {
		const plugin = agent && IN_VIEW_AGENTS.has(agent) ? this.o.inView?.() : null;
		return plugin ? { toolbelt: { plugin } } : undefined;
	}

	/** Hears every update of the conversation's session while subscribed; returns the unsubscribe. */
	listen(fn: (update: SessionUpdate) => void): () => void {
		this.listeners.add(fn);
		return () => void this.listeners.delete(fn);
	}

	get busy() {
		return this.status !== "idle";
	}

	/**
	 * Asks a question; the answer streams into the chat. `spoken`: it was said out loud (voice).
	 * `before`: what has to happen first, once the question shows (the ongoing conversation's break):
	 * shown, and told to voice, as catching up on the conversation.
	 */
	async ask(text: string, o: { spoken?: boolean; before?: () => Promise<void> } = {}) {
		if (this.busy || !text.trim()) return;
		this.problem = null;
		this.chat.user(text.trim(), o.spoken);
		this.status = "starting";
		this.o.changed();
		try {
			if (o.before) await this.catchingUp(o.before);
			await this.preparing;
			const { client, sessionId } = await this.connect();
			if (this.renewing) {
				this.renewing = false;
				// Everything but the question just asked, which follows the recap.
				this.recap = this.recapOf(new Chat(this.chat.messages.slice(0, -1)));
			}
			this.status = "working";
			this.o.changed();
			const intro = this.told || !introFor(this.agentId) ? [] : [{ type: "text", text: introFor(this.agentId) }];
			if (this.recap) intro.push({ type: "text", text: this.recap });
			else if (this.aside) intro.push({ type: "text", text: this.aside });
			// Every message says when it was sent: a chat can be picked up again days later.
			const prompt = [...intro, { type: "text", text: `${sentAt(this.o.now?.() ?? new Date())}\n\n${o.spoken ? `${SPOKEN}\n\n` : ""}${text.trim()}` }];
			this.told = true;
			this.recap = null;
			this.aside = null;
			this.unused = false;
			const { stopReason } = await client.prompt(sessionId, prompt, this.inViewMeta(this.agentId));
			this.chat.settle();
			if (stopReason === "refusal") this.chat.system("The agent declined to answer.");
			else if (stopReason === "max_tokens" || stopReason === "max_turn_requests") this.chat.system("The agent stopped before finishing: it reached its limit.");
		} catch (e) {
			this.chat.settle();
			this.problem ??= describe(e);
		} finally {
			this.compacting = false;
			this.status = "idle";
			this.o.changed();
		}
	}

	/** Runs `work` as the agent catching up on the conversation (`_meta.toolbelt.compacting`, as the Direct agent says a summary). */
	private async catchingUp(work: () => Promise<void>) {
		const say = (on: boolean) => {
			this.compacting = on;
			const update = { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "" }, _meta: { toolbelt: { compacting: on } } } as SessionUpdate;
			for (const listen of this.listeners) listen(update);
			this.o.changed();
		};
		say(true);
		try {
			await work();
		} finally {
			say(false);
		}
	}

	/** The recap a new session in this conversation starts with (`SessionOptions.recap`). */
	private recapOf(earlier: Chat): string | null {
		if (!earlier.messages.some((m) => m.role === "user")) return null;
		return this.o.recap ? this.o.recap(earlier) : carryOver(null, earlier);
	}

	/**
	 * Something the agent is told with the next question in this session, before it (the person edited
	 * the ongoing conversation's notes). Not sent when that question opens a new session with a recap,
	 * which says it anyway; the latest one wins.
	 */
	tell(text: string) {
		this.aside = text;
	}

	/**
	 * Asks the agent for its notes on the conversation (`_toolbelt/notes`): a running summary for the
	 * session after this one, built on the notes as they are (`current`, which the person may have
	 * edited). Only the notes agent (`NOTES_AGENT`) writes them; its saved session is reopened when it
	 * isn't open (after a restart). Null when it can't (another agent, a session not asked anything, a
	 * failure) or takes longer than `ms`. Changes nothing in the chat. Not while an answer is written;
	 * a question's `before` may call it (the ongoing conversation's break).
	 */
	async notes(ms: number, current: { text: string; edited?: number } | null = null): Promise<string | null> {
		if (this.status === "working") return null;
		try {
			if (!this.client || this.client.closed || !this.sessionId) {
				const resume = this.resume;
				if (!resume?.sessionId || this.preparing) return null;
				const opened = await this.open(resume, NOTES_AGENT);
				if (!opened?.resumed) {
					if (opened) this.close();
					return null;
				}
				this.resume = null;
				this.told = true;
			}
			const client = this.client;
			if (this.agentId !== NOTES_AGENT || this.unused || !client || !this.sessionId) return null;
			let timer: ReturnType<typeof setTimeout> | undefined;
			const r = await Promise.race([
				client.ext<{ text?: unknown }>("_toolbelt/notes", { sessionId: this.sessionId, ...(current ? { notes: current.text, edited: current.edited !== undefined } : {}) }),
				new Promise<null>((resolve) => (timer = setTimeout(() => resolve(null), ms))),
			]).finally(() => clearTimeout(timer));
			if (!r) this.o.log?.(`notes: no answer within ${Math.round(ms / 1000)} s`);
			return typeof r?.text === "string" && r.text.trim() ? r.text.trim() : null;
		} catch (e) {
			this.o.log?.(`notes: ${(e as Error).message}`);
			return null;
		}
	}

	/**
	 * Goes on in a new agent session, keeping the conversation: the agent's session closes and the next
	 * question opens a new one, told the conversation so far first (`SessionOptions.recap`). The
	 * ongoing conversation does this after a quiet spell and when the agent in use changes.
	 */
	renew() {
		this.close();
		this.resume = null;
		this.session = null;
		this.renewing = this.chat.messages.some((m) => m.role === "user");
		this.o.changed();
	}

	/** The next question opens a new session that's told the conversation so far (`renew`). */
	get renewed(): boolean {
		return this.renewing;
	}

	/** Starts the agent and its session without asking anything: what Test does, and Use before it switches. */
	async check(): Promise<string> {
		this.close();
		this.problem = null;
		try {
			const { client, info } = await this.connectWithInfo();
			const started = `${info?.title ?? info?.name ?? this.agentName} ${info?.version ?? ""} started and connected to ToolBelt.`.replace(/\s+/g, " ").trim();
			if (this.agentId !== "model-api") return started;
			// The Model API agent also asks the model one small question with a tool.
			const probe = await client.ext<{ ok: boolean; text: string; reason?: string }>("_toolbelt/probe", {});
			if (!probe.ok) throw Object.assign(new Error(probe.text), { guide: probe.reason ?? "server" });
			return `${started} ${probe.text}`;
		} finally {
			this.close();
		}
	}

	/**
	 * Starts the agent and opens its session before the first question, so asking doesn't wait for
	 * either. Only for a new, empty chat, and only for the Model API agent (`PREPARED_AGENT`): its
	 * session is cheap and an unused one is removed (`discarded`). Other agents would keep a process
	 * running and might record an empty session of their own, to save a fraction of a second. Fails
	 * quietly: the question then starts the agent itself and reports what's wrong.
	 */
	prepare(): Promise<void> {
		if (this.preparing) return this.preparing;
		if (this.busy || this.client || this.resume || (this.chat.messages.length && !this.renewing)) return Promise.resolve();
		const problem = this.problem;
		const epoch = this.epoch + 1; // open() closes first
		this.preparing = this.open(undefined, PREPARED_AGENT)
			.then(() => {})
			.catch((e) => {
				this.o.log?.(`couldn't prepare the agent: ${(e as Error).message}`);
				if (this.epoch !== epoch) return;
				this.close();
				this.problem = problem;
			})
			.finally(() => {
				this.preparing = null;
			});
		return this.preparing;
	}

	/** Closes a prepared session nobody asked anything yet: the setup changed, so the next question starts afresh. */
	async unprepare() {
		await this.preparing;
		if (this.unused && !this.busy && (!this.chat.messages.length || this.renewing)) this.close();
	}

	/**
	 * The person isn't waiting for anything: the Model API agent summarizes a long chat now and warms
	 * its server's cache, instead of while the next question waits (`_toolbelt/idle`). Others ignore it.
	 */
	async idle(): Promise<void> {
		if (this.agentId !== PREPARED_AGENT || this.busy || !this.client || !this.sessionId || this.unused) return;
		const usage = this.usage;
		if (usage && !usage.summarized && usage.used / usage.size >= IDLE_SUMMARY_SHARE) {
			this.summarizing = true;
			this.o.changed();
		}
		const r = await this.client.ext<{ summarized?: boolean; ms?: number; warmed?: boolean; tokens?: number }>("_toolbelt/idle", { sessionId: this.sessionId }).catch((e) => (this.o.log?.(`idle: ${(e as Error).message}`), null));
		if (r?.summarized) {
			this.o.log?.(`summarized the chat (${r.tokens} tokens) in ${((r.ms ?? 0) / 1000).toFixed(1)} s${r.warmed ? ", cache warmed" : ""}`);
			// How full it is now is known again after the next answer.
			if (this.usage) this.usage = { used: 0, size: this.usage.size, summarized: true };
		}
		if (this.summarizing || r?.summarized) {
			this.summarizing = false;
			this.o.changed();
		}
	}

	/** Stops the answer being written. */
	stop() {
		if (this.client && this.sessionId && this.status === "working") this.client.cancel(this.sessionId);
	}

	/** Starts over: a new chat, and a new agent session on the next question. */
	reset() {
		this.close();
		this.chat = new Chat();
		this.problem = null;
		this.resume = null;
		this.renewing = false;
		this.aside = null;
		this.session = null;
		this.o.changed();
	}

	/** Shows a saved chat; the next question continues it (see `resume`). */
	restore(messages: Message[], saved: { sessionId: string | null; agent: string | null }) {
		this.close();
		this.chat = new Chat(messages);
		this.problem = null;
		this.resume = saved;
		this.renewing = false;
		this.aside = null;
		this.session = saved.sessionId ? { id: saved.sessionId, agent: saved.agent } : null;
		this.o.changed();
	}

	close() {
		this.epoch++;
		this.usage = null;
		this.summarizing = false;
		if (this.unused && this.sessionId && this.agentId) this.o.discarded?.(this.agentId, this.sessionId);
		this.unused = false;
		this.client?.close();
		this.client = null;
		this.sessionId = null;
		this.told = false;
		this.recap = null;
		this.loading = false;
	}

	private async connect() {
		if (this.client && !this.client.closed && this.sessionId) return { client: this.client, sessionId: this.sessionId };
		const resume = this.resume;
		const { client, sessionId, resumed } = await this.connectWithInfo(resume ?? undefined);
		if (resume) {
			this.resume = null;
			if (resumed) this.told = true;
			else if (this.chat.messages.some((m) => m.role === "user")) {
				// Everything but the question just asked, which follows the recap.
				const recap = this.recapOf(new Chat(this.chat.messages.slice(0, -1)));
				if (recap) {
					this.recap = recap;
					this.chat.messages.splice(this.chat.messages.length - 1, 0, { role: "system", text: `Continued in a new session: ${this.agentName ?? "the agent"} sees a summary of the earlier conversation.` });
					this.o.changed();
				}
			}
		}
		return { client, sessionId };
	}

	private async connectWithInfo(resume?: { sessionId: string | null; agent: string | null }) {
		return (await this.open(resume))!;
	}

	/** Starts the agent and opens (or reopens) a session. With `only`, starts nothing unless the agent is that kind. */
	private async open(resume?: { sessionId: string | null; agent: string | null }, only?: string) {
		this.close();
		const epoch = this.epoch;
		// Only a prepare gives up when overtaken; a question's start is never interrupted this way.
		const overtaken = () => only !== undefined && this.epoch !== epoch;
		const agent = await this.o.resolve();
		if ((only && agent.id !== only) || overtaken()) return null;
		this.agentName = agent.name;
		this.agentId = agent.id;
		if (!agent.ok) {
			this.problem = { text: agent.reason, install: agent.install, settings: true };
			throw new Error(agent.reason);
		}
		const toolbelt = this.toolbeltServer(agent.name);
		mkdirSync(this.o.workdir, { recursive: true });
		const env = { ...pick(this.o.env ?? process.env, ["HOME", "USER", "LANG", "LC_ALL", "TMPDIR", "SHELL"]), TERM: "dumb", PATH: await this.o.path(), ...agent.env };
		const start = this.o.transport ?? ((command, options) => spawnTransport(command, { ...options, log: this.o.log }));
		const client = new AcpClient(start(agent.command, { cwd: this.o.workdir, env }), {
			update: (sessionId, update) => {
				if (this.loading || sessionId !== this.sessionId) return;
				if (this.chat.apply(update)) this.o.changed();
				const compacting = (update as { _meta?: { toolbelt?: { compacting?: unknown } } })._meta?.toolbelt?.compacting;
				if (typeof compacting === "boolean" && compacting !== this.compacting) {
					this.compacting = compacting;
					this.o.changed();
				}
				const usage = usageOf(update);
				if (usage) {
					this.usage = usage;
					this.o.changed();
				}
				for (const listen of this.listeners) listen(update);
				if (update.sessionUpdate !== "tool_call") return;
				const call = update as unknown as ToolCall;
				if (APPROVAL_TOOLS.has(toolName(call))) this.waitFor(call.toolCallId);
			},
			permission: (request) => this.permission(request),
			closed: (reason) => {
				if (this.client !== client) return;
				this.client = null;
				this.sessionId = null;
				if (this.busy) this.problem ??= { text: reason };
				this.o.changed();
			},
		});
		this.client = client;
		const hello = await client.initialize(CLIENT);
		if (overtaken()) {
			client.close();
			return null;
		}
		if (hello.protocolVersion !== 1) throw new Error(`${agent.name} speaks ACP ${hello.protocolVersion}; ToolBelt Assistant speaks ACP 1.`);
		// A reopened session hears the plugin in view with its next question.
		const meta = agent.id === "claude" ? CLAUDE_ISOLATION : undefined;
		const key = this.o.agentKey?.() ?? null;
		// The same agent can reopen its own session when it offers that; others get a recap.
		if (resume?.sessionId && resume.agent === key && hello.agentCapabilities?.loadSession === true) {
			this.sessionId = resume.sessionId;
			this.loading = true;
			try {
				const loaded = await client.loadSession(resume.sessionId, this.o.workdir, [toolbelt], meta);
				if (agent.id === "claude") await this.askFirst(client, resume.sessionId, loaded?.modes);
				this.session = { id: resume.sessionId, agent: key };
				return { client, sessionId: resume.sessionId, info: hello.agentInfo, resumed: true };
			} catch (e) {
				this.o.log?.(`couldn't reopen session ${resume.sessionId}: ${(e as Error).message}`);
				this.sessionId = null;
			} finally {
				this.loading = false;
			}
			if (client.closed) throw new Error(`${agent.name} stopped while reopening the chat.`);
		}
		const { sessionId, modes } = await client.newSession(this.o.workdir, [toolbelt], meta ?? this.inViewMeta(agent.id));
		if (overtaken()) {
			this.o.discarded?.(agent.id, sessionId);
			client.close();
			return null;
		}
		this.sessionId = sessionId;
		this.unused = true;
		if (agent.id === "claude") await this.askFirst(client, sessionId, modes);
		this.session = { id: sessionId, agent: key };
		return { client, sessionId, info: hello.agentInfo, resumed: false };
	}

	/**
	 * Claude Code starts in the person's own `permissions.defaultMode` (its adapter reads their settings
	 * even when the session doesn't), often Auto, which decides on its own and, through another
	 * endpoint such as a local model, refuses every tool. Its default mode asks this client instead,
	 * which allows ToolBelt's tools and nothing else.
	 */
	private async askFirst(client: AcpClient, sessionId: string, modes: Modes | null | undefined) {
		if (!modes || modes.currentModeId === CLAUDE_MODE || !modes.availableModes.some((m) => m.id === CLAUDE_MODE)) return;
		try {
			await client.setMode(sessionId, CLAUDE_MODE);
		} catch (e) {
			this.o.log?.(`couldn't switch Claude Code to its ${CLAUDE_MODE} mode: ${(e as Error).message}`);
		}
	}

	/**
	 * ToolBelt draws its approval dialog over the floating window and the call waits for the
	 * person's answer: once it has run for \`WAIT_MS\`, the chat says so on the call.
	 */
	private waitFor(toolCallId: string) {
		const chat = this.chat;
		setTimeout(() => {
			if (this.chat === chat && chat.markWaiting(toolCallId)) this.o.changed();
		}, WAIT_MS);
	}

	/** ToolBelt's MCP server, as the agent should start it. */
	private toolbeltServer(agentName: string): McpServer {
		const command = this.o.agentCommand;
		if (!command?.length) {
			this.problem = { text: "This ToolBelt didn't say how agents reach it. Update ToolBelt to 0.7.0 or later." };
			throw new Error(this.problem.text);
		}
		const socket = command[command.indexOf("--socket") + 1];
		if (command.includes("--socket") && socket && !existsSync(socket)) {
			this.problem = { text: "Agents can't reach ToolBelt yet: turn on Settings → Agent Access → “Let agents use ToolBelt”." };
			throw new Error(this.problem.text);
		}
		return { name: "toolbelt", command: command[0], args: [...command.slice(1), "mcp", "--client", `Assistant via ${agentName}`], env: [] };
	}

	/** Only ToolBelt's own tools may run; ToolBelt then applies its own access levels and grants. */
	private async permission(request: PermissionRequest): Promise<PermissionOutcome> {
		const allow = request.options.find((o) => o.kind === "allow_once") ?? request.options.find((o) => o.kind === "allow_always");
		const reject = request.options.find((o) => o.kind === "reject_once") ?? request.options.find((o) => o.kind === "reject_always");
		if (isToolbeltTool(request) && allow) return { outcome: "selected", optionId: allow.optionId };
		this.chat.system(`Refused ${toolName(request.toolCall)}: here the agent may only use ToolBelt.`);
		this.o.changed();
		return reject ? { outcome: "selected", optionId: reject.optionId } : { outcome: "cancelled" };
	}
}

/** How full the context is: `used` tokens of `size`; `summarized`: just summarized, `used` unknown until the next answer. */
export type Usage = { used: number; size: number; summarized?: boolean };

/** ACP's `usage_update` (`used` tokens of a `size`-token context), when it's well formed. */
export function usageOf(update: SessionUpdate): Usage | null {
	if (update.sessionUpdate !== "usage_update") return null;
	const { used, size } = update as { used?: unknown; size?: unknown };
	return typeof used === "number" && typeof size === "number" && used >= 0 && size > 0 ? { used, size } : null;
}

/** When a message was sent, for the agent: "(Sent Thursday, November 27, 2026 at 2:03 PM, Europe/Budapest.)" */
export function sentAt(d: Date): string {
	const when = d.toLocaleString("en-US", { weekday: "long", year: "numeric", month: "long", day: "numeric", hour: "numeric", minute: "2-digit" });
	return `(Sent ${when}, ${Intl.DateTimeFormat().resolvedOptions().timeZone}.)`;
}

/** Claude Code: no built-in tools, none of the person's Claude settings or MCP servers. */
export const CLAUDE_ISOLATION = {
	claudeCode: { options: { tools: [], settingSources: [], strictMcpConfig: true, allowDangerouslySkipPermissions: false } },
};

/** Claude Code's permission mode that asks the client about each tool. */
export const CLAUDE_MODE = "default";

/** A call to one of ToolBelt's MCP tools, by the names agents give them. */
export function isToolbeltTool(request: PermissionRequest): boolean {
	const names = [request.toolCall.name, request.toolCall.title].filter((n): n is string => typeof n === "string");
	return names.some((n) => /^mcp__toolbelt__[a-z_]+$/.test(n) || /^toolbelt[.:/][a-z_]+$/.test(n));
}

function pick(env: Record<string, string | undefined>, keys: string[]): Record<string, string> {
	return Object.fromEntries(keys.filter((k) => env[k]).map((k) => [k, env[k]!]));
}

function describe(e: unknown): Problem {
	if (e instanceof AgentError) {
		if (e.code === -32000 || /auth/i.test(e.message)) return { text: `The agent needs you to log in: ${e.message}` };
		return { text: `The agent answered with an error: ${e.message}` };
	}
	const message = e instanceof Error ? e.message : String(e);
	if (/ENOENT|not found/i.test(message)) return { text: `The agent couldn't start: ${message}`, settings: true };
	return { text: message };
}

const SESSION_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/**
 * Removes Model API chats that were never asked anything: a session prepared or tested when the
 * plugin was stopped without its `stop` (a reload, a crash). A chat with a question in it is kept.
 */
export function sweepUnusedSessions(dir: string) {
	if (!existsSync(dir)) return;
	for (const id of readdirSync(dir)) {
		const main = join(dir, id, "main.jsonl");
		if (!SESSION_ID.test(id) || !existsSync(main)) continue;
		try {
			if (!readFileSync(main, "utf8").includes('"pi.user"')) rmSync(join(dir, id), { recursive: true, force: true });
		} catch (e) {
			console.error(`[agent] couldn't check chat ${id}: ${(e as Error).message}`);
		}
	}
}
