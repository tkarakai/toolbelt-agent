// The voice's own phrases ("One sec.", "Still on it."), ready before they're needed. They're said
// just as the agent starts to work, when a model server on this computer is busy reading the
// question: speech made at that moment comes slower than it plays, and a phrase streamed that way
// breaks up. So each phrase is made ahead, while nothing else is going on, and kept; one that isn't
// ready is made whole before it's played, so it may come a little later but never in pieces.
import { concat } from "./audio.ts";

type OnAudio = (chunk: Float32Array, rate: number) => void;
/** Makes speech, streaming it (speech.ts `speak`, bound to a model, voice and speed). */
export type Synthesize = (text: string, o: { signal: AbortSignal; onAudio: OnAudio }) => Promise<void>;
type Clip = { audio: Float32Array; rate: number };

/** Longest a phrase may take to make. */
const MAKE_MS = 30_000;
const WAIT_MS = 250;

export class OwnPhrases {
	private voice = "";
	private clips = new Map<string, Promise<Clip>>();
	private ready = new Set<string>();

	/** `voice`: everything the sound depends on (server, model, voice, speed). Another one starts afresh. */
	private use(voice: string) {
		if (voice === this.voice) return;
		this.voice = voice;
		this.clips = new Map();
		this.ready = new Set();
	}

	private clip(text: string, make: Synthesize): Promise<Clip> {
		const { clips, ready } = this;
		const known = clips.get(text);
		if (known) return known;
		const made = (async () => {
			const parts: Float32Array[] = [];
			let rate = 0;
			const signal = AbortSignal.timeout(MAKE_MS);
			await make(text, { signal, onAudio: (chunk, r) => (parts.push(chunk), (rate = r)) });
			signal.throwIfAborted(); // cut off: not the whole phrase
			if (!parts.length) throw new Error("the voice model returned no audio");
			ready.add(text);
			return { audio: concat(parts), rate };
		})();
		clips.set(text, made);
		// Tried again the next time.
		made.catch(() => clips.delete(text));
		return made;
	}

	/** Says a phrase in one piece. Resolves to whether it was ready, or null when it was stopped before it could be said. */
	async say(voice: string, text: string, make: Synthesize, o: { signal: AbortSignal; onAudio: OnAudio }): Promise<{ ready: boolean } | null> {
		this.use(voice);
		if (o.signal.aborted) return null;
		const ready = this.ready.has(text);
		let stop!: () => void;
		const stopped = new Promise<null>((r) => o.signal.addEventListener("abort", (stop = () => r(null)), { once: true }));
		try {
			const clip = await Promise.race([this.clip(text, make), stopped]);
			if (!clip || o.signal.aborted) return null;
			o.onAudio(clip.audio, clip.rate);
			return { ready };
		} finally {
			o.signal.removeEventListener("abort", stop);
		}
	}

	/**
	 * Makes the phrases that aren't ready yet, one at a time and only while `free` (nobody waits for
	 * an answer), until `wanted` says no. Resolves to how many it made and how many failed.
	 */
	async prepare(voice: string, texts: readonly string[], make: Synthesize, o: { free: () => boolean; wanted: () => boolean }): Promise<{ made: number; failed: number }> {
		this.use(voice);
		let made = 0;
		let failed = 0;
		for (const text of texts) {
			if (this.ready.has(text)) continue;
			while (o.wanted() && !o.free()) await Bun.sleep(WAIT_MS);
			if (!o.wanted() || voice !== this.voice) break;
			await this.clip(text, make).then(
				() => made++,
				() => failed++,
			);
			if (failed > 2) break; // the server isn't up to it now
		}
		return { made, failed };
	}
}
