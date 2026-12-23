// The Model API agent's chats: each is a pi-durable conversation whose only tools are ToolBelt's MCP
// tools, kept in its own folder so it can be reopened. Answers, thinking and tool calls are reported
// as they happen, in ACP's `session/update` shapes.
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai";
import { CompactionTask, createRegistry, defineExtension, defineTool, GenerationTask, Harness, hook, LiveDoc, MemoryStorage, section, type Conversation } from "@earendil-works/pi-durable";
import { openNodeJsonlStorage } from "@earendil-works/pi-durable/storage/jsonl/node";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fitContext, isLocal, substitution, type Config } from "./config";
import { currentNotes, IDLE_SUMMARY_SHARE, mapsRead, NOTES_PROMPT, NOTES_TOKENS, pruneStaleReads, reserveTokens, stable, SUMMARY_PROMPT, SUMMARY_TOKENS, transcript } from "./context";
import { ALREADY_READ, CHANGING, CLAIMED, claimsChange, looksBack, NO_STEPS_LEFT, NOT_CHANGED, outOfSteps, ownsUp, PARTLY_DONE, ranOut, ROLE, STUCK, toolsForModel } from "./prompt";
import { ASKED_FIRST, AskJudge, writtenBefore } from "./ask";
import { fitMaps, MAP_WAIT_MS, mapId, MAPS_SHARE, mapsSection, shownMaps, startingPlugin, type PluginMap } from "./maps";
import { McpClient, type McpTool, type McpTransport } from "./mcp";
import { piProvider, PROVIDER } from "./models";

const context = BACKGROUND_CONTEXT;

export type Update = Record<string, unknown> & { sessionUpdate: string };
export type StopReason = "end_turn" | "max_turn_requests" | "cancelled";
/**
 * How a probe went: `server` (unreachable, refused, unknown model…), `tools` (no tool call), `model`
 * (not configured), `substituted` (a server on this Mac answered with another model).
 */
export type Probe = { ok: true; text: string; ms: number } | { ok: false; reason: "server" | "tools" | "model" | "substituted"; text: string; ms?: number };

/** Starts ToolBelt's MCP server for a chat. */
export type McpStarter = () => McpTransport;

type Entry = { id: number; kind: string; model?: { role: string; content: unknown }[] };
type Content = { type: string; text?: string; thinking?: string };

type Chat = {
	id: string;
	harness: Harness;
	root: Conversation;
	mcp: McpClient;
	/** Reports updates of the prompt being answered; null between prompts. */
	report: ((u: Update) => void) | null;
	/** Text and thinking of the answer being streamed, already reported. */
	sentText: string;
	sentThought: string;
	seen: Set<number>;
	stopWatch: () => Promise<unknown>;
	calls: number;
	/** Calls that failed while answering this prompt, by tool and arguments: the same call isn't made again. */
	failed: Map<string, string>;
	/** Reads made while answering this prompt since the last change: the same read isn't made again. */
	read: Set<string>;
	/** Calls that weren't sent because they repeated one, while answering this prompt. */
	repeats: number;
	/** Set when the answer was stopped for repeating itself: what the person is told instead. */
	gaveUp: string | null;
	/** Changes ToolBelt made while answering this prompt: what the person is told if the steps run out. */
	changes: number;
	/** What the person said, the prompt being answered: what the answer's questions are judged by. */
	prompted: string;
	/** The answer asked the person something and stopped there, its change unsent (`ask.ts`). */
	asked: boolean;
	/** The steps ran out, or the answer was stopped: the model is answering once more, without tools, to say where things stand. */
	wrapping: boolean;
	/** Words from ToolBelt added to the requests of the turn being run, and to those only (`outOfSteps`, `STUCK`). */
	note: string | null;
	/** The model's messages that called tools, while answering this prompt: after the first, what it writes beside a call is working talk. */
	called: number;
	/** What the answer has said to the person so far, while answering this prompt. */
	said: string;
	/** The answer was sent back once for saying it changed something it didn't (`CLAIMED`). */
	rechecked: boolean;
	/** Changes ToolBelt made in this chat, over all its prompts: what "that was done earlier" is held against. */
	changed: number;
	/** While the model answers `CLAIMED`: what it writes, kept back until it is known whether the person should hear it. Null otherwise. */
	held: string | null;
	/** The working talk last shown as such, while answering this prompt: the answer after all when it is the question the answer stopped at. */
	aside: string;
	/** Why the answer being written was stopped: another model answered. Nothing more of it is shown. */
	substituted: string | null;
	/** The size of the last request, in tokens (its usage): what an idle summary is decided on. */
	tokens: number;
	/** A summary the answer waits for is being written (reported as `_meta.toolbelt.compacting`). */
	compacting: boolean;
	/** An idle summary (and the warm-up after it) in progress. */
	idling: Promise<IdleResult> | null;
	/** ToolBelt offers `read_map` (0.33.0 and newer): without it no map is kept. */
	mapped: boolean;
	/** The plugin maps kept for this chat, oldest first (`maps.ts`). */
	maps: PluginMap[];
	/** The plugin in view: its map is the last to make room for others. */
	plugin: string | null;
	/**
	 * The maps' section of the system prompt as requests carry it. Set from `maps` only where the
	 * prompt may change (`show`): when the chat opens, before a question and when a summary is
	 * written. A changed prompt makes the server read the whole conversation again.
	 */
	shown: string | undefined;
	/** A reopened chat that hasn't taken up the maps its prompt had yet. */
	restoring: boolean;
};

/** What an idle check did: summarized the chat (how long it took), and warmed the server's cache after. */
export type IdleResult = { summarized: boolean; ms?: number; warmed?: boolean; tokens: number };

/** The agent's notes on a chat (`_toolbelt/notes`): null when nothing was asked in it or they couldn't be written. */
export type NotesResult = { text: string | null; ms?: number };

/** Added to a failed call's message when the model makes the same call again. */
export const REPEATED = "You made this exact call before and it failed with the message above, so it wasn't sent again. Change what the message says is wrong (names and values exactly as the message, the plugin's map or read_screen gives them), or tell the person what's in the way.";

export { stable };

/** The file, beside the chats' folders, that names the plugin a chat last worked in. */
export const LAST_PLUGIN = "last-plugin";

/** How many calls that repeat one an answer may make before it's stopped. */
export const MAX_REPEATS = 2;

export class ModelApiAgent {
	private chats = new Map<string, Chat>();
	/** Throwaway forks warming the server's prompt cache: their one request asks for a single token. */
	private warming = new Set<string>();

	/** The context size, once the server's window for the model is known (`fitContext`). */
	private fitted: Promise<void> | null = null;
	/** Whether an answer asked the person something before a change (`ask.ts`): made at the first change. */
	private asker: AskJudge | null = null;
	/** The plugin a chat last named in a call: what the next new chat starts with the map of (`startingPlugin`). */
	private lastPlugin: string | null | undefined;

	constructor(private config: Config, private readonly o: { version: string; log?: (line: string) => void }) {}

	/** `plugin`: the plugin the person has open, when the client says (its map is kept in the system prompt). */
	async newSession(mcp: McpStarter, plugin?: string): Promise<string> {
		const id = crypto.randomUUID();
		await this.open(id, mcp, true, plugin);
		return id;
	}

	/** Reopens a chat and returns its history as updates, oldest first. */
	async loadSession(id: string, mcp: McpStarter): Promise<Update[]> {
		if (!/^[0-9a-f-]{36}$/.test(id)) throw new Error("Unknown chat.");
		if (!this.chats.has(id)) {
			if (!this.config.state || !existsSync(join(this.config.state, id))) throw new Error("This chat isn't kept any more.");
			await this.open(id, mcp, false);
		}
		const chat = this.chats.get(id)!;
		const page = await chat.root.entries({ order: "ascending" } as never, 1000, undefined, context);
		const history: Update[] = [];
		for (const e of page.items as unknown as Entry[]) {
			chat.seen.add(e.id);
			this.usage(chat, e);
			for (const m of e.model ?? []) {
				const content = typeof m.content === "string" ? [{ type: "text", text: m.content }] : ((m.content ?? []) as Content[]);
				const text = textOf(content);
				if (!text) continue;
				if (e.kind === "pi.user") history.push({ sessionUpdate: "user_message_chunk", content: { type: "text", text } });
				if (e.kind === "pi.assistant") history.push({ sessionUpdate: "agent_message_chunk", content: { type: "text", text } });
			}
		}
		return history;
	}

	/** `plugin`: the plugin the person has open now, when the client says. */
	async prompt(id: string, text: string, report: (u: Update) => void, plugin?: string): Promise<StopReason> {
		const chat = this.chats.get(id);
		if (!chat) throw new Error("Unknown chat.");
		if (chat.report) throw new Error("Still answering the last message.");
		chat.report = report;
		chat.sentText = chat.sentThought = "";
		chat.substituted = null;
		chat.failed.clear();
		chat.read.clear();
		chat.repeats = 0;
		chat.gaveUp = null;
		chat.changes = 0;
		chat.wrapping = false;
		chat.note = null;
		chat.called = 0;
		chat.said = "";
		chat.rechecked = false;
		chat.held = null;
		chat.aside = "";
		chat.prompted = text;
		chat.asked = false;
		try {
			// Another plugin is in view: its map, before the question is asked.
			if (plugin && plugin !== chat.plugin) await this.view(chat, plugin);
			this.show(chat);
			const submission = await chat.root.submit({ type: "input", content: text }, context);
			const settled = await submission.wait(context);
			// What the watch hasn't delivered yet: the end of the answer.
			const page = await chat.root.entries({ order: "descending" } as never, 50, undefined, context);
			for (const e of (page.items as unknown as Entry[]).reverse()) this.entry(chat, e);
			if (chat.substituted) throw new Error(chat.substituted);
			// Stopped at its question: the question is the answer, also when it was written beside the
			// change that waits and so shown as working talk.
			if (chat.asked) {
				this.say(chat, report, chat.aside);
				return "end_turn";
			}
			// Stopped for repeating a call: the model says where things stand, in the person's words;
			// when it can't, the person gets a plain answer instead of silence.
			if (chat.gaveUp) return await this.wrapUp(chat, report, STUCK, chat.gaveUp);
			if (settled.status === "done") {
				// It says it changed something and changed nothing: it gets to make the change, once.
				if (!chat.changes && !chat.rechecked && claimsChange(chat.said)) return await this.recheck(chat, report);
				return "end_turn";
			}
			const reason = (settled as { reason?: { reason?: string; detail?: string } | string }).reason;
			const why = typeof reason === "string" ? reason : reason?.reason;
			if (why === "aborted") return "cancelled";
			if (why === "turn_limit") return await this.wrapUp(chat, report, outOfSteps(this.config.maxSteps), ranOut(chat.changes));
			const live = await chat.harness.snapshot(LiveDoc, chat.root.id, context).catch(() => undefined);
			const detail = live?.runFailure?.detail ?? (typeof reason === "object" ? reason?.detail : undefined);
			throw new Error(this.explain(detail ?? why));
		} finally {
			chat.report = null;
		}
	}

	/**
	 * The answer used its last tool step without answering: the model is asked once more, its calls
	 * refused, to say what it did and what's left and to ask whether to carry on, so the person (who
	 * may be listening, not looking) hears where things stand and "yes" picks up from there. It gets
	 * one round for it; when it calls a tool anyway or the request fails, the plugin says it instead.
	 */
	private async wrapUp(chat: Chat, report: (u: Update) => void, note: string, otherwise: string): Promise<StopReason> {
		chat.wrapping = true;
		chat.note = note;
		chat.gaveUp = null;
		try {
			await chat.root.configure({ maxTurns: 1 }, context);
			const settled = await (await chat.root.submit({ type: "continue" }, context)).wait(context);
			const page = await chat.root.entries({ order: "descending" } as never, 50, undefined, context);
			for (const e of (page.items as unknown as Entry[]).reverse()) this.entry(chat, e);
			if (chat.substituted) throw new Error(chat.substituted);
			if (settled.status === "done") return "end_turn";
			const reason = (settled as { reason?: { reason?: string } | string }).reason;
			if ((typeof reason === "string" ? reason : reason?.reason) === "aborted") return "cancelled";
		} catch (e) {
			if (chat.substituted) throw e;
			this.o.log?.(`couldn't say where things stand after the last step: ${(e as Error).message}`);
		} finally {
			chat.wrapping = false;
			chat.note = null;
			await chat.root.configure({ maxTurns: this.config.maxSteps }, context).catch(() => {});
		}
		report({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: `${chat.said ? "\n\n" : ""}${otherwise}` } });
		return "end_turn";
	}

	/**
	 * The answer says it added or changed something, and no change was made while answering: the
	 * model is told so and goes on, with its tools, to make the change or to say what is true. Once
	 * per message; whatever it answers then stands.
	 */
	private async recheck(chat: Chat, report: (u: Update) => void): Promise<StopReason> {
		chat.rechecked = true;
		this.o.log?.("an answer said it changed something without a change: asked to make it or to say so");
		chat.held = "";
		const kept = () => {
			const text = (chat.held ?? "").trim();
			chat.held = null;
			return text;
		};
		try {
			// As a message of its own: an answer that has ended isn't taken up again by "continue".
			const settled = await (await chat.root.submit({ type: "input", content: CLAIMED }, context)).wait(context);
			const page = await chat.root.entries({ order: "descending" } as never, 50, undefined, context);
			for (const e of (page.items as unknown as Entry[]).reverse()) this.entry(chat, e);
			if (chat.substituted) throw new Error(chat.substituted);
			const reason = (settled as { reason?: { reason?: string } | string }).reason;
			const why = typeof reason === "string" ? reason : reason?.reason;
			// It asked the person something and stopped there: the question is the rest of the answer.
			if (chat.asked) {
				this.say(chat, report, kept() || chat.aside);
				return "end_turn";
			}
			if (chat.gaveUp || why === "turn_limit") this.say(chat, report, kept());
			if (chat.gaveUp) return await this.wrapUp(chat, report, STUCK, chat.gaveUp);
			if (why === "aborted") return "cancelled";
			if (why === "turn_limit") return await this.wrapUp(chat, report, outOfSteps(this.config.maxSteps), ranOut(chat.changes));
		} catch (e) {
			if (chat.substituted) throw e;
			this.o.log?.(`couldn't check an answer that said it changed something: ${(e as Error).message}`);
		}
		const more = kept();
		// It made the change, or says it didn't and what it needs: that is the rest of the answer.
		if (chat.changes || (more && ownsUp(more))) this.say(chat, report, more);
		// It only meant what an earlier message changed: the answer stands as it was, with nothing added.
		else if (more && chat.changed && !(claimsChange(more) && !looksBack(more))) this.o.log?.("the answer meant an earlier change: left as it was");
		// It says so again, or said nothing more, and nothing was changed: the person is told what is true.
		else this.say(chat, report, NOT_CHANGED);
		return "end_turn";
	}

	/** Adds a paragraph to the answer. */
	private say(chat: Chat, report: (u: Update) => void, text: string) {
		if (!text) return;
		const more = `${chat.said && !/\n\s*$/.test(chat.said) ? "\n\n" : ""}${text}`;
		report({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: more } });
		chat.said += more;
	}

	/**
	 * One small request with a single `ping` tool: whether the server answers and the model calls
	 * tools at all (small models often answer without calling any). For the settings' Test.
	 */
	async probe(): Promise<Probe> {
		const c = this.config;
		const models = createModels();
		models.setProvider(piProvider(c));
		const model = models.getModel(PROVIDER, c.model);
		if (!model) return { ok: false, reason: "model", text: `No model "${c.model}".` };
		const started = Date.now();
		const answer = await models.completeSimple(
			model,
			{
				systemPrompt: "You are checking that tool calls work. Call the ping tool now, without writing anything else.",
				messages: [{ role: "user", content: "Call the ping tool.", timestamp: started }],
				tools: [{ name: "ping", description: "Answers pong. Call it when you're asked to.", parameters: { type: "object", properties: {}, additionalProperties: false } }],
			},
			{ ...(c.thinking === "off" ? {} : { reasoning: c.thinking }), maxTokens: Math.min(c.maxOutput, 1024) } as never,
		);
		const ms = Date.now() - started;
		const content = (answer.content ?? []) as { type: string }[];
		const other = substitution(c, (answer as { responseModel?: string }).responseModel);
		if (other) return { ok: false, reason: "substituted", text: other, ms };
		if (answer.stopReason === "error" || answer.stopReason === "aborted") return { ok: false, reason: "server", text: this.explain((answer as { errorMessage?: string }).errorMessage), ms };
		if (content.some((x) => x.type === "toolCall")) return { ok: true, text: `${c.model} answered in ${(ms / 1000).toFixed(1)} s and called a tool.`, ms };
		return { ok: false, reason: "tools", text: `${c.model} answered without calling a tool, so it would answer without reading ToolBelt.`, ms };
	}

	/**
	 * The person isn't waiting for anything (the plugin says so after an answer, and after a spoken
	 * one has finished playing): above `IDLE_SUMMARY_SHARE` of the context, summarize the chat now,
	 * then warm the server's cache with the new prompt, so neither happens while they wait.
	 */
	async idle(id: string): Promise<IdleResult> {
		const chat = this.chats.get(id);
		if (!chat) throw new Error("Unknown chat.");
		if (chat.idling) return chat.idling;
		if (chat.report) return { summarized: false, tokens: chat.tokens };
		chat.idling = (async (): Promise<IdleResult> => {
			const tokens = chat.tokens;
			if (chat.report || tokens < IDLE_SUMMARY_SHARE * this.config.context) return { summarized: false, tokens };
			const started = Date.now();
			const task = await chat.root.compact(undefined, context);
			const { outcome } = (await chat.harness.waitForTask(task, context)).state as { outcome: { status: string; result?: { submissionId?: string } } };
			if (outcome.status !== "completed" || outcome.result?.submissionId === undefined) return { summarized: false, tokens };
			const placed = await (await chat.harness.submission(outcome.result.submissionId as never, context))?.wait(context);
			if (placed?.status !== "done") return { summarized: false, tokens };
			chat.tokens = 0; // known again after the next answer
			const ms = Date.now() - started;
			this.o.log?.(`summarized an idle chat of ${tokens} tokens in ${(ms / 1000).toFixed(1)} s`);
			// A question asked meanwhile already used (and cached) the new prompt.
			const warmed = !chat.report && isLocal(this.config.url) ? await this.warm(chat).catch((e) => (this.o.log?.(`warm-up failed: ${(e as Error).message}`), false)) : false;
			return { summarized: true, ms, warmed, tokens };
		})().finally(() => (chat.idling = null));
		return chat.idling;
	}

	/**
	 * Notes on the chat for the session after it (`_toolbelt/notes`): the plugin's one ongoing
	 * conversation starts a new session after a quiet spell, told only these notes and its last few
	 * messages. Written like a summary (`summarize`, by the summary model when one is set) from the
	 * model's context as it stands: an earlier summary or the notes the session started with, then
	 * what followed. Doesn't change the chat. An idle summary in progress is waited for, since placing
	 * it changes the context. `current`: the notes as they are (the person may have edited them), which
	 * the new ones build on (`currentNotes`).
	 */
	async notes(id: string, current?: { text: string; edited: boolean }): Promise<NotesResult> {
		const chat = this.chats.get(id);
		if (!chat) throw new Error("Unknown chat.");
		await chat.idling?.catch(() => {});
		const view = await chat.root.context(context);
		const messages = view.messages as import("@earendil-works/pi-ai").Message[];
		if (!messages.some((m) => m.role === "user")) return { text: null };
		const started = Date.now();
		const after = current?.text.trim() ? currentNotes(current.text, current.edited) : undefined;
		const text = await this.summarize(messages, undefined, { prompt: NOTES_PROMPT, tokens: NOTES_TOKENS, what: "notes", ...(after ? { after } : {}) }).catch(() => undefined);
		return { text: text ?? null, ms: Date.now() - started };
	}

	/**
	 * One request that asks for a single token over the chat's context as it now stands, from a
	 * throwaway fork (it starts with exactly that context; its own message is left out of the request,
	 * see `warmUp`): the server caches the prompt, so the next question, which extends it, doesn't
	 * wait for it. The fork is never shown or reopened.
	 */
	private async warm(chat: Chat): Promise<boolean> {
		const last = (await chat.root.entries({ order: "descending" } as never, 1, undefined, context)).items[0] as unknown as Entry | undefined;
		if (!last) return false;
		const fork = await chat.root.fork(last.id as never, { ownership: { kind: "ownerless" } } as never, context);
		this.warming.add(String(fork.id));
		try {
			const submission = await fork.submit({ type: "input", content: "(Checking the connection: reply OK.)" }, context);
			await Promise.race([submission.wait(context), new Promise((r) => setTimeout(r, 120_000))]);
			return true;
		} finally {
			this.warming.delete(String(fork.id));
		}
	}

	/**
	 * The chat's summary, written from its leaner transcript (superseded screen reads left out) and
	 * kept short, by the summary model when one is set. Undefined lets pi-durable write its own.
	 */
	private async summarize(messages: readonly import("@earendil-works/pi-ai").Message[], signal?: AbortSignal, o: { prompt: string; tokens: number; what: string; after?: string } = { prompt: SUMMARY_PROMPT, tokens: SUMMARY_TOKENS, what: "summary" }): Promise<string | undefined> {
		const c = this.config;
		const target = { ...c, model: c.summaryModel || c.model };
		const models = createModels();
		models.setProvider(piProvider(target));
		const model = models.getModel(PROVIDER, target.model);
		if (!model) return undefined;
		const started = Date.now();
		const answer = await models.completeSimple(
			model,
			{ systemPrompt: o.prompt, messages: [{ role: "user", content: o.after ? `${transcript(pruneStaleReads(messages))}\n\n${o.after}` : transcript(pruneStaleReads(messages)), timestamp: started }] },
			{ maxTokens: o.tokens, ...(signal ? { signal } : {}), ...(c.thinking === "off" ? {} : { reasoning: "low" }) } as never,
		);
		const text = ((answer.content ?? []) as Content[]).filter((x) => x.type === "text").map((x) => x.text ?? "").join("").trim();
		if (answer.stopReason === "error" || answer.stopReason === "aborted" || !text) {
			this.o.log?.(`couldn't write the ${o.what} with ${target.model}: ${(answer as { errorMessage?: string }).errorMessage ?? "no text"}`);
			return undefined;
		}
		this.o.log?.(`wrote the ${o.what} with ${target.model} in ${((Date.now() - started) / 1000).toFixed(1)} s`);
		return text;
	}

	async cancel(id: string) {
		const chat = this.chats.get(id);
		if (chat?.report) await chat.root.abort(context).catch(() => {});
	}

	async close() {
		for (const chat of this.chats.values()) {
			await chat.stopWatch().catch(() => {});
			await chat.harness.close(context).catch(() => {});
			chat.mcp.close();
		}
		this.chats.clear();
	}

	private async open(id: string, start: McpStarter, fresh: boolean, plugin?: string) {
		this.fitted ??= fitContext(this.config).then((context) => {
			if (context !== this.config.context) this.o.log?.(`context: ${context} tokens (the server's window for ${this.config.model})`);
			this.config = { ...this.config, context };
		});
		await this.fitted;
		const c = this.config;
		const mcp = new McpClient(start());
		try {
			await mcp.initialize({ name: "toolbelt-model-api", version: this.o.version });
		} catch (e) {
			mcp.close();
			throw new Error(`Couldn't reach ToolBelt: ${(e as Error).message}`);
		}
		const tools = await mcp.tools();
		const chat = { id, mcp, report: null, sentText: "", sentThought: "", seen: new Set<number>(), calls: 0, failed: new Map<string, string>(), read: new Set<string>(), repeats: 0, gaveUp: null, changes: 0, prompted: "", asked: false, changed: 0, held: null, aside: "", wrapping: false, note: null, called: 0, said: "", rechecked: false, substituted: null, tokens: 0, compacting: false, idling: null, mapped: tools.some((t) => t.name === "read_map"), maps: [], plugin: null, shown: undefined, restoring: !fresh } as unknown as Chat;
		// A new chat starts with the map of the plugin in view; a reopened one with the maps it had (`restore`).
		if (fresh) await this.view(chat, plugin ?? startingPlugin(mcp.instructions, this.last()));
		this.show(chat);
		// The same for every chat, so the server's prompt cache serves it to each new chat too. The
		// time isn't here: every message says when it was sent (the plugin's `sentAt`).
		const sections = [
			// Who it is and how to work and answer: the plugin's own part, first.
			section("role", () => ROLE),
			section("toolbelt", () => mcp.instructions || "ToolBelt's tools read what the person's ToolBelt plugins show, and act where the person lets agents act, asking them first."),
			// Not "instructions": pi-durable keeps that key for an agent's own and refuses the extension.
			...(c.instructions ? [section("person", () => c.instructions)] : []),
			// Last, since it's the part that differs between chats and changes within one: what's before
			// it stays in the server's cache.
			section("maps", (input) => this.restore(chat, (input as { shown?: Record<string, string> }).shown?.maps)),
		];
		const registry = createRegistry();
		const hooks = [
			// Requests leave out screen reads a later read of the same screen replaced.
			hook(GenerationTask, {
				beforeRequest: (request) => {
					const pruned = pruneStaleReads(request.messages);
					// The steps ran out: this request asks where things stand (`wrapUp`). At the end, so the
					// server's cache of the conversation still serves it.
					const messages = chat.note ? [...pruned, { role: "user" as const, content: chat.note, timestamp: Date.now() }] : pruned;
					return messages === request.messages ? undefined : { messages };
				},
				// A warm-up fork's request: the conversation as it stands, for one token.
				beforeProviderRequest: (request, api) => (this.warming.has(String(api.conversationId)) ? { payload: warmUp(request.model.api, request.payload) } : undefined),
			}),
			hook(CompactionTask, {
				beforeCompact: async (compaction, api, ctx) => {
					// Stopped with its compaction (a cancelled turn aborts it), so the server stops writing it.
					const signal = (api as { signal?: AbortSignal }).signal ?? ctx.abortSignal;
					// The maps the model read in what the summary replaces stay, in the system prompt.
					this.keep(chat, compaction.messages);
					const summary = await this.summarize(compaction.messages, signal).catch(() => undefined);
					return summary ? { kind: "summary" as const, summary } : undefined;
				},
			}),
		];
		registry.install(defineExtension({ name: "toolbelt", tools: toolsForModel(tools).map((t) => this.tool(chat, t)), sections, hooks: hooks as never }));
		const models = createModels();
		models.setProvider(piProvider(c));
		let storage;
		if (c.state) {
			const dir = join(c.state, id);
			mkdirSync(dir, { recursive: true });
			storage = await openNodeJsonlStorage(dir, context);
		} else storage = new MemoryStorage();
		const harness = await Harness.open(
			storage,
			{
				models,
				registry,
				identity: { attribution: null },
				onReport: (r) => this.o.log?.(`${r.kind}: ${(r as { error?: Error }).error?.message ?? ""}`),
				settings: {
					retry: { maxRetries: 2 },
					compaction: compactionSettings(c.context),
				},
			},
			context,
		);
		const agent = { model: { provider: PROVIDER, modelId: c.model }, thinkingLevel: c.thinking, maxTurns: c.maxSteps };
		const root = await harness.root(context, { agent });
		// A reopened chat runs with today's settings: the model or thinking may have changed.
		if (!fresh) await root.configure(agent as never, context);
		harness.resume();
		chat.harness = harness;
		chat.root = root;
		const watch = await root.watch(context);
		for (const e of (watch.value as unknown as { entries?: Entry[] }).entries ?? []) {
			chat.seen.add(e.id);
			this.usage(chat, e);
		}
		watch.start(async (call) => {
			if (call.kind === "value") this.live(chat, call.value as never);
		});
		chat.stopWatch = () => watch.stop();
		this.chats.set(id, chat);
	}

	/** One of ToolBelt's tools, reporting its call and result. */
	private tool(chat: Chat, t: McpTool) {
		return defineTool({
			name: t.name,
			description: t.description ?? t.name,
			parameters: t.inputSchema as never,
			execute: async (args: unknown, api: { callId: string }) => {
				// Another model asked for this: don't run it (the answer is being stopped).
				if (chat.substituted) throw new Error(chat.substituted);
				const input = (args ?? {}) as Record<string, unknown>;
				const toolCallId = `call-${++chat.calls}`;
				const name = `toolbelt.${t.name}`;
				chat.report?.({ sessionUpdate: "tool_call", toolCallId, title: name, name, kind: t.name.startsWith("read") ? "read" : "other", status: "in_progress", rawInput: input });
				// No steps left (`wrapUp`): the model was asked to answer, not to call.
				if (chat.wrapping) {
					chat.report?.({ sessionUpdate: "tool_call_update", toolCallId, status: "failed", content: [{ type: "content", content: { type: "text", text: NO_STEPS_LEFT } }], rawOutput: NO_STEPS_LEFT });
					throw new Error(NO_STEPS_LEFT);
				}
				// The very call that just failed, again (a small model does this, three times in a row):
				// it isn't sent, and the model is told to change it or say what's in the way.
				const key = `${t.name} ${stable(input)}`;
				const before = chat.failed.get(key);
				if (before !== undefined) {
					this.repeated(chat, `I couldn't do that: ToolBelt refused what I tried, and I had nothing else to try. It said: ${before.split("\n")[0]}`);
					const text = `${before}\n\n${REPEATED}`;
					chat.report?.({ sessionUpdate: "tool_call_update", toolCallId, status: "failed", content: [{ type: "content", content: { type: "text", text } }], rawOutput: text });
					throw new Error(text);
				}
				// A read made again though nothing changed since (a small model does this in a loop until
				// its steps run out): it isn't sent, and the model is told to use what it has.
				if (!CHANGING.has(t.name) && chat.read.has(key)) {
					this.repeated(chat, "I got stuck looking at the same thing again and again, so I stopped. Ask me again, in other words if you can.");
					chat.report?.({ sessionUpdate: "tool_call_update", toolCallId, status: "failed", content: [{ type: "content", content: { type: "text", text: ALREADY_READ } }], rawOutput: ALREADY_READ });
					throw new Error(ALREADY_READ);
				}
				// A change after the answer asked the person something: it waits for their answer.
				if (CHANGING.has(t.name) && (chat.asked || (await this.asks(chat, api.callId, t.name)))) {
					chat.report?.({ sessionUpdate: "tool_call_update", toolCallId, status: "failed", content: [{ type: "content", content: { type: "text", text: ASKED_FIRST } }], rawOutput: ASKED_FIRST });
					throw new Error(ASKED_FIRST);
				}
				// ToolBelt's progress while the call waits for the person (an approval): shown on the call.
				const r = await chat.mcp.call(t.name, input, (message) => chat.report?.({ sessionUpdate: "tool_call_update", toolCallId, status: "in_progress", _meta: { toolbelt: { progress: message } } }));
				chat.report?.({
					sessionUpdate: "tool_call_update",
					toolCallId,
					status: r.isError ? "failed" : "completed",
					content: [{ type: "content", content: { type: "text", text: r.text } }],
					rawOutput: r.text,
				});
				if (r.isError) {
					// A batch that stopped part-way made its first steps: what was refused before may go
					// through now (the thing a step named has been made), so it isn't answered from memory.
					if (CHANGING.has(t.name) && PARTLY_DONE.test(r.text)) {
						chat.read.clear();
						chat.failed.clear();
						chat.changes++;
						chat.changed++;
					}
					chat.failed.set(key, r.text);
					throw new Error(r.text);
				}
				if (CHANGING.has(t.name)) {
					// What ToolBelt holds changed: a read shows something new, and a call it refused may now
					// go through (the row it named didn't exist yet).
					chat.read.clear();
					chat.failed.clear();
					chat.changes++;
					chat.changed++;
				}
				else chat.read.add(key);
				if (typeof input.plugin === "string") {
					this.remember(input.plugin);
					// A newer map than the one kept: the kept one follows it, from the next question on.
					// A part of a map (its vocabulary alone) isn't the map: the kept one stays whole.
					if (t.name === "read_map" && input.part === undefined) this.learn(chat, input.plugin, r.text);
				}
				return { output: [{ type: "text" as const, text: r.text }] };
			},
		});
	}

	/** Reads a plugin's map; null when ToolBelt has no `read_map`, refuses or takes longer than `MAP_WAIT_MS`. */
	private async map(chat: Chat, plugin: string): Promise<PluginMap | null> {
		if (!chat.mapped) return null;
		let timer: ReturnType<typeof setTimeout> | undefined;
		const late = new Promise<null>((r) => (timer = setTimeout(() => r(null), MAP_WAIT_MS)));
		const r = await Promise.race([chat.mcp.call("read_map", { plugin }), late]).finally(() => clearTimeout(timer));
		if (!r || r.isError || !r.text.trim()) {
			this.o.log?.(`no map of ${plugin}: ${r ? r.text.split("\n")[0] || "empty" : "ToolBelt took too long"}`);
			return null;
		}
		return { plugin, text: r.text };
	}

	/** `plugin` is in view: its map is read and kept. Without one (none in view, or no map) nothing changes. */
	private async view(chat: Chat, plugin: string | null) {
		if (!plugin) return;
		const map = await this.map(chat, plugin);
		if (!map) return;
		chat.plugin = plugin;
		chat.maps = [...chat.maps.filter((m) => m.plugin !== plugin), map];
		this.o.log?.(`map of ${plugin} (${mapId(map.text) ?? "no id"}, ${map.text.length} characters) is in the system prompt`);
	}

	/** The kept map of `plugin` follows a newer one the model just read. A map it doesn't keep stays in the conversation. */
	private learn(chat: Chat, plugin: string, text: string) {
		chat.maps = chat.maps.map((m) => (m.plugin === plugin ? { plugin, text } : m));
	}

	/**
	 * A summary is about to replace `messages`: the maps the model read in them are kept from here on
	 * (the newest read of each plugin), so it needn't read them again. The prompt changes with the
	 * summary anyway, so this costs no extra pass over the conversation.
	 */
	private keep(chat: Chat, messages: readonly import("@earendil-works/pi-ai").Message[]) {
		for (const { plugin, text } of mapsRead(messages)) chat.maps = [...chat.maps.filter((m) => m.plugin !== plugin), { plugin, text }];
		this.show(chat);
	}

	/** Puts the kept maps that fit into the system prompt, from the next request on. */
	private show(chat: Chat) {
		chat.maps = fitMaps(chat.maps, Math.floor(this.config.context * 4 * MAPS_SHARE), chat.plugin);
		chat.shown = mapsSection(chat.maps);
	}

	/**
	 * The maps' section for a request. A reopened chat first takes up the maps its prompt had
	 * (`shown`, as pi-durable replays it): they're kept as they were.
	 */
	private restore(chat: Chat, shown: string | undefined): string | undefined {
		if (chat.restoring) {
			chat.restoring = false;
			if (!chat.maps.length && chat.mapped) {
				chat.maps = shownMaps(shown);
				chat.plugin = chat.maps.at(-1)?.plugin ?? null;
				this.show(chat);
			}
		}
		return chat.shown;
	}

	/** The plugin the Direct agent last worked in, kept with its chats. */
	private last(): string | null {
		if (this.lastPlugin !== undefined) return this.lastPlugin;
		this.lastPlugin = null;
		try {
			if (this.config.state) this.lastPlugin = readFileSync(join(this.config.state, LAST_PLUGIN), "utf8").trim().slice(0, 200) || null;
		} catch {}
		return this.lastPlugin;
	}

	private remember(plugin: string) {
		if (this.last() === plugin) return;
		this.lastPlugin = plugin;
		try {
			if (this.config.state) writeFileSync(join(this.config.state, LAST_PLUGIN), plugin);
		} catch {}
	}

	/**
	 * A call that wasn't sent because it repeated one. The model is told why and usually moves on;
	 * past `MAX_REPEATS` it isn't going to (a small model repeats the same call until its steps run
	 * out, each a wait, and then answers nothing), so the answer stops and says so.
	 */
	private repeated(chat: Chat, say: string) {
		if (++chat.repeats <= MAX_REPEATS || chat.gaveUp) return;
		chat.gaveUp = say;
		this.o.log?.("stopped an answer that kept repeating a call");
		void chat.root.abort(context).catch(() => {});
	}

	/**
	 * Whether the answer asked the person something before the change call `callId` (`ask.ts`): then
	 * it stops there, the question its answer.
	 */
	private async asks(chat: Chat, callId: string, tool: string): Promise<boolean> {
		const written = (await this.written(chat, callId)) ?? chat.sentText.trim();
		if (!written) return false;
		this.asker ??= new AskJudge({ url: this.config.url, key: this.config.key });
		const v = await this.asker.judge(chat.prompted, written);
		this.o.log?.(`before ${tool}: ${v.by === "model" ? `${v.kind} (asks ${v.p!.toFixed(2)})` : v.asks ? "ends with a question (no decision model)" : "no question (no decision model)"} in ${Math.round(v.ms)} ms${v.asks ? ": stopped at the question" : ""}`);
		if (!v.asks) return false;
		chat.asked = true;
		void chat.root.abort(context).catch(() => {});
		return true;
	}

	/** The answer's text before the call `callId`, from the conversation; undefined when it can't be read. */
	private async written(chat: Chat, callId: string): Promise<string | undefined> {
		try {
			const page = await chat.root.entries({ order: "descending" } as never, 50, undefined, context);
			const messages = (page.items as unknown as Entry[]).reverse().flatMap((e) => e.model ?? []);
			return writtenBefore(messages, callId, CHANGING);
		} catch {
			return undefined;
		}
	}

	/** Stops the answer when a server on this Mac answers with another model than the chosen one. */
	private check(chat: Chat, answered: string | undefined) {
		if (chat.substituted) return;
		const other = substitution(this.config, answered);
		if (!other) return;
		chat.substituted = other;
		this.o.log?.(other);
		void chat.root.abort(context).catch(() => {});
	}

	/** A change to the conversation: stream the partial answer, settle finished ones. */
	private live(chat: Chat, value: { entries?: Entry[]; docs?: Record<string, any> }) {
		if (!chat.report) return;
		// A summary the answer waits for: say so, since the person may wait a while.
		const compactions = value.docs?.["pi.live"]?.compactions as { blocking?: boolean }[] | undefined;
		const blocking = !!compactions?.some((c) => c.blocking);
		if (blocking !== chat.compacting) {
			chat.compacting = blocking;
			chat.report({ sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "" }, _meta: { toolbelt: { compacting: blocking } } });
		}
		for (const e of value.entries ?? []) this.entry(chat, e);
		const message = value.docs?.["pi.live"]?.generation?.message as { content?: Content[]; responseModel?: string } | undefined;
		this.check(chat, message?.responseModel);
		const partial = message?.content;
		if (!partial || chat.substituted) return;
		// After the answer's first tool call, what the model writes is held until its message is
		// whole: beside another call it is working talk, not the answer (`entry`).
		this.stream(chat, chat.called ? "" : textOf(partial), thoughtOf(partial));
	}

	/** The size of the request an answer came from: what an idle summary is decided on, and what the plugin shows. */
	private usage(chat: Chat, e: Entry) {
		if (e.kind !== "pi.assistant") return;
		const total = (e.model?.[0] as { usage?: { totalTokens?: number } } | undefined)?.usage?.totalTokens;
		if (typeof total !== "number" || total <= 0) return;
		chat.tokens = total;
		// How full the context is (ACP's usage_update), for the plugin's indicator.
		chat.report?.({ sessionUpdate: "usage_update", used: total, size: this.config.context });
	}

	private entry(chat: Chat, e: Entry) {
		if (chat.seen.has(e.id)) return;
		chat.seen.add(e.id);
		this.usage(chat, e);
		if (e.kind !== "pi.assistant" || !chat.report) return;
		for (const m of e.model ?? []) this.check(chat, (m as { responseModel?: string }).responseModel);
		if (chat.substituted) return;
		const content = (e.model ?? []).flatMap((m) => (Array.isArray(m.content) ? (m.content as Content[]) : []));
		const text = textOf(content);
		// What it wrote beside a tool call once the answer was under way ("the role takes a name, let
		// me correct that") is its working talk: shown as such, and never read aloud as the answer.
		// What it says before its first call ("I'll set that up") tells the person it has begun.
		const calls = content.some((c) => c.type === "toolCall");
		const working = (chat.called > 0 || chat.held !== null) && calls && text.startsWith(chat.sentText) && text.length > chat.sentText.length;
		if (working) {
			chat.aside = text.slice(chat.sentText.length).trim();
			chat.report({ sessionUpdate: "agent_thought_chunk", content: { type: "text", text: text.slice(chat.sentText.length) } });
			this.stream(chat, chat.sentText, thoughtOf(content));
		} else this.stream(chat, text, thoughtOf(content));
		if (calls) chat.called++;
		chat.sentText = chat.sentThought = "";
	}

	/** Reports what's new in the answer so far; a restarted attempt that differs isn't repeated. */
	private stream(chat: Chat, text: string, thought: string) {
		if (thought.startsWith(chat.sentThought) && thought.length > chat.sentThought.length) {
			chat.report?.({ sessionUpdate: "agent_thought_chunk", content: { type: "text", text: thought.slice(chat.sentThought.length) } });
			chat.sentThought = thought;
		}
		if (chat.held !== null && text.startsWith(chat.sentText) && text.length > chat.sentText.length) {
			// Kept back (`recheck`): shown as working talk, and said only if it turns out to be the answer.
			const more = text.slice(chat.sentText.length);
			chat.report?.({ sessionUpdate: "agent_thought_chunk", content: { type: "text", text: more } });
			chat.held += `${!chat.sentText && chat.held ? "\n\n" : ""}${more}`;
			chat.sentText = text;
		} else if (text.startsWith(chat.sentText) && text.length > chat.sentText.length) {
			// A new part of the answer after an earlier one, with nothing between them the chat shows: its own paragraph.
			const apart = !chat.sentText && chat.said && !/\n\s*$/.test(chat.said) ? "\n\n" : "";
			const more = `${apart}${text.slice(chat.sentText.length)}`;
			chat.report?.({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: more } });
			chat.said += more;
			chat.sentText = text;
		}
	}

	/** A model error, in words the person can act on. */
	private explain(detail: string | undefined): string {
		const d = detail ?? "no answer";
		const where = this.config.url;
		if (/ECONNREFUSED|Unable to connect|fetch failed|ConnectionRefused/i.test(d)) return `Couldn't reach ${where}: is the server running?`;
		if (/\b401\b|\b403\b|unauthori[sz]ed|invalid.*key/i.test(d)) return `${this.config.preset.name} refused the API key.`;
		if (/\b404\b|not found|no such model|model.*not.*exist/i.test(d)) return `${this.config.preset.name} doesn't know the model "${this.config.model}": ${d}`;
		if (/context|too long|maximum.*tokens/i.test(d)) return `The conversation is too long for the model's context: ${d}`;
		return `The model didn't answer: ${d}`;
	}
}

function textOf(content: Content[]) {
	return content
		.filter((c) => c.type === "text")
		.map((c) => c.text ?? "")
		.join("");
}

function thoughtOf(content: Content[]) {
	return content
		.filter((c) => c.type === "thinking")
		.map((c) => c.thinking ?? "")
		.join("");
}

/**
 * When pi-durable summarizes the conversation, for a context of `context` tokens. A request waits
 * for a summary above `context - reserveTokens`; a summary starts in the background
 * `backgroundTokens` below that. pi-durable's default for the latter (32,768) put the background
 * threshold below zero on a 32k context, so a summary started after nearly every step: an extra
 * request on the same model beside the answer, and a prompt that no longer matched the server's
 * cache once it was placed (pauses of 30 s and more with a 27B model on oMLX).
 */
export function compactionSettings(context: number) {
	// No summaries in the background: an idle chat is summarized when the plugin says it's idle
	// (`idle`); this threshold is the safety net, when a chat grows within one long answer. An eighth
	// kept verbatim (the last exchange or two) leaves room for several answers before the next
	// summary: a quarter left a summarized 32k chat at 10-14k tokens, two answers from 16k.
	return { enabled: true, reserveTokens: reserveTokens(context), keepRecentTokens: Math.floor(context / 8), backgroundTokens: 0 };
}

/**
 * A warm-up's provider request body: a single token, in the API's own field, over the conversation
 * as it stands. Over Chat Completions the fork's own message is left out, so the request ends with
 * the last answer and the next question extends it exactly: oMLX reliably reuses the cache of a prompt
 * a later one extends, and only sometimes one that a later prompt merely shares a beginning with
 * (11 of 11 against about half, measured with Qwen 3.8 27B on 2026-11-29).
 */
export function warmUp(api: string, payload: unknown): unknown {
	const body = oneToken(api, payload) as Record<string, unknown>;
	if (api === "openai-completions" && Array.isArray(body.messages) && body.messages.length > 2) body.messages = body.messages.slice(0, -1);
	return body;
}

/** A provider request body that asks for a single token, in its API's own field. */
export function oneToken(api: string, payload: unknown): unknown {
	const body = { ...(payload as Record<string, unknown>) };
	if (api === "openai-responses") body.max_output_tokens = 16; // the API's least
	else if (api === "anthropic-messages") body.max_tokens = 1;
	else if ("max_completion_tokens" in body) body.max_completion_tokens = 1;
	else body.max_tokens = 1;
	return body;
}
