import { expect, test } from "bun:test";
import { pickVoice, voiceChoices, voiceName } from "../src/voice/voices";

const KOKORO = ["af_alloy", "af_bella", "af_heart", "af_nicole", "am_eric", "am_michael", "bf_emma", "bm_george", "jf_alpha", "zf_xiaobei"];

test("Kokoro: only the good voices, best first, each with accent, gender, grade and what stands out", () => {
	const list = voiceChoices(KOKORO, "");
	expect(list.map((v) => v.value)).toEqual(["af_heart", "af_bella", "af_nicole", "bf_emma", "am_michael"]);
	expect(list[0]).toEqual({ value: "af_heart", label: "Heart", sub: "American female · grade A · Kokoro's best, the most natural" });
	expect(list[3]!.sub).toBe("British female · grade B− · the best British voice");
});

test("a chosen voice that isn't good stays, marked as such; other models' voices show as they are", () => {
	expect(voiceChoices(KOKORO, "am_eric").at(-1)).toEqual({ value: "am_eric", label: "Eric", sub: "American male · grade D, not recommended" });
	expect(voiceChoices(["alloy", "verse"], "verse")).toEqual([{ value: "verse", label: "verse" }, { value: "alloy", label: "alloy" }]);
});

const VIBEVOICE = ["de-Spk0_man", "en-Carter_man", "en-Emma_woman", "fr-Spk1_woman", "in-Samuel_man", "sp-Spk0_woman"];

test("VibeVoice: each voice by name with its language and gender, English ones first", () => {
	expect(voiceChoices(VIBEVOICE, "")).toEqual([
		{ value: "en-Carter_man", label: "Carter", sub: "English · male" },
		{ value: "en-Emma_woman", label: "Emma", sub: "English · female" },
		{ value: "in-Samuel_man", label: "Samuel", sub: "English (Indian) · male" },
		{ value: "de-Spk0_man", label: "German male", sub: "German · male" },
		{ value: "fr-Spk1_woman", label: "French female", sub: "French · female" },
		{ value: "sp-Spk0_woman", label: "Spanish female", sub: "Spanish · female" },
	]);
	expect(voiceChoices(["de-Spk0_woman", "de-Spk1_woman"], "").map((v) => v.label)).toEqual(["German female", "German female 2"]);
	expect(voiceName("en-Emma_woman")).toBe("Emma");
	expect(voiceName("af_heart")).toBe("Heart");
	expect(voiceName("alloy")).toBe("alloy");
});

test("the voice used when none is chosen is an English one", () => {
	expect(pickVoice(KOKORO)).toBe("af_heart");
	expect(pickVoice(VIBEVOICE)).toBe("en-Emma_woman");
	expect(pickVoice(["de-Spk0_man", "en-Mike_man"])).toBe("en-Mike_man");
	expect(pickVoice(["alloy", "verse"])).toBe("alloy");
	expect(pickVoice([])).toBe("");
});
