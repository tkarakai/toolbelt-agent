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

/**
 * The voices to offer from a server's list: for Kokoro, the good ones it has (best first), and the
 * chosen one if it isn't among them, with its grade; for another model, its voices as they are.
 */
export function voiceChoices(list: string[], chosen: string): { value: string; label: string; sub?: string }[] {
	const kokoro = list.some((id) => id in GOOD_VOICES || id in OTHER_GRADES);
	if (!kokoro) return [...new Set([...(chosen ? [chosen] : []), ...list])].map((id) => ({ value: id, label: id }));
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
