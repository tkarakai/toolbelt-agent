// Kaldi fbank features and the CAM++ voiceprint match kaldi-native-fbank + onnxruntime in Python
// (tools/reference/fbank_reference.py).
import { expect, test } from "bun:test";
import { join } from "node:path";
import { readWav } from "../src/voice/audio";
import { fbank } from "../src/voice/fbank";
import { haveModel } from "./voice-models";
import { cosine, SpeakerEncoder } from "../src/voice/speaker";

const dir = join(import.meta.dir, "voice-fixtures");
const ref = (await Bun.file(join(dir, "fbank-reference.json")).json()) as Record<string, { frames: number; sample: number[][]; embedding: number[] }>;

for (const [file, r] of Object.entries(ref)) {
	test(`fbank matches kaldi-native-fbank: ${file}`, async () => {
		const a = (await readWav(join(dir, file), 16000)).samples;
		const f = fbank(a);
		expect(f.frames).toBe(r.frames);
		r.sample.forEach((row, i) => row.forEach((v, j) => expect(Math.abs(f.data[i * 23 * 80 + j * 11]! - v)).toBeLessThan(2e-3)));
	});
	test.if(haveModel("speaker-campplus"))(`voiceprint matches the reference: ${file}`, async () => {
		const enc = await SpeakerEncoder.load("speaker-campplus");
		const { vector } = await enc.embed((await readWav(join(dir, file), 16000)).samples, { trim: false });
		expect(cosine(vector, Float32Array.from(r.embedding))).toBeGreaterThan(0.999);
	});
}
