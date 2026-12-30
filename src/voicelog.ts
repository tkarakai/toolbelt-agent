// The voice log: one JSON line per event of a spoken conversation, kept in the plugin's data for
// two weeks. It's for reconstructing afterwards what happened and why: everything heard (answered
// or not) with its words, every pause and what was decided at it, every check before stopping the
// voice with its scores, everything the voice said, each clip's playback delay, problems. It holds
// the person's words, so it stays on this computer (mode 600) and is never sent anywhere. The
// audio is kept apart, and only when the person switched that on (VoiceAudio).
import { appendFileSync, closeSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync, writeSync } from "node:fs";
import { dirname, join } from "node:path";

export const VOICE_LOG_DAYS = 14;
/** Past this size the oldest half goes, whatever its age. */
export const VOICE_LOG_BYTES = 20_000_000;

export type VoiceLogEvent = { e: string } & Record<string, unknown>;

export class VoiceLog {
	private pruned = false;

	constructor(
		readonly file: string,
		private readonly o: { days?: number; bytes?: number; now?: () => number } = {},
	) {}

	/** Adds a line, stamped with the time. Never throws: a log that can't be written is skipped. */
	write(event: VoiceLogEvent) {
		try {
			if (!this.pruned) {
				this.pruned = true;
				mkdirSync(dirname(this.file), { recursive: true, mode: 0o700 });
				this.prune();
			}
			appendFileSync(this.file, JSON.stringify({ at: new Date(this.now()).toISOString(), ...event }) + "\n", { mode: 0o600 });
		} catch {}
	}

	/** Drops lines older than the days kept (once per run), and the older half of a file grown too large. */
	private prune() {
		if (!existsSync(this.file)) return;
		const since = this.now() - (this.o.days ?? VOICE_LOG_DAYS) * 86_400_000;
		const lines = readFileSync(this.file, "utf8").split("\n").filter(Boolean);
		let kept = lines.filter((l) => {
			try {
				return Date.parse((JSON.parse(l) as { at?: string }).at ?? "") >= since;
			} catch {
				return false;
			}
		});
		if (statSync(this.file).size > (this.o.bytes ?? VOICE_LOG_BYTES)) kept = kept.slice(Math.floor(kept.length / 2));
		if (kept.length === lines.length) return;
		const tmp = `${this.file}.tmp`;
		writeFileSync(tmp, kept.length ? kept.join("\n") + "\n" : "", { mode: 0o600 });
		renameSync(tmp, this.file);
	}

	private now() {
		return this.o.now?.() ?? Date.now();
	}
}

/** Past this much audio in all, the oldest recordings go, whatever their age. */
export const VOICE_AUDIO_BYTES = 2_000_000_000;

function wavHeader(samples: number, rate: number): Buffer {
	const h = Buffer.alloc(44);
	h.write("RIFF", 0);
	h.writeUInt32LE(36 + samples * 2, 4);
	h.write("WAVEfmt ", 8);
	h.writeUInt32LE(16, 16);
	h.writeUInt16LE(1, 20); // PCM
	h.writeUInt16LE(1, 22); // mono
	h.writeUInt32LE(rate, 24);
	h.writeUInt32LE(rate * 2, 28);
	h.writeUInt16LE(2, 32);
	h.writeUInt16LE(16, 34);
	h.write("data", 36);
	h.writeUInt32LE(samples * 2, 40);
	return h;
}

/**
 * The microphone's audio of each spoken conversation, as the plugin received it: one 16 kHz mono
 * WAV per conversation in a folder next to the voice log, kept as long as the log. With the log's
 * `audioMs` on each line, a moment can be listened to, or the whole conversation fed to the engine
 * again. Only when the person switched it on. Never throws: audio that can't be written is skipped.
 */
export class VoiceAudio {
	private fd: number | null = null;
	private samples = 0;
	/** The file being written, for the log. */
	file: string | null = null;

	constructor(
		readonly dir: string,
		private readonly o: { days?: number; bytes?: number; now?: () => number; rate?: number } = {},
	) {}

	/** How much audio of this conversation has arrived, or null when none is being kept. */
	get ms(): number | null {
		return this.fd === null ? null : Math.round((this.samples / this.rate) * 1000);
	}

	open(session: string) {
		this.close();
		try {
			mkdirSync(this.dir, { recursive: true, mode: 0o700 });
			this.prune();
			const name = `${new Date(this.now()).toISOString().replace(/[:.]/g, "-")}-${session.replace(/[^\w-]/g, "")}.wav`;
			this.fd = openSync(join(this.dir, name), "w", 0o600);
			writeSync(this.fd, wavHeader(0, this.rate));
			this.samples = 0;
			this.file = name;
		} catch {
			this.fd = null;
			this.file = null;
		}
	}

	write(pcm: Int16Array) {
		if (this.fd === null) return;
		try {
			writeSync(this.fd, Buffer.from(pcm.buffer, pcm.byteOffset, pcm.byteLength));
			this.samples += pcm.length;
		} catch {}
	}

	/** Ends the file: its header gets the length (a file left without one by a crash still holds the audio). */
	close() {
		if (this.fd === null) return;
		try {
			writeSync(this.fd, wavHeader(this.samples, this.rate), 0, 44, 0);
			closeSync(this.fd);
		} catch {}
		this.fd = null;
		this.file = null;
	}

	/** Drops recordings older than the days kept, then the oldest until the rest fits. */
	private prune() {
		const since = this.now() - (this.o.days ?? VOICE_LOG_DAYS) * 86_400_000;
		const files = readdirSync(this.dir)
			.filter((f) => f.endsWith(".wav"))
			.map((f) => ({ f, ...statSync(join(this.dir, f)) }))
			.map(({ f, mtimeMs, size }) => ({ f, mtimeMs, size }))
			.sort((a, b) => a.mtimeMs - b.mtimeMs);
		let total = files.reduce((n, x) => n + x.size, 0);
		const max = this.o.bytes ?? VOICE_AUDIO_BYTES;
		for (const x of files) {
			if (x.mtimeMs >= since && total <= max) break;
			try {
				unlinkSync(join(this.dir, x.f));
			} catch {}
			total -= x.size;
		}
	}

	private get rate() {
		return this.o.rate ?? 16000;
	}

	private now() {
		return this.o.now?.() ?? Date.now();
	}
}

/**
 * When each clip sent to the device should finish playing, to tell from its "played" report how
 * late that came: the delay of the network and the device's buffer. Clips are made faster than they
 * play, so they queue on the device: one can only start once those before it have played.
 */
export class PlaybackClock {
	private end = 0;
	private clips = new Map<string, { at: number; samples: number; rate: number; brokeMs: number; local?: string }>();

	constructor(private readonly now: () => number = () => performance.now()) {}

	/** Audio of a clip went out (`local`: one of the voice's own phrases). */
	sent(clip: string, samples: number, rate: number, local?: string) {
		let c = this.clips.get(clip);
		if (c) {
			// It came slower than it plays: everything so far has played, and there was a gap.
			if (samples && this.end) c.brokeMs += Math.max(0, this.now() - this.end);
			c.samples += samples;
		} else this.clips.set(clip, (c = { at: Math.max(this.now(), this.end), samples, rate, brokeMs: 0, ...(local ? { local } : {}) }));
		this.end = c.at + c.brokeMs + (c.samples / c.rate) * 1000;
	}

	/** Whatever was queued was dropped. */
	flush() {
		this.end = 0;
	}

	/** The device finished a clip or cut it short: what the log says of it (null for an unknown clip). */
	done(clip: string, outcome: "played" | "stopped"): { seconds: number; local?: string; lateMs?: number; brokeMs?: number } | null {
		const c = this.clips.get(clip);
		this.clips.delete(clip);
		if (outcome === "stopped") this.end = 0; // a stopped clip ends early, so it says nothing of the delay
		if (!c) return null;
		const ms = (c.samples / c.rate) * 1000;
		return { seconds: Math.round(ms / 10) / 100, ...(c.local ? { local: c.local } : {}), ...(outcome === "played" ? { lateMs: Math.round(this.now() - c.at - c.brokeMs - ms) } : {}), ...(c.brokeMs >= 1 ? { brokeMs: Math.round(c.brokeMs) } : {}) };
	}
}
