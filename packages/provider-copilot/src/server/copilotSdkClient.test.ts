import { assert, it, vi } from "@effect/vitest";
import { CopilotClient, type CopilotSession, type Model } from "@microsoft/copilot-sdk";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import {
  type CopilotSdkModelCatalog,
  copilotShellProcesses,
  copilotWindowsExecutable,
  endCopilotShells,
  generateCopilotText,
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

it("swaps npm's Windows shim for the binary behind it", () => {
  const root = "C:\\npm\\prefix";
  const nested = `${root}\\node_modules\\@github\\copilot\\node_modules\\@github\\copilot-win32-x64\\copilot.exe`;
  const hoisted = `${root}\\node_modules\\@github\\copilot-win32-x64\\copilot.exe`;
  const projectBin = "C:\\repo\\node_modules\\.bin";
  const projectNested = `C:\\repo\\node_modules\\@github\\copilot\\node_modules\\@github\\copilot-win32-x64\\copilot.exe`;
  const projectHoisted = `C:\\repo\\node_modules\\@github\\copilot-win32-x64\\copilot.exe`;
  const resolve = (command: string, ...present: Array<string>) =>
    copilotWindowsExecutable(command, "x64", (path) => present.includes(path));

  assert.strictEqual(resolve(`${root}\\copilot.cmd`, nested), nested);
  assert.strictEqual(resolve(`${root}\\copilot.CMD`, hoisted), hoisted);
  assert.strictEqual(resolve(`${projectBin}\\copilot.cmd`, projectNested), projectNested);
  assert.strictEqual(resolve(`${projectBin}\\copilot.cmd`, projectHoisted), projectHoisted);
  assert.strictEqual(resolve(`${root}\\copilot.cmd`), `${root}\\copilot.cmd`);
  assert.strictEqual(resolve("C:\\tools\\copilot.exe"), "C:\\tools\\copilot.exe");
});

it("keeps background text sessions bare", async () => {
  const configs: Array<Parameters<CopilotClient["createSession"]>[0]> = [];
  const client = {
    start: async () => undefined,
    createSession: async (config: (typeof configs)[number]) => {
      configs.push(config);
      return {
        sessionId: "text",
        sendAndWait: async () => undefined,
        disconnect: async () => undefined,
      } as unknown as CopilotSession;
    },
    deleteSession: async () => undefined,
    stop: async () => [],
  };
  const input = { cwd: "/repo", model: "m", prompt: "p", timeoutMs: 1 };

  await generateCopilotText(client, {
    ...input,
    skipInstructions: true,
    mcpServers: async () => ["mine"],
  });
  await generateCopilotText(client, {
    ...input,
    mcpServers: async () => Promise.reject(new Error("no list")),
  }).then(
    () => assert.fail("expected server discovery to fail"),
    (error) => assert.include(String(error), "no list"),
  );
  assert.lengthOf(configs, 1);
  await generateCopilotText(client, { ...input, mcpServers: async () => [] });

  assert.deepEqual(configs[0]?.tools?.availableTools, []);
  assert.deepEqual(configs[0]?.skills, { enabled: false });
  assert.deepEqual(configs[0]?.mcp, { disabledServers: ["mine"] });
  assert.deepEqual(configs[0]?.instructions, { skipCustomInstructions: true });
  assert.deepEqual(configs[1]?.mcp, { disabledServers: [] });
  assert.isUndefined(configs[1]?.instructions);
  assert.deepEqual(configs[0]?.hooks, { enableRepositoryHooks: false, enableHostHooks: false });
});

it("answers background text on a utility model and falls back to the chosen model", async () => {
  const asked: Array<string | undefined> = [];
  const efforts: Array<string | undefined> = [];
  const replies: Record<string, string | Error> = { free: "from free", m: "from m" };
  const client = {
    start: async () => undefined,
    createSession: async (config: Parameters<CopilotClient["createSession"]>[0]) => {
      const effort = config.inference?.reasoningEffort;
      if (effort === "offline") throw new Error("Connection closed.");
      if (effort === "stale") throw new Error("Reasoning effort is not supported.");
      asked.push(config.model);
      efforts.push(effort);
      return {
        sessionId: "text",
        sendAndWait: async () => {
          const reply = replies[config.model ?? ""];
          if (reply instanceof Error) throw reply;
          return { data: { content: reply } };
        },
        disconnect: async () => undefined,
      } as unknown as CopilotSession;
    },
    deleteSession: async () => undefined,
    stop: async () => [],
  };
  const input = { cwd: "/repo", model: "m", prompt: "p", timeoutMs: 1 };
  const catalog = (models: ReadonlyArray<Partial<Model>>) => ({
    list: async () => ({ models }) as CopilotSdkModelCatalog,
    accept: async (reply: string) => reply !== "unusable",
  });
  const utilityModels = catalog([
    { id: "paid" },
    { id: "blocked", utility: true, policy: { state: "disabled", terms: "" } },
    { id: "free", utility: true },
  ]);

  assert.strictEqual(await generateCopilotText(client, input, utilityModels), "from free");
  replies.free = new Error("rate limited");
  assert.strictEqual(await generateCopilotText(client, input, utilityModels), "from m");
  replies.free = " ";
  assert.strictEqual(await generateCopilotText(client, input, utilityModels), "from m");
  assert.strictEqual(await generateCopilotText(client, input, catalog([{ id: "paid" }])), "from m");
  const unavailable = {
    ...utilityModels,
    list: async () => {
      throw new Error("models unavailable");
    },
  };
  assert.strictEqual(await generateCopilotText(client, input, unavailable), "from m");
  replies.free = "unusable";
  assert.strictEqual(await generateCopilotText(client, input, utilityModels), "from m");
  assert.deepEqual(asked, ["free", "free", "m", "free", "m", "m", "m", "free", "m"]);
  // The level chosen in Settings is for the chosen model, and one it lacks does not stop the text.
  efforts.length = 0;
  const withEffort = (reasoningEffort: string) =>
    generateCopilotText(client, { ...input, reasoningEffort }, utilityModels);
  assert.strictEqual(await withEffort("low"), "from m");
  assert.strictEqual(await withEffort("stale"), "from m");
  assert.deepEqual(efforts, [undefined, "low", undefined, undefined]);
  assert.match(String(await withEffort("offline").catch(String)), /Connection closed/);
});

it("asks the chosen model when the utility model catalog never answers", async () => {
  vi.useFakeTimers();
  try {
    const asked: Array<string | undefined> = [];
    const client = {
      start: async () => undefined,
      createSession: async (config: Parameters<CopilotClient["createSession"]>[0]) => {
        asked.push(config.model);
        return {
          sessionId: "text",
          sendAndWait: async () => ({ data: { content: `from ${config.model}` } }),
          disconnect: async () => undefined,
        } as unknown as CopilotSession;
      },
      deleteSession: async () => undefined,
      stop: async () => [],
    };
    const catalog = Promise.withResolvers<CopilotSdkModelCatalog>();
    let reply: string | undefined;
    void generateCopilotText(
      client,
      { cwd: "/repo", model: "m", prompt: "p", timeoutMs: 180_000 },
      {
        list: () => catalog.promise,
        accept: async () => true,
      },
    ).then((text) => {
      reply = text;
    });

    // The utility stage, catalog lookup included, gets no more than its 30 s.
    await vi.advanceTimersByTimeAsync(30_000);
    catalog.resolve({ models: [{ id: "free", utility: true }] } as CopilotSdkModelCatalog);
    await vi.runAllTimersAsync();

    assert.deepEqual(asked, ["m"]);
    assert.strictEqual(reply, "from m");
  } finally {
    vi.useRealTimers();
  }
});

it("stops the client when a text generation session cannot start", async () => {
  let stopped = false;
  const generated = generateCopilotText(
    {
      start: async () => undefined,
      createSession: async () => {
        throw new Error("no session");
      },
      deleteSession: async () => undefined,
      stop: async () => {
        stopped = true;
        return [];
      },
    },
    { cwd: "/repo", model: "m", prompt: "p", timeoutMs: 1 },
  );

  await generated.then(
    () => assert.fail("expected generation to fail"),
    (error) => assert.include(String(error), "no session"),
  );
  assert.isTrue(stopped);
});
