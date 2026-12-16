// Code mode: instead of one tool call per step, the model writes a short JavaScript program that
// calls ToolBelt's tools (`await tools.change({...})`), and only what the program returns goes back
// to it. pi-durable's Codemode runs the program in a QuickJS sandbox (WebAssembly, in a worker
// thread): its only capability is calling the tools it's given, here ToolBelt's MCP tools, through
// the same path as a direct call (so every change still asks the person in ToolBelt, one call at a
// time, and the agent's own checks apply to each). No files, network, timers or process.
import { CodemodeSandbox, loadQuickJSWasm } from "@earendil-works/pi-codemode";
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";

/** The model's tool that runs a program (pi-durable's `codemode`, renamed: Qwen called it after the `tools` object). */
export const PROGRAM_TOOL = "run_code";

/** A program's time limit: changes wait for the person, so it's generous. */
export const CODE_TIMEOUT_MS = 5 * 60_000;
/** A program's memory. */
export const CODE_MEMORY_BYTES = 64 * 1024 * 1024;

/**
 * The sandbox. Bundled (`model-api.js`), the QuickJS binary and the worker are files beside it;
 * from source, pi-codemode finds its own.
 */
export function codeSandbox(): CodemodeSandbox {
	const wasm = new URL("./quickjs.wasm", import.meta.url);
	const worker = new URL("./codemode-worker.js", import.meta.url);
	const bundled = wasm.protocol === "file:" && existsSync(fileURLToPath(wasm)) && existsSync(fileURLToPath(worker));
	return new CodemodeSandbox({ timeoutMs: CODE_TIMEOUT_MS, memoryLimitBytes: CODE_MEMORY_BYTES, ...(bundled ? { wasm: loadQuickJSWasm(fileURLToPath(wasm)), workerUrl: worker } : {}) });
}

/** Added to the role in code mode `only`: how to work with one tool that runs a program. */
export const CODE_ROLE = `Code mode: you have one tool, run_code. The tools ToolBelt's instructions above name (change, read_screen, search_screens, read_map, show_screen, toolbelt_status) and the plugin maps below are not tools you call: they are functions of a run_code program.
- run_code runs a short JavaScript program. In it, call ToolBelt's tools as \`await tools.<name>({...})\`, with the arguments ToolBelt's instructions describe for that tool. Each resolves to the tool's text result. Only what the program returns (and text()) comes back to you.
- Do the whole request in one program: a read and the change that depends on it, or several changes. Usually one program per answer, then the answer.
- Return the results the person needs to hear (the tools' text as it is, or the lines you need from a read), not your own summary of them.
- A call ToolBelt refuses throws with its message. Catch it only when the program has something better to try; otherwise let it throw, read the message and fix the next program.
- When ToolBelt says the words fit several rows, return that and ask the person which; never pick one in the program.
- Every change still asks the person in ToolBelt and waits for their answer; a declined change throws.

Example: "Settle whatever is overdue in Finance":
const overdue = await tools.read_screen({ plugin: "ontrack", view: { filters: { Due: ["Overdue"], Project: ["Finance"] } } });
const rows = [...overdue.matchAll(/\{id: (\d+)\}/g)].map((m) => m[1]);
if (!rows.length) return "Nothing is overdue in Finance.";
return await tools.change({ plugin: "ontrack", action: "Settle", rows });`;

/**
 * What a call of a tool the model isn't offered gets in code mode `only`: a ToolBelt tool called by
 * itself is shown the program that makes the call; a program sent to another name (small models call
 * the tool after the \`tools\` object) is told the tool's name. Undefined for anything else.
 */
export function inProgram(name: string, args: unknown, toolbelt: boolean): string | undefined {
	const code = (args as { code?: unknown } | undefined)?.code;
	if (typeof code === "string") return `There's no tool named ${name}, so the program didn't run. The tool that runs a program is run_code: call run_code with this same code.`;
	if (toolbelt) return `In code mode ${name} is called from a program, not by itself: call run_code with\nreturn await tools.${name}(${JSON.stringify(args ?? {})});\n(or a program that does more).`;
	return undefined;
}

/** Added to the role in code mode `both`. */
export const CODE_ROLE_BOTH = `Code mode: besides ToolBelt's tools, run_code runs a short JavaScript program that calls them as \`await tools.<name>({...})\` (each resolves to the tool's text result; a refusal throws) and gives you only what it returns. Use it when one call's result decides the next (a read, then the change it shows is needed); use the tools directly when one call does it.`;
