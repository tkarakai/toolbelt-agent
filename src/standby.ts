// Asleep, listening for the call word (capability `ui.voice-standby`, experimental). ToolBelt gives
// the Mac's microphone while no conversation is on; it goes to the detector (voice/wake.ts) and to
// nothing else. When the call word is heard, ToolBelt is asked to open the conversation, and what
// was said after the word is handed to it, so "hey buddy, what's due today?" is one sentence.
//
// Only the last seconds of audio are held, in memory. The log gets each call and near miss with the
// scores that decided it, and how much else was heard, never what was said.
import type { Context, VoiceStandbyState } from "@toolbelt/sdk";
import type { VoiceSettings } from "./settings";
import type { VoiceLogEvent } from "./voicelog";
import type { SileroVad } from "./voice/turn";
import type { WakeDetector, WakeEncoder, WakeEvent } from "./voice/wake";

const RATE = 16000;
/** Audio held while asleep: more than the detector looks back (2 s), and what may wait while its models load. */
const HELD = 6 * RATE;
/** After a call, the conversation has this long to open; then it listens for the call word again. ToolBelt gives up sooner. */
const OPENING = 20 * RATE;
/** Not the call word, but this much over the cutoff at most: worth a line in the log. */
const NEAR = 1.15;

type Loaded = { wake: typeof import("./voice/wake"); encoder: WakeEncoder; vad: () => Promise<Pick<SileroVad, "frame" | "reset">> };
export type StandbyView = { state: VoiceStandbyState | null; until?: number; problem: string | null };
export type Call = WakeEvent & { sensitivity: VoiceSettings["wake"]; onlyMe: boolean };

type On = {
	session: string;
	detector: WakeDetector | null;
	chain: Promise<void>;
	/** The audio held, and where it ends in all the audio of this session (samples). */
	held: Int16Array[];
	end: number;
	/** How much of it the detector got, and how much it never will (what followed a call that opened nothing). */
	fed: number;
	skipped: number;
	/** The call word was heard, and ended here: from there on it's the conversation's. */
	calledAt: number | null;
	/** The conversation, once it's open: it gets this audio until its own microphone is there. */
	sink: ((pcm: Int16Array) => void) | null;
	/** Speech that wasn't the call word: how often, and the closest it came. */
	others: number;
	closest: number;
	sinceMs: number;
};

export type StandbyOptions = {
	/** The voice data folder (`wake.json`). */
	dir: string;
	surface: string;
	composer: string;
	settings: () => VoiceSettings;
	/** A call word is recorded. */
	saved: () => boolean;
	hasVoiceprint: () => boolean;
	load: () => Promise<Loaded>;
	/** The call word was heard: the conversation is about to open on the composer. */
	called: (call: Call) => void;
	changed: () => void;
	log?: (line: string) => void;
	record?: (event: VoiceLogEvent) => void;
	now?: () => number;
};

export class Standby {
	private ctx?: Context;
	private asked = false;
	private on: On | null = null;
	private view_: StandbyView = { state: null, problem: null };

	constructor(private readonly o: StandbyOptions) {}

	/** ToolBelt can listen while no conversation is on. */
	static offered(ctx: Context | undefined): boolean {
		return !!ctx?.capabilities.has("ui.voice") && ctx.capabilities.has("ui.voice-standby");
	}

	view(): StandbyView {
		return this.view_;
	}

	/** Asks ToolBelt to listen, or to stop, as the settings and the recorded call word say now. `again`: the call word was just recorded. */
	sync(ctx: Context | undefined = this.ctx, again = false) {
		this.ctx = ctx;
		// After a problem it asks again only when there's something new to listen with.
		if (again && this.view_.problem) this.asked = false;
		if (!ctx || ctx.mode !== "active" || !Standby.offered(ctx)) return;
		const s = this.o.settings();
		const want = s.on && s.standby && this.o.saved();
		if (want === this.asked) return;
		this.asked = want;
		if (!want) this.view_ = { state: null, problem: null };
		// ToolBelt asks the person the first time, says that it listens, and has its own pause.
		ctx.voice.standby(want ? { surface: this.o.surface, composer: this.o.composer, label: "your call word" } : null);
	}

	/** Whether ToolBelt listens now, or why not. */
	state(state: VoiceStandbyState, until?: number) {
		if (state === this.view_.state && until === this.view_.until) return;
		this.o.record?.({ e: "standby", state, ...(until === undefined ? {} : { until }) });
		this.view_ = { ...this.view_, state, until };
		this.o.changed();
	}

	owns(session: string) {
		return this.on?.session === session;
	}

	/** ToolBelt started listening. `via`: on the Mac, or on a paired phone ("remote"), whose browser processes its audio. */
	async start(session: string, via = "window") {
		const on: On = { session, detector: null, chain: Promise.resolve(), held: [], end: 0, fed: 0, skipped: 0, calledAt: null, sink: null, others: 0, closest: Infinity, sinceMs: this.now() };
		this.on = on;
		on.chain = this.listen(on, via).catch((e: Error) => this.fail(on, e));
		await on.chain;
	}

	audio(pcm: Int16Array): Promise<void> | undefined {
		const on = this.on;
		if (!on) return;
		if (on.sink) return void on.sink(pcm);
		if (on.calledAt !== null && on.end - on.calledAt > OPENING) this.missed(on);
		on.held.push(pcm);
		on.end += pcm.length;
		const keep = on.calledAt === null ? HELD : HELD + OPENING;
		for (let n = on.held.reduce((sum, p) => sum + p.length, 0); n - on.held[0]!.length > keep; ) n -= on.held.shift()!.length;
		if (on.calledAt !== null) return;
		const audio = Float32Array.from(pcm, (x) => x / 32768);
		on.chain = on.chain.then(() => this.hear(on, audio)).catch((e: Error) => this.fail(on, e));
		return on.chain;
	}

	/** The conversation opened: it gets what was said since the call word, and what's still said until its own audio comes. */
	handOver(sink: (pcm: Int16Array) => void): number {
		const on = this.on;
		if (!on || on.calledAt === null) return 0;
		let at = on.end - on.held.reduce((n, p) => n + p.length, 0);
		let given = 0;
		for (const p of on.held) {
			const from = Math.max(0, on.calledAt - at);
			at += p.length;
			if (from >= p.length) continue;
			sink(from ? p.slice(from) : p);
			given += p.length - from;
		}
		on.held = [];
		on.sink = sink;
		return Math.round((given / RATE) * 1000);
	}

	stopped(session: string, reason: string) {
		const on = this.on;
		if (on?.session !== session) return;
		this.on = null;
		this.o.record?.({ e: "standby-end", session, reason, minutes: round((this.now() - on.sinceMs) / 60_000), others: on.others, closest: round(on.closest) });
	}

	close() {
		if (this.on) this.stopped(this.on.session, "closed");
	}

	private async listen(on: On, via: string) {
		const loaded = await this.o.load();
		const word = loaded.wake.loadWake(this.o.dir, loaded.encoder.id);
		if (!word) throw new Error("The saved call word can't be read. Record it again.");
		on.detector = new loaded.wake.WakeDetector(await loaded.vad(), loaded.encoder, word, { sensitivity: () => this.o.settings().wake, onlyMe: () => this.onlyMe() });
		this.view_ = { ...this.view_, problem: null };
		this.o.record?.({ e: "standby-start", session: on.session, via, sensitivity: this.o.settings().wake, onlyMe: this.onlyMe(), cutoff: round(word.cutoff(this.o.settings().wake)), voiceprint: !!word.voiceprint });
	}

	private async hear(on: On, audio: Float32Array) {
		if (this.on !== on || on.calledAt !== null || !on.detector) return;
		on.fed += audio.length;
		for (const e of await on.detector.push(audio)) {
			if (this.on !== on) return;
			if (e.kind === "other" && e.score > e.cutoff * NEAR) {
				on.others++;
				on.closest = Math.min(on.closest, e.score);
				continue;
			}
			this.o.record?.({ e: e.kind === "call" ? "wake" : "wake-near", session: on.session, ...e, score: round(e.score), cutoff: round(e.cutoff), ...(e.voice ? { voice: { score: round(e.voice.score), needs: round(e.voice.needs) } } : {}) });
			if (e.kind !== "call") continue;
			on.calledAt = on.skipped + Math.round((e.endMs! / 1000) * RATE);
			this.o.called({ ...e, sensitivity: this.o.settings().wake, onlyMe: this.onlyMe() });
			this.ctx?.voice.call(on.session);
			return;
		}
	}

	/** It was called, but no conversation opened (ToolBelt couldn't show it): it listens again. */
	private missed(on: On) {
		on.calledAt = null;
		this.o.record?.({ e: "wake-missed", session: on.session });
		this.o.log?.("call word: heard, but no conversation opened");
		on.skipped = on.end - on.fed;
	}

	private fail(on: On, e: Error) {
		if (this.on !== on) return;
		this.o.log?.(`call word: ${e.message}`);
		this.o.record?.({ e: "error", session: on.session, text: `standby: ${e.message}` });
		this.view_ = { state: null, problem: e.message };
		this.stopped(on.session, "error");
		// Nothing to listen with: the microphone is given back until the settings change or a restart.
		this.ctx?.voice.standby(null);
		this.o.changed();
	}

	private onlyMe() {
		return this.o.settings().onlyMe && this.o.hasVoiceprint();
	}

	private now() {
		return this.o.now?.() ?? Date.now();
	}
}

const round = (n: number) => (Number.isFinite(n) ? Math.round(n * 1000) / 1000 : null);
