// Talking to the agent (capability `ui.voice`): connects ToolBelt's voice sessions to the voice
// engine (src/voice/) and the engine to the conversation. A spoken turn is asked like a typed one
// (it lands in the same chat, saved the same way), and the answer is spoken as it streams in.
// Enrollment ("Only answer me") records three sentences on its own composer and keeps the
// voiceprint, 512 numbers and no audio, in the plugin's data. The call word's page is callword.ts.
//
// The engine and its models load only when someone starts talking, so a person who never turns
// voice on pays nothing but the download.
import { existsSync } from "node:fs";
import { join } from "node:path";
import type { ComposerVoice, Context, VoicePlayed, VoiceStandbyState, VoiceStart, VoiceStopReason } from "@toolbelt/sdk";
import type { SessionUpdate } from "./acp";
import { CallWord, loadCallWord, WAKE_COMPOSER } from "./callword";
import type { AgentSession } from "./session";
import type { VoiceSettings } from "./settings";
import { Standby, type Call } from "./standby";
import { engineConfig } from "./voice/tuning";
import type { AnswerEvent, EngineConfig, EngineOut, VoiceEngine } from "./voice/engine";
import type { Synthesize } from "./voice/phrases";
import type { SpeechServer } from "./voice/speech";
import { PlaybackClock, type VoiceLogEvent } from "./voicelog";

/** The sentences read to make a voiceprint (varied sounds, the plugins' names). */
export const ENROLL_SENTENCES = [
	"Show me what's overdue in OnTrack, and move the roofer call to Friday afternoon.",
	"Are there any updates for my Homebrew packages, or processes using too much memory?",
	"Okay, thanks. Read me the next three tasks, then stop and wait for me.",
];
/** The enrollment page's composer; the chat's is "ask". */
export const ENROLL_COMPOSER = "enroll";
/** A problem as the voice says it: "Settings → Agent Access → “Let agents use ToolBelt”" reads as words. */
export function spokenProblem(text: string): string {
	return text.replace(/\s*→\s*/g, ", ").replace(/[“”"]/g, "").replace(/\s+/g, " ").trim();
}

/** The voice note's action: answer a turn the voice check refused. */
export const HEARD = "voice-heard";
/** The voice note's action on a conversation opened by the call word: it wasn't called. */
export const NOT_CALLED = "voice-not-called";
/** The chat's composer and surface: where a call opens the conversation. */
const CHAT = { surface: "floating", composer: "ask" };

/**
 * A conversation opened by the call word goes back to sleep by itself: after a minute in which
 * nothing was said to it (whatever else it heard), or a few seconds when it was called and nothing
 * followed. ToolBelt's falling tone says so; no goodbye is spoken into the room.
 */
export const CALLED: Partial<EngineConfig> = { idleCloseMs: 60_000, firstCloseMs: 8_000, idleBySpoken: true, countdownMs: 15_000, goodbye: false };

type Loaded = {
	engine: typeof import("./voice/engine");
	turn: typeof import("./voice/turn");
	speaker: typeof import("./voice/speaker");
	speech: typeof import("./voice/speech");
	phrases: import("./voice/phrases").OwnPhrases;
	vad: () => Promise<import("./voice/turn").SileroVad>;
	smart: import("./voice/turn").SmartTurn;
	encoder: import("./voice/speaker").SpeakerEncoder | null;
	intent: import("./voice/intent").IntentModel | null;
	controller: typeof import("./voice/controller");
};

export type TalkOptions = {
	/** The voice data folder (the voiceprint). */
	dir: string;
	/** Where the models and onnxruntime are: the plugin's payload/voice, or the checkout's when developing. */
	payload: string;
	settings: () => VoiceSettings;
	/** The Model API server's address and key, for speech. */
	server: () => Promise<SpeechServer>;
	session: AgentSession;
	/** Asks a spoken question in the chat (persisting it as typed questions are). */
	ask: (text: string) => Promise<void>;
	/** Something the window shows changed. */
	changed: () => void;
	/** The voice settings changed (only answer me, after enrolling). */
	saveVoice: (next: VoiceSettings) => void;
	/** The conversation went quiet after an answer was spoken: nobody is waiting. */
	idle?: () => void;
	/** A conversation started. */
	started?: () => void;
	/** The call word was heard: the chat has to show, with its composer, for the conversation to open. */
	called?: () => void;
	/** It wasn't called after all: takes back the last `asked` questions and their answers. */
	takeBack?: (asked: number) => Promise<void>;
	/** Plugin ids → names, for "Checking OnTrack." */
	names?: () => Record<string, string>;
	log?: (line: string) => void;
	/** The voice log (src/voicelog.ts): what was heard, decided and said, and the timings. */
	record?: (event: VoiceLogEvent) => void;
	/** Keeps the microphone's audio of a conversation (src/voicelog.ts's VoiceAudio), when the person switched that on. */
	audio?: { open(session: string): void; write(pcm: Int16Array): void; close(): void; readonly file: string | null };
	/**
	 * Gets the answering model ready as a conversation starts (a local model loads on its first
	 * request, half a minute for a large one): resolves with how long it took, or null when there's
	 * nothing to warm.
	 */
	warm?: () => Promise<{ ms: number } | null>;
};

/** A microphone chunk this late after the one before means audio was held up on the way (the network). */
const LATE_MS = 250;

type Live = {
	session: string;
	engine: VoiceEngine | null;
	pending: Int16Array[];
	failed: boolean;
	turns: number;
	/** Microphone chunks since the last turn: how many, how many came late, and the longest wait for one. */
	mic: { last: number; chunks: number; late: number; maxGapMs: number };
	/** Clips sent to play, to tell how late their playback reports come. */
	clips: PlaybackClock;
	/** The call word opened it, the call that did, and what was asked since. */
	called: boolean;
	call: Call | null;
	asked: number;
};

type Enrolling = { session: string; clips: Float32Array[]; detector: import("./voice/turn").TurnDetector; chain: Promise<unknown>; saving: boolean };

export class Talk {
	private loaded: Promise<Loaded> | null = null;
	private ctx?: Context;
	/** The conversation on, if any. */
	private live: Live | null = null;
	private enrolling: Enrolling | null = null;
	/** What the strip shows. */
	private view: Omit<ComposerVoice, "label"> = {};
	private noteTimer: ReturnType<typeof setTimeout> | null = null;
	private noteTurn: number | null = null;
	private told = new Set<string>();
	/** Recording and trying the call word (its own page). */
	readonly callWord: CallWord;
	/** Listening for it while no conversation is on. */
	readonly standby: Standby;
	/** The call word was just heard: the conversation it opens hasn't started yet. */
	private call: Call | null = null;
	private callWordParts: ReturnType<typeof loadCallWord> | null = null;

	constructor(private readonly o: TalkOptions) {
		const load = () => {
			this.callWordParts ??= this.runtime().then(loadCallWord);
			this.callWordParts.catch(() => (this.callWordParts = null));
			return this.callWordParts;
		};
		this.standby = new Standby({
			dir: o.dir,
			...CHAT,
			settings: o.settings,
			saved: () => this.callWord.saved,
			hasVoiceprint: () => this.hasVoiceprint,
			load,
			called: (call) => {
				this.call = call;
				o.called?.();
			},
			changed: o.changed,
			...(o.log ? { log: o.log } : {}),
			...(o.record ? { record: o.record } : {}),
		});
		this.callWord = new CallWord({
			dir: o.dir,
			settings: o.settings,
			hasVoiceprint: () => this.hasVoiceprint,
			voiceprint: async () => (await import("./voice/speaker")).loadVoiceprint(o.dir)?.v ?? null,
			load,
			changed: o.changed,
			recorded: () => this.standby.sync(this.ctx, true),
			...(o.log ? { log: o.log } : {}),
			...(o.record ? { record: o.record } : {}),
		});
	}

	/** The voice is answering: thinking, speaking or waiting for the person (the agent isn't idle). */
	get speaking() {
		return !!this.live && !!this.view.state && this.view.state !== "listening" && this.view.state !== "holding";
	}

	/** The person is talking: a request may be on its way. */
	get hearing() {
		return !!this.live && this.heard;
	}
	private heard = false;

	/** The chat composer's voice, when voice is on and ToolBelt takes it. */
	composer(ctx: Context | undefined): ComposerVoice | undefined {
		if (!ctx?.capabilities.has("ui.voice") || !this.o.settings().on) return undefined;
		return { label: "Talk", ...(this.live ? this.view : {}) };
	}

	/** The enrollment composer's voice. */
	enrollComposer(): ComposerVoice {
		const e = this.enrolling;
		const n = e?.clips.length ?? 0;
		return { only: true, label: "Record", ...(e ? { state: "listening" as const, hint: e.saving ? "Saving your voice…" : `Read sentence ${n + 1} of ${ENROLL_SENTENCES.length}` } : {}) };
	}

	/** Which sentence enrollment is on (0-based; the length when done), or null when not recording. */
	enrollStep(): number | null {
		return this.enrolling ? this.enrolling.clips.length : null;
	}

	get hasVoiceprint() {
		return existsSync(join(this.o.dir, "voiceprint.json"));
	}

	/** The SDK's voice handlers. */
	handlers = {
		start: (start: VoiceStart, ctx: Context) => this.start(start, ctx),
		audio: (session: string, pcm: Int16Array) => this.audio(session, pcm),
		played: (p: VoicePlayed) => {
			const live = this.live;
			if (live?.session !== p.session) return;
			// How long after the clip should have ended the device said so: the delay of the network and
			// the device's buffer, both ways.
			const c = live.clips.done(p.clip, p.outcome);
			if (c) this.o.record?.({ e: "played", session: p.session, clip: p.clip, outcome: p.outcome, ...c });
			live.engine?.played(p.clip, p.outcome);
		},
		mute: (session: string, on: boolean) => {
			if (this.live?.session !== session) return;
			// In the log, so a conversation that went quiet shows whether the person muted it.
			this.o.record?.({ e: on ? "mute" : "unmute", session });
			this.live.engine?.mute(on);
		},
		stop: (session: string, reason: VoiceStopReason) => this.stopped(session, reason),
		standby: (state: VoiceStandbyState, until: number | undefined) => this.standby.state(state, until),
	};

	/** The plugin started: from here on ToolBelt can be asked to listen for the call word. */
	begin(ctx: Context) {
		this.ctx = ctx;
		this.standby.sync(ctx);
	}

	/** "Wasn't for you": the call word was heard in something else. Ends the conversation and takes back what came of it. */
	async notCalled() {
		const live = this.live;
		if (!live?.called || !this.ctx) return;
		// With what decided the call, so the log shows which ones were wrong.
		this.o.record?.({ e: "wake-wrong", session: live.session, ...(live.call ? { score: round(live.call.score, 3), cutoff: round(live.call.cutoff, 3), ...(live.call.voice ? { voice: round(live.call.voice.score, 3) } : {}) } : {}), asked: live.asked });
		this.ctx.voice.end(live.session);
		this.stopped(live.session, "person");
		if (live.asked) await this.o.takeBack?.(live.asked);
	}

	/** "That was me": answers the turn the voice check refused last. */
	overrule() {
		if (this.noteTurn !== null) this.live?.engine?.overrule(this.noteTurn);
		this.note(undefined);
	}

	/** The voice settings changed: the engine on takes them at once. */
	updated() {
		const s = this.o.settings();
		this.live?.engine?.update({ ...engineConfig(s.tuned, s.phrases), longWaitMs: s.longWait, idleCloseMs: s.idle * 1000, onlyMe: s.onlyMe && this.hasVoiceprint, ...(this.live.called ? CALLED : {}) });
		this.standby.sync();
		if (!s.on && this.live && this.ctx) this.ctx.voice.end(this.live.session);
	}

	/** Forgets the voiceprint (and stops checking for it). */
	async forget() {
		const l = await this.load().catch(() => null);
		if (l) l.speaker.deleteVoiceprint(this.o.dir);
		await this.callWord.forgetVoice().catch((e: Error) => this.o.log?.(`call word: ${e.message}`));
		this.live?.engine?.setVoiceprint(null);
		this.o.saveVoice({ ...this.o.settings(), onlyMe: false });
	}

	close() {
		if (this.live && this.ctx) this.ctx.voice.end(this.live.session);
		this.live?.engine?.close();
		this.live = null;
		this.enrolling = null;
		this.callWord.close();
		this.standby.close();
	}

	/** onnxruntime and where the models are; the models themselves load as they're needed. */
	private async runtime() {
		const runtime = await import("./voice/runtime");
		const pkg = join(this.o.payload, "onnxruntime-node");
		await runtime.loadRuntime({ models: join(this.o.payload, "models"), ...(existsSync(pkg) ? { onnxruntime: pkg } : {}) });
	}

	private load(): Promise<Loaded> {
		this.loaded ??= (async () => {
			await this.runtime();
			const [engine, turn, speaker, speech, controller, phrases] = await Promise.all([import("./voice/engine"), import("./voice/turn"), import("./voice/speaker"), import("./voice/speech"), import("./voice/controller"), import("./voice/phrases")]);
			const smart = await turn.SmartTurn.load();
			const encoder = await speaker.SpeakerEncoder.load().catch((e) => (this.o.log?.(`voice: no speaker model (${(e as Error).message})`), null));
			// Without the turn classifier the word rules decide alone.
			const intent = await import("./voice/intent").then((m) => m.IntentModel.load()).catch((e) => (this.o.log?.(`voice: no turn classifier (${(e as Error).message})`), null));
			return { engine, turn, speaker, speech, phrases: new phrases.OwnPhrases(), controller, smart, encoder, intent, vad: () => turn.SileroVad.load() };
		})();
		this.loaded.catch(() => (this.loaded = null));
		return this.loaded;
	}

	private async start(start: VoiceStart, ctx: Context) {
		this.ctx = ctx;
		if (start.standby) {
			// The conversation's models too, so the answer to a call doesn't wait for them.
			void this.load().catch(() => {});
			return this.standby.start(start.session, start.via);
		}
		if (start.composer === ENROLL_COMPOSER) return this.startEnrolling(start.session, ctx);
		if (start.composer === WAKE_COMPOSER) return this.callWord.start(start.session, ctx);
		this.live?.engine?.close();
		const live: Live = { session: start.session, engine: null, pending: [], failed: false, turns: 0, mic: { last: 0, chunks: 0, late: 0, maxGapMs: 0 }, clips: new PlaybackClock(), called: !!start.called, call: this.call, asked: 0 };
		this.call = null;
		this.live = live;
		// From the first chunk, so the recording and the log's `audioMs` cover what arrives while the models load.
		const kept = this.o.settings();
		if (engineConfig(kept.tuned, kept.phrases).recordAudio) this.o.audio?.open(live.session);
		else this.o.audio?.close();
		this.view = { state: "listening" };
		if (live.called) {
			const heardMs = this.standby.handOver((pcm) => this.audio(live.session, pcm));
			this.o.record?.({ e: "called", session: live.session, heardMs });
			this.note(undefined);
		}
		this.o.started?.();
		this.o.changed();
		try {
			const l = await this.load();
			const s = this.o.settings();
			const server = await this.o.server();
			const models = await l.speech.speechModels(server).catch(() => ({ stt: [] as string[], tts: [] as string[] }));
			const stt = s.stt || l.speech.pickStt(models.stt);
			const tts = s.tts || l.speech.pickTts(models.tts);
			if (!stt || !tts) throw new Error(`Talking needs a speech-to-text and a text-to-speech model on your model server (${server.url}). In oMLX, add Parakeet and Kokoro.`);
			const voice = s.voice || l.speech.pickVoice(await l.speech.voices(server, tts));
			const english = l.speech.englishVoice(voice);
			const voiceprint = s.onlyMe ? l.speaker.loadVoiceprint(this.o.dir) : null;
			if (this.live !== live) return;
			this.o.record?.({ e: "start", session: live.session, ...(this.o.audio?.file ? { audio: this.o.audio.file } : {}), stt, tts, voice, speed: s.speed, onlyMe: !!voiceprint, longWaitMs: s.longWait, idleS: live.called ? CALLED.idleCloseMs! / 1000 : s.idle, called: live.called, tuned: s.tuned, config: engineConfig(s.tuned, s.phrases) });
			// The models answer their first request slowly (the server loads them): ask now, while the
			// person is still saying their first sentence.
			const warmed = (what: string) => (r: { ms: number } | null) => r && this.o.record?.({ e: "warm", session: live.session, what, ms: Math.round(r.ms) });
			const timed = async (run: () => Promise<unknown>) => {
				const t0 = performance.now();
				await run();
				return { ms: performance.now() - t0 };
			};
			void timed(() => l.speech.transcribe(server, new Float32Array(8000), stt)).then(warmed("stt"), () => {});
			void timed(() => l.speech.speak(server, "Hi.", tts, { voice, onAudio: () => {} })).then(warmed("tts"), () => {});
			void this.o.warm?.().then(warmed("model"), (e: Error) => this.o.record?.({ e: "error", session: live.session, text: `warming the model: ${e.message}` }));
			// The conversation controller needs a decision model on the server; without one the engine
			// goes by its rules, and the log says so.
			const tuned = engineConfig(s.tuned, s.phrases);
			const decider = tuned.controller ? await l.controller.decisionModel(server).catch(() => null) : null;
			if (tuned.controller) this.o.record?.({ e: "controller", session: live.session, model: decider });
			if (decider) void timed(() => l.controller.serverController(server, decider).decide({ history: [], doing: { kind: "idle" }, said: "Hello." })).then(warmed("controller"), () => {});
			// The speed is read for each phrase, so a change in the settings is heard at the next one.
			const speed = () => this.o.settings().speed;
			const speak: Synthesize = (text, o) => l.speech.speak(server, text, tts, { voice, speed: speed(), signal: o.signal, onAudio: o.onAudio });
			const sound = () => JSON.stringify([server.url, tts, voice, speed()]);
			live.engine = new l.engine.VoiceEngine({
				vad: await l.vad(),
				smart: l.smart,
				speech: {
					transcribe: (audio) => l.speech.transcribe(server, audio, stt, { prompt: VOCABULARY }),
					speak,
					own: async (text, o) => {
						const t0 = performance.now();
						const said = await l.phrases.say(sound(), text, speak, o);
						if (said) this.o.record?.({ e: "phrase", session: live.session, text, ready: said.ready, ms: Math.round(performance.now() - t0) });
					},
					speakable: (text) => l.speech.speakable(text, { english }),
				},
				answer: (text, o) => this.answer(text, o),
				out: (m) => this.out(live.session, m),
				config: { ...engineConfig(s.tuned, s.phrases), longWaitMs: s.longWait, idleCloseMs: s.idle * 1000, onlyMe: !!voiceprint, ...(live.called ? CALLED : {}) },
				...(l.encoder ? { speaker: { encoder: l.encoder, voiceprint: voiceprint?.v ?? null } } : {}),
				names: this.o.names?.() ?? {},
				...(l.intent ? { intent: l.intent } : {}),
				...(decider ? { controller: l.controller.serverController(server, decider) } : {}),
			});
			for (const p of live.pending) live.engine.push(p);
			live.pending = [];
			// Its own phrases, made while nothing else needs the model server.
			const { engine } = live;
			const now = sound();
			void timed(async () => {
				const r = await l.phrases.prepare(now, engine.ownPhrases(), speak, { free: () => engine.quiet, wanted: () => this.live === live && sound() === now });
				if (r.made || r.failed) this.o.record?.({ e: "phrases", session: live.session, ...r });
			});
		} catch (e) {
			live.failed = true;
			ctx.toast((e as Error).message, "error");
			this.o.log?.(`voice: ${(e as Error).message}`);
			ctx.voice.end(live.session);
			if (this.live === live) this.live = null;
			this.o.changed();
		}
	}

	private audio(session: string, pcm: Int16Array) {
		if (this.standby.owns(session)) return void this.standby.audio(pcm);
		if (this.enrolling?.session === session) return this.enrollAudio(pcm);
		if (this.callWord.owns(session)) return void this.callWord.audio(pcm);
		const live = this.live;
		if (live?.session !== session || live.failed) return;
		// Chunks come evenly from the microphone: one that arrives late was held up on the way.
		const now = performance.now();
		const m = live.mic;
		if (m.last) {
			const gap = now - m.last;
			if (gap > m.maxGapMs) m.maxGapMs = gap;
			if (gap > LATE_MS) m.late++;
		}
		m.last = now;
		m.chunks++;
		this.o.audio?.write(pcm);
		if (live.engine) live.engine.push(pcm);
		else if (live.pending.length < 300) live.pending.push(pcm); // about 18 s while the models load
	}

	private stopped(session: string, reason: VoiceStopReason) {
		if (this.standby.owns(session)) return this.standby.stopped(session, reason);
		if (this.enrolling?.session === session) {
			this.enrolling = null;
			this.o.changed();
			return;
		}
		if (this.callWord.owns(session)) return this.callWord.stopped(session, reason);
		if (this.live?.session !== session) return;
		this.o.log?.(`voice: session ended (${reason})`);
		this.o.record?.({ e: "end", session, reason, turns: this.live.turns });
		this.o.audio?.close();
		this.live.engine?.close();
		this.live = null;
		this.view = {};
		this.note(undefined);
		this.o.changed();
	}

	/** What the engine says: the strip, audio, the chat. */
	private out(session: string, m: EngineOut) {
		const ctx = this.ctx;
		if (!ctx || this.live?.session !== session) return;
		switch (m.type) {
			case "state": {
				const was = this.view.state;
				this.heard = !!m.hearing;
				if (was !== m.state) this.o.record?.({ e: "state", session, state: m.state, ...(m.hint ? { hint: m.hint } : {}) });
				this.view = { ...this.view, state: m.state, words: m.words, hint: m.hint };
				// Back to listening after an answer was spoken: the agent can tidy up now.
				if (m.state === "listening" && (was === "speaking" || was === "thinking" || was === "waiting")) this.o.idle?.();
				if (!m.words) delete this.view.words;
				if (!m.hint) delete this.view.hint;
				this.o.changed();
				break;
			}
			case "play": {
				this.live.clips.sent(m.clip, m.pcm.length, m.rate, m.local);
				ctx.voice.play(session, m.clip, m.pcm, { rate: m.rate, last: m.last });
				break;
			}
			case "flush":
				this.live.clips.flush();

				ctx.voice.flush(session);
				break;
			case "cut":
				this.o.record?.({ e: "cut", session, turn: m.turn, spoken: m.spoken });
				this.o.session.chat.cut(m.spoken);
				this.o.changed();
				break;
			case "ignored":
				this.o.record?.({ e: "ignored", session, turn: m.turn, reason: m.reason, text: m.text });
				this.noteTurn = m.reason === "not-me" ? m.turn : null;
				this.note(m.reason === "not-me" ? { text: "Not your voice", action: { id: HEARD, label: "That was me" } } : { text: `Not answered: “${m.text.slice(0, 40)}”` });
				break;
			case "end":
				ctx.voice.end(session);
				this.stopped(session, "person");
				break;
			case "turn": {
				const t = m.summary;
				const live = this.live;
				live.turns++;
				const mic = live.mic;
				this.o.record?.({ e: "turn", session, ...t, speechSeconds: round(t.speechSeconds, 2), sttMs: Math.round(t.sttMs), firstPhraseMs: ms(t.firstPhraseMs), firstAudioMs: ms(t.firstAudioMs), ...(t.speaker ? { speaker: { score: round(t.speaker.score, 2), threshold: round(t.speaker.threshold, 2) } } : {}), mic: { chunks: mic.chunks, late: mic.late, maxGapMs: Math.round(mic.maxGapMs) } });
				live.mic = { last: mic.last, chunks: 0, late: 0, maxGapMs: 0 };
				this.o.log?.(`voice turn ${t.id}: ${t.heard}${t.continues ? ` (continues ${t.continues})` : ""}, ${t.speechSeconds.toFixed(1)} s of speech, ${t.sttReused ? "words from the pause" : `speech-to-text ${Math.round(t.sttMs)} ms`}${t.speaker ? `, voice ${t.speaker.score.toFixed(2)} (needs ${t.speaker.threshold.toFixed(2)})` : ""}, first phrase ${fmt(t.firstPhraseMs)}, first sound ${fmt(t.firstAudioMs)}${t.interrupted ? `, cut short (${t.endedBy})` : ""}`);
				break;
			}
			case "error":
				if (!this.told.has(m.text)) {
					this.told.add(m.text);
					ctx.toast(m.text, "error");
				}
				this.o.log?.(`voice: ${m.text}`);
				this.o.record?.({ e: "error", session, text: m.text });
				break;
			case "step":
				this.o.record?.({ e: "step", session, turn: m.turn, step: m.step, ...(m.plugin ? { plugin: m.plugin } : {}), ...(m.kind ? { kind: m.kind } : {}), ...(m.ms !== undefined ? { ms: m.ms } : {}) });
				break;
			case "trace":
				this.o.record?.({ e: m.e, session, ...m.data });
				break;
			case "heard":
				// A continuation is asked again whole, in place of what it continues.
				if (m.continues === undefined) this.live.asked++;
				if (this.live.called && this.live.asked === 2) this.note(undefined);
				break;
		}
	}

	/** A short note above the strip, for a few seconds. */
	private note(note: ComposerVoice["note"]) {
		if (this.noteTimer) clearTimeout(this.noteTimer);
		this.noteTimer = null;
		if (note) {
			this.view = { ...this.view, note };
			this.noteTimer = setTimeout(() => this.note(undefined), 5000);
		} else {
			delete this.view.note;
			this.noteTurn = null;
			// Until the second question it's easy to say that it wasn't called at all.
			if (this.live?.called && this.live.asked < 2) this.view = { ...this.view, note: { text: "Heard your call word", action: { id: NOT_CALLED, label: "Wasn't for you" } } };
		}
		this.o.changed();
	}

	/**
	 * The engine's answer stream: the question goes to the agent like a typed one, and its answer
	 * comes back as it streams (text, tool calls, approvals being waited for). Aborting stops the
	 * agent. A continuation takes back the question it continues, so the chat shows it whole.
	 */
	private async *answer(text: string, o: { signal: AbortSignal; continues: boolean }): AsyncGenerator<AnswerEvent> {
		const session = this.o.session;
		if (session.busy) {
			session.stop();
			for (let i = 0; i < 60 && session.busy; i++) await sleep(50);
			if (session.busy) return;
		}
		if (o.continues) session.chat.retract();
		const queue: AnswerEvent[] = [];
		let wake: (() => void) | null = null;
		let done = false;
		let waiting = false;
		let said = false;
		const push = (e: AnswerEvent) => (queue.push(e), wake?.());
		const unlisten = session.listen((u: SessionUpdate) => {
			if (u.sessionUpdate === "agent_message_chunk") {
				const c = (u as { content?: { type?: string; text?: string } }).content;
				if (c?.type === "text" && c.text) push({ kind: "text", text: c.text });
			} else if (u.sessionUpdate === "tool_call") {
				const input = (u as { rawInput?: { plugin?: unknown } }).rawInput;
				push({ kind: "tool", ...(typeof input?.plugin === "string" ? { plugin: input.plugin } : {}) });
			}
			// The agent summarizes the chat before it can answer.
			const compacting = (u as { _meta?: { toolbelt?: { compacting?: unknown } } })._meta?.toolbelt?.compacting;
			if (typeof compacting === "boolean") push({ kind: "catching-up", on: compacting });
		});
		const stop = () => session.stop();
		o.signal.addEventListener("abort", stop);
		const asked = this.o.ask(text).finally(() => {
			done = true;
			wake?.();
		});
		try {
			for (;;) {
				// ToolBelt may be waiting for the person to allow a change (the chat knows).
				if (session.chat.waiting !== waiting) {
					waiting = session.chat.waiting;
					yield { kind: "waiting", on: waiting };
				}
				const next = queue.shift();
				if (next) {
					if (next.kind === "text") said = true;
					yield next;
					continue;
				}
				if (done || o.signal.aborted) break;
				await Promise.race([new Promise<void>((r) => (wake = r)), sleep(300)]);
				wake = null;
			}
			if (waiting) yield { kind: "waiting", on: false };
		} finally {
			unlisten();
			o.signal.removeEventListener("abort", stop);
		}
		await asked;
		// It couldn't answer (the agent didn't start, ToolBelt is out of reach): say why, since the
		// person may not be looking at the screen.
		if (!said && !o.signal.aborted && session.problem) yield { kind: "text", text: spokenProblem(session.problem.text) };
	}

	// ── enrollment ──
	private async startEnrolling(session: string, ctx: Context) {
		try {
			const l = await this.load();
			if (!l.encoder) throw new Error("The voice model for “Only answer me” isn't in this plugin's package.");
			const detector = new l.turn.TurnDetector(await l.vad(), l.smart, { stopMs: 300, maxSilenceMs: 1200 });
			this.enrolling = { session, clips: [], detector, chain: Promise.resolve(), saving: false };
		} catch (e) {
			ctx.toast((e as Error).message, "error");
			ctx.voice.end(session);
		}
		this.o.changed();
	}

	private enrollAudio(pcm: Int16Array) {
		const e = this.enrolling!;
		const f = new Float32Array(pcm.length);
		for (let i = 0; i < pcm.length; i++) f[i] = pcm[i]! / 32768;
		e.chain = e.chain.then(async () => {
			if (this.enrolling !== e || e.saving) return;
			for (const ev of await e.detector.push(f)) {
				// A sentence read: at least a second and a half of speech.
				if (ev.kind !== "turn-end" || ev.speechMs < 1500) continue;
				e.clips.push(ev.audio);
				this.o.changed();
				if (e.clips.length >= ENROLL_SENTENCES.length) return this.finishEnrolling(e);
			}
		});
	}

	private async finishEnrolling(e: Enrolling) {
		e.saving = true;
		this.o.changed();
		const ctx = this.ctx!;
		try {
			const l = await this.load();
			const vp = await l.speaker.enroll(l.encoder!, e.clips);
			l.speaker.saveVoiceprint(this.o.dir, vp);
			this.live?.engine?.setVoiceprint(Float32Array.from(vp.vector));
			this.o.saveVoice({ ...this.o.settings(), onlyMe: true });
			ctx.toast(vp.selfSimilarity < 0.6 ? "Your voice is saved, but the three sentences sounded quite different. Record again somewhere quieter if it misses you." : "Your voice is saved. The assistant answers only you now.", vp.selfSimilarity < 0.6 ? "default" : "success");
			const callWord = await this.callWord.voiceChanged(Float32Array.from(vp.vector)).catch(() => null);
			if (callWord) ctx.toast(callWord, "default");
		} catch (err) {
			ctx.toast(`Couldn't save your voice: ${(err as Error).message}`, "error");
		}
		ctx.voice.end(e.session);
		if (this.enrolling === e) this.enrolling = null;
		this.o.changed();
	}
}

/** Names speech-to-text should expect. */
const VOCABULARY = "ToolBelt, OnTrack, Upkeep, Processes, Homebrew, npm, Bun, Tailscale, oMLX";
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const round = (n: number, digits: number) => Math.round(n * 10 ** digits) / 10 ** digits;
const ms = (n: number | null) => (n === null ? null : Math.round(n));
const fmt = (ms: number | null) => (ms === null ? "—" : `${Math.round(ms)} ms`);
