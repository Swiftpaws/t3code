import { assert, it } from "@effect/vitest";

import { importedInstructionSourceIds, normalizeMcpAppTool } from "./copilotSdkClient.ts";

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
