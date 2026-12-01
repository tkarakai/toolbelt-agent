// Whisper log-mel features and Smart Turn predictions match Hugging Face's Python reference
// (WhisperFeatureExtractor + onnxruntime), computed once with scripts in docs/findings.md.
import { expect, test } from "bun:test";
import { join } from "node:path";
import { readWav } from "../src/voice/audio";
import { whisperLogMel } from "../src/voice/mel";
import { haveModel } from "./voice-models";
import { SmartTurn } from "../src/voice/turn";

const dir = join(import.meta.dir, "voice-fixtures");
const ref = (await Bun.file(join(dir, "smart-turn-reference.json")).json()) as Record<string, { prob: number; sample: number[][]; mean: number }>;

for (const [file, r] of Object.entries(ref)) {
	test(`log-mel matches the reference: ${file}`, async () => {
		const a = (await readWav(join(dir, file), 16000)).samples;
		const { data, frames } = whisperLogMel(a, 8);
		expect(frames).toBe(800);
		r.sample.forEach((row, mi) => row.forEach((v, ti) => expect(Math.abs(data[mi * 7 * frames + ti * 37]! - v)).toBeLessThan(1e-4)));
	});
	test.if(haveModel("smart-turn"))(`Smart Turn probability matches the reference: ${file}`, async () => {
		const smart = await SmartTurn.load();
		const p = await smart.predict((await readWav(join(dir, file), 16000)).samples);
		expect(Math.abs(p.probability - r.prob)).toBeLessThan(1e-3);
	});
}
