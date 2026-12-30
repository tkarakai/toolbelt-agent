// One spoken conversation: microphone audio in (16 kHz), turn detection, speech-to-text, the voice
// check, and the answer spoken back sentence by sentence. Detachable: it imports nothing of the
// plugin's chat, session or UI, and talks only through `EngineOut` messages and the `answer`
// stream it's given, so it could run in a process of its own (a separate voice plugin).
//
// How it behaves (tuned in the voice lab, E02, E11, E13):
// - Listening never stops: replies run beside turn detection, so it notices you at once.
// - Talking over it stops it once you've spoken bargeInMs (or said a request, once transcribed),
//   while an "mm-hmm", a cough or someone else's voice lets it go on at full volume. (It used to
//   duck the voice meanwhile; every sound did that, its own echo too, and hid what it said.)
// - Picking up again before its reply could be heard ("…property tax please. What" + "is it
//   about?") drops the first reply: both parts are answered as one.
// - Fillers, backchannels, lone words and cut-off fragments get no answer; "stop" just stops.
// - With a voiceprint, turns that don't sound like you get no answer ("stop" works for anyone).
// - After `idleCloseMs` of quiet the conversation ends itself, on the wall clock: also when the
//   microphone's audio stops arriving (a hidden window), mid-turn or muted.
import type { VoiceState } from "@toolbelt/sdk";
import { concat, resample } from "./audio.ts";
import { cosine, type SpeakerEncoder, trimSilence } from "./speaker.ts";
import { decide } from "./decide.ts";
import type { IntentClassifier } from "./intent.ts";
import { heardFrom, type Controller, type Decision, type Doing } from "./controller.ts";
import { echoes, heardAs, normalizeWords, PhraseSplitter, type Heard } from "./text.ts";
import { speakable } from "./speakable.ts";
import { type PauseRecord, type SileroVad, type SmartTurn, TurnDetector } from "./turn.ts";

export type EngineConfig = {
	/** Don't answer fillers, backchannels, lone words, fragments (heardAs). */
	ignoreNoise: boolean;
	/** Tell what a turn is by its meaning with the on-device turn classifier (intent.ts), not only the word rules. */
	classify: boolean;
	/** Only answer turns that match the voiceprint. */
	onlyMe: boolean;
	speakerThreshold: number;
	/** Joining a turn you continue within this long after it was judged finished. 0: off. */
	resumeMs: number;
	/** End the conversation after this much quiet. 0: never. */
	idleCloseMs: number;
	/** …or after this much, until something was said to it: it was called by mistake. 0: as `idleCloseMs`. */
	firstCloseMs: number;
	/** Only what's said to it, and its answers, count against the quiet: not the TV, or people talking to each other. */
	idleBySpoken: boolean;
	/** Shows how long is left for the last of the quiet. 0: never. */
	countdownMs: number;
	/** Says that it stops listening before it ends the conversation. */
	goodbye: boolean;
	/** Silence before Smart Turn is asked. */
	stopMs: number;
	maxSilenceMs: number;
	/** The longest wait, when it's clearly mid-sentence. */
	longWaitMs: number;
	/**
	 * The conversation controller (controller.ts): a decision model on the model server judges each
	 * pause by the conversation, in place of "sounds finished", the word rules and the turn
	 * classifier: with it, none of those is used. Needs `EngineDeps.controller`; without it the
	 * rules stand.
	 */
	controller: boolean;
	/** Keep the microphone's audio of each conversation next to the voice log. Not the engine's doing: whoever feeds it audio writes it (talk.ts). */
	recordAudio: boolean;
	/** The wait when Smart Turn hesitates but the words are a whole sentence. */
	shortWaitMs: number;
	/**
	 * Say a short "One sec." (`ACKS`) when the agent's work will take a while and it hasn't said
	 * anything: as its second tool call starts, or after `ackAfterMs`. A single action is usually
	 * answered within about 4 s, so it gets no filler.
	 */
	ack: boolean;
	/** Quiet while the agent works before it says "One sec." (0: at the first check, about 0.1 s). */
	ackAfterMs: number;
	/** Say it as this tool call of the answer starts, when nothing was said yet (0: only by time). */
	ackTools: number;
	/** Quiet while the agent works before it says it's still on it, then between reminders (0: never). */
	stillFirstMs: number;
	stillAgainMs: number;
	/** Each thing the voice says of its own: off keeps it quiet. */
	sayStill: boolean;
	sayWaiting: boolean;
	sayCatchingUp: boolean;
	sayHere: boolean;
	sayQueued: boolean;
	sayWelcome: boolean;
	/** The person's own phrases for a kind (picked at random); none: the built-in ones. */
	phrases: Partial<Record<PhraseKind, string[]>>;
	/** A turn refused this recently is answered when the person asks "are you there?". */
	refusedRecentMs: number;
	/** Speech that ends this soon after the voice last played can still be its echo. */
	echoMs: number;
	/** Speech that starts this soon after a clip finished still counts as over the voice. */
	overMs: number;
	/** The first moments of the voice playing, while a phone's echo cancelling settles, and how few words over them get no answer. */
	firstPhraseMs: number;
	firstPhraseWords: number;
	/** How much of its own speech the voice keeps to know its sound, and how alike a turn must be (0–1) to be its echo. */
	ownSeconds: number;
	ownVoice: number;
	/**
	 * Talking over the voice stops it once you've spoken this long. Shorter speech ("yeah", "okay")
	 * leaves it playing until it's heard: a request then stops it, an acknowledgement lets it go on.
	 */
	bargeInMs: number;
	/** Still talking over it after a check that didn't stop it: checked again this often (0: once). */
	bargeInAgainMs: number;
	/** How alike a turn must sound to the voiceprint when it began over the voice (whose echo blurs it); the lower of this and `speakerThreshold`. */
	speakerOver: number;
	/** Words that match the voice's own are still the person's when the voice check scores this much (full-length speech; 0–1). */
	echoOverrule: number;
};

export const ENGINE_DEFAULTS: EngineConfig = {
	ignoreNoise: true,
	classify: true,
	onlyMe: false,
	speakerThreshold: 0.5,
	resumeMs: 2500,
	idleCloseMs: 30_000,
	firstCloseMs: 0,
	idleBySpoken: false,
	countdownMs: 0,
	goodbye: true,
	stopMs: 200,
	maxSilenceMs: 2500,
	longWaitMs: 4500,
	controller: false,
	recordAudio: false,
	shortWaitMs: 600,
	ack: true,
	ackAfterMs: 700,
	ackTools: 2,
	stillFirstMs: 15_000,
	stillAgainMs: 30_000,
	sayStill: true,
	sayWaiting: true,
	sayCatchingUp: true,
	sayHere: true,
	sayQueued: true,
	sayWelcome: true,
	phrases: {},
	refusedRecentMs: 20_000,
	echoMs: 2500,
	overMs: 300,
	firstPhraseMs: 2000,
	firstPhraseWords: 3,
	ownSeconds: 6,
	ownVoice: 0.6,
	bargeInMs: 1200,
	bargeInAgainMs: 500,
	speakerOver: 0.4,
	echoOverrule: 0.6,
};

/** The voice's own phrases: what each is for. */
export type PhraseKind = "ack" | "still" | "waiting" | "catchingUp" | "here" | "queued" | "listening" | "welcome";

/** What the answer stream says: text to speak as it's written, a tool starting, or an approval being waited for. */
export type AnswerEvent = { kind: "text"; text: string } | { kind: "tool"; plugin?: string } | { kind: "waiting"; on: boolean } | { kind: "catching-up"; on: boolean };
/** Answers a turn; aborting `signal` stops it. `continues`: this text joins the last turn's (whose answer was dropped). */
export type Answerer = (text: string, o: { signal: AbortSignal; continues: boolean }) => AsyncIterable<AnswerEvent>;

/** Speech on the model server (src/voice/speech.ts bound to the person's settings). */
export type Speech = {
	transcribe(audio16k: Float32Array): Promise<{ text: string; ms: number }>;
	speak(text: string, o: { signal: AbortSignal; onAudio: (chunk: Float32Array, rate: number) => void }): Promise<void>;
	/** Says one of the voice's own phrases ("One sec.") in one piece (phrases.ts); `speak` when left out. */
	own?: Speech["speak"];
	/** An answer's phrase as the voice should say it (speakable.ts, for the voice's language). */
	speakable?: (text: string) => string;
};

/** One turn, for the voice log: what was heard, what was made of it and why, and the timings. */
export type TurnSummary = {
	id: number;
	/** The words heard. */
	text?: string;
	/** Why it was heard as it was (the rule, or the controller's choice). */
	why?: string;
	/** Each pause in the turn: Smart Turn's probability, the words so far, the wait chosen and why. */
	pauses?: PauseRecord[];
	endReason: string;
	speechSeconds: number;
	silenceMs?: number;
	sttReused: boolean;
	sttMs: number;
	heard: Heard["kind"] | "not-me" | "echo";
	speaker?: { score: number; threshold: number };
	continues?: number;
	firstPhraseMs: number | null;
	firstAudioMs: number | null;
	interrupted: boolean;
	endedBy?: string;
	/** The speech began while the voice was playing (or just after). */
	over?: boolean;
	/** How much it sounded like the voice itself (0–1), when that was checked. */
	own?: number;
	/** Why it was taken for the voice's echo: its words, or its sound. */
	echoBy?: "words" | "voice";
	/** What the turn classifier made of it: the kind, how sure (0–1), how long it took. */
	intent?: { label: string; p: number; ms: number };
	/** What the conversation controller made of the last pause, and whether the turn went by it. */
	controller?: { label: string; p: number; ms: number; probabilities?: Record<string, number> };
	/** Its words matched the voice's, but the voice check said it was the person. */
	echoOverruled?: true;
	/** Talking over the voice: how often it was checked for stopping the voice. */
	bargeChecks?: number;
	/** While the agent worked on it: tool calls, the longest stretch with nothing said or playing (outside approval waits), reminders said, time waiting for an approval. */
	tools?: number;
	longestQuietMs?: number;
	stills?: number;
	waitedMs?: number;
};

export type EngineOut =
	/** What the strip shows: the state, the words heard so far in the person's turn, and a hint. */
	| { type: "state"; state: VoiceState; words?: string; hint?: string; hearing?: true }
	/** A turn got no answer (`turn`, so "That was me" can answer it when it was the voice check). */
	| { type: "ignored"; turn: number; reason: "not-me" | "noise"; text: string }
	/** The person's turn, as it goes to the agent; `continues`: it replaces the last turn (joined). */
	| { type: "heard"; turn: number; text: string; continues?: number }
	/** Audio to play: a clip is one phrase, in chunks; `last` on its final one. */
	| { type: "play"; clip: string; pcm: Int16Array; rate: number; last: boolean; /** One of the voice's own phrases, not the answer. */ local?: PhraseKind | "bye" }
	| { type: "flush" }
	/** What the person heard of an answer that was cut short (to mark the chat). */
	| { type: "cut"; turn: number; spoken: string }
	/** The conversation ended itself after quiet. */
	| { type: "end"; reason: "quiet" }
	| { type: "turn"; summary: TurnSummary }
	/** Anything else worth knowing afterwards, for the voice log: `e` names it. */
	| { type: "trace"; e: string; data: Record<string, unknown> }
	/** What happened while a turn was answered, for the voice log: a tool call, an approval wait starting or ending, the voice saying one of its own phrases. */
	| { type: "step"; turn: number; step: "tool" | "waiting" | "waited" | "catching-up" | "said"; plugin?: string; kind?: PhraseKind; ms?: number }
	| { type: "error"; text: string };

export type EngineDeps = {
	vad: Pick<SileroVad, "frame" | "reset">;
	smart: Pick<SmartTurn, "predict">;
	speech: Speech;
	answer: Answerer;
	out: (m: EngineOut) => void;
	config?: Partial<EngineConfig>;
	speaker?: { encoder: Pick<SpeakerEncoder, "embed">; voiceprint: Float32Array | null };
	/** Plugin ids → names ("ontrack" → "OnTrack"): a lone name is a request. */
	names?: Record<string, string>;
	/** The turn classifier; without it, the word rules alone decide. */
	intent?: IntentClassifier;
	/** The conversation controller, when the model server has a decision model. */
	controller?: Controller;
	/** Clock (tests). */
	now?: () => number;
};

type Live = {
	id: number;
	text: string;
	abort: AbortController;
	/** Audio-clock time the turn was judged over. */
	endClock: number;
	audio: Float32Array;
	done: boolean;
	/** When its reply first went out to be played. */
	audibleAt?: number;
	/** Phrases sent to be played, by clip, and which the device finished (`local`: the voice's own, not the answer). */
	/** What each clip says: `text` as spoken, `written` as the answer has it (the chat's, when cut). */
	phrases: Map<string, { text: string; written: string; played: boolean; local: boolean }>;
	/** The agent started acting (a tool call, an approval): a new request waits for it instead of cancelling it. */
	acting: boolean;
	/** Says something of the voice's own in this reply's turn (between its phrases). */
	say?: (text: string, kind: PhraseKind) => void;
	continues?: number;
	summary: TurnSummary;
};

const RATE = 16000;
// Echo and over-the-voice timings (the config's `echoMs`, `overMs`, `firstPhraseMs`, `ownSeconds`,
// `ownVoice`): the first moments after the voice starts playing are when a phone's echo cancelling
// hasn't settled, so the voice's own first words come back. With the speaker model, a clear echo of
// a synthetic voice scores 0.65–0.9, a faint or very short one 0.2–0.5, another voice 0.1–0.3, and
// a person talking over a loud echo up to 0.57: the 0.6 bar takes only clear echoes, so the person
// is never dropped for it.
const OUT_RATE = 24000;
/**
 * An answer's next phrase may end at a comma (rather than wait for its sentence's end) once the
 * audio already made would run out within this: the next phrase's first audio takes 0.05–0.2 s,
 * and the device's buffer about 0.1 s more. Phrases cut short sound like new sentences.
 */
const HURRY_MS = 1000;
/**
 * The quiet spell is measured on the wall clock, not by audio: a device whose microphone stops
 * reaching the plugin (a hidden window) leaves a turn half-heard forever and may never report the
 * goodbye played. With no audio for `idleCloseMs` it ends without a goodbye; mid-answer or at an
 * approval it waits `DEAF_BUSY_FACTOR` times as long. Muted, it ends after `MUTED_FACTOR` times the
 * quiet spell. A goodbye not reported played within `BYE_WAIT_MS` ends it anyway.
 */
const DEAF_BUSY_FACTOR = 4;
const MUTED_FACTOR = 10;
const BYE_WAIT_MS = 10_000;
/**
 * The answer's first phrase waits up to this for its sentence to end, rather than starting at its
 * first comma or colon: a first clause said on its own sounds like a sentence of its own (a break,
 * the pitch starting over). Counted from when that clause could have been said, so the voice starts
 * at most this much later. In the voice log, the rest of such a first sentence came within 0.4 s
 * for 49 of the 84 answers that broke there.
 */
const FIRST_SENTENCE_WAIT_MS = 400;

/** What it says when the agent starts working before it has said anything. */
export const ACKS = ["One sec.", "Give me a sec.", "Let me check.", "On it.", "Just a moment.", "Hang on.", "Let me look.", "One moment.", "Sure, one sec.", "Let me see.", "Bear with me.", "Okay, checking.", "Coming right up.", "Let me find out."];
/** While the agent is still working, after a quiet stretch (and when asked "are you still there?"). */
export const STILL = ["Still on it.", "Still working on it.", "Almost there.", "Hang on, still working.", "Bear with me, nearly done.", "Still going.", "Just a little longer."];
/** When ToolBelt waits for the person to allow something on a screen. */
export const WAITING = ["I need your OK on the screen.", "Tap Allow on the screen when you're ready.", "Waiting for your OK on the screen.", "Could you allow that on the screen?"];
/** When the agent has to summarize the conversation before it can answer (it takes a while). */
export const CATCHING_UP = ["Give me a moment, I'm catching up on our conversation.", "One moment, I'm going over our conversation so far.", "Bear with me, I'm tidying up my notes on this chat.", "Just a moment, I'm catching up on what we've covered."];
/** "Are you there?" while nothing is going on. */
export const HERE = ["I'm here.", "Yes, I'm listening.", "I'm here, go ahead.", "Still here."];
/** Before the conversation ends itself after quiet. */
export const BYE = "I'll stop listening for now.";
/** A request while the agent is in the middle of acting: it's done next. */
export const QUEUED = ["Okay, right after this.", "Got it, I'll do that next.", "Sure, after this one.", "Noted, that's next."];
/** "Hello? Listen!" while it talks: it stops and says it's listening. */
export const LISTENING = ["I'm listening.", "Sorry, go ahead.", "Go ahead, I'm listening.", "Okay, I'm listening."];
/** "Thanks" when it's done. */
export const WELCOME = ["You're welcome.", "Any time.", "Happy to help.", "My pleasure."];
export const PHRASES: Record<PhraseKind, readonly string[]> = { ack: ACKS, still: STILL, waiting: WAITING, catchingUp: CATCHING_UP, here: HERE, queued: QUEUED, listening: LISTENING, welcome: WELCOME };


export class VoiceEngine {
	config: EngineConfig;
	private readonly detector: TurnDetector;
	private chain: Promise<unknown> = Promise.resolve();
	private current: Live | null = null;
	private speaking = false;
	/** Clips sent and not reported played or stopped yet. */
	private outstanding = new Set<string>();
	/**
	 * Speech while the voice speaks or the agent works. Once it's long enough it's checked for
	 * stopping the voice (`nextMs` of speech), and again while it goes on; `done` when it can't.
	 */
	private tentative: { startClock: number; nextMs: number; checks: number; done?: boolean } | null = null;
	private speechStartAt = 0;
	/** The speech being heard began while the voice was playing. */
	private over = false;
	/** The speech being heard began over the goodbye. */
	private overBye = false;
	/** The goodbye finished while something was being heard: the end waits for what that turns out to be. */
	private byeDue = false;
	/** When the voice last went from quiet to playing. */
	private playingSince = -Infinity;
	/** The voice's own sound: its first seconds of speech, then their voiceprint. */
	private own: { audio: Float32Array[]; samples: number; vector: Float32Array | null; embedding: boolean } = { audio: [], samples: 0, vector: null, embedding: false };
	private turnId = 0;
	private closed = false;
	private lastActivity: number;
	/** When the microphone's audio last arrived (or the conversation started, or was muted or unmuted): wall clock. */
	private lastAudioAt: number;
	/** When the goodbye was sent to be said. */
	private byeAt = 0;
	/** It asked to end (`end`): once. */
	private ended = false;
	private idleTimer: ReturnType<typeof setInterval>;
	private lastAnswer = "";
	private words: string | undefined;
	private holding = false;
	private waiting = false;
	private catchingUp = false;
	private shown = "";
	/** Turns the voice check refused, for "That was me". */
	private refused = new Map<number, { text: string; audio: Float32Array; endClock: number; at: number }>();
	/** When a clip last finished playing (an echo of it can still arrive). */
	private lastPlayedAt = -Infinity;
	/** Words the voice said lately (its answer and its own phrases), to tell its echo from the person. */
	private said: { text: string; at: number }[] = [];
	/** Saying goodbye before ending after quiet: it ends once this clip has played. */
	private byeClip: string | null = null;
	/** Turns that began over the goodbye and aren't known yet to be the person or not. */
	private hearingOverBye = 0;
	/** A request made while the agent was acting: asked once it's done. */
	private queued: { id: number; text: string; audio: Float32Array; endClock: number; base: Omit<TurnSummary, "id" | "heard" | "firstPhraseMs" | "firstAudioMs" | "interrupted">; speaker: { score: number; threshold: number } | null } | null = null;
	private local: { n: number; abort: AbortController | null } = { n: 0, abort: null };
	private lastPicked = new Map<readonly string[], string>();
	/** The conversation's last lines ("Person: …", "Assistant: …"), for the controller. */
	private lines: string[] = [];

	constructor(private readonly d: EngineDeps) {
		this.config = { ...ENGINE_DEFAULTS, ...d.config };
		this.detector = new TurnDetector(d.vad, d.smart);
		this.applyTurnOptions();
		this.lastActivity = this.lastAudioAt = this.now();
		this.idleTimer = setInterval(() => this.checkIdle(), 1000);
		this.show();
	}

	private now() {
		return this.d.now?.() ?? Date.now();
	}

	/** One of `list`, never the one picked last from it. */
	pick(list: readonly string[]): string {
		const last = this.lastPicked.get(list);
		const choices = list.length > 1 ? list.filter((x) => x !== last) : list;
		const p = choices[Math.floor(Math.random() * choices.length)]!;
		this.lastPicked.set(list, p);
		return p;
	}

	/** A phrase of this kind, the person's own or the built-in ones; null when it's switched off. */
	phrase(kind: PhraseKind): string | null {
		const say = { ack: this.config.ack, still: this.config.sayStill, waiting: this.config.sayWaiting, catchingUp: this.config.sayCatchingUp, here: this.config.sayHere, queued: this.config.sayQueued, listening: this.config.sayHere, welcome: this.config.sayWelcome }[kind];
		if (!say) return null;
		const own = this.config.phrases[kind];
		return this.pick(own?.length ? own : PHRASES[kind]);
	}

	/** Every phrase of its own it may say as it's set up now, the likeliest first, to make them ahead (phrases.ts). */
	ownPhrases(): string[] {
		const c = this.config;
		const kinds: [PhraseKind, boolean][] = [["ack", c.ack], ["still", c.sayStill], ["welcome", c.sayWelcome], ["queued", c.sayQueued], ["here", c.sayHere], ["listening", c.sayHere], ["waiting", c.sayWaiting], ["catchingUp", c.sayCatchingUp]];
		return [...new Set([...kinds.filter(([, on]) => on).flatMap(([k]) => (c.phrases[k]?.length ? c.phrases[k]! : PHRASES[k])), BYE])];
	}

	/** Nobody is speaking or waiting for an answer. */
	get quiet() {
		return !this.busy && !this.detector.active;
	}

	private speaker(own: boolean): Speech["speak"] {
		const { speech } = this.d;
		return (own && speech.own) || speech.speak;
	}

	update(config: Partial<EngineConfig>) {
		this.config = { ...this.config, ...config };
		this.applyTurnOptions();
	}

	setVoiceprint(v: Float32Array | null) {
		if (this.d.speaker) this.d.speaker.voiceprint = v;
	}

	private applyTurnOptions() {
		const o = this.detector.o;
		o.stopMs = this.config.stopMs;
		o.maxSilenceMs = this.config.maxSilenceMs;
		o.adaptive = true;
		o.longWaitMs = this.config.longWaitMs;
		o.shortWaitMs = this.config.shortWaitMs;
		o.textCheck = (audio) => this.d.speech.transcribe(audio);
		o.judge = this.config.controller && this.d.controller ? (text) => this.judge(text) : undefined;
	}

	/** What the voice is doing as the person pauses, for the controller. */
	private doing(): Doing {
		const cur = this.current;
		if (this.over || this.outstanding.size) {
			const said = [...(cur?.phrases.values() ?? [])].filter((p) => p.played || this.outstanding.size).map((p) => p.text).join(" ");
			return { kind: "speaking", said: said || this.said.at(-1)?.text || "" };
		}
		return cur && !cur.done ? { kind: "working" } : { kind: "idle" };
	}

	/** The controller's view of the words at a pause: keep listening, or the turn is over. */
	private async judge(text: string) {
		const moment = { history: [...this.lines], doing: this.doing(), said: text };
		const t0 = performance.now();
		const d = await this.d.controller!.decide(moment).catch((e: Error) => (this.trace("judge", { ...moment, error: e.message, ms: Math.round(performance.now() - t0) }), null));
		if (!d) return null;
		const wait = d.label === "wait";
		this.trace("judge", { ...moment, label: d.label, p: d.p, probabilities: d.probabilities, ms: Math.round(d.ms), wait });
		return { wait, why: `controller: ${d.label} ${d.p.toFixed(2)}`, judged: d };
	}

	private line(who: "Person" | "Assistant", text: string, replace = false) {
		if (!text.trim()) return;
		if (replace && this.lines.at(-1)?.startsWith(`${who}:`)) this.lines.pop();
		this.lines.push(`${who}: ${text.replace(/\s+/g, " ").trim()}`);
		if (this.lines.length > 12) this.lines.splice(0, this.lines.length - 12);
	}

	/** Something is in flight or still audible. */
	private get busy() {
		return (!!this.current && !this.current.done) || this.speaking || this.outstanding.size > 0;
	}

	/** Microphone audio (16 kHz mono PCM16), in capture order. */
	push(pcm: Int16Array) {
		const f = new Float32Array(pcm.length);
		for (let i = 0; i < pcm.length; i++) f[i] = pcm[i]! / 32768;
		this.pushFloat(f);
	}

	pushFloat(chunk: Float32Array) {
		this.lastAudioAt = this.now();
		this.chain = this.chain.then(() => this.handleAudio(chunk)).catch((e) => this.d.out({ type: "error", text: String((e as Error)?.message ?? e) }));
	}

	/** The device finished a clip, or cut it short. */
	played(clip: string, outcome: "played" | "stopped") {
		this.outstanding.delete(clip);
		const phrase = this.current?.phrases.get(clip);
		if (phrase && outcome === "played") phrase.played = true;
		this.lastPlayedAt = this.now();
		if (clip === this.byeClip) {
			this.byeClip = null;
			// Something is being heard over the goodbye: if it's the person, the conversation goes on;
			// if it's the goodbye itself coming back through the microphone, it ends then (byeHeard).
			if (this.detector.active || this.hearingOverBye > 0) {
				this.byeDue = true;
				this.trace("bye", { step: "held: something is being heard" });
			} else this.endQuiet();
			return;
		}
		this.touch();
		this.show();
	}

	/** "That was me": answer a turn the voice check refused. */
	overrule(turn: number) {
		const r = this.refused.get(turn);
		if (!r || this.closed) return;
		this.refused.delete(turn);
		void this.accept(++this.turnId, r.text, r.audio, r.endClock, { endReason: "overruled", speechSeconds: r.audio.length / RATE, sttReused: true, sttMs: 0 }, null);
	}

	/** Speech while the voice plays (or just after) that is mostly its own words. `over`: it began while the voice played. */
	private echo(text: string, over: boolean): boolean {
		const now = this.now();
		if (!over && !this.outstanding.size && now - this.lastPlayedAt > this.config.echoMs) return false;
		this.said = this.said.filter((s) => now - s.at < 60_000);
		const said = [...this.said.map((s) => s.text), ...[...(this.current?.phrases.values() ?? [])].map((p) => p.text)].join(" ");
		return echoes(text, said, { over });
	}

	/** Keeps the voice's first seconds of speech, then makes their voiceprint: what its echo sounds like. */
	private hearOwn(chunk: Float32Array, rate: number) {
		const o = this.own;
		const encoder = this.d.speaker?.encoder;
		if (!encoder || o.vector || o.embedding) return;
		const c = rate === RATE ? chunk : resample(chunk, rate, RATE);
		o.audio.push(c);
		o.samples += c.length;
		if (o.samples < this.config.ownSeconds * RATE) return;
		o.embedding = true;
		void encoder
			.embed(concat(o.audio))
			.then((r) => (o.vector = r.vector))
			.catch(() => {})
			.finally(() => {
				o.audio = [];
				o.embedding = false;
				if (!o.vector) o.samples = 0; // try again with the next speech
			});
	}

	/** How much this speech sounds like the voice itself, once its sound is known (null: can't tell). */
	private async ownScore(audio: Float32Array): Promise<number | null> {
		const encoder = this.d.speaker?.encoder;
		if (!encoder || !this.own.vector) return null;
		try {
			return cosine((await encoder.embed(audio)).vector, this.own.vector);
		} catch {
			return null; // too short to tell
		}
	}

	/** The voice's own sound, clearly: speech over it that is its echo, whatever words were made of it. */
	private isOwn(score: number | null) {
		return score !== null && score >= this.config.ownVoice;
	}

	/**
	 * The voice's last words the person has heard: what has played of the current answer (once it
	 * has started speaking), else the last answer. A "yeah" right after "Yes, I'm here." doesn't
	 * answer the question still to come.
	 */
	private lastHeard(): string {
		const said = [...(this.current?.phrases.values() ?? [])].filter((p) => !p.local);
		return said.length ? said.filter((p) => p.played).map((p) => p.text).join(" ") : this.lastAnswer;
	}

	/** Stops the reply in flight and whatever is playing. */
	/** For the voice log. */
	private trace(e: string, data: Record<string, unknown> = {}) {
		if (!this.closed) this.d.out({ type: "trace", e, data });
	}

	interrupt(reason: string) {
		const cur = this.current;
		this.trace("interrupt", { reason, turn: cur?.id, answering: !!cur && !cur.done, playing: this.outstanding.size, queued: this.queued?.text });
		if (cur && (!cur.done || this.outstanding.size)) {
			if (!cur.done) cur.abort.abort(reason);
			cur.summary.interrupted = true;
			cur.summary.endedBy ??= reason;
			const spoken = [...cur.phrases.values()].filter((p) => p.played && !p.local).map((p) => p.written).join(" ");
			this.d.out({ type: "cut", turn: cur.id, spoken });
		}
		this.local.abort?.abort();
		if (reason === "stop" || reason === "closed") this.queued = null;
		if (this.speaking || this.outstanding.size) this.d.out({ type: "flush" });
		this.speaking = false;
		this.outstanding.clear();
		this.show();
	}

	close() {
		if (this.closed) return;
		this.interrupt("closed");
		this.closed = true;
		clearInterval(this.idleTimer);
	}

	private endQuiet(why?: string) {
		this.byeDue = false;
		this.byeClip = null;
		if (this.closed || this.ended) return;
		this.ended = true;
		this.trace("bye", { step: "ended", ...(why ? { why } : {}) });
		this.d.out({ type: "end", reason: "quiet" });
	}

	/** What was heard over the goodbye wasn't the person (its echo, another voice, nothing): the end stands. */
	private byeHeard() {
		this.hearingOverBye = Math.max(0, this.hearingOverBye - 1);
		if (this.byeDue && !this.detector.active && !this.hearingOverBye) this.endQuiet();
	}

	private touch() {
		if (this.byeClip || this.byeDue) this.trace("bye", { step: "cancelled" });
		this.byeDue = false;
		this.hearingOverBye = 0;
		this.byeClip = null;
		this.lastActivity = this.now();
	}

	/** Something was said to it. */
	private spokenTo() {
		this.addressed = true;
		this.touch();
	}
	private addressed = false;
	/** When the speech began of the turns being made out now. */
	private judging = new Set<{ startAt: number }>();

	/** When it ends if it stays quiet. */
	private get deadline() {
		return this.lastActivity + (!this.addressed && this.config.firstCloseMs ? this.config.firstCloseMs : this.config.idleCloseMs);
	}

	/**
	 * The person muted the microphone, or unmuted it: no audio arrives meanwhile. A turn being heard
	 * is dropped, and the muted time doesn't count towards ending a quiet conversation (until it has
	 * been muted `MUTED_FACTOR` quiet spells).
	 */
	mute(on: boolean) {
		this.lastAudioAt = this.now();
		this.chain = this.chain.then(() => {
			this.muted = on;
			this.lastAudioAt = this.now();
			if (on) {
				this.detector.reset();
				this.tentative = null;
				this.holding = false;
				this.words = undefined;
			}
			this.touch();
			this.show();
		});
	}
	private muted = false;

	private checkIdle() {
		const ms = this.config.idleCloseMs;
		if (!ms || this.closed || this.ended) return;
		const now = this.now();
		// The goodbye was sent but the device never said it played (its playback stopped too).
		if (this.byeClip && !this.byeDue && now - this.byeAt >= BYE_WAIT_MS) return this.endQuiet("the goodbye wasn't reported played");
		const deaf = now - this.lastAudioAt;
		if (this.muted) {
			if (deaf >= ms * MUTED_FACTOR) this.endQuiet("muted");
			return;
		}
		// No microphone audio: a turn being heard can't finish and a goodbye may never be heard. An
		// answer in progress or an approval the person hasn't answered gets longer.
		if (deaf >= ms) {
			if ((!this.busy && !this.waiting) || deaf >= ms * DEAF_BUSY_FACTOR) this.endQuiet("no microphone audio");
			return;
		}
		this.show(); // the countdown
		if (this.busy || this.waiting) return;
		// Speech that began in time may be for it: it waits to know. By `idleBySpoken` only for that.
		const { deadline } = this;
		if (this.config.idleBySpoken ? (this.detector.active && this.speechStartAt <= deadline) || [...this.judging].some((t) => t.startAt <= deadline) : this.detector.active) return;
		if (now >= deadline) {
			this.lastActivity = Infinity; // once, until something happens again
			void this.sayBye();
		}
	}

	/** Says it stops listening, then ends once that has played (at once if it couldn't say it). */
	private async sayBye() {
		if (!this.config.goodbye) return this.endQuiet();
		const clip = `l${++this.local.n}`;
		this.byeClip = clip;
		this.byeAt = this.now();
		this.trace("bye", { step: "saying" });
		const started = await this.speakLocal(BYE, "bye", clip);
		// Unless something happened meanwhile (the person spoke), it ends without the goodbye.
		if (!started && this.byeClip === clip && !this.closed) this.endQuiet("the goodbye couldn't be said");
	}

	/** Tells the strip what's happening, when that changed. */
	private show() {
		if (this.closed) return;
		let state: VoiceState;
		if (this.detector.active) state = this.holding ? "holding" : "listening";
		else if (this.waiting) state = "waiting";
		else if (this.outstanding.size) state = "speaking";
		else if (this.busy) state = "thinking";
		else state = "listening";
		const helpful = state === "waiting" ? "Tap Allow or Deny" : state === "thinking" && this.catchingUp ? "Catching up on the conversation…" : undefined;
		const left = this.deadline - this.now();
		const hint = helpful ?? (state === "listening" && this.addressed && this.config.countdownMs && left > 0 && left <= this.config.countdownMs ? `Going to sleep in ${Math.ceil(left / 1000)} s` : undefined);
		const words = this.detector.active || this.holding ? this.words : undefined;
		const next = { type: "state" as const, state, ...(words ? { words } : {}), ...(hint ? { hint } : {}), ...(this.detector.active ? { hearing: true as const } : {}) };
		const key = JSON.stringify(next);
		if (key === this.shown) return;
		this.shown = key;
		this.d.out(next);
	}

	private async handleAudio(chunk: Float32Array) {
		if (this.closed) return;
		for (const e of await this.detector.push(chunk)) {
			if (e.kind === "speech-start") {
				// Speech over the goodbye may be the goodbye itself, heard by the microphone: it doesn't
				// keep the conversation going until it's known to be the person (respond).
				this.overBye = this.byeClip !== null || this.byeDue;
				if (this.overBye) {
					this.hearingOverBye++;
					this.lastActivity = this.now();
				} else if (!this.config.idleBySpoken) this.touch();
				this.speechStartAt = this.now();
				this.over = this.outstanding.size > 0 || this.speechStartAt - this.lastPlayedAt <= this.config.overMs;
				this.trace("speech", { step: "start", over: this.over, overBye: this.overBye, busy: this.busy, playing: this.outstanding.size, sincePlayedMs: Math.round(this.speechStartAt - this.lastPlayedAt) });
				if (this.busy) {
					this.tentative = { startClock: e.atMs, nextMs: this.config.bargeInMs, checks: 0 };
				} else this.tentative = null;
				this.holding = false;
			} else if (e.kind === "speech-confirmed") {
				// Carrying on with the turn just ended stops its answer at once. Talking over the voice
				// stops it after bargeInMs (below); talking while the agent works silently is decided once
				// the turn is heard (a check-in, a request to queue, or one that replaces it).
				const carriesOn = !!this.tentative && this.resumes(this.tentative.startClock, this.speechStartAt);
				const me = carriesOn ? await this.speakerScore(this.detector.currentAudio(), undefined, false) : null;
				this.trace("speech", { step: "confirmed", carriesOn, ...(me ? { speaker: me } : {}) });
				if (carriesOn && (!me || me.score >= me.threshold * 0.8)) this.interrupt("resumed");
			} else if (e.kind === "speech-cancel") {
				this.trace("speech", { step: "cancelled" });
				if (this.overBye) this.byeHeard();
				this.tentative = null;
			} else if (e.kind === "pause") {
				if (e.words?.text) this.words = e.words.text;
				this.holding = e.waitMs >= 1500;
				this.trace("pause", { p: e.prediction.probability, words: e.words?.text, verdict: e.words?.verdict, waitMs: e.waitMs, why: e.why, wordsMs: e.words ? Math.round(e.words.ms) : undefined, judging: !!(e.words?.text && this.detector.o.judge) });
			} else if (e.kind === "turn-end") {
				const t = this.tentative;
				this.tentative = null;
				this.holding = false;
				this.words = undefined;
				void this.respond(e.audio, {
					endReason: e.reason,
					silenceMs: e.silenceMs,
					endClock: e.atMs,
					startClock: t?.startClock ?? e.atMs - e.speechMs - e.silenceMs,
					transcript: e.transcript,
					pauses: e.pauses,
					startAt: this.speechStartAt,
					over: this.over,
					overBye: this.overBye,
					bargeChecks: t?.checks ?? 0,
					judged: e.judged as Decision | undefined,
				});
			}
		}
		// Long enough over the voice to be more than "yeah": it stops. A check that doesn't stop it (the
		// voice's echo blurs the voiceprint at first) is made again while the person keeps talking.
		const t = this.tentative;
		if (t && !t.done && this.outstanding.size > 0 && this.current?.audibleAt !== undefined && this.detector.voicedMs >= t.nextMs) {
			t.checks++;
			t.nextMs = this.detector.voicedMs + this.config.bargeInAgainMs;
			if (this.config.bargeInAgainMs <= 0) t.done = true;
			const audio = this.detector.currentAudio();
			const speaker = await this.speakerScore(audio, undefined, false);
			// Speech that began over an answer's first moments (before the phone's echo cancelling has
			// settled) is most likely its echo: without a voiceprint to say otherwise it waits until it's
			// heard; with one, it can stop the voice once those moments are over.
			const early = this.speechStartAt - this.playingSince < this.config.firstPhraseMs;
			let own: number | null = null;
			let outcome: string;
			if (early && !speaker) {
				t.done = true;
				outcome = "early, no voiceprint: waits for the words";
			} else if (early && this.now() - this.playingSince < this.config.firstPhraseMs) outcome = "the voice's first moments: not yet";
			else if (speaker && speaker.score < speaker.threshold * 0.8) outcome = "doesn't sound like the person";
			else if (this.isOwn((own = await this.ownScore(audio)))) outcome = "sounds like the voice itself";
			else outcome = "stops the voice";
			this.trace("barge", { check: t.checks, voicedMs: Math.round(this.detector.voicedMs), seconds: Math.round((audio.length / RATE) * 100) / 100, ...(speaker ? { speaker: { score: speaker.score, needs: speaker.threshold * 0.8 } } : {}), ...(own !== null ? { own, ownNeeds: this.config.ownVoice } : {}), early, outcome });
			if (outcome === "stops the voice") this.interrupt("barge-in");
		}
		this.show();
	}

	/**
	 * This speech continues the last turn: it started within resumeMs of that turn's end and
	 * before its reply could be heard. Once you hear the reply, what you say is a reaction to it.
	 */
	private resumes(startClock: number, startAt: number) {
		const cur = this.current;
		// Once the agent acts, carrying on is a new request (queued), not the rest of the sentence.
		if (!cur || this.config.resumeMs <= 0 || cur.continues || cur.acting) return false;
		const heardReply = cur.audibleAt !== undefined && cur.audibleAt + 300 < startAt; // ~300 ms to reach the speaker
		return !heardReply && startClock - cur.endClock <= this.config.resumeMs;
	}

	/**
	 * How much this sounds like the voiceprint. A short continuation is scored together with the
	 * turn it continues. Under 1.5 s of speech the score is unreliable, so the bar drops to 40%.
	 */
	private async speakerScore(audio: Float32Array, prior?: Float32Array, relaxShort = true, over = false) {
		const s = this.d.speaker;
		if (!this.config.onlyMe || !s?.voiceprint) return null;
		try {
			const clip = prior && trimSilence(audio).length < 1.5 * RATE ? concat([prior, audio]) : audio;
			const seconds = trimSilence(clip).length / RATE;
			const { vector } = await s.encoder.embed(clip);
			// Over the voice, its echo mixes in and pulls the score down (the person scored 0.36–0.64
			// there, its echo under 0.2): a lower bar, still above another voice's 0.1–0.3.
			const full = over ? Math.min(this.config.speakerThreshold, this.config.speakerOver) : this.config.speakerThreshold;
			const threshold = relaxShort && seconds < 1.5 ? this.config.speakerThreshold * 0.4 : full;
			return { score: cosine(vector, s.voiceprint), threshold };
		} catch {
			return null; // too short to tell: let it through
		}
	}

	private async respond(audio: Float32Array, t: { endReason: string; silenceMs?: number; endClock: number; startClock: number; transcript?: string; pauses?: PauseRecord[]; startAt: number; over?: boolean; overBye?: boolean; bargeChecks?: number; judged?: Decision }) {
		if (this.closed) return;
		const judging = { startAt: t.startAt };
		this.judging.add(judging);
		try {
			await this.answerTurn(audio, t);
		} finally {
			this.judging.delete(judging);
		}
	}

	private async answerTurn(audio: Float32Array, t: { endReason: string; silenceMs?: number; endClock: number; startClock: number; transcript?: string; pauses?: PauseRecord[]; startAt: number; over?: boolean; overBye?: boolean; bargeChecks?: number; judged?: Decision }) {
		const id = ++this.turnId;
		let resumed = this.resumes(t.startClock, t.startAt) ? this.current : null;
		const t0 = performance.now();
		// Transcribe (unless the last pause's words are the whole turn) and check the voice, side by side.
		const over = !!t.over;
		const [stt, speaker, own] = await Promise.all([
			(t.transcript !== undefined ? Promise.resolve({ text: t.transcript, ms: 0 }) : this.d.speech.transcribe(audio)).catch((e: Error) => {
				this.d.out({ type: "error", text: `Speech-to-text failed: ${e.message}` });
				return { text: "", ms: 0 };
			}),
			this.speakerScore(audio, resumed?.audio, true, over),
			over ? this.ownScore(audio) : Promise.resolve(null),
		]);
		const text = stt.text.trim();
		const base: Omit<TurnSummary, "id" | "heard" | "firstPhraseMs" | "firstAudioMs" | "interrupted"> = { text, ...(t.pauses?.length ? { pauses: t.pauses } : {}), endReason: t.endReason, speechSeconds: audio.length / RATE, silenceMs: t.silenceMs, sttReused: t.transcript !== undefined, sttMs: performance.now() - t0, ...(over ? { over } : {}), ...(own !== null ? { own: Math.round(own * 100) / 100 } : {}), ...(t.bargeChecks ? { bargeChecks: t.bargeChecks } : {}) };
		const asked = this.lastHeard().trim().endsWith("?");
		// With the conversation controller, it alone says what the words mean: no word rules, no
		// turn classifier. What it didn't judge (it didn't answer in time) goes to the agent.
		const model = this.config.controller && !!this.d.controller;
		const rules: Heard = this.config.ignoreNoise && !model ? heardAs(text, { asked, names: Object.values(this.d.names ?? {}) }) : { kind: text ? "request" : "empty", reason: "" };
		// The words' meaning, by the turn classifier (a few ms): "shut up" stops it like "stop" does,
		// "thank you" gets a "you're welcome". Only when it's sure (decide.ts); otherwise the rules.
		const intent = this.config.ignoreNoise && this.config.classify && !model && text && this.d.intent ? await this.d.intent.classify(text).catch(() => null) : null;
		if (intent) base.intent = { label: intent.label, p: Math.round(intent.p * 100) / 100, ms: Math.round(intent.ms * 10) / 10 };
		let heard: Heard | { kind: "not-me"; reason: string } = decide(rules, intent, { speaking: over || this.outstanding.size > 0, busy: !!this.current && !this.current.done, asked, canRepeat: !!this.lastAnswer, words: normalizeWords(text).length });
		const judged = model && text ? t.judged : undefined;
		const by = judged ? heardFrom(judged, { canRepeat: !!this.lastAnswer, speaking: over || this.outstanding.size > 0 }) : null;
		const unsure = !!by?.unsure;
		if (judged) base.controller = { label: judged.label, p: Math.round(judged.p * 100) / 100, ms: Math.round(judged.ms), probabilities: judged.probabilities };
		if (by) heard = { kind: by.kind, reason: unsure ? `controller: ${judged!.label} ${judged!.p.toFixed(2)}, not sure enough: the agent gets the words` : `controller: ${judged!.label}` };
		else if (model && text) heard = { kind: "request", reason: "the controller didn't answer" };
		// Only the stop words themselves skip the echo and voice checks: what the classifier takes for
		// "stop" could be the voice's own words coming back. The controller's "stop" is checked for
		// echo, and then stops it whoever said it.
		const literalStop = rules.kind === "stop";
		const anyones = literalStop || (!!by && heard.kind === "stop");
		// Its own voice, picked up by the microphone (a phone's speaker, no echo cancelling): ignored
		// without a note, and never answered when the person then asks whether it's there.
		// Its words, or (whatever the words) its sound, unless the voice check says it's the person.
		// "Stop" always stops.
		const mine = !!speaker && speaker.score >= speaker.threshold;
		// Words can match the voice's when the person repeats them ("…back to To do? No, to the
		// inbox"): a clear voiceprint match on full-length speech says it's the person. (Speech
		// mixed with a loud echo scored up to 0.57, so the bar is above that.)
		const clearlyMe = !!speaker && audio.length >= 1.5 * RATE && speaker.score >= this.config.echoOverrule;
		const wordsEcho = !literalStop && !!text && this.echo(text, over);
		const echoBy = literalStop || !text ? null : wordsEcho && !clearlyMe ? ("words" as const) : !mine && this.isOwn(own) ? ("voice" as const) : null;
		if (wordsEcho && !echoBy) base.echoOverruled = true;
		if (echoBy) {
			this.d.out({ type: "turn", summary: { id, ...base, heard: "echo", echoBy, why: echoBy === "words" ? "its words match what the voice said" : "sounds like the voice itself", ...(speaker ? { speaker } : {}), firstPhraseMs: null, firstAudioMs: null, interrupted: false } });
			if (t.overBye) this.byeHeard();
			this.show();
			return;
		}
		// A few words over the voice's first moments: most likely its own (a phone's echo, heard as
		// other words), and the person has hardly heard anything to react to. Not answered, with a note.
		// (Not over the goodbye: that's the moment to say "wait, one more".)
		if (over && !t.overBye && !resumed && heard.kind === "request" && !mine && t.startAt - this.playingSince < this.config.firstPhraseMs && normalizeWords(text).length <= this.config.firstPhraseWords) heard = { kind: "fragment", reason: "a few words over the voice's first moments" };
		// "Stop" works for anyone: stopping is harmless, and a missed "stop" is the worst miss.
		if (speaker && speaker.score < speaker.threshold && heard.kind !== "empty" && !anyones) heard = { kind: "not-me", reason: "doesn't sound like you" };
		// A continuation is judged together with what came before ("…please. What" + "is it?").
		if (resumed && !model && heard.kind !== "not-me" && heard.kind !== "empty" && heard.kind !== "stop") heard = { kind: "request", reason: "continues the last turn" };
		// More detail for the request in progress joins it, however many times, until the agent acts
		// (then it's queued: see accept).
		if (by?.joins && heard.kind === "request" && !resumed && this.current && !this.current.done && !this.current.acting) resumed = this.current;
		base.why = heard.reason;
		if (resumed) this.trace("joins", { turn: id, with: resumed.id, by: by?.joins ? "controller" : "timing" });
		const done = (kind: TurnSummary["heard"]) => {
			this.d.out({ type: "turn", summary: { id, ...base, heard: kind, ...(speaker ? { speaker } : {}), firstPhraseMs: null, firstAudioMs: null, interrupted: false } });
			this.spokenTo();
			this.show();
		};
		// "Thanks" once it's done: you're welcome. "That's all" with nothing going on: goodbye, and
		// the conversation ends. "Say that again": the last answer, without asking the agent.
		if (heard.kind === "thanks") {
			done("thanks");
			const p = this.phrase("welcome");
			if (p) void this.speakLocal(p, "welcome");
			return;
		}
		if (heard.kind === "closing") {
			done("closing");
			void this.sayBye();
			return;
		}
		if (heard.kind === "repeat") return this.replay(id, base, speaker);

		if (heard.kind === "check-in") {
			this.d.out({ type: "turn", summary: { id, ...base, heard: heard.kind, ...(speaker ? { speaker } : {}), firstPhraseMs: null, firstAudioMs: null, interrupted: false } });
			// "Are you there?" (in your voice) right after a turn the voice check refused: that turn
			// was most likely yours, so it's answered now.
			const last = [...this.refused].at(-1);
			if (last && !this.busy && this.now() - last[1].at < this.config.refusedRecentMs) {
				this.overrule(last[0]);
				return;
			}
			this.checkIn();
			this.spokenTo();
			this.show();
			return;
		}
		if (heard.kind !== "request") {
			const summary: TurnSummary = { id, ...base, heard: heard.kind, ...(speaker ? { speaker } : {}), firstPhraseMs: null, firstAudioMs: null, interrupted: false };
			this.d.out({ type: "turn", summary });
			if (heard.kind === "stop") this.interrupt("stop");
			if (heard.kind === "not-me") {
				this.refused.set(id, { text, audio, endClock: t.endClock, at: this.now() });
				while (this.refused.size > 5) this.refused.delete(this.refused.keys().next().value!);
			}
			if (heard.kind !== "empty" && heard.kind !== "stop") this.d.out({ type: "ignored", turn: id, reason: heard.kind === "not-me" ? "not-me" : "noise", text });
			// Another voice or nothing over the goodbye doesn't keep the conversation going.
			if (t.overBye && (heard.kind === "not-me" || heard.kind === "empty")) this.byeHeard();
			else if (heard.kind === "stop") this.spokenTo();
			else if (!this.config.idleBySpoken) this.touch();
			this.show();
			return;
		}
		await this.accept(id, text, audio, t.endClock, base, speaker, resumed);
	}

	/** A request: whatever was playing stops; a continuation replaces the turn it continues. */
	private async accept(id: number, said: string, audio: Float32Array, endClock: number, base: Omit<TurnSummary, "id" | "heard" | "firstPhraseMs" | "firstAudioMs" | "interrupted">, speaker: { score: number; threshold: number } | null, resumed: Live | null = null) {
		// The agent is acting (a tool, an approval) and hasn't started answering: cancelling would
		// throw its work away, so this request goes next. Talking over its answer still interrupts.
		const cur = this.current;
		if (!resumed && cur && !cur.done && cur.acting && !cur.audibleAt) {
			// Several things said while it acts are one request, in the order they were said.
			this.queued = { id, text: this.queued ? `${this.queued.text} ${said}` : said, audio, endClock, base, speaker };
			this.trace("queued", { turn: id, behind: cur.id, text: this.queued.text });
			const p = this.phrase("queued");
			if (p) cur.say?.(p, "queued");
			return;
		}
		if (this.busy) this.interrupt(resumed ? "resumed" : "barge-in");
		const text = resumed ? `${resumed.text} ${said}`.trim() : said;
		const summary: TurnSummary = { id, ...base, heard: "request", ...(speaker ? { speaker } : {}), ...(resumed ? { continues: resumed.id } : {}), firstPhraseMs: null, firstAudioMs: null, interrupted: false };
		if (resumed) resumed.summary.endedBy = "resumed";
		const live: Live = { id, text, abort: new AbortController(), endClock, audio: resumed ? concat([resumed.audio, audio]) : audio, done: false, phrases: new Map(), acting: false, ...(resumed ? { continues: resumed.id } : {}), summary };
		this.current = live;
		this.d.out({ type: "heard", turn: id, text, ...(resumed ? { continues: resumed.id } : {}) });
		this.trace("asked", { turn: id, text, ...(resumed ? { continues: resumed.id } : {}) });
		this.line("Person", text, !!resumed);
		this.spokenTo();
		await this.speakAnswer(live);
	}

	/** Says the last answer again, as it was said: the agent isn't asked. */
	private async replay(id: number, base: Omit<TurnSummary, "id" | "heard" | "firstPhraseMs" | "firstAudioMs" | "interrupted">, speaker: { score: number; threshold: number } | null) {
		if (this.busy) this.interrupt("barge-in");
		const text = this.lastAnswer;
		const summary: TurnSummary = { id, ...base, heard: "repeat", ...(speaker ? { speaker } : {}), firstPhraseMs: null, firstAudioMs: null, interrupted: false };
		const live: Live = { id, text: "", abort: new AbortController(), endClock: 0, audio: new Float32Array(0), done: false, phrases: new Map(), acting: false, summary };
		this.current = live;
		this.spokenTo();
		await this.speakAnswer(live, (async function* (): AsyncIterable<AnswerEvent> {
			yield { kind: "text", text };
		})());
	}

	private async speakAnswer(live: Live, source?: AsyncIterable<AnswerEvent>) {
		const { abort, id, summary } = live;
		const t0 = performance.now();
		const queue: { text: string; written: string; local?: PhraseKind }[] = [];
		let wake: (() => void) | null = null;
		let answered = false;
		let said = false;
		let n = 0;
		/** When something was last said or played in this turn, and how often it has said it's still on it. */
		let lastProgress = performance.now();
		let stills = 0;
		let toldWaiting = -Infinity;
		/** When the audio made so far will have played (assuming it plays on without a break), and a phrase is with the voice model with no audio back yet. */
		let audioEnd = 0;
		let synthesizing = false;
		/** The voice would fall silent soon: nothing waits to be spoken and what's playing is nearly over. */
		const hurry = () => !queue.length && !synthesizing && audioEnd - performance.now() < HURRY_MS;
		this.speaking = true;
		this.waiting = false;
		this.show();
		const voice = (async () => {
			for (;;) {
				if (abort.signal.aborted) return;
				const next = queue.shift();
				if (next === undefined) {
					if (answered) return;
					await new Promise<void>((r) => (wake = r));
					continue;
				}
				const { text, written, local } = next;
				const clip = `t${id}.${++n}`;
				live.phrases.set(clip, { text, written, played: false, local: !!local });
				this.trace("say", { clip, text, ...(written !== text ? { written } : {}), ...(local ? { local } : {}) });
				this.said.push({ text, at: this.now() });
				let started = false;
				synthesizing = true;
				try {
					await this.speaker(!!local)(text, {
						signal: abort.signal,
						onAudio: (chunk, rate) => {
							if (abort.signal.aborted || !chunk.length) return;
							synthesizing = false;
							audioEnd = Math.max(audioEnd, performance.now()) + (chunk.length / rate) * 1000;
							if (!started) {
								started = true;
								// The voice's own words ("One sec.") don't count as the answer having started.
								if (!local) {
									summary.firstAudioMs ??= performance.now() - t0;
									live.audibleAt ??= this.now();
								}
								if (!this.outstanding.size) this.playingSince = this.now();
								this.outstanding.add(clip);
							}
							lastProgress = performance.now();
							this.hearOwn(chunk, rate);
							this.d.out({ type: "play", clip, pcm: toPcm16(chunk, rate), rate: OUT_RATE, last: false, ...(local ? { local } : {}) });
							this.show();
						},
					});
				} catch (e) {
					if (!abort.signal.aborted) this.d.out({ type: "error", text: `Text-to-speech failed: ${(e as Error).message}` });
				}
				synthesizing = false;
				if (started && !abort.signal.aborted) this.d.out({ type: "play", clip, pcm: new Int16Array(0), rate: OUT_RATE, last: true, ...(local ? { local } : {}) });
			}
		})();
		const splitter = new PhraseSplitter({ firstWaitMs: FIRST_SENTENCE_WAIT_MS, now: () => performance.now() });
		/** Says what the voice needs now: up to the last clause (the first one, once it's waited for its sentence). */
		const hurried = () => {
			if (answered || abort.signal.aborted) return;
			for (let p = hurry() ? splitter.next(true) : null; p; p = hurry() ? splitter.next(true) : null) say(p);
		};
		let held: ReturnType<typeof setTimeout> | undefined;
		/** A first clause waiting for its sentence is said as soon as its wait is over, not at the next tick. */
		const holdFor = () => {
			const until = splitter.heldUntil;
			// Past its wait but the voice has enough to say (its own "One sec." playing): the tick says it.
			if (until === null || held || until <= performance.now()) return;
			held = setTimeout(() => {
				held = undefined;
				hurried();
				holdFor();
			}, Math.max(0, until - performance.now()));
		};
		const step = (m: Omit<Extract<EngineOut, { type: "step" }>, "type" | "turn">) => this.d.out({ type: "step", turn: id, ...m });
		const say = (phrase: string, local?: PhraseKind) => {
			const text = local ? phrase : (this.d.speech.speakable ?? speakable)(phrase);
			if (!text) return;
			if (!local) summary.firstPhraseMs ??= performance.now() - t0;
			else step({ step: "said", kind: local });
			said = true;
			lastProgress = performance.now();
			queue.push({ text, written: phrase, ...(local ? { local } : {}) });
			wake?.();
		};
		live.say = (text, kind) => say(text, kind);
		let waitedSince = 0;
		// Nothing said a while after the question: "One sec." Then, after long quiet stretches, that
		// it's still on it.
		let tools = 0;
		const still = setInterval(() => {
			// The voice is about to fall silent mid-sentence: say what's there up to its last clause.
			hurried();
			holdFor();
			if (answered || abort.signal.aborted || this.waiting || queue.length || this.outstanding.size) return;
			// The longest the person has heard nothing while it works (an approval wait aside).
			const quiet = Math.round(performance.now() - lastProgress);
			if (quiet > (summary.longestQuietMs ?? 0)) summary.longestQuietMs = quiet;
			if (!said && this.config.ack) {
				if (performance.now() - t0 >= this.config.ackAfterMs) {
					const p = this.phrase("ack");
					if (p) say(p, "ack");
				}
				return;
			}
			const every = stills ? this.config.stillAgainMs : this.config.stillFirstMs;
			if (every <= 0 || performance.now() - lastProgress < every) return;
			const p = this.phrase("still");
			if (!p) return;
			stills++;
			summary.stills = stills;
			say(p, "still");
		}, 100);
		let answer = "";
		try {
			for await (const e of source ?? this.d.answer(live.text, { signal: abort.signal, continues: !!live.continues })) {
				if (abort.signal.aborted) break;
				if (e.kind === "text") {
					answer += e.text;
					splitter.add(e.text);
					for (let p = splitter.next(hurry()); p; p = splitter.next(hurry())) say(p);
					holdFor();
				} else if (e.kind === "tool") {
					live.acting = true;
					summary.tools = (summary.tools ?? 0) + 1;
					step({ step: "tool", ...(e.plugin ? { plugin: e.plugin } : {}) });
					if (this.config.ack && this.config.ackTools > 0 && !said && ++tools >= this.config.ackTools) {
						const p = this.phrase("ack");
						if (p) say(p, "ack");
					}
				} else if (e.kind === "catching-up") {
					if (e.on && !this.catchingUp) {
						step({ step: "catching-up" });
						const p = this.phrase("catchingUp");
						if (p) {
							say(p, "catchingUp");
							stills = 1; // it said why it's quiet: the next reminder waits the longer interval
						}
					}
					this.catchingUp = e.on;
					this.show();
				} else if (e.kind === "waiting") {
					if (e.on && !this.waiting) {
						waitedSince = performance.now();
						step({ step: "waiting" });
					} else if (!e.on && this.waiting) {
						const ms = Math.round(performance.now() - waitedSince);
						summary.waitedMs = (summary.waitedMs ?? 0) + ms;
						step({ step: "waited", ms });
					}
					this.waiting = e.on;
					if (e.on) {
						live.acting = true;
						this.touch();
						// Once per wait (and not again within 20 s): the person may not be looking.
						if (performance.now() - toldWaiting > 20_000) {
							toldWaiting = performance.now();
							const p = this.phrase("waiting");
							if (p) say(p, "waiting");
						}
					} else lastProgress = performance.now();
					this.show();
				}
			}
			if (!abort.signal.aborted) for (const p of splitter.flush()) say(p);
		} catch (e) {
			if (!abort.signal.aborted) this.d.out({ type: "error", text: (e as Error).message });
		} finally {
			answered = true;
			clearInterval(still);
			clearTimeout(held);
			this.waiting = false;
			this.catchingUp = false;
			(wake as (() => void) | null)?.();
		}
		await voice;
		if (!abort.signal.aborted && answer) this.lastAnswer = answer;
		if (answer) this.line("Assistant", abort.signal.aborted ? `${answer} —` : answer);
		live.done = true;
		live.say = undefined;
		if (this.current === live) this.speaking = false;
		this.touch();
		this.d.out({ type: "turn", summary });
		this.show();
		// A request made while it was acting goes now.
		const q = this.queued;
		if (q && this.current === live && !this.closed) {
			this.queued = null;
			await this.accept(q.id, q.text, q.audio, q.endClock, q.base, q.speaker);
		}
	}

	/**
	 * "Are you still there?": still on it while the agent works, "I'm here" otherwise. While it talks
	 * ("Hello? Listen!"), the person wants the floor: it stops and says it's listening.
	 */
	private checkIn() {
		if (this.outstanding.size) {
			this.interrupt("attention");
			const p = this.phrase("listening");
			if (p) void this.speakLocal(p, "listening");
			return;
		}

		const cur = this.current;
		if (cur && !cur.done && cur.say) {
			const p = this.phrase("still");
			if (p) cur.say(p, "still");
		} else {
			const p = this.phrase("here");
			if (p) void this.speakLocal(p, "here");
		}
	}

	/** Says something of its own outside an answer. */
	private async speakLocal(text: string, kind: PhraseKind | "bye", clip = `l${++this.local.n}`): Promise<boolean> {
		const abort = new AbortController();
		this.local.abort = abort;
		this.said.push({ text, at: this.now() });
		this.trace("say", { clip, text, local: kind });
		let started = false;
		try {
			await this.speaker(true)(text, {
				signal: abort.signal,
				onAudio: (chunk, rate) => {
					if (abort.signal.aborted || !chunk.length) return;
					if (!started) {
						started = true;
						if (!this.outstanding.size) this.playingSince = this.now();
						this.outstanding.add(clip);
					}
					this.hearOwn(chunk, rate);
					this.d.out({ type: "play", clip, pcm: toPcm16(chunk, rate), rate: OUT_RATE, last: false, local: kind });
					this.show();
				},
			});
		} catch {}
		if (started && !abort.signal.aborted) this.d.out({ type: "play", clip, pcm: new Int16Array(0), rate: OUT_RATE, last: true, local: kind });

		return started && !abort.signal.aborted;
	}
}

/** Speech goes out as 24 kHz PCM16, whatever the server produced. */
export function toPcm16(chunk: Float32Array, rate: number): Int16Array {
	const s = rate === OUT_RATE ? chunk : resample(chunk, rate, OUT_RATE);
	const pcm = new Int16Array(s.length);
	for (let i = 0; i < s.length; i++) pcm[i] = Math.max(-32768, Math.min(32767, Math.round(s[i]! * 32767)));
	return pcm;
}
