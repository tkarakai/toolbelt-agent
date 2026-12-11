// The voice log: one JSON line per event of a spoken conversation, kept in the plugin's data for
// two weeks. It's for reconstructing afterwards what happened and why: everything heard (answered
// or not) with its words, every pause and what was decided at it, every check before stopping the
// voice with its scores, everything the voice said, each clip's playback delay, problems. It holds
// the person's words, so it stays on this computer (mode 600) and is never sent anywhere. Not the
// audio.
import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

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

/**
 * When each clip sent to the device should finish playing, to tell from its "played" report how
 * late that came: the delay of the network and the device's buffer. Clips are made faster than they
 * play, so they queue on the device: one can only start once those before it have played.
 */
export class PlaybackClock {
	private end = 0;
	private clips = new Map<string, { at: number; samples: number; rate: number; local?: string }>();

	constructor(private readonly now: () => number = () => performance.now()) {}

	/** Audio of a clip went out (`local`: one of the voice's own phrases). */
	sent(clip: string, samples: number, rate: number, local?: string) {
		let c = this.clips.get(clip);
		if (c) c.samples += samples;
		else this.clips.set(clip, (c = { at: Math.max(this.now(), this.end), samples, rate, ...(local ? { local } : {}) }));
		this.end = c.at + (c.samples / c.rate) * 1000;
	}

	/** Whatever was queued was dropped. */
	flush() {
		this.end = 0;
	}

	/** The device finished a clip or cut it short: what the log says of it (null for an unknown clip). */
	done(clip: string, outcome: "played" | "stopped"): { seconds: number; local?: string; lateMs?: number } | null {
		const c = this.clips.get(clip);
		this.clips.delete(clip);
		if (outcome === "stopped") this.end = 0; // a stopped clip ends early, so it says nothing of the delay
		if (!c) return null;
		const ms = (c.samples / c.rate) * 1000;
		return { seconds: Math.round(ms / 10) / 100, ...(c.local ? { local: c.local } : {}), ...(outcome === "played" ? { lateMs: Math.round(this.now() - c.at - ms) } : {}) };
	}
}
