// Text helpers: word error rate, and splitting a token stream into phrases that text-to-speech
// can start on (what each phrase becomes for the voice is speakable.ts).

const UNITS: Record<string, number> = {
	zero: 0, one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10, eleven: 11, twelve: 12,
	thirteen: 13, fourteen: 14, fifteen: 15, sixteen: 16, seventeen: 17, eighteen: 18, nineteen: 19,
};
const TENS: Record<string, number> = { twenty: 20, thirty: 30, forty: 40, fifty: 50, sixty: 60, seventy: 70, eighty: 80, ninety: 90 };
const SCALES: Record<string, number> = { hundred: 100, thousand: 1000, million: 1_000_000 };

/** Number words to digits: "three thousand" → "3000", "twenty one" → "21". */
function joinNumbers(words: string[]): string[] {
	const out: string[] = [];
	let i = 0;
	while (i < words.length) {
		const w = words[i]!;
		if (w in SCALES && out.length && /^\d+$/.test(out.at(-1)!)) {
			out[out.length - 1] = String(Number(out.at(-1)) * SCALES[w]!); // "3 thousand"
			i++;
			continue;
		}
		if (!(w in UNITS || w in TENS)) {
			out.push(w);
			i++;
			continue;
		}
		let total = 0;
		let current = 0;
		let used = 0;
		for (; i < words.length; i++, used++) {
			const x = words[i]!;
			if (x in UNITS) current += UNITS[x]!;
			else if (x in TENS) current += TENS[x]!;
			else if (x === "hundred") current = (current || 1) * 100;
			else if (x in SCALES) {
				total += (current || 1) * SCALES[x]!;
				current = 0;
			} else if (x === "and" && used > 0 && i + 1 < words.length && (words[i + 1]! in UNITS || words[i + 1]! in TENS)) continue;
			else break;
		}
		out.push(String(total + current));
	}
	return out;
}

/** Product names said as two words count as one: "on track" = "ontrack". */
const COMPOUNDS: [RegExp, string][] = [
	[/\bon track\b/g, "ontrack"],
	[/\btool belt\b/g, "toolbelt"],
	[/\bup keep\b/g, "upkeep"],
	[/\bhome brew\b/g, "homebrew"],
	[/\bplug ins?\b/g, "plugins"],
];

/** Lowercase words without punctuation; numbers as digits, so "3000" and "three thousand" match. */
export function normalizeWords(text: string): string[] {
	let t = text
		.toLowerCase()
		.replace(/[’']/g, "")
		.replace(/(\p{L})-(\p{L})/gu, "$1 $2")
		.replace(/(\d),(\d{3})/g, "$1$2")
		.replace(/[^a-z0-9\s]/g, " ")
		.replace(/\s+/g, " ");
	for (const [re, to] of COMPOUNDS) t = t.replace(re, to);
	return joinNumbers(t.split(" ").filter(Boolean));
}

/** Word error rate (substitutions + deletions + insertions) / reference words. */
export function wer(reference: string, hypothesis: string): number {
	const r = normalizeWords(reference);
	const h = normalizeWords(hypothesis);
	if (!r.length) return h.length ? 1 : 0;
	let prev = Array.from({ length: h.length + 1 }, (_, j) => j);
	for (let i = 1; i <= r.length; i++) {
		const cur = [i];
		for (let j = 1; j <= h.length; j++) {
			cur[j] = Math.min(prev[j]! + 1, cur[j - 1]! + 1, prev[j - 1]! + (r[i - 1] === h[j - 1] ? 0 : 1));
		}
		prev = cur;
	}
	return prev[h.length]! / r.length;
}

/** Whether every key term (case-insensitive) appears in the transcript. */
export function missingTerms(terms: string[], text: string): string[] {
	const t = text.toLowerCase().replace(/\s+/g, "");
	return terms.filter((term) => !t.includes(term.toLowerCase().replace(/\s+/g, "")));
}

/**
 * Splits streamed text into phrases for text-to-speech. A phrase is a whole sentence where it can
 * be: each phrase is spoken as a request of its own, and a voice model starts each one as a new
 * sentence (its pitch restarts, VibeVoice pauses and may add words after a trailing comma). It
 * breaks at a comma, colon or semicolon only in a hurry (`next(true)`): for the first phrase, so
 * the voice starts sooner, and when the voice would otherwise fall silent. A sentence longer than
 * `maxChars` breaks at its last clause.
 *
 * `firstWaitMs`: the first phrase waits this long (by `now`) for its sentence to end, counted from
 * when its first clause could have been said; only then does it break at that clause. So the voice
 * starts at most this much later than it would by breaking at once. `heldUntil` says when.
 */
export class PhraseSplitter {
	private buffer = "";
	private emitted = 0;
	/** When the first phrase's first clause could first have been said (in a hurry), by `now`. */
	private clauseSince: number | null = null;

	constructor(
		private readonly opts: { firstMinChars?: number; minChars?: number; maxChars?: number; firstWaitMs?: number; now?: () => number } = {},
	) {}

	/** When a first clause held back for its sentence may be said (by `now`), or null if none is. */
	get heldUntil(): number | null {
		return this.clauseSince === null || this.emitted ? null : this.clauseSince + (this.opts.firstWaitMs ?? 0);
	}

	/** Adds streamed text; returns the phrases that are complete (`hurry`: see `next`). */
	push(delta: string, hurry = true): string[] {
		this.add(delta);
		const out: string[] = [];
		for (let p = this.next(hurry); p; p = this.next(hurry)) out.push(p);
		return out;
	}

	/** Adds streamed text. */
	add(delta: string) {
		this.buffer += delta;
	}

	/**
	 * The next complete phrase, or null. `hurry`: the voice needs something to say, so a clause will
	 * do: the first one long enough for the first phrase (to start soon), the last one after that.
	 */
	next(hurry: boolean): string | null {
		for (;;) {
			const cut = this.findCut(hurry);
			if (cut < 0) return null;
			const phrase = this.buffer.slice(0, cut).trim();
			this.buffer = this.buffer.slice(cut);
			if (phrase) {
				this.emitted++;
				return phrase;
			}
		}
	}

	/** The rest, at the end of the stream. */
	flush(): string[] {
		const rest = this.buffer.trim();
		this.buffer = "";
		return rest ? [rest] : [];
	}

	private findCut(hurry: boolean): number {
		const first = this.emitted === 0;
		const min = first ? (this.opts.firstMinChars ?? 12) : (this.opts.minChars ?? 40);
		const max = this.opts.maxChars ?? 400;
		const b = this.buffer;
		// Sentence end followed by whitespace (not "e.g." or "3.5").
		const sentence = /([.!?…]+["')\]]?)\s+/g;
		let m: RegExpExecArray | null;
		while ((m = sentence.exec(b))) {
			const end = m.index + m[1]!.length;
			const before = b.slice(Math.max(0, m.index - 3), m.index + 1);
			if (/\b(e\.g|i\.e|vs|etc|Mr|Dr|St)\.$/i.test(before) || /\d\.$/.test(before)) continue;
			// "No. 1": a number follows (or may, when nothing has come after it yet).
			if (/\bN[oO]s?\.$/.test(b.slice(Math.max(0, m.index - 3), end)) && /^(\d|$)/.test(b.slice(m.index + m[0].length))) continue;
			if (end >= Math.min(min, 4)) return end;
		}
		// Clause breaks long enough to say, before `max`.
		const clauses: number[] = [];
		const clause = /[,;:—]\s+/g;
		while ((m = clause.exec(b)) && m.index < max) if (m.index + 1 >= min) clauses.push(m.index + 1);
		if (hurry && clauses.length) {
			if (!first) return clauses.at(-1)!;
			// The first clause: once its sentence has had `firstWaitMs` to end.
			const now = this.opts.now?.() ?? 0;
			this.clauseSince ??= now;
			if (now - this.clauseSince >= (this.opts.firstWaitMs ?? 0)) return clauses[0]!;
		}
		if (b.length > max) {
			if (clauses.length) return clauses.at(-1)!;
			const space = b.lastIndexOf(" ", max);
			return space > 0 ? space : max;
		}
		return -1;
	}
}

export function percentile(values: number[], p: number): number {
	if (!values.length) return NaN;
	const s = [...values].sort((a, b) => a - b);
	const i = Math.min(s.length - 1, Math.max(0, Math.ceil((p / 100) * s.length) - 1));
	return s[i]!;
}

export const mean = (v: number[]) => (v.length ? v.reduce((a, b) => a + b, 0) / v.length : NaN);
export function median(v: number[]): number {
	if (!v.length) return NaN;
	const s = [...v].sort((a, b) => a - b);
	const mid = s.length >> 1;
	return s.length % 2 ? s[mid]! : (s[mid - 1]! + s[mid]!) / 2;
}

// ── What a transcript is: a request, or noise the voice loop shouldn't answer ────────────────

const FILLER = new Set(["um", "umm", "uh", "uhm", "uhh", "er", "erm", "ah", "ahh", "oh", "ooh", "hmm", "hm", "mm", "mmm", "mhm", "mmhmm", "uhhuh", "ha", "haha", "hah", "heh", "huh", "aha", "hmmm", "m", "mmhm", "uhuh"]);
const BACKCHANNEL = new Set(["yeah", "yes", "yep", "yup", "ya", "ok", "okay", "right", "sure", "alright", "cool", "nice", "great", "good", "fine", "gotcha", "got", "it", "i", "see", "sorry", "well", "so", "thanks", "thank", "you", "no", "nope", "true", "exactly", "perfect", "wow", "oui", "ja", "igen", "jo", "jó", "persze", "all", "indeed", "interesting", "that's", "thats", "that", "awesome", "lovely", "makes", "sense"]);
const ANSWER = new Set(["yes", "yeah", "yep", "yup", "sure", "ok", "okay", "no", "nope", "please", "igen", "persze", "nem"]);
const STOP = new Set(["stop", "cancel", "quiet", "shush", "enough", "nevermind", "never", "mind", "wait", "pause", "hold", "on", "please", "that's", "thats", "it", "ok", "okay"]);
const FUNCTION_WORDS = new Set(["i", "if", "and", "but", "so", "the", "a", "an", "to", "what", "how", "can", "is", "it", "you", "my", "me", "we", "or", "of", "in", "for", "do", "does", "are", "when", "where", "which", "who", "why", "then", "because", "like"]);

/** What a turn is. The word rules give the first seven; the turn classifier (decide.ts) adds thanks, closing ("that's all"), repeat ("say that again") and aside (said to someone else). */
export type Heard = { kind: "request" | "filler" | "backchannel" | "fragment" | "stop" | "check-in" | "empty" | "thanks" | "closing" | "repeat" | "aside"; reason: string };

/**
 * "Are you still there?", "Still thinking?", "Hello?": the person checking whether it's working.
 * Answered by the voice itself ("Still on it."), without stopping what the agent is doing.
 */
const CHECK_IN = [
	/^(hello|hey|hi)( there)?$/,
	/^(are )?(you|ya) (still )?(there|here|with me|around|awake|listening|alive|ok|okay)$/,
	/^(are )?(you|ya) (still )?(thinking|working|on it|busy|going|doing it)$/,
	/^(is )?(any ?(one|body)|some ?(one|body)) (still )?(there|here|home)$/,
	/^(still )?(thinking|working|there|here|on it|going)$/,
	/^(what'?s|what is) taking (so|this) long$/,
	/^(how'?s|how is) it going$/,
	/^(did you|have you) (hear|get) (me|that)$/,
	/^(can you hear me|is (it|this) (still )?working)$/,
];
export function isCheckIn(words: string[]) {
	const text = words.filter((w) => !FILLER.has(w)).join(" ").replace(/^(so|okay|ok|um|uh|and|hey) /, "");
	return words.length <= 8 && CHECK_IN.some((r) => r.test(text));
}

/**
 * Sorts a transcript before the model sees it: fillers ("um", "mm-hmm"), backchannels ("yeah",
 * "okay", "right" when nothing was asked), lone words and cut-off fragments ("If I") are not
 * requests; "stop"/"wait" stop the voice. `asked`: the assistant's last reply ended in a question
 * (then "yes", "no", "sure" are answers). `names`: words that are requests on their own
 * (plugin names: "OnTrack?").
 */
export function heardAs(transcript: string, ctx: { asked?: boolean; names?: string[] } = {}): Heard {
	const words = (transcript.toLowerCase().replace(/[’]/g, "'").match(/[\p{L}\p{N}']+/gu) ?? []).map((w) => w.replace(/^'+|'+$/g, "")).filter(Boolean);
	if (!words.length) return { kind: "empty", reason: "no words" };
	const joined = words.join("");
	if (words.every((w) => FILLER.has(w)) || FILLER.has(joined)) return { kind: "filler", reason: `“${transcript.trim()}” is a filler` };
	if (isCheckIn(words)) return { kind: "check-in", reason: `“${transcript.trim()}” checks it's still working` };
	if (words.length <= 4 && words.every((w) => STOP.has(w)) && words.some((w) => ["stop", "cancel", "quiet", "shush", "enough", "nevermind", "mind", "wait", "pause", "hold"].includes(w)))
		return { kind: "stop", reason: `“${transcript.trim()}” means stop` };
	if (words.every((w) => FILLER.has(w) || BACKCHANNEL.has(w))) {
		if (ctx.asked && words.some((w) => ANSWER.has(w))) return { kind: "request", reason: "answers the question asked" };
		return { kind: "backchannel", reason: `“${transcript.trim()}” acknowledges, asks nothing` };
	}
	const names = new Set((ctx.names ?? []).map((n) => n.toLowerCase().replace(/\s+/g, "")));
	if (words.length === 1 && !names.has(words[0]!) && !ctx.asked) return { kind: "fragment", reason: `a lone word: “${transcript.trim()}”` };
	if (words.length <= 2 && words.every((w) => FUNCTION_WORDS.has(w) || FILLER.has(w) || BACKCHANNEL.has(w))) return { kind: "fragment", reason: `cut off: “${transcript.trim()}”` };
	return { kind: "request", reason: "" };
}

// ── Does a sentence look finished? (the words' vote in end-of-turn detection) ─────────────────

/** Words a sentence almost never ends on, whatever the punctuation (English, some Hungarian). */
const NEVER_LAST = new Set([
	"the", "a", "an", "and", "or", "but", "because", "if", "my", "your", "our", "their", "whether", "than", "nor", "of", "um", "uh", "er", "erm", "umm",
	"az", "egy", "és", "hogy", "de", "vagy", "mert", "ha", "mint", "amikor", "ami", "aki", "illetve",
]);
/** Auxiliaries and copulas: a request almost never ends on one, but speech-to-text may put a full stop after it ("…I'm looking for is."). */
const AUX_LAST = new Set(["is", "are", "was", "were", "am", "can", "could", "would", "will", "should", "do", "does", "did", "has", "have", "had", "must", "might", "shall", "be", "been"]);
/** Words a sentence rarely ends on without a question mark: prepositions, question words ("what is it about?" is fine). */
const RARELY_LAST = new Set([...AUX_LAST, "about", "to", "for", "with", "in", "on", "at", "from", "into", "what", "which", "who", "where", "when", "how", "why", "so", "like", "that", "this", "these", "those", "some", "any", "i", "we", "you", "me"]);

/** Words that usually open a sentence ("Okay, …", "So, …"); alone they may be its start. Not yes/no: those answer. */
const OPENERS = new Set(["okay", "ok", "so", "well", "right", "alright", "oh", "now", "and", "also", "actually", "hey"]);

/** doubtful: punctuated, but ends on an auxiliary, or is only "okay"/"um" so far (often the start of a sentence). */
export type Completeness = "complete" | "incomplete" | "doubtful" | "unknown";

/**
 * Judges a partial transcript at a pause. Incomplete: it ends on "the", "and", "um"…, or on a
 * preposition, auxiliary or question word without final punctuation ("…tax please. What"), or on
 * a comma or dash. Complete: final punctuation on any other word. Otherwise unknown. Parakeet
 * punctuates, and leaves the final stop off when a sentence trails.
 */
export function textCompleteness(text: string): Completeness {
	const t = text.trim();
	if (!t) return "unknown";
	const words = (t.toLowerCase().replace(/[’]/g, "'").match(/[\p{L}\p{N}']+/gu) ?? []).filter(Boolean);
	const last = words.at(-1) ?? "";
	const punct = /[.?!。]["”')\]]*$/.test(t);
	if (/[,;:\-–—…]$/.test(t) || /\.\.\.$/.test(t)) return "incomplete";
	if (NEVER_LAST.has(last)) return "incomplete";
	if (!punct && RARELY_LAST.has(last)) return "incomplete";
	if (words.length <= 2 && words.every((w) => NEVER_LAST.has(w) || RARELY_LAST.has(w))) return "incomplete";
	if (AUX_LAST.has(last)) return "doubtful";
	if (words.length <= 2 && words.every((w) => FILLER.has(w) || OPENERS.has(w))) return "doubtful";
	// "…in that Costco shopping list. So." — the last sentence is only an opener: more is coming.
	const lastSentence = (t.split(/[.?!]\s+(?=\S)/).at(-1) ?? "").toLowerCase().match(/[\p{L}\p{N}']+/gu) ?? [];
	if (lastSentence.length && lastSentence.length <= 2 && lastSentence.every((w) => FILLER.has(w) || OPENERS.has(w))) return "doubtful";
	if (punct) return "complete";
	return "unknown";
}

/** How long to keep listening after a pause, given Smart Turn's probability and the words' vote. */
export function waitAfterPause(p: number, words: Completeness | null, o: { shortWaitMs: number; maxSilenceMs: number; longWaitMs: number; doubtWaitMs?: number; threshold?: number }): { waitMs: number; why: string } {
	const th = o.threshold ?? 0.5;
	if (p >= th) {
		if (words === "incomplete") return { waitMs: o.longWaitMs, why: "sounds finished, but the words trail off" };
		if (words === "doubtful") return { waitMs: o.doubtWaitMs ?? 1500, why: "sounds finished, but may be the start of a sentence" };
		return { waitMs: 0, why: words === "complete" ? "sounds and reads finished" : "sounds finished" };
	}
	if (words === "incomplete" || words === "doubtful") return { waitMs: o.longWaitMs, why: "sounds and reads unfinished" };
	// Smart Turn very sure it's unfinished, the words a whole sentence: in the lab both happened on
	// finished and unfinished sentences alike ("…long pause." / "…something that."), so wait a bit.
	if (words === "complete") return p < 0.1 ? { waitMs: o.doubtWaitMs ?? 1500, why: "sounds clearly unfinished, but reads as a whole sentence" } : { waitMs: o.shortWaitMs, why: "sounds unfinished, but reads as a whole sentence" };
	if (p < 0.2) return { waitMs: o.longWaitMs, why: "clearly sounds unfinished" };
	return { waitMs: o.maxSilenceMs, why: "unsure" };
}

const ECHO_SHARE = 0.85;
/** The share that's enough for speech heard while the voice was playing: its echo comes back garbled. */
const ECHO_SHARE_OVER = 0.6;

/** Words for comparing an echo: a number is its digits, so "22" heard as "two" still matches one. */
function echoWords(text: string): string[] {
	return normalizeWords(text).flatMap((w) => (/^\d+$/.test(w) ? [...w] : [w]));
}

/**
 * Heard words that are the voice's own, picked up by the microphone: at least four, and nearly all
 * of them (`ECHO_SHARE`) in the order the voice said them. A person repeating a few of its words
 * ("open them on my screen") isn't one.
 *
 * `over`: the speech began while the voice was playing, where an echo is far likelier than the
 * person quoting it. Then two or three words count when every one is the voice's, in order ("There
 * are open." of "There are 14 open items"), and four or more when most are (`ECHO_SHARE_OVER`: a
 * phone's echo is transcribed badly, "Four open items oldest").
 */
export function echoes(heard: string, said: string, o: { over?: boolean } = {}): boolean {
	const h = echoWords(heard);
	if (h.length < (o.over ? 2 : 4)) return false;
	const s = echoWords(said);
	// Longest common subsequence, by rows.
	let prev = new Array<number>(s.length + 1).fill(0);
	for (const w of h) {
		const row = new Array<number>(s.length + 1).fill(0);
		for (let j = 1; j <= s.length; j++) row[j] = w === s[j - 1] ? prev[j - 1]! + 1 : Math.max(prev[j]!, row[j - 1]!);
		prev = row;
	}
	const share = prev[s.length]! / h.length;
	if (!o.over) return share >= ECHO_SHARE;
	return share >= (h.length < 4 ? 1 : ECHO_SHARE_OVER);
}
