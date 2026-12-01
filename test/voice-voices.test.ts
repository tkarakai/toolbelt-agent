import { expect, test } from "bun:test";
import { voiceChoices } from "../src/voice/voices";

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
