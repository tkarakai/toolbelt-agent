// Kokoro's English voices that sound good, from the model's own grades (hexgrad/Kokoro-82M,
// VOICES.md: A best to F worst; checked 2026-11-29). The settings list only these, best first,
// so nobody has to try 28 voices to find a natural one.

export type VoiceInfo = { name: string; accent: "American" | "British"; gender: "female" | "male"; grade: string; note?: string };

/** Graded C+ or better, best first. */
export const GOOD_VOICES: Record<string, VoiceInfo> = {
	af_heart: { name: "Heart", accent: "American", gender: "female", grade: "A", note: "Kokoro's best, the most natural" },
	af_bella: { name: "Bella", accent: "American", gender: "female", grade: "A−", note: "nearly as natural" },
	af_nicole: { name: "Nicole", accent: "American", gender: "female", grade: "B−", note: "soft, close to a whisper" },
	bf_emma: { name: "Emma", accent: "British", gender: "female", grade: "B−", note: "the best British voice" },
	am_michael: { name: "Michael", accent: "American", gender: "male", grade: "C+", note: "one of the best male voices" },
	am_fenrir: { name: "Fenrir", accent: "American", gender: "male", grade: "C+", note: "one of the best male voices" },
	am_puck: { name: "Puck", accent: "American", gender: "male", grade: "C+", note: "one of the best male voices" },
	af_sarah: { name: "Sarah", accent: "American", gender: "female", grade: "C+" },
	af_kore: { name: "Kore", accent: "American", gender: "female", grade: "C+" },
	af_aoede: { name: "Aoede", accent: "American", gender: "female", grade: "C+" },
};

/** Kokoro voices left out of the list, by grade: shown only while one of them is chosen. */
const OTHER_GRADES: Record<string, string> = {
	af_alloy: "C", af_nova: "C", af_sky: "C−", af_jessica: "D", af_river: "D",
	am_echo: "D", am_eric: "D", am_liam: "D", am_onyx: "D", am_adam: "F+", am_santa: "D−",
	bf_isabella: "C", bf_alice: "D", bf_lily: "D", bm_fable: "C", bm_george: "C", bm_daniel: "D", bm_lewis: "D+",
};

/** One line about a voice: accent, gender, grade and what stands out. */
export function voiceLine(info: VoiceInfo): string {
	return [`${info.accent} ${info.gender}`, `grade ${info.grade}`, ...(info.note ? [info.note] : [])].join(" · ");
}

// VibeVoice's voices are `<language>-<name>_<man|woman>` (en-Emma_woman, de-Spk0_man). Its model is
// built for English; the other languages are Microsoft's experimental voices.
const VIBEVOICE = /^([a-z]{2})-([A-Za-z0-9]+)_(man|woman)$/;
const LANGUAGES: Record<string, string> = {
	en: "English", in: "English (Indian)", de: "German", fr: "French", it: "Italian", jp: "Japanese",
	kr: "Korean", nl: "Dutch", pl: "Polish", pt: "Portuguese", sp: "Spanish",
};

/** A VibeVoice voice's name and what it is ("Emma", "English · female"), or null for another model's. */
export function vibeVoice(id: string): { label: string; sub: string; english: boolean } | null {
	const m = VIBEVOICE.exec(id);
	if (!m) return null;
	const language = LANGUAGES[m[1]!] ?? m[1]!.toUpperCase();
	const gender = m[3] === "woman" ? "female" : "male";
	// Microsoft's experimental voices are numbered speakers (Spk0): call them by language and gender.
	const label = /^Spk\d+$/.test(m[2]!) ? `${language.split(" ")[0]} ${gender}` : m[2]!;
	return { label, sub: `${language} · ${gender}`, english: m[1] === "en" || m[1] === "in" };
}

/** The voice used when none is chosen: an English one (Kokoro's Heart, VibeVoice's Emma, else the first `en-…`). */
/**
 * Whether a voice speaks English: Kokoro's a… (American) and b… (British) voices, VibeVoice's en-
 * and in- voices, and any voice whose language can't be told from its name (the model's usual one).
 * Kokoro's e, f, h, i, j, p and z voices speak Spanish, French, Hindi, Italian, Japanese,
 * Portuguese and Chinese.
 */
export function englishVoice(voice: string): boolean {
	const vibe = vibeVoice(voice);
	if (vibe) return vibe.english;
	const kokoro = /^([a-z])[fm]_[a-z]+$/.exec(voice);
	return kokoro ? kokoro[1] === "a" || kokoro[1] === "b" : true;
}

export const pickVoice = (list: string[]) => ["af_heart", "en-Emma_woman"].find((v) => list.includes(v)) ?? list.find((v) => /^en[-_]/i.test(v)) ?? list[0] ?? "";

/** What a voice is called in the settings: its name for Kokoro and VibeVoice, else its id. */
export function voiceName(id: string): string {
	if (id in GOOD_VOICES) return GOOD_VOICES[id]!.name;
	return vibeVoice(id)?.label ?? id;
}

/**
 * The voices to offer from a server's list: for Kokoro, the good ones it has (best first), and the
 * chosen one if it isn't among them, with its grade; for VibeVoice, each by name, English ones
 * first; for another model, its voices as they are.
 */
export function voiceChoices(list: string[], chosen: string): { value: string; label: string; sub?: string }[] {
	const kokoro = list.some((id) => id in GOOD_VOICES || id in OTHER_GRADES);
	if (!kokoro) {
		const ids = [...new Set([...(chosen ? [chosen] : []), ...list])];
		if (!ids.some((id) => vibeVoice(id))) return ids.map((id) => ({ value: id, label: id }));
		const english = (id: string) => (vibeVoice(id)?.english ? 0 : 1);
		const seen = new Map<string, number>();
		return ids
			.map((id, i) => ({ id, i }))
			.sort((a, b) => english(a.id) - english(b.id) || a.i - b.i)
			.map(({ id }) => {
				const v = vibeVoice(id);
				if (!v) return { value: id, label: id };
				// Two voices with one name (two German women) are told apart by number.
				const n = (seen.get(v.label) ?? 0) + 1;
				seen.set(v.label, n);
				return { value: id, label: n > 1 ? `${v.label} ${n}` : v.label, sub: v.sub };
			});
	}
	const good = Object.entries(GOOD_VOICES)
		.filter(([id]) => list.includes(id) || id === chosen)
		.map(([id, info]) => ({ value: id, label: info.name, sub: voiceLine(info) }));
	if (chosen && !(chosen in GOOD_VOICES)) {
		const grade = OTHER_GRADES[chosen];
		const m = /^([ab])([fm])_(\w+)$/.exec(chosen);
		const label = m ? m[3]!.charAt(0).toUpperCase() + m[3]!.slice(1) : chosen;
		const who = m ? `${m[1] === "a" ? "American" : "British"} ${m[2] === "f" ? "female" : "male"} · ` : "";
		good.push({ value: chosen, label, sub: grade ? `${who}grade ${grade}, not recommended` : "chosen before" });
	}
	return good;
}
