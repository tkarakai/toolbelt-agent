// The voice's timings and spoken extras the person can tune (the Advanced card of the voice
// settings). A table, so the settings, their screen and the engine's config come from one place.
// Pure: it imports only the engine's config types. The settings keep what differs from the engine's
// defaults, so a default that improves reaches everyone who hasn't changed it.
import { ENGINE_DEFAULTS, PHRASES, type EngineConfig, type PhraseKind } from "./engine";

type Num = { [K in keyof EngineConfig]: EngineConfig[K] extends number ? K : never }[keyof EngineConfig];
type Flag = { [K in keyof EngineConfig]: EngineConfig[K] extends boolean ? K : never }[keyof EngineConfig];

export type TuningGroup = "fillers" | "turns" | "over" | "echo";
type Base = { group: TuningGroup; label: string; description: string };
export type NumberTuning = Base & { key: Num; kind: "ms" | "count" | "score"; presets: number[]; min: number; max: number; /** What 0 means, when it isn't a number. */ zero?: string };
export type FlagTuning = Base & { key: Flag; kind: "switch" };
export type Tuning = NumberTuning | FlagTuning;

export const GROUPS: { id: TuningGroup; title: string; description: string }[] = [
	{ id: "fillers", title: "While it works", description: "What it says when an answer takes a while." },
	{ id: "turns", title: "Taking turns", description: "How long it waits before answering you." },
	{ id: "over", title: "Talking over it", description: "What happens when you speak while it's talking." },
	{ id: "echo", title: "Its own echo", description: "How it tells its own voice, coming back through your speakers, from you." },
];

const ms = (key: Num, group: TuningGroup, label: string, description: string, presets: number[], max: number, zero?: string): NumberTuning => ({ key, group, label, description, kind: "ms", presets, min: 0, max, zero });

export const TUNING: Tuning[] = [
	{ key: "ack", group: "fillers", label: "Say “One sec.” while it works", description: "A short acknowledgement when the answer will take a moment. Off: it stays quiet until it has the answer.", kind: "switch" },
	ms("ackAfterMs", "fillers", "Say it after", "How long after your request. 0 says it right away; a reply that's ready sooner skips it.", [0, 300, 700, 1000, 2000, 3000, 5000], 30_000, "At once"),
	{ key: "ackTools", group: "fillers", label: "Or when its tool call number is", description: "Says it as this tool call starts, if nothing was said yet. 0: only by the time above.", kind: "count", presets: [0, 1, 2, 3], min: 0, max: 10, zero: "Never" },
	ms("stillFirstMs", "fillers", "Say “Still on it.” after", "Quiet this long while it works, once it has said something. 0: never.", [0, 10_000, 15_000, 30_000, 60_000], 600_000, "Never"),
	ms("stillAgainMs", "fillers", "…and again every", "Between reminders. 0: only once.", [0, 20_000, 30_000, 60_000], 600_000, "Once"),
	{ key: "sayWaiting", group: "fillers", label: "Say when it needs your OK", description: "“Tap Allow on the screen.” Off: the approval just waits on the screen.", kind: "switch" },
	{ key: "sayCatchingUp", group: "fillers", label: "Say when it's catching up on a long chat", description: "While it summarises the conversation so far.", kind: "switch" },
	{ key: "sayQueued", group: "fillers", label: "Say when your request is queued", description: "“Okay, right after this.” when you ask while it's busy acting.", kind: "switch" },
	{ key: "sayStill", group: "fillers", label: "Answer “are you still working?”", description: "When you check in while it works.", kind: "switch" },
	{ key: "sayHere", group: "fillers", label: "Answer “are you there?”", description: "“I'm here.” when nothing is running, “I'm listening.” when you call it while it talks.", kind: "switch" },
	{ key: "sayWelcome", group: "fillers", label: "Answer “thank you”", description: "“You're welcome.” once it's done.", kind: "switch" },

	{ key: "controller", group: "turns", label: "Understand the conversation (experimental)", description: "A decision model on your model server (d3-mini in oMLX) judges each pause by what you've said and what it's doing: “Add a task” waits for the rest, “hang on” makes it listen, more detail joins your request. While it's on, the built-in word lists aren't used. Off, or without that model: it goes by how finished you sound.", kind: "switch" },
	{ key: "recordAudio", group: "turns", label: "Keep recordings for troubleshooting", description: "Saves what the microphone hears in each conversation next to the voice log, so a conversation that went wrong can be replayed. Kept on this computer for 14 days, never sent anywhere. About 2 MB a minute.", kind: "switch" },
	ms("shortWaitMs", "turns", "After a whole sentence it's unsure about", "When it can't tell if you're done but the words make a full sentence.", [300, 600, 1000, 1500], 10_000),
	ms("stopMs", "turns", "Silence before it checks you're done", "Shorter answers sooner; too short cuts you off at a breath.", [100, 200, 300, 500], 3000),
	ms("maxSilenceMs", "turns", "Longest silence before it answers", "Whatever you were saying, it answers after this much quiet.", [1500, 2500, 4000], 15_000),
	ms("resumeMs", "turns", "Join a follow-up said within", "Words that come right after its answer start join your question. 0: never.", [0, 1500, 2500, 4000], 15_000, "Never"),

	ms("bargeInMs", "over", "Stop talking when you've spoken for", "A short “yeah” doesn't stop it; this much speech does.", [600, 1200, 2000, 3000], 10_000),
	ms("bargeInAgainMs", "over", "…and checks again every", "While you keep talking over it, in case its echo made you hard to recognise at first. 0: only once.", [0, 300, 500, 1000], 5000, "Once"),
	{ key: "classify", group: "over", label: "Understand what you mean", description: "A small model on this Mac tells “shut up” from a request, “thanks” from a question, “say that again” from new work. Off: only fixed word lists.", kind: "switch" },
	{ key: "ignoreNoise", group: "over", label: "Ignore um, mm-hmm and single words", description: "They get no answer. Off: everything you say is a request.", kind: "switch" },
	{ key: "speakerThreshold", group: "over", label: "How alike your voice must be", description: "With Only answer my voice: higher is stricter (0–1).", kind: "score", presets: [0.3, 0.4, 0.5, 0.6, 0.7], min: 0, max: 1 },
	{ key: "speakerOver", group: "over", label: "…when you talk over it", description: "Its echo blurs your voice, so it asks for less then (the lower of the two).", kind: "score", presets: [0.3, 0.4, 0.5], min: 0, max: 1 },

	ms("firstPhraseMs", "echo", "Settling time when it starts speaking", "A phone's echo cancelling needs a moment; speech in it is judged by what it says, not its length.", [0, 1000, 2000, 3000], 10_000, "None"),
	{ key: "firstPhraseWords", group: "echo", label: "Words that count as its echo then", description: "That few words, other than “stop”, get no answer in that moment.", kind: "count", presets: [0, 2, 3, 5], min: 0, max: 20 },
	ms("echoMs", "echo", "Echo can arrive up to", "Speech ending this soon after it last spoke might be its echo.", [1000, 2500, 4000], 15_000),
	ms("overMs", "echo", "Counts as over its voice up to", "Speech starting this soon after a clip ended still counts as talking over it.", [100, 300, 600], 5000),
	{ key: "ownSeconds", group: "echo", label: "Seconds of its voice it learns from", description: "How much of what it said it keeps to recognise its own sound.", kind: "count", presets: [3, 6, 10], min: 1, max: 30 },
	{ key: "echoOverrule", group: "echo", label: "Your voice wins over matching words at", description: "Repeating its words is still you when your voice is this clear (0–1; 1: never).", kind: "score", presets: [0.5, 0.6, 0.7, 1], min: 0, max: 1 },
	{ key: "ownVoice", group: "echo", label: "How alike counts as its own voice", description: "Higher takes only clear echoes, so you're never dropped for one (0–1).", kind: "score", presets: [0.4, 0.5, 0.6, 0.7, 0.8], min: 0, max: 1 },
	ms("refusedRecentMs", "echo", "“Are you there?” answers a refused turn within", "A request it ignored this recently is answered when you ask.", [10_000, 20_000, 40_000], 120_000),
];

export const tuningFor = (key: string) => TUNING.find((t) => t.key === key);
export const defaultOf = (t: Tuning) => ENGINE_DEFAULTS[t.key];

/** Chosen values by key: only those that differ from the engine's defaults. */
export type Tuned = Partial<Record<Num | Flag, number | boolean>>;
/** The person's own phrases per kind, one string each. */
export type Phrasing = Partial<Record<PhraseKind, string[]>>;

export const PHRASE_KINDS: { kind: PhraseKind; label: string; description: string }[] = [
	{ kind: "ack", label: "“One sec.”", description: "Said while it works." },
	{ kind: "still", label: "“Still on it.”", description: "Reminders on a long wait." },
	{ kind: "waiting", label: "“I need your OK.”", description: "When it waits for an approval." },
	{ kind: "catchingUp", label: "“Catching up.”", description: "While it summarises a long chat." },
	{ kind: "queued", label: "“Right after this.”", description: "When your request is queued." },
	{ kind: "here", label: "“I'm here.”", description: "When you ask if it's there." },
	{ kind: "listening", label: "“I'm listening.”", description: "When you call it while it talks." },
	{ kind: "welcome", label: "“You're welcome.”", description: "When you thank it." },
];

export const phraseDefaults = (kind: PhraseKind) => [...PHRASES[kind]];

/** How a value reads: “0.7 s”, “700 ms”, “3”, “0.6”; a zero with a name reads as that name. */
export function format(t: NumberTuning, v: number): string {
	if (v === 0 && t.zero) return t.zero;
	if (t.kind === "ms") return v >= 1000 ? `${v / 1000} s` : `${v} ms`;
	return String(v);
}

/**
 * Reads what was typed or picked: “0.7 s”, “700 ms”, “2”, or the name of a zero (“Never”).
 * Without a unit, a time under 100 is seconds (“0.7”, “2”) and a larger one is milliseconds.
 * Null when it isn't a number or is outside the allowed range.
 */
export function parse(t: NumberTuning, text: string): number | null {
	const raw = text.trim().toLowerCase();
	if (t.zero && raw === t.zero.toLowerCase()) return 0;
	const m = /^(-?\d*\.?\d+)\s*(ms|msec|milliseconds?|s|sec|secs|seconds?)?$/.exec(raw);
	if (!m) return null;
	let n = Number(m[1]);
	if (t.kind === "ms") {
		const unit = m[2];
		if (unit ? /^s/.test(unit) && !/^ms|^milli/.test(unit) : n !== 0 && n < 100) n *= 1000;
		n = Math.round(n);
	} else if (m[2]) return null;
	else if (t.kind === "count") n = Math.round(n);
	else n = Math.round(n * 100) / 100;
	return n >= t.min && n <= t.max ? n : null;
}

/** What the engine takes: the defaults, then the person's choices and phrases. */
export function engineConfig(tuned: Tuned, phrasing: Phrasing): Partial<EngineConfig> {
	const out: Record<string, unknown> = {};
	for (const t of TUNING) out[t.key] = tuned[t.key] ?? ENGINE_DEFAULTS[t.key];
	out.phrases = Object.fromEntries(Object.entries(phrasing).filter(([, v]) => v?.length));
	return out as Partial<EngineConfig>;
}

/** Saved values from the settings file: unknown keys, wrong types and out-of-range values dropped. */
export function cleanTuned(raw: unknown): Tuned {
	const r = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
	const out: Record<string, number | boolean> = {};
	for (const t of TUNING) {
		const v = r[t.key];
		if (t.kind === "switch") {
			if (typeof v === "boolean" && v !== defaultOf(t)) out[t.key] = v;
		} else if (typeof v === "number" && Number.isFinite(v) && v >= t.min && v <= t.max && v !== defaultOf(t)) out[t.key] = v;
	}
	return out as Tuned;
}

/** Saved phrases: a few short lines per kind. */
export function cleanPhrasing(raw: unknown): Phrasing {
	const r = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
	const out: Phrasing = {};
	for (const { kind } of PHRASE_KINDS) {
		const v = r[kind];
		if (Array.isArray(v)) {
			const lines = v.filter((x): x is string => typeof x === "string").map((x) => x.trim()).filter(Boolean).slice(0, 20).map((x) => x.slice(0, 120));
			if (lines.length) out[kind] = lines;
		}
	}
	return out;
}
