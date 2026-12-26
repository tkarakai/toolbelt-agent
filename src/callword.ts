// Recording the call phrase and trying it (the "Call word" page, Experimental): the microphone of
// its own composer goes to the detector (voice/wake.ts) and to nothing else. No speech-to-text,
// no agent, and no audio is kept: four recordings become numbers in the plugin's data. Trying it
// is the same listening a sleeping conversation will do, with each verdict and its scores shown.
import { existsSync } from "node:fs";
import { join } from "node:path";
import type { ComposerVoice, Context } from "@toolbelt/sdk";
import type { VoiceSettings } from "./settings";
import type { VoiceLogEvent } from "./voicelog";
import type { SpeakerEncoder } from "./voice/speaker";
import type { SileroVad } from "./voice/turn";
import type { RecordEvent, WakeDetector, WakeEncoder, WakeEvent, WakeRecorder } from "./voice/wake";

/** The page's composer. */
export const WAKE_COMPOSER = "wake";
/** How many times the phrase is recorded (voice/wake.ts's WAKE_RECORDINGS, without loading it for the window). */
export const WAKE_TIMES = 4;
/** The likeness to the recorded voice a call needs with "Only answer me" on (voice/wake.ts's WAKE_VOICE). */
export const WAKE_LIKENESS = 0.4;
/** The microphone closes after this much audio with no speech in it: nobody is trying it any more. */
const QUIET_MS = 120_000;
/** Verdicts shown. */
const SHOWN = 4;

export type Heard = WakeEvent & { at: number };
export type CallWordView = {
	/** A phrase is saved. */
	saved: boolean;
	/** What the microphone is for: recording the phrase, trying it, or null while it's off. */
	doing: "recording" | "trying" | null;
	/** The next recordings replace the saved phrase. */
	again: boolean;
	/** Recordings kept so far. */
	count: number;
	/** What came of the last thing said while recording, or a remark on the phrase saved. */
	note: { text: string; tone: "success" | "warning" } | null;
	/** What was heard while trying, newest first, and how often it was the phrase. */
	heard: Heard[];
	calls: number;
};

type Loaded = { wake: typeof import("./voice/wake"); encoder: WakeEncoder; vad: () => Promise<Pick<SileroVad, "frame" | "reset">> };
type On = { session: string; ctx: Context; loaded: Loaded; recorder: WakeRecorder | null; detector: WakeDetector | null; chain: Promise<void>; quietMs: number };

export type CallWordOptions = {
	/** The voice data folder (`wake.json`). */
	dir: string;
	settings: () => VoiceSettings;
	/** Whether a voiceprint of the person is saved: "Only answer me" needs one. */
	hasVoiceprint: () => boolean;
	/** The voiceprint of the read sentences, to tell when the phrase is someone else's. */
	voiceprint: () => Promise<Float32Array | null>;
	load: () => Promise<Loaded>;
	changed: () => void;
	log?: (line: string) => void;
	record?: (event: VoiceLogEvent) => void;
	now?: () => number;
};

/** Below this the read sentences and the phrase are two people (the same person's were 0.45–0.65 in the test, others' at most 0.45). */
const SOMEONE_ELSE = 0.3;

const REFUSED: Record<Extract<RecordEvent, { kind: "refused" }>["why"], string> = {
	short: "That was too short. Two or more words work best, such as “hey” and a name.",
	long: "That was too long. Say only the call word, then pause.",
	different: "That sounded different from the ones before. Say it the same way again.",
};

export class CallWord {
	private on: On | null = null;
	private again = false;
	private note: CallWordView["note"] = null;
	private heard: Heard[] = [];
	private calls = 0;

	constructor(private readonly o: CallWordOptions) {}

	get saved() {
		return existsSync(join(this.o.dir, "wake.json"));
	}

	owns(session: string) {
		return this.on?.session === session;
	}

	composer(): ComposerVoice {
		const on = this.on;
		const label = this.saved && !this.again ? "Try it" : "Record";
		if (!on) return { only: true, label };
		return { only: true, label, state: "listening", hint: on.recorder ? `Say it: ${on.recorder.kept.length + 1} of ${WAKE_TIMES}` : "Say it, or anything else" };
	}

	view(): CallWordView {
		return { saved: this.saved, doing: this.on ? (this.on.recorder ? "recording" : "trying") : null, again: this.again, count: this.on?.recorder?.kept.length ?? 0, note: this.note, heard: this.heard, calls: this.calls };
	}

	/** The microphone opened on the page: records the phrase when there's none (or it's being replaced), else tries it. */
	async start(session: string, ctx: Context) {
		try {
			const loaded = await this.o.load();
			this.on = { session, ctx, loaded, recorder: null, detector: null, chain: Promise.resolve(), quietMs: 0 };
			if (!this.saved || this.again) await this.recording(this.on);
			else await this.trying(this.on);
		} catch (e) {
			this.on = null;
			ctx.toast(`Couldn't listen: ${(e as Error).message}`, "error");
			this.o.log?.(`call word: ${(e as Error).message}`);
			ctx.voice.end(session);
		}
		this.o.changed();
	}

	audio(pcm: Int16Array) {
		const on = this.on;
		if (!on) return;
		const audio = new Float32Array(pcm.length);
		for (let i = 0; i < pcm.length; i++) audio[i] = pcm[i]! / 32768;
		on.chain = on.chain.then(() => (this.on === on ? this.hear(on, audio) : undefined)).catch((e: Error) => {
			if (this.on !== on) return;
			on.ctx.toast(`Stopped listening: ${e.message}`, "error");
			this.o.log?.(`call word: ${e.message}`);
			this.end(on, "error");
		});
		return on.chain;
	}

	stopped(session: string, reason: string) {
		if (!this.owns(session)) return;
		this.o.record?.({ e: "wake-end", session, reason, calls: this.calls });
		this.on = null;
		this.o.changed();
	}

	/** "Record again": the saved phrase stays until the new one is complete. */
	async replace() {
		this.again = true;
		this.note = null;
		const on = this.on;
		if (on) await (on.chain = on.chain.then(() => this.recording(on)));
		this.o.changed();
	}

	/** Leaves "Record again" without recording. */
	keep() {
		this.again = false;
		this.note = null;
	}

	async forget() {
		const { wake } = await this.o.load();
		wake.deleteWake(this.o.dir);
		if (this.on) this.end(this.on, "forgotten");
		this.again = false;
		this.note = null;
		this.heard = [];
		this.calls = 0;
		this.o.record?.({ e: "wake-forget", what: "phrase" });
		this.o.changed();
	}

	/** "Only answer me" was forgotten: so is the voice of the phrase, but not the phrase. */
	async forgetVoice() {
		if (!this.saved) return;
		const { wake } = await this.o.load();
		wake.forgetWakeVoice(this.o.dir);
		this.o.record?.({ e: "wake-forget", what: "voice" });
	}

	/** New sentences were read for "Only answer me": what to tell the person about the phrase's voice, if anything. */
	async voiceChanged(voiceprint: Float32Array): Promise<string | null> {
		if (!this.saved) return null;
		const { wake, encoder } = await this.o.load();
		const word = wake.loadWake(this.o.dir, encoder.id);
		if (!word) return null;
		const alike = word.voiceprint ? dot(word.voiceprint, voiceprint) : null;
		this.o.record?.({ e: "wake-voice", alike: alike === null ? null : round(alike), needs: SOMEONE_ELSE });
		if (alike === null) return "Record your call word again too, so it's checked for your voice.";
		return alike < SOMEONE_ELSE ? "Your call word sounds like someone else recorded it. Record it again in your voice." : null;
	}

	close() {
		if (this.on) this.end(this.on, "closed");
	}

	private async recording(on: On) {
		on.detector = null;
		on.quietMs = 0;
		on.recorder = new on.loaded.wake.WakeRecorder(await on.loaded.vad(), on.loaded.encoder);
		this.note = null;
		this.o.record?.({ e: "wake-start", session: on.session, doing: "recording" });
	}

	private async trying(on: On) {
		const word = on.loaded.wake.loadWake(this.o.dir, on.loaded.encoder.id);
		if (!word) throw new Error("the saved call word can't be read. Record it again.");
		const s = this.o.settings();
		on.recorder = null;
		on.quietMs = 0;
		on.detector = new on.loaded.wake.WakeDetector(await on.loaded.vad(), on.loaded.encoder, word, {
			sensitivity: () => this.o.settings().wake,
			onlyMe: () => this.o.settings().onlyMe && this.o.hasVoiceprint(),
		});
		this.heard = [];
		this.calls = 0;
		this.o.record?.({ e: "wake-start", session: on.session, doing: "trying", sensitivity: s.wake, onlyMe: s.onlyMe && this.o.hasVoiceprint(), phraseMs: Math.round(word.ms), spread: round(word.spread), cutoff: round(word.cutoff(s.wake)), voiceprint: !!word.voiceprint });
	}

	private async hear(on: On, audio: Float32Array) {
		on.quietMs += (audio.length / 16000) * 1000;
		if (on.recorder)
			for (const e of await on.recorder.push(audio)) {
				if (this.on !== on) return;
				on.quietMs = 0;
				this.o.record?.({ e: "wake-record", session: on.session, ...e, ...(e.distance === null ? {} : { distance: round(e.distance) }) });
				this.note = e.kind === "refused" ? { text: REFUSED[e.why], tone: "warning" } : e.restarted ? { text: "The first one was the odd one out: counting from these two.", tone: "warning" } : null;
				if (on.recorder.done) await this.save(on, on.recorder);
				this.o.changed();
				if (!on.recorder) break;
			}
		else if (on.detector)
			for (const e of await on.detector.push(audio)) {
				if (this.on !== on) return;
				on.quietMs = 0;
				this.o.record?.({ e: "wake-heard", session: on.session, ...e, score: round(e.score), cutoff: round(e.cutoff), ...(e.voice ? { voice: { score: round(e.voice.score), needs: e.voice.needs } } : {}) });
				if (e.kind === "call") this.calls++;
				if (this.note?.tone === "success") this.note = null;
				this.heard = [{ ...e, at: this.now() }, ...this.heard].slice(0, SHOWN);
				this.o.changed();
			}
		if (on.quietMs >= QUIET_MS) this.end(on, "quiet");
	}

	/** All recordings are in: saved, checked against the person's voice, and straight on to trying it. */
	private async save(on: On, recorder: WakeRecorder) {
		const { wake, encoder } = on.loaded;
		wake.saveWake(this.o.dir, encoder.id, recorder.kept);
		this.again = false;
		await this.trying(on);
		const voiceprint = this.o.hasVoiceprint() ? await this.o.voiceprint() : null;
		const other = voiceprint ? await this.voiceChanged(voiceprint) : null;
		this.note = other ? { text: other, tone: "warning" } : { text: "Saved. Now try it: say your call word, and other things too.", tone: "success" };
	}

	private end(on: On, reason: string) {
		on.ctx.voice.end(on.session);
		this.stopped(on.session, reason);
	}

	private now() {
		return this.o.now?.() ?? Date.now();
	}
}

const dot = (a: Float32Array, b: Float32Array) => a.reduce((n, x, i) => n + x * b[i]!, 0);
const round = (n: number) => (Number.isFinite(n) ? Math.round(n * 1000) / 1000 : null);

/** The listening parts alone: speech detection and the speaker model on one thread (`Talk` loads onnxruntime first). */
export async function loadCallWord(): Promise<Loaded> {
	const [wake, speaker, turn] = await Promise.all([import("./voice/wake"), import("./voice/speaker"), import("./voice/turn")]);
	const encoder: SpeakerEncoder = await speaker.SpeakerEncoder.load("speaker-campplus", 1);
	return { wake, encoder, vad: () => turn.SileroVad.load() };
}
