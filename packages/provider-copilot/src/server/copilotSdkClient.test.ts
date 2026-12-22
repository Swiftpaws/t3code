import { assert, it } from "@effect/vitest";

import {
  copilotShellProcesses,
  importedInstructionSourceIds,
  normalizeMcpAppTool,
} from "./copilotSdkClient.ts";

const WEATHER_TOOL = {
  name: "forecast",
  title: "Forecast",
  description: "Shows the forecast for a city.",
  inputSchema: { type: "object", properties: { city: { type: "string" } } },
  outputSchema: { type: "object", properties: { summary: { type: "string" } } },
  _meta: { ui: { resourceUri: "ui://weather/card" } },
};

const MINIMAL_TOOL = {
  name: "ping",
  description: "Checks connectivity.",
};

it("preserves MCP App tool metadata and defaults a missing input schema", () => {
  assert.deepEqual(normalizeMcpAppTool(WEATHER_TOOL), WEATHER_TOOL);
  assert.deepEqual(normalizeMcpAppTool(MINIMAL_TOOL), { ...MINIMAL_TOOL, inputSchema: {} });
});

it("drops an instruction source that another one already imports whole", () => {
  const imported = (path: string, body: string) =>
    `<imported_custom_instruction source="${path}">\n${body}\n</imported_custom_instruction>\n`;
  const sources = [
    { id: "model-agents-md", sourcePath: "AGENTS.md", content: "# Rules\n" },
    { id: "nested-agents-md", sourcePath: "docs/AGENTS.md", content: "# Docs, edited\n" },
    { id: "style-md", sourcePath: "STYLE.md", content: "# Style\n" },
    {
      id: "model-claude-md",
      sourcePath: "CLAUDE.md",
      content: `@AGENTS.md\n\n${imported("C:\\repo\\AGENTS.md", "# Rules")}${imported("/repo/docs/AGENTS.md", "# Docs")}`,
    },
    {
      id: "ts-instructions",
      sourcePath: ".github/instructions/ts.instructions.md",
      content: imported("/repo/STYLE.md", "# Style"),
      applyTo: ["**/*.ts"],
    },
  ];
  assert.deepEqual(importedInstructionSourceIds(sources), ["model-agents-md"]);
});

// regression: Stop could end a program whose dead parent had the number a command's shell got later
it("ends only a command's shell and what it started, not programs that share its number", () => {
  const at = (seconds: number) => Date.parse("2026-01-01T00:00:00Z") + seconds * 1000;
  const processes = [
    { pid: 11, parentPid: 10, createdAtMs: at(1) },
    { pid: 12, parentPid: 11, createdAtMs: at(2) },
    { pid: 13, parentPid: 12, createdAtMs: at(-600) },
    { pid: 20, parentPid: 10, createdAtMs: at(-600) },
    { pid: 21, parentPid: 20, createdAtMs: at(3) },
    { pid: 30, parentPid: 1, createdAtMs: at(1) },
  ];
  const shell = { pid: 10, startedAt: "2026-01-01T00:00:00Z" };
  assert.deepEqual(copilotShellProcesses(processes, [shell]), [11, 12]);
  assert.deepEqual(copilotShellProcesses(processes, [{ pid: 10, startedAt: "" }]), []);
  // A shell Copilot could not end goes too, but not a newer program that got its number.
  const withShell = (createdAtMs: number) => [...processes, { pid: 10, parentPid: 1, createdAtMs }];
  assert.deepEqual(copilotShellProcesses(withShell(at(0)), [shell]), [10, 11, 12]);
  assert.deepEqual(copilotShellProcesses(withShell(at(600)), [shell]), []);
});
