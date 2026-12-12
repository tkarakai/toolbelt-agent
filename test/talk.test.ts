import { expect, test } from "bun:test";
import { spokenProblem } from "../src/talk";

test("a problem is said in words when the agent can't answer a spoken question", () => {
	expect(spokenProblem("Agents can't reach ToolBelt yet: turn on Settings → Agent Access → “Let agents use ToolBelt”.")).toBe("Agents can't reach ToolBelt yet: turn on Settings, Agent Access, Let agents use ToolBelt.");
});
