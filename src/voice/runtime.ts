// What the voice engine runs on: onnxruntime (native, loaded only when voice is turned on) and the
// ONNX models, shipped in the plugin's archive (payload/voice) and never downloaded at runtime.
import { join } from "node:path";
import type * as Ort from "onnxruntime-node";

/** The models, by id: file name, license and what each is for (scripts/voice-models.ts fetches them at build time). */
export const MODELS = {
	"silero-vad": { file: "silero_vad.onnx", license: "MIT", about: "Silero VAD: is someone speaking in this 32 ms frame" },
	"smart-turn": { file: "smart-turn-v3.2-cpu.onnx", license: "BSD-2-Clause", about: "Pipecat Smart Turn v3.2: has the speaker finished their turn" },
	"speaker-campplus": { file: "3dspeaker_speech_campplus_sv_en_voxceleb_16k.onnx", license: "Apache-2.0", about: "3D-Speaker CAM++: a voiceprint of who is speaking" },
	"intent-encoder": { file: "bge-micro-v2-qint8.onnx", license: "MIT", about: "bge-micro-v2 (int8): a sentence's meaning, for telling what a turn is (intent.ts)" },
	"intent-vocab": { file: "bge-micro-v2-vocab.txt", license: "MIT", about: "bge-micro-v2's word pieces, for its tokenizer" },

} as const;
export type ModelId = keyof typeof MODELS;

let ort: typeof Ort | null = null;
let modelsDir = "";

/**
 * Loads onnxruntime and says where the models are. `onnxruntime`: the package's folder in the
 * plugin's payload; without it (tests, development) the installed dependency.
 */
export async function loadRuntime(o: { models: string; onnxruntime?: string }) {
	modelsDir = o.models;
	if (ort) return;
	// eslint-disable-next-line @typescript-eslint/no-require-imports
	ort = o.onnxruntime ? (require(o.onnxruntime) as typeof Ort) : await import("onnxruntime-node");
}

export function runtime(): typeof Ort {
	if (!ort) throw new Error("the voice runtime isn't loaded");
	return ort;
}

export const modelPath = (id: ModelId) => join(modelsDir, MODELS[id].file);
