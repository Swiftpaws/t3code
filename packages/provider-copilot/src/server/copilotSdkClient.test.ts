import { assert, it, vi } from "@effect/vitest";
import { CopilotClient, type CopilotSession } from "@microsoft/copilot-sdk";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import {
  copilotShellProcesses,
  endCopilotShells,
  importedInstructionSourceIds,
  makeCopilotSdkClient,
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

// Files are restored on the strength of this answer.
it.effect.each([
  { name: "ended", lists: ["10|1|0\n11|10|0"], killed: 0, isEnded: true },
  { name: "gone by themselves", lists: ["11|10|0", "7|1|0"], killed: 128, isEnded: true },
  { name: "still there", lists: ["11|10|0", "11|10|0"], killed: 1, isEnded: false },
  { name: "unknown", lists: [""], killed: 0, isEnded: false },
])("says whether what a command started has ended: $name", ({ lists, killed, isEnded }) => {
  const remaining = [...lists];
  const spawner = ChildProcessSpawner.make((command) => {
    const isKill = command._tag === "StandardCommand" && command.command.endsWith("taskkill.exe");
    const code = ChildProcessSpawner.ExitCode(isKill ? killed : 0);
    return Effect.sync(() =>
      ChildProcessSpawner.makeHandle({
        pid: ChildProcessSpawner.ProcessId(1),
        exitCode: Effect.succeed(code),
        exitStatus: Effect.succeed({ _tag: "Exited", code }),
        isRunning: Effect.succeed(false),
        kill: () => Effect.void,
        unref: Effect.succeed(Effect.void),
        stdin: Sink.drain,
        stdout: isKill ? Stream.empty : Stream.encodeText(Stream.make(remaining.shift() ?? "")),
        stderr: Stream.empty,
        all: Stream.empty,
        getInputFd: () => Sink.drain,
        getOutputFd: () => Stream.empty,
      }),
    );
  });
  return endCopilotShells([{ pid: 10, startedAt: "1970-01-01T00:00:00Z" }]).pipe(
    Effect.map((ended) => {
      assert.strictEqual(ended, isEnded);
      assert.isEmpty(remaining);
    }),
    Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
    Effect.provideService(HostProcess.Platform, "win32"),
  );
});

it.each([
  { name: "every project is trusted", trusted: ["/plain", "/repo"], untrusted: false },
  { name: "only a subfolder is trusted", trusted: ["/plain", "/repo/docs"], untrusted: true },
  { name: "the check fails", trusted: undefined, untrusted: true },
])("holds back what a project can run unless Copilot trusts it: $name", async (scenario) => {
  const session = (folder?: string) =>
    ({
      sessionId: "session",
      rpc: {
        metadata: {
          snapshot: async () => ({
            workspace: folder === "/repo/docs" ? { git_root: "/repo" } : null,
          }),
        },
        permissions: {
          folderTrust: {
            isTrusted: async ({ path }: { path: string }) => {
              if (scenario.trusted === undefined) throw new Error("unavailable");
              return { trusted: scenario.trusted.includes(path) };
            },
          },
        },
      },
      disconnect: async () => undefined,
    }) as unknown as CopilotSession;
  using create = vi
    .spyOn(CopilotClient.prototype, "createSession")
    .mockImplementation(async (config) => session(config.workingDirectory));
  using resume = vi.spyOn(CopilotClient.prototype, "resumeSession").mockResolvedValue(session());
  using _delete = vi.spyOn(CopilotClient.prototype, "deleteSession").mockResolvedValue(undefined);
  const client = makeCopilotSdkClient({ command: "copilot", args: [], env: {} });
  const config = {
    workingDirectory: "/plain",
    enableConfigDiscovery: true,
    filesystem: { additionalDirectories: ["/repo/docs"] },
    tools: { search: { enabled: true } },
  };
  const expected = scenario.untrusted
    ? {
        ...config,
        enableConfigDiscovery: false,
        hooks: { enableRepositoryHooks: false, directories: ["~/.copilot/hooks"] },
        skills: { directories: ["~/.copilot/skills", "~/.agents/skills"] },
        agents: { directories: ["~/.copilot/agents"] },
        tools: { search: { enabled: true }, excludedTools: ["lsp"] },
        github: { mcp: {} },
      }
    : config;

  assert.strictEqual((await client.createSession(config)).untrusted, scenario.untrusted);
  assert.deepEqual(create.mock.lastCall?.[0], expected);
  assert.strictEqual((await client.resumeSession("old", config)).untrusted, scenario.untrusted);
  assert.deepEqual(resume.mock.lastCall, ["old", expected]);
});
