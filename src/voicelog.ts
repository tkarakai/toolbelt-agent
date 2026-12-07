// The voice log: one JSON line per event of a spoken conversation (its start and end, each turn's
// timings and outcome, each clip's playback delay, problems), kept in the plugin's data for two
// weeks. It's for finding out afterwards why a conversation went wrong (its own echo answered, a
// slow first word, a network that delays audio). Never the words or the audio: what was said is in
// the saved chat.
import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

export const VOICE_LOG_DAYS = 14;
/** Past this size the oldest half goes, whatever its age. */
export const VOICE_LOG_BYTES = 2_000_000;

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
