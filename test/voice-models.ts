// The voice models for tests: payload/voice/models (`bun run voice:models`). Tests that need one
// are skipped when it isn't there.
import { existsSync } from "node:fs";
import { join } from "node:path";
import { loadRuntime, MODELS, type ModelId } from "../src/voice/runtime";

const dir = join(import.meta.dir, "..", "payload", "voice", "models");
export const haveModel = (id: ModelId) => existsSync(join(dir, MODELS[id].file));
await loadRuntime({ models: dir });
