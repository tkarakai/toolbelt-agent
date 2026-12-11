// Turn-taking in TypeScript: Silero VAD (is someone speaking) and Pipecat's Smart Turn v3
// (have they finished), both ONNX models run with onnxruntime-node under Bun.

import { type Completeness, textCompleteness, waitAfterPause } from "./text.ts";
import type * as Ort from "onnxruntime-node";
import { modelPath, runtime } from "./runtime.ts";
import { whisperLogMel } from "./mel.ts";

const RATE = 16000;
export const VAD_FRAME = 512; // 32 ms at 16 kHz
const CONTEXT = 64;

async function session(path: string, threads = 1) {
	return runtime().InferenceSession.create(path, {
		executionProviders: ["cpu"],
		intraOpNumThreads: threads,
		interOpNumThreads: 1,
		graphOptimizationLevel: "all",
	});
}

/** Silero VAD v5+ with its recurrent state; feed 512-sample frames in order. */
export class SileroVad {
	private state = new Float32Array(2 * 128);
	private context = new Float32Array(CONTEXT);
	private constructor(private readonly s: Ort.InferenceSession) {}

	static async load() {
		return new SileroVad(await session(modelPath("silero-vad")));
	}

	reset() {
		this.state.fill(0);
		this.context.fill(0);
	}

	/** Speech probability of one 512-sample frame. */
	async frame(samples: Float32Array): Promise<number> {
		if (samples.length !== VAD_FRAME) throw new Error(`VAD frame must be ${VAD_FRAME} samples`);
		const input = new Float32Array(CONTEXT + VAD_FRAME);
		input.set(this.context);
		input.set(samples, CONTEXT);
		const out = await this.s.run({
			input: new (runtime().Tensor)("float32", input, [1, CONTEXT + VAD_FRAME]),
			state: new (runtime().Tensor)("float32", this.state, [2, 1, 128]),
			sr: new (runtime().Tensor)("int64", BigInt64Array.from([BigInt(RATE)]), []),
		});
		this.state = (out.stateN!.data as Float32Array).slice();
		this.context = input.slice(input.length - CONTEXT);
		return (out.output!.data as Float32Array)[0]!;
	}

	/** Probabilities for a whole clip, one per frame. */
	async clip(samples: Float32Array): Promise<number[]> {
		this.reset();
		const probs: number[] = [];
		for (let i = 0; i + VAD_FRAME <= samples.length; i += VAD_FRAME) probs.push(await this.frame(samples.subarray(i, i + VAD_FRAME)));
		return probs;
	}
}

export type TurnPrediction = { complete: boolean; probability: number; featuresMs: number; inferenceMs: number };

/** Smart Turn v3: probability that the speaker finished, from the last 8 s of the turn's audio. */
export class SmartTurn {
	private constructor(private readonly s: Ort.InferenceSession) {}

	static async load(threads = 1) {
		return new SmartTurn(await session(modelPath("smart-turn"), threads));
	}

	async predict(audio16k: Float32Array): Promise<TurnPrediction> {
		const t0 = performance.now();
		const { data, frames } = whisperLogMel(audio16k, 8);
		const t1 = performance.now();
		const out = await this.s.run({ input_features: new (runtime().Tensor)("float32", data, [1, 80, frames]) });
		const t2 = performance.now();
		// The output is named "logits" but already holds a sigmoid probability (Pipecat's
		// inference.py); apply one only if a future export returns raw logits.
		const raw = (Object.values(out)[0]!.data as Float32Array)[0]!;
		const probability = raw < 0 || raw > 1 ? 1 / (1 + Math.exp(-raw)) : raw;
		return { complete: probability > 0.5, probability, featuresMs: t1 - t0, inferenceMs: t2 - t1 };
	}
}

export type TurnEvent =
	| { kind: "speech-start"; atMs: number }
	/** The speech has lasted confirmMs: more than a cough or an "mm" (used to confirm a barge-in). */
	| { kind: "speech-confirmed"; atMs: number }
	/** What started as speech was a blip shorter than minSpeechMs, now dropped. */
	| { kind: "speech-cancel"; atMs: number }
	/** At each pause: Smart Turn's verdict, the words so far (if checked), and how long it will wait. */
	| { kind: "pause"; atMs: number; prediction: TurnPrediction; words: PauseWords | null; waitMs: number; why: string }
	/**
	 * silenceMs: how long ago (in audio time) the speech ended when the turn was judged over.
	 * transcript: the words heard at the last pause, when nothing was said after it (reuse it).
	 */
	| { kind: "turn-end"; atMs: number; reason: "smart-turn" | "wait" | "timeout" | "judge"; audio: Float32Array; prediction?: TurnPrediction; silenceMs: number; speechMs: number; transcript?: string; pauses: PauseRecord[]; /** What `judge` made of the last pause's words, when it answered. */ judged?: unknown };

export type PauseWords = { text: string; verdict: Completeness; ms: number };
export type PauseRecord = { atMs: number; p: number; words?: string; verdict?: Completeness; waitMs: number; why: string; ms: number };

export type TurnDetectorOptions = {
	/** Silero probability counted as speech. */
	speechThreshold?: number;
	/** Silence after speech before Smart Turn is asked (Pipecat recommends 200 ms). */
	stopMs?: number;
	/** If Smart Turn keeps saying "not finished", end the turn after this much silence anyway. */
	maxSilenceMs?: number;
	/** Audio kept from before speech starts. */
	preRollMs?: number;
	/** Minimum speech in a turn; shorter blips are ignored. */
	minSpeechMs?: number;
	/** Speech this long emits speech-confirmed. */
	confirmMs?: number;
	/** Scale the wait by how sure Smart Turn and the words are (waitAfterPause); off: answer or wait maxSilenceMs. */
	adaptive?: boolean;
	/** Wait when it sounds unfinished but reads as a whole sentence. */
	shortWaitMs?: number;
	/** Wait when it's clearly mid-sentence. */
	longWaitMs?: number;
	/** Wait when it sounds finished but the words may be a sentence's start ("Okay." / "…it is."). */
	doubtWaitMs?: number;
	/** Transcribes the turn so far at a pause, for the words' vote (speech-to-text, ~30–60 ms). */
	textCheck?: (audio: Float32Array) => Promise<{ text: string }>;
	/**
	 * Judges the words at a pause by what they mean (the conversation controller): `wait` keeps
	 * listening for longWaitMs, otherwise the turn ends at once. It runs while the audio goes on:
	 * an answer that arrives after the person spoke again is dropped. Null or a failure: the
	 * wait from Smart Turn and the words stands.
	 */
	judge?: (text: string) => Promise<{ wait: boolean; why: string; judged: unknown } | null>;
	/** How long a pause waits for `judge` before the other wait stands. */
	judgeWaitMs?: number;
};

/**
 * Streaming turn detection: feed 16 kHz audio in any chunk size; events come back as speech
 * starts, pauses (with Smart Turn's verdict) and turns end. Mirrors Pipecat's VAD + Smart Turn.
 */
export class TurnDetector {
	private buf = new Float32Array(0);
	private turn: Float32Array[] = [];
	private preRoll: Float32Array[] = [];
	private inTurn = false;
	private silenceMs = 0;
	private speechMs = 0;
	private asked = false;
	private confirmed = false;
	private clockMs = 0;
	private waitMs = Infinity;
	private pauseText: string | undefined;
	private pauses: PauseRecord[] = [];
	private pauseSeq = 0;
	private judged: unknown;
	readonly o: Required<Omit<TurnDetectorOptions, "textCheck" | "judge">> & Pick<TurnDetectorOptions, "textCheck" | "judge">;

	constructor(
		private readonly vad: Pick<SileroVad, "frame" | "reset">,
		private readonly smart: Pick<SmartTurn, "predict">,
		opts: TurnDetectorOptions = {},
	) {
		this.o = { speechThreshold: 0.5, stopMs: 200, maxSilenceMs: 2500, preRollMs: 300, minSpeechMs: 200, confirmMs: 600, adaptive: false, shortWaitMs: 600, longWaitMs: 4500, doubtWaitMs: 1500, judgeWaitMs: 1500, ...opts };
	}

	reset() {
		this.vad.reset();
		this.buf = new Float32Array(0);
		this.turn = [];
		this.preRoll = [];
		this.inTurn = this.asked = this.confirmed = false;
		this.silenceMs = this.speechMs = 0;
		this.pauses = [];
		this.pauseSeq++;
		this.judged = undefined;
	}

	get active() {
		return this.inTurn;
	}

	/** How long the person has been speaking in the turn being heard, pauses left out. */
	get voicedMs() {
		return this.inTurn ? this.speechMs : 0;
	}

	/** The speech so far in the turn being heard (pre-roll included). */
	currentAudio(): Float32Array {
		return flatten(this.turn);
	}

	async push(chunk: Float32Array): Promise<TurnEvent[]> {
		const events: TurnEvent[] = [];
		const merged = new Float32Array(this.buf.length + chunk.length);
		merged.set(this.buf);
		merged.set(chunk, this.buf.length);
		let i = 0;
		const frameMs = (VAD_FRAME / RATE) * 1000;
		for (; i + VAD_FRAME <= merged.length; i += VAD_FRAME) {
			const frame = merged.slice(i, i + VAD_FRAME);
			const p = await this.vad.frame(frame);
			this.clockMs += frameMs;
			const isSpeech = p >= this.o.speechThreshold;
			if (!this.inTurn) {
				this.preRoll.push(frame);
				const keep = Math.ceil(this.o.preRollMs / frameMs);
				while (this.preRoll.length > keep) this.preRoll.shift();
				if (isSpeech) {
					this.inTurn = true;
					this.turn = [...this.preRoll];
					this.preRoll = [];
					this.speechMs = frameMs;
					this.silenceMs = 0;
					this.asked = this.confirmed = false;
					this.pauses = [];
					events.push({ kind: "speech-start", atMs: this.clockMs });
				}
				continue;
			}
			this.turn.push(frame);
			if (isSpeech) {
				this.speechMs += frameMs;
				this.silenceMs = 0;
				this.asked = false;
				this.pauseSeq++;
				this.judged = undefined;
				if (!this.confirmed && this.speechMs >= this.o.confirmMs) {
					this.confirmed = true;
					events.push({ kind: "speech-confirmed", atMs: this.clockMs });
				}
				continue;
			}
			this.silenceMs += frameMs;
			if (this.speechMs < this.o.minSpeechMs && this.silenceMs >= this.o.stopMs) {
				this.inTurn = false; // a blip, not speech
				this.turn = [];
				events.push({ kind: "speech-cancel", atMs: this.clockMs });
				continue;
			}
			if (!this.asked && this.silenceMs >= this.o.stopMs) {
				this.asked = true;
				const audio = flatten(this.turn);
				const t0 = performance.now();
				const [prediction, heard] = await Promise.all([
					this.smart.predict(audio),
					this.o.textCheck ? this.o.textCheck(audio).catch(() => null) : Promise.resolve(null),
				]);
				const words: PauseWords | null = heard ? { text: heard.text, verdict: textCompleteness(heard.text), ms: performance.now() - t0 } : null;
				const judge = words?.text ? this.o.judge : undefined;
				// With a judge, it alone sets the wait: judgeWaitMs while it thinks, and when it doesn't
				// answer. The sound and the word rules aren't consulted.
				const d = judge
					? { waitMs: this.o.judgeWaitMs, why: "the controller didn't answer" }
					: this.o.adaptive
						? waitAfterPause(prediction.probability, words?.verdict ?? null, this.o)
						: { waitMs: prediction.complete ? 0 : this.o.maxSilenceMs, why: prediction.complete ? "sounds finished" : "sounds unfinished" };
				this.waitMs = d.waitMs;
				this.pauseText = words?.text;
				const record: PauseRecord = { atMs: this.clockMs, p: prediction.probability, words: words?.text, verdict: words?.verdict, waitMs: d.waitMs, why: d.why, ms: performance.now() - t0 };
				this.pauses.push(record);
				events.push({ kind: "pause", atMs: this.clockMs, prediction, words, waitMs: this.waitMs, why: d.why });
				if (judge) {
					const seq = ++this.pauseSeq;
					const same = () => seq === this.pauseSeq && this.inTurn && this.asked;
					void judge(words!.text).then(
						(v) => {
							if (!same()) return;
							if (!v) return;
							this.judged = v.judged;
							this.waitMs = record.waitMs = v.wait ? this.o.longWaitMs : 0;
							record.why = v.why;
						},
						() => {},
					);
				} else if (this.silenceMs >= d.waitMs) {
					events.push({ kind: "turn-end", atMs: this.clockMs, reason: "smart-turn", audio, prediction, silenceMs: this.silenceMs, speechMs: this.speechMs, transcript: this.pauseText, pauses: this.pauses });
					this.inTurn = false;
					this.turn = [];
				}
			} else if (this.asked && this.silenceMs >= this.waitMs) {
				events.push({ kind: "turn-end", atMs: this.clockMs, reason: this.judged !== undefined && this.waitMs === 0 ? "judge" : this.waitMs >= this.o.maxSilenceMs && !this.o.adaptive ? "timeout" : "wait", audio: flatten(this.turn), silenceMs: this.silenceMs, speechMs: this.speechMs, transcript: this.pauseText, pauses: this.pauses, ...(this.judged !== undefined ? { judged: this.judged } : {}) });
				this.inTurn = false;
				this.turn = [];
			}
		}
		this.buf = merged.slice(i);
		return events;
	}
}

export function flatten(parts: Float32Array[]): Float32Array {
	const out = new Float32Array(parts.reduce((n, p) => n + p.length, 0));
	let o = 0;
	for (const p of parts) {
		out.set(p, o);
		o += p.length;
	}
	return out;
}
