// One spoken conversation: microphone audio in (16 kHz), turn detection, speech-to-text, the voice
// check, and the answer spoken back sentence by sentence. Detachable: it imports nothing of the
// plugin's chat, session or UI, and talks only through `EngineOut` messages and the `answer`
// stream it's given, so it could run in a process of its own (a separate voice plugin).
//
// How it behaves (tuned in the voice lab, E02, E11, E13):
// - Listening never stops: replies run beside turn detection, so it notices you at once.
// - Talking over it ducks the voice; 0.6 s of your voice (or a request, once transcribed) stops
//   it, while an "mm-hmm", a cough or someone else's voice lets it go on.
// - Picking up again before its reply could be heard ("…property tax please. What" + "is it
//   about?") drops the first reply: both parts are answered as one.
// - Fillers, backchannels, lone words and cut-off fragments get no answer; "stop" just stops.
// - With a voiceprint, turns that don't sound like you get no answer ("stop" works for anyone).
// - After `idleCloseMs` of quiet the conversation ends itself.
import type { VoiceState } from "@toolbelt/sdk";
import { concat, resample } from "./audio.ts";
import { cosine, type SpeakerEncoder, trimSilence } from "./speaker.ts";
import { heardAs, PhraseSplitter, speakable, type Heard } from "./text.ts";
import { type PauseRecord, type SileroVad, type SmartTurn, TurnDetector } from "./turn.ts";

export type EngineConfig = {
	/** Don't answer fillers, backchannels, lone words, fragments (heardAs). */
	ignoreNoise: boolean;
	/** Only answer turns that match the voiceprint. */
	onlyMe: boolean;
	speakerThreshold: number;
	/** Joining a turn you continue within this long after it was judged finished. 0: off. */
	resumeMs: number;
	/** End the conversation after this much quiet. 0: never. */
	idleCloseMs: number;
	/** Silence before Smart Turn is asked. */
	stopMs: number;
	maxSilenceMs: number;
	/** The longest wait, when it's clearly mid-sentence. */
	longWaitMs: number;
	/** The wait when Smart Turn hesitates but the words are a whole sentence. */
	shortWaitMs: number;
	/** Say "Checking OnTrack." when the first tool call starts and nothing was said yet. */
	ack: boolean;
};

export const ENGINE_DEFAULTS: EngineConfig = {
	ignoreNoise: true,
	onlyMe: false,
	speakerThreshold: 0.5,
	resumeMs: 2500,
	idleCloseMs: 30_000,
	stopMs: 200,
	maxSilenceMs: 2500,
	longWaitMs: 4500,
	shortWaitMs: 600,
	ack: true,
};

/** What the answer stream says: text to speak as it's written, a tool starting, or an approval being waited for. */
export type AnswerEvent = { kind: "text"; text: string } | { kind: "tool"; plugin?: string } | { kind: "waiting"; on: boolean };
/** Answers a turn; aborting `signal` stops it. `continues`: this text joins the last turn's (whose answer was dropped). */
export type Answerer = (text: string, o: { signal: AbortSignal; continues: boolean }) => AsyncIterable<AnswerEvent>;

/** Speech on the model server (src/voice/speech.ts bound to the person's settings). */
export type Speech = {
	transcribe(audio16k: Float32Array): Promise<{ text: string; ms: number }>;
	speak(text: string, o: { signal: AbortSignal; onAudio: (chunk: Float32Array, rate: number) => void }): Promise<void>;
};

/** One turn, for diagnostics: timings and outcomes, never the words or the audio. */
export type TurnSummary = {
	id: number;
	endReason: string;
	speechSeconds: number;
	silenceMs?: number;
	sttReused: boolean;
	sttMs: number;
	heard: Heard["kind"] | "not-me";
	speaker?: { score: number; threshold: number };
	continues?: number;
	firstPhraseMs: number | null;
	firstAudioMs: number | null;
	interrupted: boolean;
	endedBy?: string;
};

export type EngineOut =
	/** What the strip shows: the state, the words heard so far in the person's turn, and a hint. */
	| { type: "state"; state: VoiceState; words?: string; hint?: string }
	/** A turn got no answer (`turn`, so "That was me" can answer it when it was the voice check). */
	| { type: "ignored"; turn: number; reason: "not-me" | "noise"; text: string }
	/** The person's turn, as it goes to the agent; `continues`: it replaces the last turn (joined). */
	| { type: "heard"; turn: number; text: string; continues?: number }
	/** Audio to play: a clip is one phrase, in chunks; `last` on its final one. */
	| { type: "play"; clip: string; pcm: Int16Array; rate: number; last: boolean }
	| { type: "duck"; on: boolean }
	| { type: "flush" }
	/** What the person heard of an answer that was cut short (to mark the chat). */
	| { type: "cut"; turn: number; spoken: string }
	/** The conversation ended itself after quiet. */
	| { type: "end"; reason: "quiet" }
	| { type: "turn"; summary: TurnSummary }
	| { type: "error"; text: string };

export type EngineDeps = {
	vad: Pick<SileroVad, "frame" | "reset">;
	smart: Pick<SmartTurn, "predict">;
	speech: Speech;
	answer: Answerer;
	out: (m: EngineOut) => void;
	config?: Partial<EngineConfig>;
	speaker?: { encoder: Pick<SpeakerEncoder, "embed">; voiceprint: Float32Array | null };
	/** Plugin ids → names ("ontrack" → "OnTrack"), for "Checking OnTrack." and lone names as requests. */
	names?: Record<string, string>;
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
	/** Phrases sent to be played, by clip, and which the device finished. */
	phrases: Map<string, { text: string; played: boolean }>;
	continues?: number;
	summary: TurnSummary;
};

const RATE = 16000;
const OUT_RATE = 24000;

export class VoiceEngine {
	config: EngineConfig;
	private readonly detector: TurnDetector;
	private chain: Promise<unknown> = Promise.resolve();
	private current: Live | null = null;
	private speaking = false;
	/** Clips sent and not reported played or stopped yet. */
	private outstanding = new Set<string>();
	private ducked = false;
	private tentative: { startClock: number } | null = null;
	private speechStartAt = 0;
	private turnId = 0;
	private closed = false;
	private lastActivity: number;
	private idleTimer: ReturnType<typeof setInterval>;
	private lastAnswer = "";
	private words: string | undefined;
	private holding = false;
	private waiting = false;
	private shown = "";
	/** Turns the voice check refused, for "That was me". */
	private refused = new Map<number, { text: string; audio: Float32Array; endClock: number }>();

	constructor(private readonly d: EngineDeps) {
		this.config = { ...ENGINE_DEFAULTS, ...d.config };
		this.detector = new TurnDetector(d.vad, d.smart);
		this.applyTurnOptions();
		this.lastActivity = this.now();
		this.idleTimer = setInterval(() => this.checkIdle(), 1000);
		this.show();
	}

	private now() {
		return this.d.now?.() ?? Date.now();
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
		this.chain = this.chain.then(() => this.handleAudio(chunk)).catch((e) => this.d.out({ type: "error", text: String((e as Error)?.message ?? e) }));
	}

	/** The device finished a clip, or cut it short. */
	played(clip: string, outcome: "played" | "stopped") {
		this.outstanding.delete(clip);
		const phrase = this.current?.phrases.get(clip);
		if (phrase && outcome === "played") phrase.played = true;
		if (!this.outstanding.size) this.ducked = false;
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

	/** Stops the reply in flight and whatever is playing. */
	interrupt(reason: string) {
		const cur = this.current;
		if (cur && (!cur.done || this.outstanding.size)) {
			if (!cur.done) cur.abort.abort(reason);
			cur.summary.interrupted = true;
			cur.summary.endedBy ??= reason;
			const spoken = [...cur.phrases.values()].filter((p) => p.played).map((p) => p.text).join(" ");
			this.d.out({ type: "cut", turn: cur.id, spoken });
		}
		if (this.speaking || this.outstanding.size || this.ducked) this.d.out({ type: "flush" });
		this.speaking = false;
		this.outstanding.clear();
		this.ducked = false;
		this.show();
	}

	close() {
		if (this.closed) return;
		this.interrupt("closed");
		this.closed = true;
		clearInterval(this.idleTimer);
	}

	private touch() {
		this.lastActivity = this.now();
	}

	private checkIdle() {
		const ms = this.config.idleCloseMs;
		if (!ms || this.closed || this.busy || this.detector.active || this.waiting) return;
		if (this.now() - this.lastActivity >= ms) {
			this.lastActivity = Infinity; // once, until something happens again
			this.d.out({ type: "end", reason: "quiet" });
		}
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
		const hint = state === "waiting" ? "Tap Allow or Deny" : undefined;
		const words = this.detector.active || this.holding ? this.words : undefined;
		const next = { type: "state" as const, state, ...(words ? { words } : {}), ...(hint ? { hint } : {}) };
		const key = JSON.stringify(next);
		if (key === this.shown) return;
		this.shown = key;
		this.d.out(next);
	}

	private duck(on: boolean) {
		if (this.ducked === on) return;
		this.ducked = on;
		this.d.out({ type: "duck", on });
	}

	private async handleAudio(chunk: Float32Array) {
		if (this.closed) return;
		for (const e of await this.detector.push(chunk)) {
			if (e.kind === "speech-start") {
				this.touch();
				this.speechStartAt = this.now();
				if (this.busy) {
					this.tentative = { startClock: e.atMs };
					if (this.speaking || this.outstanding.size) this.duck(true);
				} else this.tentative = null;
				this.holding = false;
			} else if (e.kind === "speech-confirmed") {
				if (this.tentative && (await this.soundsLikeMe(this.detector.currentAudio()))) {
					this.interrupt(this.resumes(this.tentative.startClock, this.speechStartAt) ? "resumed" : "barge-in");
				}
			} else if (e.kind === "speech-cancel") {
				if (this.tentative && this.ducked) this.duck(false);
				this.tentative = null;
			} else if (e.kind === "pause") {
				if (e.words?.text) this.words = e.words.text;
				this.holding = e.waitMs >= 1500;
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
				});
			}
		}
		this.show();
	}

	/**
	 * This speech continues the last turn: it started within resumeMs of that turn's end and
	 * before its reply could be heard. Once you hear the reply, what you say is a reaction to it.
	 */
	private resumes(startClock: number, startAt: number) {
		const cur = this.current;
		if (!cur || this.config.resumeMs <= 0 || cur.continues) return false;
		const heardReply = cur.audibleAt !== undefined && cur.audibleAt + 300 < startAt; // ~300 ms to reach the speaker
		return !heardReply && startClock - cur.endClock <= this.config.resumeMs;
	}

	/**
	 * How much this sounds like the voiceprint. A short continuation is scored together with the
	 * turn it continues. Under 1.5 s of speech the score is unreliable, so the bar drops to 40%.
	 */
	private async speakerScore(audio: Float32Array, prior?: Float32Array, relaxShort = true) {
		const s = this.d.speaker;
		if (!this.config.onlyMe || !s?.voiceprint) return null;
		try {
			const clip = prior && trimSilence(audio).length < 1.5 * RATE ? concat([prior, audio]) : audio;
			const seconds = trimSilence(clip).length / RATE;
			const { vector } = await s.encoder.embed(clip);
			const threshold = relaxShort && seconds < 1.5 ? this.config.speakerThreshold * 0.4 : this.config.speakerThreshold;
			return { score: cosine(vector, s.voiceprint), threshold };
		} catch {
			return null; // too short to tell: let it through
		}
	}

	/** The early check before stopping a reply: the full bar, so a stranger can't stop it. */
	private async soundsLikeMe(audio: Float32Array) {
		const r = await this.speakerScore(audio, undefined, false);
		return !r || r.score >= r.threshold * 0.8;
	}

	private async respond(audio: Float32Array, t: { endReason: string; silenceMs?: number; endClock: number; startClock: number; transcript?: string; pauses?: PauseRecord[]; startAt: number }) {
		if (this.closed) return;
		const id = ++this.turnId;
		const resumed = this.resumes(t.startClock, t.startAt) ? this.current : null;
		const t0 = performance.now();
		// Transcribe (unless the last pause's words are the whole turn) and check the voice, side by side.
		const [stt, speaker] = await Promise.all([
			(t.transcript !== undefined ? Promise.resolve({ text: t.transcript, ms: 0 }) : this.d.speech.transcribe(audio)).catch((e: Error) => {
				this.d.out({ type: "error", text: `Speech-to-text failed: ${e.message}` });
				return { text: "", ms: 0 };
			}),
			this.speakerScore(audio, resumed?.audio),
		]);
		const text = stt.text.trim();
		const base = { endReason: t.endReason, speechSeconds: audio.length / RATE, silenceMs: t.silenceMs, sttReused: t.transcript !== undefined, sttMs: performance.now() - t0 };
		let heard: Heard | { kind: "not-me"; reason: string } = this.config.ignoreNoise
			? heardAs(text, { asked: this.lastAnswer.trim().endsWith("?"), names: Object.values(this.d.names ?? {}) })
			: { kind: text ? "request" : "empty", reason: "" };
		// "Stop" works for anyone: stopping is harmless, and a missed "stop" is the worst miss.
		if (speaker && speaker.score < speaker.threshold && heard.kind !== "empty" && heard.kind !== "stop") heard = { kind: "not-me", reason: "doesn't sound like you" };
		// A continuation is judged together with what came before ("…please. What" + "is it?").
		if (resumed && heard.kind !== "not-me" && heard.kind !== "empty" && heard.kind !== "stop") heard = { kind: "request", reason: "continues the last turn" };
		if (heard.kind !== "request") {
			const summary: TurnSummary = { id, ...base, heard: heard.kind, ...(speaker ? { speaker } : {}), firstPhraseMs: null, firstAudioMs: null, interrupted: false };
			this.d.out({ type: "turn", summary });
			if (heard.kind === "stop") this.interrupt("stop");
			else if (this.ducked) this.duck(false);
			if (heard.kind === "not-me") {
				this.refused.set(id, { text, audio, endClock: t.endClock });
				while (this.refused.size > 5) this.refused.delete(this.refused.keys().next().value!);
			}
			if (heard.kind !== "empty" && heard.kind !== "stop") this.d.out({ type: "ignored", turn: id, reason: heard.kind === "not-me" ? "not-me" : "noise", text });
			this.touch();
			this.show();
			return;
		}
		await this.accept(id, text, audio, t.endClock, base, speaker, resumed);
	}

	/** A request: whatever was playing stops; a continuation replaces the turn it continues. */
	private async accept(id: number, said: string, audio: Float32Array, endClock: number, base: Omit<TurnSummary, "id" | "heard" | "firstPhraseMs" | "firstAudioMs" | "interrupted">, speaker: { score: number; threshold: number } | null, resumed: Live | null = null) {
		if (this.busy) this.interrupt(resumed ? "resumed" : "barge-in");
		const text = resumed ? `${resumed.text} ${said}`.trim() : said;
		const summary: TurnSummary = { id, ...base, heard: "request", ...(speaker ? { speaker } : {}), ...(resumed ? { continues: resumed.id } : {}), firstPhraseMs: null, firstAudioMs: null, interrupted: false };
		if (resumed) resumed.summary.endedBy = "resumed";
		const live: Live = { id, text, abort: new AbortController(), endClock, audio: resumed ? concat([resumed.audio, audio]) : audio, done: false, phrases: new Map(), ...(resumed ? { continues: resumed.id } : {}), summary };
		this.current = live;
		this.d.out({ type: "heard", turn: id, text, ...(resumed ? { continues: resumed.id } : {}) });
		this.touch();
		await this.speakAnswer(live);
	}

	private async speakAnswer(live: Live) {
		const { abort, id, summary } = live;
		const t0 = performance.now();
		const queue: string[] = [];
		let wake: (() => void) | null = null;
		let answered = false;
		let said = false;
		let n = 0;
		this.speaking = true;
		this.waiting = false;
		this.show();
		const voice = (async () => {
			for (;;) {
				if (abort.signal.aborted) return;
				const text = queue.shift();
				if (text === undefined) {
					if (answered) return;
					await new Promise<void>((r) => (wake = r));
					continue;
				}
				const clip = `t${id}.${++n}`;
				live.phrases.set(clip, { text, played: false });
				let started = false;
				try {
					await this.d.speech.speak(text, {
						signal: abort.signal,
						onAudio: (chunk, rate) => {
							if (abort.signal.aborted || !chunk.length) return;
							if (!started) {
								started = true;
								summary.firstAudioMs ??= performance.now() - t0;
								live.audibleAt ??= this.now();
								this.outstanding.add(clip);
							}
							this.d.out({ type: "play", clip, pcm: toPcm16(chunk, rate), rate: OUT_RATE, last: false });
							this.show();
						},
					});
				} catch (e) {
					if (!abort.signal.aborted) this.d.out({ type: "error", text: `Text-to-speech failed: ${(e as Error).message}` });
				}
				if (started && !abort.signal.aborted) this.d.out({ type: "play", clip, pcm: new Int16Array(0), rate: OUT_RATE, last: true });
			}
		})();
		const splitter = new PhraseSplitter();
		const say = (phrase: string) => {
			const text = speakable(phrase);
			if (!text) return;
			summary.firstPhraseMs ??= performance.now() - t0;
			said = true;
			queue.push(text);
			wake?.();
		};
		let answer = "";
		try {
			for await (const e of this.d.answer(live.text, { signal: abort.signal, continues: !!live.continues })) {
				if (abort.signal.aborted) break;
				if (e.kind === "text") {
					answer += e.text;
					for (const p of splitter.push(e.text)) say(p);
				} else if (e.kind === "tool") {
					if (this.config.ack && !said) say(e.plugin ? `Checking ${this.d.names?.[e.plugin] ?? e.plugin}.` : "One moment.");
				} else if (e.kind === "waiting") {
					this.waiting = e.on;
					if (e.on) this.touch();
					this.show();
				}
			}
			if (!abort.signal.aborted) for (const p of splitter.flush()) say(p);
		} catch (e) {
			if (!abort.signal.aborted) this.d.out({ type: "error", text: (e as Error).message });
		} finally {
			answered = true;
			this.waiting = false;
			(wake as (() => void) | null)?.();
		}
		await voice;
		if (!abort.signal.aborted && answer) this.lastAnswer = answer;
		live.done = true;
		if (this.current === live) this.speaking = false;
		this.touch();
		this.d.out({ type: "turn", summary });
		this.show();
	}
}

/** Speech goes out as 24 kHz PCM16, whatever the server produced. */
export function toPcm16(chunk: Float32Array, rate: number): Int16Array {
	const s = rate === OUT_RATE ? chunk : resample(chunk, rate, OUT_RATE);
	const pcm = new Int16Array(s.length);
	for (let i = 0; i < s.length; i++) pcm[i] = Math.max(-32768, Math.min(32767, Math.round(s[i]! * 32767)));
	return pcm;
}
