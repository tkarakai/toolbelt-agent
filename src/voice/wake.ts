// The call phrase ("hey buddy"): what wakes a sleeping conversation. It's matched by how it
// sounds in the person's own recordings, never by spelling, so it can be a name in any language.
//
// The speaker model already shipped for "Only answer me" has a layer that still follows the sounds
// being said (speaker.ts `sounds`, a vector per 20 ms). Four recordings of the phrase are kept as
// those vectors. While someone speaks, the last two seconds are compared with each recording by
// dynamic time warping (the phrase said faster or slower still lines up), and what counts is the
// worst-matching stretch of the phrase, not the average: "hey bunny" is mostly "hey buddy".
//
// The recordings also give a voiceprint of the phrase itself: at 0.6 s a phrase is too short to
// compare with the voiceprint of three read sentences, but not with the same words by the same voice.
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { centroid, cosine, type Frames, type SpeakerEncoder, type SpeakerModelId } from "./speaker.ts";
import { VAD_FRAME, type SileroVad } from "./turn.ts";
import ordinary from "./wake-ordinary.json";

const RATE = 16000;
/** How many times the phrase is recorded. */
export const WAKE_RECORDINGS = 4;
/** One vector per 20 ms. */
const FRAME_MS = 20;
/** The stretch of the phrase the score is taken over: about a syllable. */
const PART = 10;

/** Lines vectors up with ordinary speech: each number by how it usually is, then unit length. */
export function normalizeSounds(f: Frames, usual: { mean: number[]; std: number[] } = ordinary): Frames {
	const data = new Float32Array(f.data.length);
	for (let t = 0; t < f.count; t++) {
		let n = 0;
		for (let d = 0; d < f.dim; d++) {
			const i = t * f.dim + d;
			const v = (f.data[i]! - usual.mean[d]!) / usual.std[d]!;
			data[i] = v;
			n += v * v;
		}
		n = Math.sqrt(n) || 1;
		for (let d = 0; d < f.dim; d++) data[t * f.dim + d]! /= n;
	}
	return { data, count: f.count, dim: f.dim };
}

/** Where a recording fits in the audio: `worst` is the mean distance (0–2) over its worst-matching part; `from` and `to` are frames. */
export type Fit = { worst: number; mean: number; from: number; to: number };

/** Fits a whole recording anywhere in the audio, up to twice as slow or as fast. */
export function fit(phrase: Frames, audio: Frames): Fit | null {
	const n = phrase.count;
	const m = audio.count;
	if (!n || !m) return null;
	const dim = phrase.dim;
	const cost = new Float32Array(n * m);
	for (let i = 0; i < n; i++)
		for (let j = 0; j < m; j++) {
			let s = 0;
			for (let d = 0, a = i * dim, b = j * dim; d < dim; d++, a++, b++) s += phrase.data[a]! * audio.data[b]!;
			cost[i * m + j] = 1 - s;
		}
	// Every row of the phrase is used once; the audio may stand still, step one frame or skip one.
	const sum = new Float32Array(n * m);
	const step = new Uint8Array(n * m);
	for (let j = 0; j < m; j++) sum[j] = cost[j]!;
	for (let i = 1; i < n; i++)
		for (let j = 0; j < m; j++) {
			const up = (i - 1) * m + j;
			let best = sum[up]!;
			let by = 0;
			if (j >= 1 && sum[up - 1]! < best) (best = sum[up - 1]!), (by = 1);
			if (j >= 2 && sum[up - 2]! < best) (best = sum[up - 2]!), (by = 2);
			sum[i * m + j] = best + cost[i * m + j]!;
			step[i * m + j] = by;
		}
	let to = 0;
	for (let j = 1; j < m; j++) if (sum[(n - 1) * m + j]! < sum[(n - 1) * m + to]!) to = j;
	const path = new Float32Array(n);
	let j = to;
	for (let i = n - 1; i >= 0; i--) {
		path[i] = cost[i * m + j]!;
		if (i) j -= step[i * m + j]!;
	}
	const part = Math.min(PART, n);
	let run = 0;
	let worst = 0;
	for (let i = 0; i < n; i++) {
		run += path[i]!;
		if (i >= part) run -= path[i - part]!;
		if (i >= part - 1) worst = Math.max(worst, run / part);
	}
	return { worst, mean: sum[(n - 1) * m + to]! / n, from: j, to };
}

/** The phrase in the audio by all its recordings: the middle of the three that fit best, so one odd recording doesn't decide. */
export function fitAll(phrases: Frames[], audio: Frames): Fit | null {
	const fits = phrases.map((p) => fit(p, audio)).filter((f): f is Fit => !!f);
	fits.sort((a, b) => a.worst - b.worst);
	return fits[Math.floor((Math.min(3, fits.length) - 1) / 2)] ?? null;
}

/**
 * Where the phrase is in a recording: from the first to the last moment louder than the quiet
 * around it, within what was heard as speech (`from`, `to` in samples), so no silence is matched.
 */
export function phraseIn(audio: Float32Array, from = 0, to = audio.length): { from: number; to: number } {
	const win = RATE / 100;
	const levels: number[] = [];
	for (let i = 0; i + win <= audio.length; i += win) {
		let s = 0;
		for (let j = i; j < i + win; j++) s += audio[j]! * audio[j]!;
		levels.push(Math.sqrt(s / win));
	}
	const first = Math.max(0, Math.floor(from / win));
	const last = Math.min(levels.length, Math.ceil(to / win));
	const inside = levels.slice(first, last);
	const cut = Math.max(Math.max(...inside, 0) * 0.05, [...levels].sort((a, b) => a - b)[Math.floor(levels.length / 10)]! * 2);
	const loud = inside.map((l) => l > cut);
	if (!loud.includes(true)) return { from, to };
	return { from: (first + loud.indexOf(true)) * win, to: (first + loud.lastIndexOf(true) + 1) * win };
}

/** One recording of the phrase: its sounds (as the model gives them, so a later version can weigh them anew) and its voice. */
export type WakeRecording = { sounds: Frames; vector: Float32Array };

/** What records and matches the phrase: the speaker model, or a test's stand-in. */
export type WakeEncoder = Pick<SpeakerEncoder, "sounds" | "embed"> & { readonly id: SpeakerModelId };

const frameAt = (sample: number) => sample / RATE / (FRAME_MS / 1000);
const sampleAt = (frame: number) => Math.round((frame * FRAME_MS * RATE) / 1000);

/** What a recording is kept as. `from` and `to`: where speech was heard in the audio, in samples. */
export async function recordPhrase(encoder: WakeEncoder, audio: Float32Array, from = 0, to = audio.length): Promise<WakeRecording> {
	const at = phraseIn(audio, from, to);
	const all = await encoder.sounds(audio);
	const a = Math.max(0, Math.floor(frameAt(at.from)));
	const b = Math.min(all.count, Math.ceil(frameAt(at.to)));
	if (b - a < PART) throw new Error("too short for a call phrase");
	return { sounds: { data: all.data.slice(a * all.dim, b * all.dim), count: b - a, dim: all.dim }, vector: (await encoder.embed(audio.subarray(at.from, at.to), { trim: false })).vector };
}

/** A phrase shorter than this is said by accident all day; a longer one doesn't fit the two seconds compared. */
export const PHRASE_MS = { min: 400, max: 1500 };
/** Two recordings further apart than this, or one half as long again as the other, aren't the same phrase. */
const DIFFERENT = 0.6;
const LONGER = 1.8;

/** Whether two recordings are the same phrase, by their sounds. */
export function samePhrase(a: Frames, b: Frames): { same: boolean; distance: number } {
	const distance = Math.min(fit(a, b)?.worst ?? 2, fit(b, a)?.worst ?? 2);
	return { same: distance <= DIFFERENT && Math.max(a.count, b.count) <= LONGER * Math.min(a.count, b.count), distance };
}

/** How close a call must come: stricter wakes less by similar names and misses more calls. */
export type Sensitivity = "strict" | "normal" | "relaxed";
/**
 * The furthest a call may be, before half of how much the recordings differ among themselves is
 * added. Set on synthetic speech: 24 phrases and voices in 17 languages, 576 calls with echo and
 * noise. Normal caught 93%, no ordinary sentence of 288 woke it, and names that sound alike did in
 * 30% (nearly all of them "hey bunny" for "hey buddy"). In a quiet room calls score 0.3–0.4.
 */
const REACH: Record<Sensitivity, number> = { strict: 0.35, normal: 0.4, relaxed: 0.45 };
/** Recordings that differ a lot allow no more than this: past it ordinary speech starts to match. */
const MOST_SPREAD = 0.34;
/**
 * The average likeness to the recordings' voice a call needs, with "Only answer me" on: at most
 * this, and less for someone whose own recordings are less alike (`WakeWord.voiceNeeds`). In a real
 * room one person's recordings were 0.42–0.49 alike and their calls 0.38–0.52, where synthetic
 * voices are 0.8 alike. Not below `LEAST_VOICE`: other people pass more often the lower it is.
 */
export const WAKE_VOICE = 0.4;
const LEAST_VOICE = 0.3;
/** A call may be this much less alike than the recordings are to each other. */
const VOICE_SLACK = 0.8;

/** The recorded phrase, ready to be listened for. */
export class WakeWord {
	private readonly phrases: Frames[];
	/** How far each recording is from the others, on average (0: said exactly alike). */
	readonly spread: number;
	/** The phrase's voiceprint, or null when it was forgotten. */
	readonly voiceprint: Float32Array | null;
	/** The likeness to the recordings' voice a call needs. */
	readonly voiceNeeds: number;

	constructor(private readonly recordings: WakeRecording[]) {
		this.phrases = recordings.map((r) => normalizeSounds(r.sounds));
		const own = this.phrases.map((p, i) => fitAll(this.phrases.filter((_, j) => j !== i), p)?.worst ?? 0);
		this.spread = own.reduce((n, x) => n + x, 0) / (own.length || 1);
		const vectors = recordings.map((r) => r.vector).filter((v) => v.length);
		this.voiceprint = vectors.length ? centroid(vectors) : null;
		const pairs = vectors.flatMap((a, i) => vectors.slice(i + 1).map((b) => cosine(a, b)));
		const alike = pairs.length ? pairs.reduce((n, x) => n + x, 0) / pairs.length : 1;
		this.voiceNeeds = Math.min(WAKE_VOICE, Math.max(LEAST_VOICE, alike * VOICE_SLACK));
	}

	/** How long the phrase is, in ms. */
	get ms() {
		return (this.phrases.reduce((n, p) => n + p.count, 0) / (this.phrases.length || 1)) * FRAME_MS;
	}

	cutoff(sensitivity: Sensitivity = "normal") {
		return REACH[sensitivity] + Math.min(this.spread, MOST_SPREAD) / 2;
	}

	/** Where the phrase fits best in the audio's sounds. */
	find(sounds: Frames): Fit | null {
		return fitAll(this.phrases, normalizeSounds(sounds));
	}

	/** How alike a voice saying the phrase is to the recordings' (their average), or null without a voiceprint. */
	voice(vector: Float32Array): number | null {
		const v = this.recordings.map((r) => r.vector).filter((r) => r.length);
		return v.length ? v.reduce((n, r) => n + cosine(r, vector), 0) / v.length : null;
	}
}

// ── Listening ──────────────────────────────────────────────────────────────────────────────

/** Speech shorter than this is a cough or a click. */
const LEAST_SPEECH_MS = 200;
/** Quiet that ends a stretch of speech: longer than the gap between a phrase's words. */
const QUIET_MS = 500;
/** Kept before a stretch's first speech frame: the detector needs a moment to notice a soft "h". */
const LEAD_MS = 300;
const VAD_MS = (VAD_FRAME / RATE) * 1000;

type Vad = Pick<SileroVad, "frame" | "reset">;

/** Cuts the microphone's audio into 32 ms frames, each with whether someone is speaking. */
class SpeechFrames {
	private rest = new Float32Array(0);
	constructor(
		private readonly vad: Vad,
		private readonly threshold = 0.5,
	) {}

	async *push(chunk: Float32Array): AsyncGenerator<{ frame: Float32Array; speech: boolean }> {
		const all = new Float32Array(this.rest.length + chunk.length);
		all.set(this.rest);
		all.set(chunk, this.rest.length);
		const whole = all.length - (all.length % VAD_FRAME);
		this.rest = all.slice(whole);
		for (let i = 0; i < whole; i += VAD_FRAME) {
			const frame = all.slice(i, i + VAD_FRAME);
			yield { frame, speech: (await this.vad.frame(frame)) >= this.threshold };
		}
	}
}

/** What came of one attempt at recording the phrase. */
export type RecordEvent =
	/** `count` recordings are kept now; `restarted`: the one before was the odd one out and went. */
	| { kind: "kept"; count: number; ms: number; distance: number | null; restarted: boolean }
	| { kind: "refused"; why: "short" | "long" | "different"; ms: number; distance: number | null };

/** Records the phrase `WAKE_RECORDINGS` times: each stretch of speech is one attempt, and must sound like the ones before. */
export class WakeRecorder {
	readonly kept: WakeRecording[] = [];
	private readonly frames: SpeechFrames;
	private audio: Float32Array[] = [];
	private speechFrom = -1;
	private speechTo = 0;
	private speechMs = 0;
	/** The last recording that sounded different: when the next one is like it, the first was the odd one. */
	private odd: WakeRecording | null = null;

	constructor(
		vad: Vad,
		private readonly encoder: WakeEncoder,
	) {
		this.frames = new SpeechFrames(vad);
	}

	get done() {
		return this.kept.length >= WAKE_RECORDINGS;
	}

	async push(chunk: Float32Array): Promise<RecordEvent[]> {
		const events: RecordEvent[] = [];
		for await (const { frame, speech } of this.frames.push(chunk)) {
			if (this.done) break;
			this.audio.push(frame);
			if (speech) {
				if (this.speechFrom < 0) this.speechFrom = this.audio.length - 1;
				this.speechTo = this.audio.length;
				this.speechMs += VAD_MS;
			} else if (this.speechFrom < 0) {
				if (this.audio.length * VAD_MS > LEAD_MS) this.audio.shift();
			} else if ((this.audio.length - this.speechTo) * VAD_MS >= QUIET_MS) {
				const e = this.speechMs < LEAST_SPEECH_MS ? null : await this.attempt();
				if (e) events.push(e);
				this.audio = this.audio.slice(-Math.ceil(LEAD_MS / VAD_MS));
				this.speechFrom = -1;
				this.speechMs = 0;
			}
		}
		return events;
	}

	private async attempt(): Promise<RecordEvent> {
		const audio = new Float32Array(this.audio.length * VAD_FRAME);
		this.audio.forEach((f, i) => audio.set(f, i * VAD_FRAME));
		// Two frames either side: speech is noticed a little late and let go a little early.
		const from = Math.max(0, this.speechFrom - 2) * VAD_FRAME;
		const to = Math.min(audio.length, (this.speechTo + 2) * VAD_FRAME);
		const at = phraseIn(audio, from, to);
		const ms = Math.round(((at.to - at.from) / RATE) * 1000);
		if (ms < PHRASE_MS.min) return { kind: "refused", why: "short", ms, distance: null };
		if (ms > PHRASE_MS.max) return { kind: "refused", why: "long", ms, distance: null };
		const r = await recordPhrase(this.encoder, audio, from, to);
		if (!this.kept.length) {
			this.kept.push(r);
			return { kind: "kept", count: 1, ms, distance: null, restarted: false };
		}
		const like = (o: WakeRecording) => samePhrase(normalizeSounds(o.sounds), normalizeSounds(r.sounds));
		const best = this.kept.map(like).sort((a, b) => Number(b.same) - Number(a.same) || a.distance - b.distance)[0]!;
		if (best.same) {
			this.kept.push(r);
			this.odd = null;
			return { kind: "kept", count: this.kept.length, ms, distance: best.distance, restarted: false };
		}
		if (this.kept.length === 1 && this.odd && like(this.odd).same) {
			this.kept.splice(0, 1, this.odd, r);
			this.odd = null;
			return { kind: "kept", count: 2, ms, distance: best.distance, restarted: true };
		}
		this.odd = r;
		return { kind: "refused", why: "different", ms, distance: best.distance };
	}
}

/** How far back a check looks. */
const WINDOW = 2 * RATE;
/** The least audio a check can judge: the model weighs each moment against the ones around it. */
const LEAST_WINDOW = RATE;
/** How often the phrase is looked for while someone speaks, and how long after their last sound. */
const EVERY_MS = 240;
const AFTER_MS = 400;

/** What was heard: the phrase, the phrase in another voice, or a stretch of speech without it. `score` is the distance (lower is closer) and must be within `cutoff`. */
export type WakeEvent = {
	kind: "call" | "not-me" | "other";
	score: number;
	cutoff: number;
	/** The voice check, when a voiceprint of the phrase is there. It decides only with "Only answer me" on. */
	voice: { score: number; needs: number } | null;
	/** When, in the audio heard so far, and how many checks the stretch of speech took. */
	atMs: number;
	checks: number;
	/** Where the phrase ended (a call), in the same time: what follows was said to the assistant. */
	endMs?: number;
};

/** Listens for the phrase, and for nothing else: no speech is turned into words. */
export class WakeDetector {
	private readonly frames: SpeechFrames;
	private recent = new Float32Array(0);
	private atMs = 0;
	private lastSpeech = -Infinity;
	private lastCheck = -Infinity;
	private speechMs = 0;
	private checks = 0;
	private best = Infinity;
	private notMe: Pick<WakeEvent, "score" | "voice"> | null = null;

	constructor(
		vad: Vad,
		private readonly encoder: WakeEncoder,
		private readonly word: WakeWord,
		/** Read at each check, so a change in the settings counts at once. */
		private readonly o: { sensitivity: () => Sensitivity; onlyMe: () => boolean },
	) {
		this.frames = new SpeechFrames(vad);
	}

	async push(chunk: Float32Array): Promise<WakeEvent[]> {
		const events: WakeEvent[] = [];
		for await (const { frame, speech } of this.frames.push(chunk)) {
			this.atMs += VAD_MS;
			const keep = this.recent.subarray(Math.max(0, this.recent.length + frame.length - WINDOW));
			const next = new Float32Array(keep.length + frame.length);
			next.set(keep);
			next.set(frame, keep.length);
			this.recent = next;
			if (speech) {
				this.lastSpeech = this.atMs;
				this.speechMs += VAD_MS;
			}
			const quiet = this.atMs - this.lastSpeech;
			if (this.speechMs >= LEAST_SPEECH_MS && quiet <= AFTER_MS && this.atMs - this.lastCheck >= EVERY_MS && this.recent.length >= LEAST_WINDOW) {
				this.lastCheck = this.atMs;
				const call = await this.check();
				if (call) events.push(call);
			}
			if (quiet >= QUIET_MS && this.speechMs) {
				if (this.checks) events.push(this.event(this.notMe ? "not-me" : "other", this.notMe?.score ?? this.best, this.notMe?.voice ?? null));
				this.over();
			}
		}
		return events;
	}

	private event(kind: WakeEvent["kind"], score: number, voice: WakeEvent["voice"]): WakeEvent {
		return { kind, score, cutoff: this.word.cutoff(this.o.sensitivity()), voice, atMs: Math.round(this.atMs), checks: this.checks };
	}

	private over() {
		this.speechMs = this.checks = 0;
		this.best = Infinity;
		this.notMe = null;
	}

	private async check(): Promise<WakeEvent | null> {
		const at = this.word.find(await this.encoder.sounds(this.recent));
		if (!at) return null;
		this.checks++;
		this.best = Math.min(this.best, at.worst);
		if (at.worst > this.word.cutoff(this.o.sensitivity())) return null;
		const margin = 3; // frames: as much around the phrase as a recording's voiceprint has
		const said = this.recent.subarray(sampleAt(Math.max(0, at.from - margin)), sampleAt(at.to + 1 + margin));
		const score = this.word.voiceprint && said.length > RATE / 4 ? this.word.voice((await this.encoder.embed(said, { trim: false })).vector) : null;
		const voice = score === null ? null : { score, needs: this.word.voiceNeeds };
		// Someone else, or the phrase not heard whole yet: the next checks may still take it for the person.
		if (this.o.onlyMe() && voice && voice.score < voice.needs) {
			if (!this.notMe || voice.score > this.notMe.voice!.score) this.notMe = { score: at.worst, voice };
			return null;
		}
		const endMs = Math.round(this.atMs - ((this.recent.length - Math.min(this.recent.length, sampleAt(at.to + 1))) / RATE) * 1000);
		const e = { ...this.event("call", at.worst, voice), endMs };
		// The same call isn't heard twice: only what comes after it is looked at from here on.
		this.recent = this.recent.slice(Math.min(this.recent.length, sampleAt(at.to + 1)));
		this.over();
		return e;
	}
}

// ── The phrase on disk ─────────────────────────────────────────────────────────────────────

/** `wake.json`: the recordings as the model's numbers, never their audio. */
type SavedWake = { version: 1; model: SpeakerModelId; createdAt: string; recordings: { count: number; dim: number; sounds: string; vector: number[] }[] };

const fileOf = (dir: string) => join(dir, "wake.json");

export function saveWake(dir: string, model: SpeakerModelId, recordings: WakeRecording[], createdAt = new Date().toISOString()) {
	const saved: SavedWake = {
		version: 1,
		model,
		createdAt,
		recordings: recordings.map((r) => ({ count: r.sounds.count, dim: r.sounds.dim, sounds: Buffer.from(r.sounds.data.buffer, r.sounds.data.byteOffset, r.sounds.data.byteLength).toString("base64"), vector: [...r.vector] })),
	};
	mkdirSync(dir, { recursive: true, mode: 0o700 });
	const tmp = `${fileOf(dir)}.tmp`;
	writeFileSync(tmp, JSON.stringify(saved), { mode: 0o600 });
	renameSync(tmp, fileOf(dir));
}

function readWake(dir: string): { saved: SavedWake; recordings: WakeRecording[] } | null {
	try {
		const saved = JSON.parse(readFileSync(fileOf(dir), "utf8")) as SavedWake;
		if (saved.version !== 1 || !Array.isArray(saved.recordings) || !saved.recordings.length) return null;
		const recordings = saved.recordings.map((r) => {
			const bytes = Uint8Array.from(Buffer.from(r.sounds, "base64"));
			const data = new Float32Array(bytes.buffer, 0, bytes.length >> 2);
			if (r.dim !== ordinary.mean.length || r.count < PART || data.length !== r.count * r.dim || !data.every(Number.isFinite)) throw new Error("not a recording");
			return { sounds: { data, count: r.count, dim: r.dim }, vector: Float32Array.from(r.vector) };
		});
		return { saved, recordings };
	} catch {
		return null;
	}
}

/** The saved phrase, or null: none, damaged, or made with another model. */
export function loadWake(dir: string, model: SpeakerModelId): WakeWord | null {
	const w = readWake(dir);
	return w && w.saved.model === model ? new WakeWord(w.recordings) : null;
}

/** Forgets whose voice the phrase was recorded in, and keeps the phrase. */
export function forgetWakeVoice(dir: string) {
	const w = readWake(dir);
	if (w) saveWake(dir, w.saved.model, w.recordings.map((r) => ({ ...r, vector: new Float32Array(0) })), w.saved.createdAt);
}

export function deleteWake(dir: string) {
	rmSync(fileOf(dir), { force: true });
}
