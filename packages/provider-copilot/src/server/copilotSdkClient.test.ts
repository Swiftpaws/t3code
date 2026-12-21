// oxlint-disable-next-line effecttsgo/node-builtin-import -- The SDK expects paths in the platform's native format.
import * as NodePath from "node:path";
import { assert, expect, it, vi } from "@effect/vitest";
import { CopilotClient, type CopilotSession } from "@microsoft/copilot-sdk";

import {
  type CopilotSdkSkill,
  importedInstructionSourceIds,
  makeCopilotSdkClient,
  normalizeMcpAppTool,
  probeFoldersTrusted,
} from "./copilotSdkClient.ts";
import * as CopilotTrust from "./copilotTrust.ts";

it.each([
  {
    env: { COPILOT_HOME: "custom-copilot", HOME: "/user" },
    home: "/launch/custom-copilot",
  },
  {
    env: { COPILOT_HOME: "~/copilot", HOME: "/user" },
    home: "/launch/~/copilot",
  },
  {
    env: { COPILOT_HOME: "", HOME: "  relative-user  ", USERPROFILE: "/ignored" },
    home: "/launch/relative-user/.copilot",
  },
  { env: {}, home: "/fallback-user/.copilot" },
])("resolves the personal Copilot home as $home", ({ env, home }) => {
  assert.strictEqual(
    CopilotTrust.resolveCopilotHomeDir(env, {
      platform: "linux",
      cwd: "/launch",
      fallbackHomeDir: () => "  /fallback-user  ",
      path: NodePath.posix,
    }),
    home,
  );
});

it("prefers USERPROFILE over HOME on Windows", () => {
  assert.strictEqual(
    CopilotTrust.resolveCopilotHomeDir(
      { USERPROFILE: "  C:\\Users\\me  ", HOME: "C:\\home" },
      { platform: "win32", cwd: "C:\\launch", path: NodePath.win32 },
    ),
    "C:\\Users\\me\\.copilot",
  );
});

it("resolves a relative COPILOT_HOME at client creation against the launch directory", () => {
  const client = makeCopilotSdkClient({
    command: "copilot",
    args: [],
    env: { COPILOT_HOME: "copilot-home" },
  });
  assert.strictEqual(client.copilotHome, NodePath.resolve("copilot-home"));
});

it("leaves the Copilot home unavailable if the fallback throws", () => {
  assert.isUndefined(
    CopilotTrust.resolveCopilotHomeDir(
      {},
      {
        fallbackHomeDir: () => {
          throw new Error("no passwd entry");
        },
      },
    ),
  );
});

function fakeProbe() {
  const isTrusted = vi
    .fn<CopilotSession["rpc"]["permissions"]["folderTrust"]["isTrusted"]>()
    .mockResolvedValue({ trusted: true });
  const disconnect = vi.fn<CopilotSession["disconnect"]>().mockResolvedValue(undefined);
  const probe = {
    sessionId: "trust-probe",
    rpc: { permissions: { folderTrust: { isTrusted } } },
    disconnect,
  } as unknown as CopilotSession;
  const client = {
    createSession: vi.fn<CopilotClient["createSession"]>().mockResolvedValue(probe),
    deleteSession: vi.fn<CopilotClient["deleteSession"]>().mockResolvedValue(undefined),
  };
  return { isTrusted, disconnect, probe, client };
}

it("checks distinct roots on one bare probe and rejects a mixed-trust workspace", async () => {
  const { client, isTrusted, disconnect, probe } = fakeProbe();
  isTrusted.mockImplementation(async ({ path }) => ({ trusted: path !== "/extra" }));

  assert.isFalse(await probeFoldersTrusted(client, ["", "/repo", "/repo", "/extra", "/unused"]));

  expect(client.createSession).toHaveBeenCalledExactlyOnceWith({
    workingDirectory: "/repo",
    enableConfigDiscovery: false,
    extensionSources: { user: false, project: false, plugins: false, session: false },
    skills: { enabled: false },
    hooks: { enableRepositoryHooks: false, enableHostHooks: false },
    instructions: { skipCustomInstructions: true },
    state: { memory: { enabled: false } },
    tools: { availableTools: [] },
    permissions: { mode: "manual", onRequest: expect.any(Function) },
  });
  const permissions = client.createSession.mock.lastCall?.[0].permissions;
  const read = {
    kind: "read",
    toolCallId: "read",
    intention: "Read a file",
    path: "/repo/file.txt",
  } as const;
  expect(await permissions?.onRequest?.(read, { sessionId: probe.sessionId })).toEqual({
    kind: "reject",
  });
  expect(isTrusted.mock.calls).toEqual([[{ path: "/repo" }], [{ path: "/extra" }]]);
  expect(disconnect).toHaveBeenCalledTimes(1);
  expect(client.deleteSession).toHaveBeenCalledExactlyOnceWith(probe.sessionId);
});

it("does not open a probe without roots", async () => {
  const { client } = fakeProbe();
  assert.isFalse(await probeFoldersTrusted(client, []));
  expect(client.createSession).not.toHaveBeenCalled();
});

it("disconnects and deletes the probe when a trust check rejects", async () => {
  const { client, isTrusted, disconnect, probe } = fakeProbe();
  isTrusted.mockRejectedValue(new Error("RPC unavailable"));

  assert.isFalse(await probeFoldersTrusted(client, ["/repo"]));
  expect(disconnect).toHaveBeenCalledTimes(1);
  expect(client.deleteSession).toHaveBeenCalledExactlyOnceWith(probe.sessionId);
  expect(disconnect).toHaveBeenCalledBefore(client.deleteSession);
});

it.each(["createSession", "isTrusted"] as const)(
  "fails closed when %s times out and still cleans up the probe",
  async (pendingCall) => {
    vi.useFakeTimers();
    try {
      const { client, isTrusted, disconnect, probe } = fakeProbe();
      const opened = Promise.withResolvers<CopilotSession>();
      const checked = Promise.withResolvers<{ trusted: boolean }>();
      if (pendingCall === "createSession") {
        client.createSession.mockReturnValue(opened.promise);
      } else {
        isTrusted.mockReturnValueOnce(checked.promise);
      }

      const verdict = probeFoldersTrusted(client, ["/repo", "/extra"], { timeoutMs: 15 });
      await vi.advanceTimersByTimeAsync(15);
      assert.isFalse(await verdict);

      opened.resolve(probe);
      checked.resolve({ trusted: true });
      await vi.runAllTimersAsync();
      expect(disconnect).toHaveBeenCalledTimes(1);
      expect(client.deleteSession).toHaveBeenCalledExactlyOnceWith(probe.sessionId);
      expect(isTrusted.mock.calls).toEqual(
        pendingCall === "createSession" ? [] : [[{ path: "/repo" }]],
      );
    } finally {
      vi.useRealTimers();
    }
  },
);

it.each(["disconnect", "deleteSession"] as const)(
  "bounds probe cleanup when %s stalls without skipping deletion",
  async (pendingCall) => {
    vi.useFakeTimers();
    try {
      const { client, disconnect, probe } = fakeProbe();
      const stalled = pendingCall === "disconnect" ? disconnect : client.deleteSession;
      stalled.mockReturnValue(new Promise(() => undefined));
      const verdict = probeFoldersTrusted(client, ["/repo"], { cleanupTimeoutMs: 5 });
      await vi.advanceTimersByTimeAsync(5);

      assert.isFalse(await verdict);
      expect(disconnect).toHaveBeenCalledTimes(1);
      expect(client.deleteSession).toHaveBeenCalledExactlyOnceWith(probe.sessionId);
    } finally {
      vi.useRealTimers();
    }
  },
);

const ALL_SKILL_SOURCES: ReadonlyArray<CopilotSdkSkill["source"]> = [
  "builtin",
  "personal-copilot",
  "personal-agents",
  "project",
  "inherited",
  "custom",
  "plugin",
];

it.each([
  { trusted: true, copilotHome: "/home/.copilot", visible: ALL_SKILL_SOURCES },
  { trusted: false, copilotHome: "/home/.copilot", visible: ["builtin", "personal-copilot"] },
  { trusted: false, copilotHome: undefined, visible: ["builtin"] },
])(
  "filters composer skills to sources the session can load (trusted=$trusted, home=$copilotHome)",
  ({ trusted, copilotHome, visible }) => {
    const skills = ALL_SKILL_SOURCES.map((source) => ({ source }));
    expect(
      CopilotTrust.filterDiscoveredSkillsForTrust(skills, trusted, copilotHome).map(
        ({ source }) => source,
      ),
    ).toEqual(visible);
  },
);

it("skips project skill discovery and filters host-only sources in untrusted folders", async () => {
  const { probe, isTrusted } = fakeProbe();
  isTrusted.mockResolvedValueOnce({ trusted: false }).mockResolvedValueOnce({ trusted: true });
  const discover = vi.fn<CopilotClient["rpc"]["skills"]["discover"]>().mockResolvedValue({
    skills: ALL_SKILL_SOURCES.map((source) => ({
      source,
      name: source,
      description: `${source} skill`,
      enabled: true,
      userInvocable: true,
    })),
  });
  using _create = vi.spyOn(CopilotClient.prototype, "createSession").mockResolvedValue(probe);
  using _delete = vi.spyOn(CopilotClient.prototype, "deleteSession").mockResolvedValue(undefined);
  using _rpc = vi
    .spyOn(CopilotClient.prototype, "rpc", "get")
    .mockReturnValue({ skills: { discover } } as unknown as CopilotClient["rpc"]);

  const client = makeCopilotSdkClient({
    command: "copilot",
    args: [],
    env: { COPILOT_HOME: NodePath.resolve("copilot-home") },
  });

  const untrusted = await client.discoverSkills("/repo");
  const trusted = await client.discoverSkills("/repo");

  expect(discover.mock.calls).toEqual([[{ projectPaths: [] }], [{ projectPaths: ["/repo"] }]]);
  expect(untrusted.map(({ source }) => source)).toEqual(["builtin", "personal-copilot"]);
  expect(trusted.map(({ source }) => source)).toEqual(ALL_SKILL_SOURCES);
});

it.each(["createSession", "resumeSession"] as const)(
  "only enumerates instruction sources when enabled on %s",
  async (method) => {
    const getSources = vi
      .fn<CopilotSession["rpc"]["instructions"]["getSources"]>()
      .mockResolvedValue({ sources: [] });
    const session = {
      sessionId: "session",
      rpc: { instructions: { getSources } },
    } as unknown as CopilotSession;
    using _open = vi.spyOn(CopilotClient.prototype, method).mockResolvedValue(session);
    const client = makeCopilotSdkClient({ command: "copilot", args: [], env: {} });
    const open = (skipCustomInstructions: boolean) => {
      const config = { instructions: { skipCustomInstructions } };
      return method === "createSession"
        ? client.createSession(config)
        : client.resumeSession(session.sessionId, config);
    };

    await open(true);
    expect(getSources).not.toHaveBeenCalled();
    await open(false);
    expect(getSources).toHaveBeenCalledTimes(1);
  },
);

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
