// The voice engine's ONNX models, fetched at build time from pinned sources and checked by
// SHA-256 (never at runtime): into payload/voice/models, which the package copies. Run on its
// own (`bun run voice:models`) to develop voice from source.
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync } from "node:fs";
import { join } from "node:path";
import { MODELS, type ModelId } from "../src/voice/runtime";

/** Where each model comes from, pinned to a commit, revision or release, and its bytes' hash. */
export const SOURCES: Record<ModelId, { url: string; sha256: string }> = {
	"silero-vad": {
		url: "https://raw.githubusercontent.com/snakers4/silero-vad/57053ec6ef95ab4704d380e3ff5b98c2f093586c/src/silero_vad/data/silero_vad.onnx",
		sha256: "f6f4407b41e05e277e7f5cfd9b9ae957b1dfe763c6076a934734c0b448e09b31",
	},
	"smart-turn": {
		url: "https://huggingface.co/pipecat-ai/smart-turn-v3/resolve/f766f81d3cfdf7737ac64aad813d91bbfd56bf93/smart-turn-v3.2-cpu.onnx",
		sha256: "2bb026316b14a660486a75b1733cd3fbab8c2fd0314dc9af7be49f8cca967e4f",
	},
	"speaker-campplus": {
		url: "https://github.com/k2-fsa/sherpa-onnx/releases/download/speaker-recongition-models/3dspeaker_speech_campplus_sv_en_voxceleb_16k.onnx",
		sha256: "98daf9bcf1c8abf3db374fec4c27a5eda7c58705bb3f180d057b085a72a88bb5",
	},
	"intent-encoder": {
		url: "https://huggingface.co/TaylorAI/bge-micro-v2/resolve/3edf6d7de0faa426b09780416fe61009f26ae589/onnx/model_quantized.onnx",
		sha256: "ed65e36025aa94cb74207dab863c85452919ec0ab7df3512092932aa22c9a33a",
	},
	"intent-vocab": {
		url: "https://huggingface.co/TaylorAI/bge-micro-v2/resolve/3edf6d7de0faa426b09780416fe61009f26ae589/vocab.txt",
		sha256: "07eced375cec144d27c900241f3e339478dec958f92fddbc551f295c992038a3",
	},
};

export const MODELS_DIR = "payload/voice/models";
const sha = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");

/** Fetches what's missing or wrong; throws when a download doesn't match its hash. */
export async function fetchVoiceModels(dir = MODELS_DIR, log = console.log) {
	mkdirSync(dir, { recursive: true });
	for (const [id, src] of Object.entries(SOURCES) as [ModelId, (typeof SOURCES)[ModelId]][]) {
		const file = join(dir, MODELS[id].file);
		if (existsSync(file) && sha(readFileSync(file)) === src.sha256) continue;
		log(`Fetching ${MODELS[id].file}…`);
		const r = await fetch(src.url, { redirect: "follow" });
		if (!r.ok) throw new Error(`${src.url}: HTTP ${r.status}`);
		const bytes = new Uint8Array(await r.arrayBuffer());
		if (sha(bytes) !== src.sha256) throw new Error(`${MODELS[id].file} doesn't match its pinned SHA-256: refusing it`);
		await Bun.write(`${file}.tmp`, bytes);
		renameSync(`${file}.tmp`, file);
	}
}

if (import.meta.main) await fetchVoiceModels();
