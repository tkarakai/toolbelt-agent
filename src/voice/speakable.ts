// Written text as a voice model should get it. The agents are asked to answer a spoken question in
// words as they'd be heard (session.ts's SPOKEN); this catches what still comes through written:
// Markdown, dashes and symbols, "No. 1" and "#79", abbreviations, URLs and IDs. Only the voice model
// gets the result: the chat keeps the written text.
//
// Applied to each phrase (text.ts's PhraseSplitter), so a parenthesis or a list may be cut between
// two phrases: each rule works on what one phrase holds. Two layers: what any language reads better
// without (Markdown, dashes, brackets, emoji, URLs), and English words for symbols ("number", "percent",
// "to"), only when the voice speaks English and the text looks English, and left alone when unsure.

const MONTHS: Record<string, string> = {
	jan: "January", feb: "February", mar: "March", apr: "April", jun: "June", jul: "July",
	aug: "August", sep: "September", sept: "September", oct: "October", nov: "November", dec: "December",
};
const DAYS: Record<string, string> = {
	mon: "Monday", tue: "Tuesday", tues: "Tuesday", wed: "Wednesday", thu: "Thursday", thur: "Thursday", thurs: "Thursday",
	fri: "Friday", sat: "Saturday", sun: "Sunday",
};
const KEYS: Record<string, string> = { "⌘": "Command", "⌥": "Option", "⇧": "Shift", "⌃": "Control", "⏎": "Return", "↩": "Return", "⎋": "Escape", "⌫": "Delete" };
const CURRENCY: Record<string, [string, string]> = { $: ["dollar", "dollars"], "€": ["euro", "euros"], "£": ["pound", "pounds"] };
const SCALE: Record<string, string> = { k: "thousand", K: "thousand", m: "million", M: "million", bn: "billion", B: "billion" };

/** Common English words: a phrase of six words or more with none of them isn't English. */
const ENGLISH = new Set(
	"the a an and or but of to in on at for with from by is are was were be been it its it's this that these those you your i we they he she my our their not no yes do does did have has had will would can could should there here what which who when where how all one two some any more just now so up out about into than then".split(" "),
);

/** Whether `text` reads as English: no doubt either way about a short phrase of plain words. */
export function looksEnglish(text: string): boolean {
	const words = text.toLowerCase().match(/\p{L}[\p{L}'’]*/gu) ?? [];
	if (!words.length) return true;
	const foreign = words.filter((w) => /[^a-z'’]/.test(w)).length;
	if (foreign * 3 > words.length) return false;
	if (words.length >= 6 && !words.some((w) => ENGLISH.has(w.replace(/’/g, "'")))) return false;
	return true;
}

/** Markdown to its text: code blocks dropped, inline code, links and emphasis to their words, line marks off. */
function plain(t: string): string {
	return t
		.replace(/```[\s\S]*?(```|$)/g, " ")
		.replace(/`([^`]*)`/g, "$1")
		.replace(/!\[[^\]]*\]\([^)]*\)/g, "")
		.replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
		.replace(/^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)*\|?\s*$/gm, "") // a table's rule
		.replace(/^\s*([-*_])(\s*\1){2,}\s*$/gm, "") // a horizontal rule
		.replace(/^\s{0,3}#{1,6}\s+(.*?)\s*#*\s*$/gm, (_m, h: string) => (/[.!?:]$/.test(h) ? h : `${h}.`))
		.replace(/^\s*>\s?/gm, "")
		.replace(/\n[ \t]*(?:[-*+•]|\d+[.)])[ \t]+(?:\[[ xX]\][ \t]+)?/g, "\n, ") // a list's items, one after another
		.replace(/^\s*(?:[-*+•]|\d+[.)])\s+(?:\[[ xX]\]\s+)?/gm, "")
		.replace(/(\*\*|__)(?=\S)([\s\S]*?\S)\1/g, "$2")
		.replace(/(^|[^\w*])\*(?=\S)([^*\n]*?\S)\*(?![\w*])/g, "$1$2")
		.replace(/(^|[^\w])_(?=\S)([^_\n]*?\S)_(?!\w)/g, "$1$2")
		.replace(/~~(?=\S)([^~]*?\S)~~/g, "$1")
		.replace(/^\s*\|/gm, "")
		.replace(/\|\s*$/gm, ".")
		.replace(/\s*\|\s*/g, ", ")
		.replace(/([.,;:!?])?[ \t]*(\n\s*)+/g, (m, p: string | undefined) => (p ? `${p} ` : /\n[^\S\n]*\n/.test(m) ? ". " : ", "));
}

/** A URL to its site ("github.com"); an email address stays. */
const urls = (t: string) =>
	t
		.replace(/<(https?:\/\/[^>\s]+)>/g, "$1")
		.replace(/\b(?:https?:\/\/|www\.)([\w.-]+?\.[a-z]{2,})(?::\d+)?(?:[/?#][^\s)\]]*)?(?=[\s)\],;!?]|[.:](?:\s|$)|$)/gi, (_m, host: string) => host.replace(/^www\./i, ""));

/** Long IDs (hashes, UUIDs, session ids) mean nothing read out: they go. */
const ids = (t: string) =>
	t
		.replace(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi, "")
		.replace(/\b(?=[0-9a-f]*\d)(?=[0-9a-f]*[a-f])[0-9a-f]{7,}\b/gi, (m) => (/^\d+[a-f]?$|^[a-f]+\d$/i.test(m) ? m : ""))
		.replace(/\b(?=[a-z0-9]*\d[a-z0-9]*\d[a-z0-9]*\d)(?=[a-z0-9]*[a-z][a-z0-9]*[a-z][a-z0-9]*[a-z])[a-z0-9]{12,}\b/gi, "");

/** What any language says better without: dashes, ellipses, brackets, bullets, emoji and stray marks. */
function neutral(t: string): string {
	return t
		.replace(/(\p{L})\(s\)/gu, "$1s")
		.replace(/\s*(…|\.{3,})\s*(?=[”"’')\]]|[.,;:!?])/g, "")
		.replace(/\s*(…|\.{3,})\s*(?=\p{Ll})/gu, ", ")
		.replace(/\s*(…|\.{3,})(\s+|$)/g, ". ")
		.replace(/(\D|^)\s*[—–]\s*|\s+-{1,2}\s+|\s*--\s*/g, "$1, ")
		.replace(/\s*(→|->|⇒|↻)\s*/g, ", ")
		.replace(/\s*[([{]\s*/g, ", ")
		.replace(/\s*[)\]}]\s*/g, ", ")
		.replace(/\s*[·•]\s*/g, ", ")
		.replace(/[\p{Extended_Pictographic}\u{FE0F}\u{200D}\u{20E3}\u{1F3FB}-\u{1F3FF}]/gu, " ")
		.replace(/[←↑↓↔⇐⇑⇓⇔↗↘↙↖]/g, " ")
		.replace(/(^|\s)[#*_~^]+(?=\s|$)/g, "$1")
		.replace(/\*\*?|__/g, "");
}

/** English words for what's written: numbers, symbols, abbreviations, times and dates as they're said. */
function english(t: string): string {
	return (
		t
			// "No. 1", "#79", "№ 5": a number.
			.replace(/\bN[oO]s\.\s*(?=\d)/g, "numbers ")
			.replace(/\bN[oO]\.\s*(?=\d)/g, "number ")
			.replace(/№\s*(?=\d)/g, "number ")
			.replace(/(^|[^\w&#])#(?=\d)/g, "$1number ")
			// Ranges: "1918–1919", "5–10 minutes".
			.replace(/(\d)\s?[–—]\s?(?=\d)/g, "$1 to ")
			// Money: "$5", "$5.50", "$1,200", "$2.5M", "€30".
			.replace(/([$€£])\s?(\d[\d,]*)(?:\.(\d{1,2}))?(?:\s?(k|K|bn|B|M|m)\b)?/g, (_m, c: string, whole: string, cents: string | undefined, scale: string | undefined) => {
				const [one, many] = CURRENCY[c]!;
				if (scale) return `${whole}${cents ? `.${cents}` : ""} ${SCALE[scale]} ${many}`;
				const n = Number(whole.replace(/,/g, ""));
				const unit = n === 1 && !cents ? one : many;
				const c2 = cents ? Number(cents.padEnd(2, "0")) : 0;
				return c2 ? `${whole} ${unit} ${c2}` : `${whole} ${unit}`;
			})
			.replace(/(\d)\s?%/g, "$1 percent")
			// "1.2×", "3 x 4", "2x faster".
			.replace(/(\d)\s?[×x](?=\s|$|[.,;:!?])/g, "$1 times")
			.replace(/\s×\s/g, " times ")
			.replace(/(\d)\s?°\s?([CF])\b/g, (_m, d: string, s: string) => `${d} degrees ${s === "C" ? "Celsius" : "Fahrenheit"}`)
			.replace(/(\d)\s?°/g, "$1 degrees")
			// Times: "9:00 AM" → "9 AM", "9:30 p.m." → "9:30 PM".
			.replace(/\b(\d{1,2})(?::(\d{2}))?\s?([ap])\.?\s?m(\.)?(?=[\s,;:!?)]|$)/gi, (m, h: string, min: string | undefined, ap: string, dot: string | undefined, at: number, all: string) =>
				`${h}${min && min !== "00" ? `:${min}` : ""} ${ap.toUpperCase()}M${dot && /^\s*($|\p{Lu})/u.test(all.slice(at + m.length)) ? "." : ""}`,
			)
			.replace(/\b(1[0-2]|0?[1-9]):00\b(?!:)/g, "$1 o'clock")
			// Dates: "Dec 13", "Thu, Dec 17".
			.replace(/\b(Jan|Feb|Mar|Apr|Jun|Jul|Aug|Sept?|Oct|Nov|Dec)\.?(?=\s+\d)/g, (m) => MONTHS[m.replace(".", "").toLowerCase()]!)
			.replace(/\b(Mon|Tues?|Wed|Thu(?:rs?)?|Fri|Sat|Sun)\.?(?=,?\s+(?:January|February|March|April|May|June|July|August|September|October|November|December|\d))/g, (m) => DAYS[m.replace(".", "").toLowerCase()]!)
			// Abbreviations.
			.replace(/\be\.\s?g\.(,)?/gi, "for example$1")
			.replace(/\bi\.\s?e\.(,)?/gi, "that is$1")
			.replace(/\bvs\.?(?=\s)/gi, "versus")
			.replace(/\betc\.(?=\s*$)/g, "and so on.")
			.replace(/\betc\./g, "and so on")
			.replace(/\bapprox\./gi, "about")
			.replace(/(^|\s)~\s?(?=\d)/g, "$1about ")
			.replace(/\bw\/o\b/gi, "without")
			.replace(/(^|\s)w\/(?=\s)/gi, "$1with")
			// Symbols.
			.replace(/\s*&\s*/g, " and ")
			.replace(/\s+\+\s+/g, " plus ")
			.replace(/\s+=\s+/g, " equals ")
			.replace(/\s*(→|->|⇒)\s*/g, " to ")
			.replace(/\s*↻\s*/g, ", repeating, ")
			.replace(/([⌘⌥⇧⌃⏎↩⎋⌫])\s*/g, (_m, k: string) => `${KEYS[k]} `)
			.replace(/(\p{L}{3,})\s*\/\s*(?=\p{L}{3,})/gu, "$1 or ")
			.replace(/\s+\/\s+/g, ", ")
	);
}

/** Commas and spaces tidied after the rules above: no doubled or dangling marks. */
function tidy(t: string): string {
	return t
		.replace(/[ \t]+/g, " ")
		.replace(/\s+([,.;:!?])/g, "$1")
		.replace(/([,;:])(?:\s*[,;:])+/g, "$1")
		.replace(/,(\s*[.!?])/g, "$1")
		.replace(/([.!?])\s*,/g, "$1")
		.replace(/([.!?])(\s*\.)+/g, "$1")
		.replace(/:\s*([.!?])/g, "$1")
		.replace(/([,;:])(?=\S)(?!\d)/g, "$1 ")
		.replace(/^[\s,;:.]+/, "")
		.replace(/[\s,;]+$/, (m) => (m.includes(",") || m.includes(";") ? "," : ""))
		.trim();
}

/**
 * `text` as the voice should say it. `english`: the voice speaks English (voices.ts's
 * englishVoice); then English words replace symbols where the text looks English too.
 */
export function speakable(text: string, o: { english?: boolean } = {}): string {
	let t = ids(urls(plain(text)));
	if ((o.english ?? true) && looksEnglish(t)) t = english(t);
	t = neutral(t);
	return tidy(t);
}
