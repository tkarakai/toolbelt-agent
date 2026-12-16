// Bundles the plugin into dist/package, the archive root. Voice ships in payload/voice: its ONNX
// models (fetched from pinned sources, checked by hash) and onnxruntime for Apple silicon (the
// package's JavaScript and the two native files it loads), loaded only when someone talks.
import { cpSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fetchVoiceModels, MODELS_DIR } from "./voice-models";

const out = "dist/package";
rmSync(out, { recursive: true, force: true });
mkdirSync(out, { recursive: true });
const version = JSON.parse(readFileSync("toolbelt.json", "utf8")).version;
// onnxruntime is native: it's copied into the payload below, not bundled.
const result = await Bun.build({ entrypoints: ["src/index.ts"], target: "bun", external: ["onnxruntime-node"] });
if (!result.success) throw new AggregateError(result.logs, "Building src/index.ts failed");
await Bun.write(`${out}/index.js`, result.outputs[0]!);
// The Direct agent: its own process, started by the plugin like any ACP agent.
const agent = await Bun.build({ entrypoints: ["src/model-api/main.ts"], target: "bun", minify: true, define: { MODEL_API_VERSION: JSON.stringify(version) } });
if (!agent.success) throw new AggregateError(agent.logs, "Building src/model-api/main.ts failed");
if (agent.outputs.length !== 1) throw new Error(`The Direct agent should build to one file, not ${agent.outputs.length}`);
await Bun.write(`${out}/model-api.js`, agent.outputs[0]!);
// Code mode's sandbox: the worker that runs a program, and the QuickJS binary it runs it in.
const worker = await Bun.build({ entrypoints: ["src/model-api/codemode-worker.ts"], target: "bun", minify: true });
if (!worker.success || worker.outputs.length !== 1) throw new AggregateError(worker.logs, "Building src/model-api/codemode-worker.ts failed");
await Bun.write(`${out}/codemode-worker.js`, worker.outputs[0]!);
cpSync("node_modules/quickjs-wasi/quickjs.wasm", `${out}/quickjs.wasm`, { dereference: true });
writeFileSync(`${out}/toolbelt.json`, readFileSync("toolbelt.json"));

// Voice: the models, and onnxruntime with its native binding for darwin-arm64 (no symlinks).
await fetchVoiceModels();
const voice = `${out}/payload/voice`;
cpSync(MODELS_DIR, `${voice}/models`, { recursive: true });
const ort = `${voice}/onnxruntime-node`;
const native = "bin/napi-v6/darwin/arm64";
for (const f of ["package.json", "dist"]) cpSync(join("node_modules/onnxruntime-node", f), join(ort, f), { recursive: true, dereference: true });
mkdirSync(join(ort, native), { recursive: true });
for (const f of ["onnxruntime_binding.node", "libonnxruntime.1.dylib"]) cpSync(join("node_modules/onnxruntime-node", native, f), join(ort, native, f), { dereference: true });
for (const f of ["package.json", "dist/cjs"]) cpSync(join("node_modules/onnxruntime-common", f), join(ort, "node_modules/onnxruntime-common", f), { recursive: true, dereference: true });
cpSync("licenses", `${voice}/licenses`, { recursive: true });
writeFileSync(
	`${out}/NOTICE`,
	"Toolbelt Assistant by Tamas Karakai. The public Toolbelt SDK is bundled. The Direct agent (model-api.js) bundles @earendil-works/pi-ai, pi-durable, chord and their dependencies (MIT; see each package's license). Other agents are installed separately by the person.\n\n" +
		"Voice (payload/voice, licenses in payload/voice/licenses): onnxruntime-node and onnxruntime-common by Microsoft (MIT); Silero VAD (MIT, snakers4/silero-vad); Pipecat Smart Turn v3.2 (BSD-2-Clause, pipecat-ai/smart-turn); 3D-Speaker CAM++ speaker model (Apache-2.0, modelscope/3D-Speaker, as converted by k2-fsa/sherpa-onnx); bge-micro-v2 sentence model and vocabulary (MIT, TaylorAI/bge-micro-v2).\n",
);
