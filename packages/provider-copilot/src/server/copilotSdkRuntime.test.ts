// oxlint-disable-next-line effecttsgo/node-builtin-import -- A loopback listener stands in for Copilot's own.
import * as NodeHttp from "node:http";
import type * as NodeNet from "node:net";

import type {
  CopilotClient,
  CopilotSession,
  Model,
  PermissionRequest,
  SessionEvent,
} from "@microsoft/copilot-sdk";
import { assert, it, vi } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Schema from "effect/Schema";
import * as Tracer from "effect/Tracer";
import * as TestClock from "effect/testing/TestClock";
import type * as AcpSchema from "effect-acp/compat";
import * as AcpErrors from "effect-acp/errors";

import type { OrchestrationV2ProviderThread } from "@t3tools/contracts";
import { parseElicitationForm } from "@t3tools/provider-acp/server/elicitationForm";
import { isCopilotLostSessionError } from "@t3tools/provider-acp-registry/server/copilotAcp";
import { AgentScopeThreadId } from "@t3tools/shared/AgentScope";

import {
  copilotWindowsExecutable,
  generateCopilotText,
  MODE_URL,
  type CopilotSdkClient,
  type CopilotSdkCommandResult,
  type CopilotSdkModelCatalog,
  type CopilotSdkSession,
  type SdkMode,
} from "./copilotSdkClient.ts";
import {
  COPILOT_SESSION_EVENT,
  copilotSdkCarriesSystemInstructions,
  copilotSdkForkFromTurn,
} from "./copilotSdkEvents.ts";
import {
  copilotSdkSteering,
  followCopilotSdkReaction,
  makeCopilotSdkRuntime,
  quietCopilotSdkSession,
  reportCopilotSdkCommands,
  rollbackCopilotSdkSession,
} from "./copilotSdkRuntime.ts";
import { makeCopilotMcpSignIn } from "./mcpSignIn.ts";

const isAcpRequestError = Schema.is(AcpErrors.AcpRequestError);

const event = (type: string, data: unknown = {}, agentId?: string) =>
  ({ type, data, ...(agentId === undefined ? {} : { agentId }) }) as unknown as SessionEvent;

const runningShell = (id: string) =>
  ({
    type: "shell",
    id,
    description: id,
    command: `run ${id}`,
    status: "running",
    attachmentMode: "attached",
    pid: id.charCodeAt(0),
    startedAt: "2026-01-01T00:00:00Z",
  }) satisfies Awaited<ReturnType<CopilotSdkSession["tasks"]>>[number];

const RUNNING_AGENT = {
  type: "agent",
  id: "agent-1",
  toolCallId: "agent-1",
  description: "Explore",
  agentType: "explore",
  prompt: "Explore",
  status: "running",
  startedAt: "2026-01-01T00:00:00Z",
} satisfies Awaited<ReturnType<CopilotSdkSession["tasks"]>>[number];

function makeFakes() {
  const calls: Array<string> = [];
  const sent: Array<unknown> = [];
  let listener: (event: SessionEvent) => void = () => undefined;
  let pingFailure: Error | undefined;
  let pingHangs = false;
  let startFailure: Error | undefined;
  let sendFailure: Error | undefined;
  let startCalls = 0;
  let listModelsCalls = 0;
  let sourceHistory: ReadonlyArray<SessionEvent> = [];
  let compactSucceeds = true;
  let history: ReadonlyArray<SessionEvent> = [];
  let sessionConfig: Parameters<CopilotSdkClient["createSession"]>[0] | undefined;
  let commandResult: CopilotSdkCommandResult = { kind: "text", text: "Session Usage" };
  let models: ReadonlyArray<Model> = [];
  let auto: CopilotSdkModelCatalog["auto"];
  let currentModelId = "model-a";
  let currentEffort: string | undefined = "medium";
  let currentAutoTier: string | undefined;
  let currentContextTier: string | undefined;
  let currentMode: SdkMode = "interactive";
  let lockedPermissions: "manual" | "allow-all" | undefined;
  let assistedRefusedIn: "manual" | "allow-all" | undefined;
  let permissionGate: { entered: () => void; released: Promise<void> } | undefined;
  let currentSessionId = "session-1";
  let mcpStatus: string | undefined = "needs-auth";
  let signInPage: string | undefined;
  let todos: Awaited<ReturnType<CopilotSdkSession["todos"]>> = [];
  let savedSandbox: Awaited<ReturnType<CopilotSdkClient["savedSandbox"]>>;
  let sandbox = { enabled: false, sessionChoice: false };
  let tasks: Awaited<ReturnType<CopilotSdkSession["tasks"]>> = [];
  let tasksGate: { entered: () => void; released: Promise<void> } | undefined;
  let tasksFail = false;
  let tasksHang = false;
  let refusesCancel = false;
  let abortFailure: Error | undefined;
  let abortHangs = false;
  let unreadPrompt: string | undefined;
  const makeSession = (sessionId: string): CopilotSdkSession => ({
    sessionId,
    on: (handler) => {
      listener = handler;
      return () => undefined;
    },
    send: async ({ prompt, attachments, mode }) => {
      if (sendFailure !== undefined) {
        const error = sendFailure;
        sendFailure = undefined;
        throw error;
      }
      calls.push(mode === undefined ? `send:${prompt}` : `send:${prompt}:${mode}`);
      if (prompt !== unreadPrompt) {
        listener({
          ...event("user.message", { messageId: `message:${prompt}` }),
          id: `asked:${prompt}`,
        } as SessionEvent);
      }
      if (attachments !== undefined) sent.push(attachments);
      return `message:${prompt}`;
    },
    abort: async () => {
      calls.push("abort");
      if (abortHangs) await new Promise(() => undefined);
      if (abortFailure !== undefined) throw abortFailure;
    },
    currentModel: async () => ({
      modelId: currentModelId,
      ...(currentEffort === undefined ? {} : { reasoningEffort: currentEffort }),
      ...(currentAutoTier === undefined ? {} : { autoTier: currentAutoTier }),
      ...(currentContextTier === undefined ? {} : { contextTier: currentContextTier }),
    }),
    currentMode: async () => currentMode,
    switchModel: async ({ modelId, contextTier, reasoningEffort }) => {
      if (modelId === "needs-confirmation") return { status: "confirmation_required" };
      currentModelId = modelId;
      currentContextTier = contextTier;
      calls.push(
        contextTier === undefined
          ? `model:${modelId}`
          : `contextTier:${modelId}:${contextTier}:${reasoningEffort ?? ""}`,
      );
      return { modelId };
    },
    setReasoningEffort: async (reasoningEffort) => {
      calls.push(`effort:${reasoningEffort}`);
    },
    setAutoTier: async (tier) => {
      currentAutoTier = tier;
      calls.push(`autoTier:${tier}`);
    },
    setMode: async (mode) => {
      currentMode = mode;
      calls.push(`mode:${mode}`);
    },
    permissionMode: async () => {
      permissionGate?.entered();
      await permissionGate?.released;
      return lockedPermissions ?? assistedRefusedIn ?? sessionConfig?.permissions?.mode ?? "manual";
    },
    setPermissionMode: async (mode) => {
      if (lockedPermissions !== undefined) return { mode: lockedPermissions, success: false };
      if (assistedRefusedIn === undefined) return { mode, success: true };
      // A refused mode leaves the current one in place.
      if (mode === "assisted") return { mode: assistedRefusedIn, success: false };
      assistedRefusedIn = mode;
      return { mode, success: true };
    },
    history: async () => history,
    disconnect: async () => {
      calls.push(`disconnect:${sessionId}`);
    },
    truncate: async (eventId) => {
      calls.push(`truncate:${eventId}`);
    },
    abortCompaction: async () => undefined,
    compact: async () => {
      calls.push("compact");
      return { success: compactSucceeds };
    },
    reloadSkills: async () => {
      calls.push("reload");
      return { errors: ["Invalid skill"], warnings: ["Duplicate name"] };
    },
    commands: async () => [{ name: "usage", description: "Show usage" }],
    resetSessionApprovals: async () => {
      calls.push("reset-approvals");
      return { success: true };
    },
    sandboxState: async () => sandbox,
    applySandbox: async (config) => {
      calls.push(`sandbox:${JSON.stringify(config)}`);
      sandbox = { enabled: config.enabled, sessionChoice: false };
      return sandbox;
    },
    schedules: async () => [{ id: 3, prompt: "say hi", nextRunAt: "2026-01-01T00:00:00Z" }],
    stopSchedule: async (id) => {
      calls.push(`stop-schedule:${id}`);
      return id === 3;
    },
    invokeCommand: async (name, input) => {
      calls.push(`invoke:${name}:${input ?? ""}`);
      return commandResult;
    },
    mcpServerStatus: async () => mcpStatus,
    signInToMcpServer: async () => signInPage,
    todos: async () => todos,
    mcpAppTools: async () => [],
    callMcpAppTool: async () => ({ content: [] }),
    readMcpAppResource: async () => ({ contents: [] }),
    cancelTask: async (toolCallId) => {
      calls.push(`cancel:${toolCallId}`);
      return toolCallId === "task-1";
    },
    tasks: async () => {
      const gate = tasksGate;
      tasksGate = undefined;
      gate?.entered();
      await gate?.released;
      if (tasksHang) await new Promise(() => undefined);
      if (tasksFail) throw new Error("no tasks");
      return tasks;
    },
    cancelTaskById: async (id) => {
      calls.push(`cancel-task:${id}`);
      if (tasksHang) await new Promise(() => undefined);
      if (refusesCancel) return false;
      tasks = tasks.filter((task) => task.id !== id);
      return true;
    },
  });
  const client: CopilotSdkClient = {
    connected: () => true,
    start: async () => {
      startCalls += 1;
      if (startFailure !== undefined) throw startFailure;
    },
    ping: async () => {
      if (pingFailure !== undefined) throw pingFailure;
      if (pingHangs) await new Promise(() => undefined);
    },
    authStatus: async () => ({ isAuthenticated: true }),
    getQuota: async () => ({ quotaSnapshots: {} }),
    serverCommands: async () => [],
    discoverSkills: async () => [],
    listModels: async () => {
      listModelsCalls += 1;
      return { models: [...models], ...(auto === undefined ? {} : { auto }) };
    },
    savedSandbox: async () => savedSandbox,
    createSession: async (config) => {
      sessionConfig = config;
      return makeSession(currentSessionId);
    },
    resumeSession: async (sessionId, config) => {
      sessionConfig = config;
      return makeSession(sessionId);
    },
    sessionHistory: async (sessionId) => {
      calls.push(`sessionHistory:${sessionId}`);
      return sourceHistory;
    },
    generateText: async () => "",
    fork: async (sessionId, toEventId) => {
      calls.push(`fork:${sessionId}:${toEventId ?? "head"}`);
      return "session-2";
    },
    stop: async () => undefined,
    forceStop: async () => undefined,
  };
  return {
    calls,
    client,
    emit: (next: SessionEvent) => listener(next),
    startCalls: () => startCalls,
    listModelsCalls: () => listModelsCalls,
    failStart: (error: Error) => {
      startFailure = error;
    },
    failNextSend: (error: Error) => {
      sendFailure = error;
    },
    failPing: (error: Error) => {
      pingFailure = error;
    },
    hangPing: () => {
      pingHangs = true;
    },
    setMode: (mode: SdkMode) => {
      currentMode = mode;
    },
    setMcpServer: (status: string | undefined, page?: string) => {
      mcpStatus = status;
      signInPage = page;
    },
    setTodos: (next: typeof todos) => {
      todos = next;
    },
    runShells: (...ids: ReadonlyArray<string>) => {
      tasks = ids.map(runningShell);
      listener(event("session.background_tasks_changed"));
    },
    runDetachedShell: (id: string) => {
      tasks = [...tasks, { ...runningShell(id), attachmentMode: "detached" }];
      listener(event("tool.execution_start", { toolCallId: id, arguments: { detach: true } }));
    },
    failTasks: (fails = true) => {
      tasksFail = fails;
    },
    hangTasks: (hangs: boolean) => {
      tasksHang = hangs;
    },
    refuseCancel: () => {
      refusesCancel = true;
    },
    failAbort: (error: Error) => {
      abortFailure = error;
    },
    hangAbort: () => {
      abortHangs = true;
    },
    runAgent: () => {
      tasks = [...tasks, RUNNING_AGENT];
    },
    holdTasks: () => {
      const entered = Promise.withResolvers<void>();
      const released = Promise.withResolvers<void>();
      tasksGate = { entered: entered.resolve, released: released.promise };
      return { entered: entered.promise, release: released.resolve };
    },
    leaveUnread: (prompt: string) => {
      unreadPrompt = prompt;
    },
    setSessionId: (id: string) => {
      currentSessionId = id;
    },
    lockPermissions: (mode: "manual" | "allow-all") => {
      lockedPermissions = mode;
    },
    refuseAssisted: (current: "manual" | "allow-all") => {
      assistedRefusedIn = current;
    },
    holdPermissionChecks: () => {
      const entered = Promise.withResolvers<void>();
      const released = Promise.withResolvers<void>();
      permissionGate = { entered: entered.resolve, released: released.promise };
      return { entered: entered.promise, release: released.resolve };
    },
    setSourceHistory: (events: ReadonlyArray<SessionEvent>) => {
      sourceHistory = events;
    },
    sessionConfig: () => sessionConfig!,
    sentAttachments: () => sent,
    setHistory: (events: ReadonlyArray<SessionEvent>) => {
      history = events;
    },
    failCompact: () => {
      compactSucceeds = false;
    },
    saveSandbox: (config: typeof savedSandbox) => {
      savedSandbox = config;
    },
    chooseSandboxForSession: (enabled: boolean) => {
      sandbox = { enabled, sessionChoice: true };
    },
    forgetSandbox: () => {
      sandbox = { enabled: false, sessionChoice: false };
    },
    setCommandResult: (result: CopilotSdkCommandResult) => {
      commandResult = result;
    },
    setModels: (
      next: ReadonlyArray<Model>,
      effort: string | undefined,
      modelId = "model-a",
      autoTier?: string,
      nextAuto?: CopilotSdkModelCatalog["auto"],
    ) => {
      models = next;
      auto = nextAuto;
      currentModelId = modelId;
      currentEffort = effort;
      currentAutoTier = autoTier;
    },
  };
}

const startPrompt = Effect.fn("startPrompt")(function* (
  runtime: Effect.Success<ReturnType<typeof makeCopilotSdkRuntime>>,
) {
  yield* runtime.start();
  const dispatched = yield* Deferred.make<void>();
  const fiber = yield* runtime
    .prompt({ prompt: [{ type: "text", text: "go" }] }, { dispatched })
    .pipe(Effect.forkChild);
  yield* Deferred.await(dispatched);
  return fiber;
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

it.effect("steers a working main agent inside its turn, stopping nothing", () =>
  Effect.gen(function* () {
    const fakes = makeFakes();
    const runtime = yield* makeCopilotSdkRuntime({ cwd: "/repo", client: fakes.client });
    const prompt = yield* startPrompt(runtime);
    fakes.emit(event("assistant.turn_start"));

    const messageId = yield* runtime.copilotSdk.steer({ text: "change course" });

    assert.strictEqual(messageId, "message:change course");
    assert.deepEqual(fakes.calls, ["send:go", "send:change course:immediate"]);
    fakes.emit(event("assistant.idle"));
    fakes.emit(event("session.idle"));
    assert.strictEqual((yield* Fiber.join(prompt)).stopReason, "end_turn");
  }).pipe(Effect.scoped),
);

it.effect("takes no steer until Copilot has the prompt", () =>
  Effect.gen(function* () {
    const fakes = makeFakes();
    const steerable: Array<boolean> = [];
    const runtime = yield* makeCopilotSdkRuntime({
      cwd: "/repo",
      client: fakes.client,
      onSteerable: (_sessionId, next) => steerable.push(next),
    });
    const first = yield* startPrompt(runtime);
    fakes.emit(event("session.idle"));
    yield* Fiber.join(first);
    assert.deepEqual(steerable, [true, false]);
    fakes.calls.length = 0;
    const gate = fakes.holdPermissionChecks();
    const prompt = yield* runtime
      .prompt({ prompt: [{ type: "text", text: "go" }] })
      .pipe(Effect.forkChild);
    yield* Effect.promise(() => gate.entered);

    const failure = yield* runtime.copilotSdk.steer({ text: "change course" }).pipe(Effect.flip);

    assert.include(failure.message, "no running turn");
    assert.deepEqual([fakes.calls, steerable], [[], [true, false]]);
    gate.release();
    yield* runtime.cancel;
    yield* Fiber.join(prompt);
  }).pipe(Effect.scoped),
);

it.effect("reports cancelled when the user cancels while a steer is in flight", () =>
  Effect.gen(function* () {
    const fakes = makeFakes();
    const runtime = yield* makeCopilotSdkRuntime({ cwd: "/repo", client: fakes.client });
    const prompt = yield* startPrompt(runtime);
    fakes.emit(event("assistant.turn_start"));
    yield* runtime.copilotSdk.steer({ text: "change course" });

    yield* runtime.cancel;
    fakes.emit(event("session.idle", { aborted: true }));

    assert.strictEqual((yield* Fiber.join(prompt)).stopReason, "cancelled");
  }).pipe(Effect.scoped),
);

it.effect("cleans up activePrompt when send rejects so a subsequent prompt settles cleanly", () =>
  Effect.gen(function* () {
    const fakes = makeFakes();
    const runtime = yield* makeCopilotSdkRuntime({ cwd: "/repo", client: fakes.client });
    yield* runtime.start();
    fakes.failNextSend(new Error("transport closed"));

    const failure = yield* runtime
      .prompt({ prompt: [{ type: "text", text: "first" }] })
      .pipe(Effect.flip);
    assert.include(failure.message, "transport closed");

    const dispatched = yield* Deferred.make<void>();
    const second = yield* runtime
      .prompt({ prompt: [{ type: "text", text: "second" }] }, { dispatched })
      .pipe(Effect.forkChild);
    yield* Deferred.await(dispatched);
    fakes.emit(event("session.idle"));
    assert.strictEqual((yield* Fiber.join(second)).stopReason, "end_turn");
  }).pipe(Effect.scoped),
);

it.effect("times out an unresponsive CLI before a thread can hang on startup", () =>
  Effect.gen(function* () {
    const fakes = makeFakes();
    const runtime = yield* makeCopilotSdkRuntime({
      cwd: "/repo",
      client: { ...fakes.client, start: () => new Promise<void>(() => undefined) },
    });
    const opening = yield* runtime.start().pipe(Effect.flip, Effect.forkChild);
    yield* TestClock.adjust("60 seconds");
    assert.include((yield* Fiber.join(opening)).message, "initialize");
  }).pipe(Effect.scoped),
);

it.effect("says once per thread that Copilot does not trust the folder", () =>
  Effect.gen(function* () {
    const shown: Array<string> = [];
    const openAndAsk = Effect.gen(function* () {
      const fakes = makeFakes();
      const runtime = yield* makeCopilotSdkRuntime({
        cwd: "/repo",
        client: {
          ...fakes.client,
          createSession: async (config) => ({
            ...(await fakes.client.createSession(config)),
            untrusted: true,
          }),
        },
      });
      yield* runtime.handleSessionUpdate(({ update }) =>
        Effect.sync(() => {
          if (update.sessionUpdate === "notice") shown.push(update.title);
        }),
      );
      yield* runtime.start();
      fakes.setCommandResult({ kind: "text", text: "Done." });
      yield* runtime.prompt({ prompt: [{ type: "text", text: "/usage" }] });
      yield* runtime.prompt({ prompt: [{ type: "text", text: "/usage" }] });
    }).pipe(Effect.scoped, Effect.provideService(AgentScopeThreadId, "untrusted-thread"));
    yield* openAndAsk;
    yield* openAndAsk;

    assert.deepEqual(shown, ["Copilot does not trust this folder"]);
  }),
);

it.effect("starts the client once across concurrent and subsequent session calls", () =>
  Effect.gen(function* () {
    const fakes = makeFakes();
    const runtime = yield* makeCopilotSdkRuntime({ cwd: "/repo", client: fakes.client });
    yield* Effect.all([runtime.start(), runtime.loadSession("session-2")], {
      concurrency: "unbounded",
    });
    yield* runtime.resumeSession("session-3");

    assert.strictEqual(fakes.startCalls(), 1);
    assert.strictEqual(fakes.listModelsCalls(), 3);
  }).pipe(Effect.scoped),
);

it.effect(
  "keeps Assisted review and drops Plan on resume, rejects prototype modes, and clears on close",
  () =>
    Effect.gen(function* () {
      const fakes = makeFakes();
      const runtime = yield* makeCopilotSdkRuntime({ cwd: "/repo", client: fakes.client });
      yield* runtime.start();
      yield* runtime.setConfigOption("mode", `${MODE_URL}autopilot`);
      yield* runtime.setConfigOption("permission_mode", "assisted");

      const invalidMode = yield* runtime.setConfigOption("mode", "toString").pipe(Effect.flip);
      assert.include(invalidMode.message, "mode toString");

      fakes.setMode("plan");
      const loaded = yield* runtime.loadSession("session-2");

      assert.strictEqual(loaded.sessionSetupResult.modes?.currentModeId, `${MODE_URL}agent`);
      fakes.setMode("autopilot");
      const autopilot = yield* runtime.loadSession("session-2");
      assert.strictEqual(autopilot.sessionSetupResult.modes?.currentModeId, `${MODE_URL}autopilot`);
      assert.strictEqual(fakes.sessionConfig().permissions?.mode, "assisted");
      fakes.lockPermissions("allow-all");
      const unsafe = yield* runtime
        .prompt({ prompt: [{ type: "text", text: "do not send" }] })
        .pipe(Effect.flip);
      assert.include(unsafe.message, "could not restore");
      assert.notInclude(fakes.calls, "send:do not send");

      fakes.lockPermissions("manual");
      const fallback = yield* runtime.setConfigOption("permission_mode", "assisted");
      assert.strictEqual(
        fallback.configOptions.find((option) => option.id === "permission_mode")?.currentValue,
        "assisted",
      );
      // Refused Assisted must not gain Manual's read-only shortcut: the request still asks.
      const decision = yield* Effect.promise(async () =>
        fakes.sessionConfig().permissions!.onRequest!(
          { kind: "shell", toolCallId: "t1", readOnly: true } as PermissionRequest,
          { sessionId: "session-2" },
        ),
      );
      assert.deepEqual(decision, { kind: "reject" });
      yield* runtime.setConfigOption("permission_mode", "manual");
      assert.notInclude(fakes.calls, "reset-approvals");
      yield* runtime.loadSession("session-3");
      assert.include(fakes.calls, "reset-approvals");
      assert.strictEqual(fakes.sessionConfig().permissions?.mode, "manual");

      yield* runtime.closeSession();
      const afterClose = yield* runtime
        .prompt({ prompt: [{ type: "text", text: "after close" }] })
        .pipe(Effect.flip);
      assert.include(afterClose.message, "has not started");
    }).pipe(Effect.scoped),
);

it.effect("prefers httpMcpServers when non-empty and preserves user stdio servers", () =>
  Effect.gen(function* () {
    const fakes = makeFakes();
    const runtime = yield* makeCopilotSdkRuntime({
      cwd: "/repo",
      client: fakes.client,
      mcpServers: [
        { name: "t3-code", command: "node", args: ["bridge.js"], env: [] },
        { name: "user-stdio", command: "npx", args: ["mcp-server"], env: [] },
      ] as ReadonlyArray<AcpSchema.McpServer>,
      httpMcpServers: [
        {
          type: "http",
          name: "t3-code",
          url: "http://127.0.0.1/mcp",
          headers: [{ name: "Authorization", value: "Bearer tok" }],
        },
        { name: "user-stdio", command: "npx", args: ["mcp-server"], env: [] },
      ] as ReadonlyArray<AcpSchema.McpServer>,
    });

    yield* runtime.start();

    assert.deepEqual(fakes.sessionConfig().mcp?.servers, {
      "t3-code": {
        type: "http",
        url: "http://127.0.0.1/mcp",
        headers: { Authorization: "Bearer tok" },
        tools: ["*"],
        deferTools: "never",
      },
      "user-stdio": {
        type: "stdio",
        command: "npx",
        args: ["mcp-server"],
        tools: ["*"],
      },
    });

    yield* runtime.newSession({ httpMcpServers: [], mcpServers: [] });
    assert.deepEqual(fakes.sessionConfig().mcp?.servers, {});
    assert.equal(fakes.sessionConfig().enableConfigDiscovery, true);
  }).pipe(Effect.scoped),
);

it.effect("says whether the CLI or T3 Code is behind when their protocols differ", () =>
  Effect.gen(function* () {
    const start = (serverVersion: number) =>
      Effect.gen(function* () {
        const fakes = makeFakes();
        fakes.failStart(
          new Error(
            `SDK protocol version mismatch: SDK supports versions 4-4, but server reports version ${serverVersion}. Please update your SDK or server to ensure compatibility.`,
          ),
        );
        const runtime = yield* makeCopilotSdkRuntime({ cwd: "/repo", client: fakes.client });
        return yield* runtime.start().pipe(Effect.flip);
      });

    assert.include((yield* start(3)).message, "Update the GitHub Copilot CLI");
    assert.include((yield* start(5)).message, "Update T3 Code");
  }).pipe(Effect.scoped),
);

// regression: CLI 1.0.119 started asking before `ls` and `git status` in supervised threads
it.effect("approves a read-only shell command without asking, and nothing else", () =>
  Effect.gen(function* () {
    const fakes = makeFakes();
    let asked = 0;
    const runtime = yield* makeCopilotSdkRuntime({ cwd: "/repo", client: fakes.client });
    yield* runtime.handleRequestPermission(() =>
      Effect.sync(() => {
        asked += 1;
        return { outcome: { outcome: "cancelled" } };
      }),
    );
    yield* runtime.start();
    const onPermissionRequest = fakes.sessionConfig().permissions?.onRequest;
    const decide = (request: object, hostAutoApprovalAllowed = true) =>
      Effect.promise(async () =>
        onPermissionRequest!({ toolCallId: "t1", ...request } as PermissionRequest, {
          sessionId: "session-1",
          hostAutoApprovalAllowed,
        }),
      );

    assert.deepEqual(yield* decide({ kind: "shell", readOnly: true }), { kind: "approve-once" });
    assert.strictEqual(asked, 0);
    assert.deepEqual(yield* decide({ kind: "shell", readOnly: false }), { kind: "reject" });
    assert.deepEqual(yield* decide({ kind: "shell" }), { kind: "reject" });
    assert.deepEqual(yield* decide({ kind: "mcp", readOnly: true }), { kind: "reject" });
    // Copilot withholds the host's say for managed policy and for leaving the sandbox.
    assert.deepEqual(yield* decide({ kind: "shell", readOnly: true }, false), { kind: "reject" });
    assert.deepEqual(
      yield* decide({ kind: "shell", readOnly: true, hasWriteFileRedirection: true }),
      { kind: "reject" },
    );
    assert.strictEqual(asked, 5);
  }).pipe(Effect.scoped),
);

it.effect("applies a reasoning level when Copilot reports no current one", () =>
  Effect.gen(function* () {
    const fakes = makeFakes();
    fakes.setModels(
      [{ id: "model-a", name: "A", supportedReasoningEfforts: ["low", "high"] } as Model],
      undefined,
    );
    const runtime = yield* makeCopilotSdkRuntime({ cwd: "/repo", client: fakes.client });
    yield* runtime.start();
    const options = yield* runtime.getConfigOptions;
    assert.isTrue(options.some((option) => option.id === "reasoning_effort"));
    yield* runtime.setConfigOption("reasoning_effort", "low");
    assert.include(fakes.calls, "effort:low");
  }).pipe(Effect.scoped),
);

it.effect("offers the long context window only where a model has one, keeping its reasoning", () =>
  Effect.gen(function* () {
    const fakes = makeFakes();
    fakes.setModels(
      [
        {
          id: "model-a",
          name: "A",
          supportedReasoningEfforts: ["medium", "high"],
          billing: {
            tokenPrices: {
              inputPrice: 2,
              outputPrice: 10,
              maxPromptTokens: 168_000,
              longContext: { inputPrice: 4, outputPrice: 20, maxPromptTokens: 936_000 },
            },
          },
        } as Model,
        { id: "model-b", name: "B" } as Model,
        { id: "needs-confirmation", name: "C" } as Model,
      ],
      "high",
    );
    const runtime = yield* makeCopilotSdkRuntime({
      cwd: "/repo",
      client: fakes.client,
      customModels: ["custom-model"],
    });
    yield* runtime.start();
    const option = (yield* runtime.getConfigOptions).find(({ id }) => id === "context_tier");
    assert.strictEqual(option?.currentValue, "default");
    assert.deepEqual(option?.type === "select" ? option.options : [], [
      { value: "default", name: "Default (168K)" },
      { value: "long_context", name: "Long (936K)", description: "2x above 168K" },
    ]);

    yield* runtime.setConfigOption("context_tier", "default");
    assert.isFalse(fakes.calls.some((call) => call.startsWith("contextTier:")));

    const updated = yield* runtime.setConfigOption("context_tier", "long_context");
    assert.include(fakes.calls, "contextTier:model-a:long_context:high");
    assert.strictEqual(
      updated.configOptions.find(({ id }) => id === "context_tier")?.currentValue,
      "long_context",
    );

    const blocked = yield* runtime.setConfigOption("model", "needs-confirmation").pipe(Effect.flip);
    assert.include(blocked.message, "compact");
    assert.strictEqual(
      (yield* runtime.getConfigOptions).find(({ id }) => id === "model")?.currentValue,
      "model-a",
    );
    const switched = yield* runtime.setConfigOption("model", "model-b");
    assert.isFalse(switched.configOptions.some(({ id }) => id === "context_tier"));
    const rejected = yield* runtime
      .setConfigOption("context_tier", "long_context")
      .pipe(Effect.flip);
    assert.isTrue(isAcpRequestError(rejected));

    const custom = yield* runtime.setConfigOption("model", "custom-model");
    assert.strictEqual(
      custom.configOptions.find(({ id }) => id === "model")?.currentValue,
      "custom-model",
    );
    const unlisted = yield* runtime.setConfigOption("model", "other-model").pipe(Effect.flip);
    assert.include(unlisted.message, "other-model");
  }).pipe(Effect.scoped),
);

it.effect("says once that an MCP server needs a sign-in, unless the user dismissed it", () =>
  Effect.gen(function* () {
    const fakes = makeFakes();
    const notices: Array<string> = [];
    const runtime = yield* makeCopilotSdkRuntime({
      cwd: "/repo",
      client: fakes.client,
      disabledMcpServers: Effect.succeed(["old"]),
      mcpSignInDismissed: (server) => Effect.succeed(server === "dismissed"),
    });
    yield* runtime.handleSessionUpdate(({ update }) =>
      Effect.sync(() => {
        if (update.sessionUpdate === "notice") notices.push(update.title);
      }),
    );
    const loaded = event("session.mcp_servers_loaded", {
      servers: [
        { name: "github", status: "connected" },
        { name: "tracker", status: "needs-auth" },
        { name: "dismissed", status: "needs-auth" },
      ],
    });
    yield* runtime.start();
    assert.deepEqual(fakes.sessionConfig().mcp?.disabledServers, ["old"]);
    // Nothing shows a notice between turns, so the next turn does.
    fakes.emit(loaded);
    for (const reload of [false, true]) {
      const prompt = yield* startPrompt(runtime);
      if (reload) fakes.emit(loaded);
      fakes.emit(event("session.idle"));
      yield* Fiber.join(prompt);
      assert.deepEqual(notices, ['MCP server "tracker" needs you to sign in']);
    }
  }).pipe(Effect.scoped),
);

it.effect("signs an MCP server in through Copilot's own listener and nowhere else", () =>
  Effect.gen(function* () {
    const fakes = makeFakes();
    const runtime = yield* makeCopilotSdkRuntime({ cwd: "/repo", client: fakes.client });
    yield* runtime.start();
    let current = runtime;
    const signIn = makeCopilotMcpSignIn(() => current);
    const thread = (nativeId: string) =>
      ({ nativeThreadRef: { nativeId } }) as OrchestrationV2ProviderThread;
    const target = { providerThread: thread("session-1"), server: "tracker" };
    const page = (address: string) =>
      `https://auth.test/authorize?state=s1&redirect_uri=${encodeURIComponent(address)}`;
    const requests: Array<string> = [];
    const listener = NodeHttp.createServer((request, response) => {
      requests.push(request.url ?? "");
      fakes.setMcpServer("connected");
      response.end();
    });
    yield* Effect.acquireRelease(
      Effect.callback<void>((resume) => {
        listener.listen(0, "127.0.0.1", () => resume(Effect.void));
      }),
      () => Effect.sync(() => listener.close()),
    );
    const { port } = listener.address() as NodeNet.AddressInfo;
    const redirect = `http://127.0.0.1:${port}/`;
    const traced: Array<string> = [];
    const complete = (callbackUrl: string, input = target) =>
      signIn.complete({ ...input, callbackUrl }).pipe(
        Effect.withTracer(
          Tracer.make({
            span: (options) => {
              traced.push(options.name);
              return new Tracer.NativeSpan(options);
            },
          }),
        ),
        Effect.match({ onSuccess: () => "signed in", onFailure: ({ message }) => message }),
      );
    const callback = `${redirect}?code=c1&state=s1`;

    for (const unusable of [
      page("https://elsewhere.test/callback"),
      `${page(redirect)}&redirect_uri=${encodeURIComponent("http://127.0.0.1:1/")}`,
    ]) {
      fakes.setMcpServer("needs-auth", unusable);
      assert.include((yield* Effect.flip(signIn.start(target))).message, "can't finish");
    }
    assert.include(yield* complete(callback), "again");

    fakes.setMcpServer("needs-auth", page(redirect));
    yield* signIn.start(target);
    for (const other of [
      "http://127.0.0.1:1/?code=c1&state=s1",
      `${redirect}?code=c1&state=s2`,
      "http://elsewhere.test/?code=c1&state=s1",
    ]) {
      assert.include(yield* complete(other), "isn't from this sign-in");
    }
    assert.include(
      yield* complete(callback, { ...target, providerThread: thread("session-2") }),
      "again",
    );
    yield* signIn.start(target);
    yield* TestClock.adjust("11 minutes");
    assert.include(yield* complete(callback), "again");
    assert.deepEqual(requests, []);

    yield* signIn.start(target);
    current = yield* makeCopilotSdkRuntime({ cwd: "/repo", client: fakes.client });
    yield* current.start();
    assert.include(yield* complete(callback), "again");
    assert.deepEqual(requests, []);

    yield* signIn.start(target);
    const [first, second] = yield* Effect.all([complete(callback), complete(callback)], {
      concurrency: "unbounded",
    });
    assert.strictEqual(first, "signed in");
    assert.include(second, "again");
    assert.deepEqual(requests, ["/?code=c1&state=s1"]);
    assert.deepEqual(
      traced.filter((name) => !name.startsWith("CopilotMcpSignIn.")),
      [],
    );
    assert.deepEqual(yield* signIn.start(target), { authorizationUrl: null });

    fakes.setMcpServer("needs-auth", page(redirect));
    yield* signIn.start(target);
    fakes.setMcpServer("connected");
    const denied = `${redirect}?error=access_denied&state=s1`;
    assert.include(yield* complete(denied), "didn't accept");
    fakes.setMcpServer(undefined);
    assert.include((yield* Effect.flip(signIn.start(target))).message, "does not load");
  }).pipe(Effect.scoped),
);

it.effect("appends T3 system instructions and exposes Fusion tier on auto/fusion models", () =>
  Effect.gen(function* () {
    const fakes = makeFakes();
    fakes.setModels([{ id: "auto", name: "Auto" } as Model], undefined, "auto", "hydrafusion", {
      defaultTier: "balance",
      tiers: [
        {
          id: "balance",
          displayName: "Standard",
          description: "Balanced routing",
          type: "fusion",
          status: { enabled: true, pickerVisible: true },
        },
        {
          id: "hydrafusion",
          displayName: "High",
          description: "Higher capability",
          type: "fusion",
          status: { enabled: true, pickerVisible: true },
        },
        {
          id: "hydrafusion-max",
          displayName: "Max",
          description: "Maximum quality",
          type: "fusion",
          status: { enabled: true, pickerVisible: true },
        },
      ],
    });
    const runtime = yield* makeCopilotSdkRuntime({
      cwd: "/repo",
      client: fakes.client,
      systemInstructions: "Follow T3 instructions.",
      extraRoots: ["/shared"],
    });
    const started = yield* runtime.start();
    assert.isTrue(copilotSdkCarriesSystemInstructions(started.initializeResult));
    assert.deepEqual(fakes.sessionConfig().systemMessage, {
      mode: "append",
      content: "Follow T3 instructions.",
    });
    assert.isTrue(fakes.sessionConfig().enableConfigDiscovery);
    assert.deepEqual(fakes.sessionConfig().filesystem, { additionalDirectories: ["/shared"] });
    assert.deepEqual(fakes.sessionConfig().extensionSources, {
      user: false,
      project: false,
      plugins: false,
      session: false,
    });
    const options = yield* runtime.getConfigOptions;
    const tierOption = options.find((option) => option.id === "auto_tier");
    assert.strictEqual(tierOption?.type, "select");
    assert.strictEqual(tierOption?.currentValue, "hydrafusion");
    yield* runtime.setConfigOption("auto_tier", "hydrafusion-max");
    assert.include(fakes.calls, "autoTier:hydrafusion-max");
  }).pipe(Effect.scoped),
);

it.effect("holds a steer back while the CLI is in allow-all", () =>
  Effect.gen(function* () {
    const fakes = makeFakes();
    const runtime = yield* makeCopilotSdkRuntime({ cwd: "/repo", client: fakes.client });
    const prompt = yield* startPrompt(runtime);
    fakes.emit(event("assistant.turn_start"));
    fakes.lockPermissions("allow-all");

    const failure = yield* runtime.copilotSdk.steer({ text: "change course" }).pipe(Effect.flip);

    assert.include(failure.message, "could not restore");
    assert.deepEqual(fakes.calls, ["send:go"]);
    fakes.emit(event("session.idle"));
    yield* Fiber.join(prompt);
  }).pipe(Effect.scoped),
);

it.effect("does not send a prompt stopped during its permission check", () =>
  Effect.gen(function* () {
    const fakes = makeFakes();
    const runtime = yield* makeCopilotSdkRuntime({ cwd: "/repo", client: fakes.client });
    yield* runtime.start();
    const gate = fakes.holdPermissionChecks();
    const prompt = yield* runtime
      .prompt({ prompt: [{ type: "text", text: "go" }] })
      .pipe(Effect.forkChild);
    yield* Effect.promise(() => gate.entered);

    yield* runtime.cancel;
    gate.release();

    assert.strictEqual((yield* Fiber.join(prompt)).stopReason, "cancelled");
    assert.deepEqual(fakes.calls, ["abort"]);
  }).pipe(Effect.scoped),
);

it.effect("falls back to Manual when Assisted is refused while the CLI is in allow-all", () =>
  Effect.gen(function* () {
    const fakes = makeFakes();
    const runtime = yield* makeCopilotSdkRuntime({ cwd: "/repo", client: fakes.client });
    yield* runtime.start();
    fakes.refuseAssisted("allow-all");

    yield* runtime.setConfigOption("permission_mode", "assisted");
    const prompt = yield* startPrompt(runtime);

    assert.deepEqual(fakes.calls, ["send:go"]);
    fakes.emit(event("session.idle"));
    yield* Fiber.join(prompt);
  }).pipe(Effect.scoped),
);

it.effect("says that Autopilot stays on, also when it starts on a task", () =>
  Effect.gen(function* () {
    const fakes = makeFakes();
    let started = false;
    const client: CopilotSdkClient = {
      ...fakes.client,
      createSession: async (config) => {
        const session = await fakes.client.createSession(config);
        return {
          ...session,
          commands: async () => [{ name: "autopilot", description: "Autopilot" }],
          // Copilot says it changed the mode, which is enough when asking for it fails.
          currentMode: async () => {
            if (started) throw new Error("mode unavailable");
            return "interactive";
          },
          invokeCommand: async (name, input) => {
            fakes.emit(event("session.mode_changed", { newMode: "autopilot" }));
            return session.invokeCommand(name, input);
          },
        };
      },
    };
    const runtime = yield* makeCopilotSdkRuntime({ cwd: "/repo", client });
    const shown: Array<string> = [];
    yield* runtime.handleSessionUpdate(({ update }) =>
      Effect.sync(() => {
        if (update.sessionUpdate === "notice") shown.push(update.description ?? "");
        if (update.sessionUpdate === "agent_message_chunk" && update.content.type === "text") {
          shown.push(update.content.text);
        }
      }),
    );
    yield* runtime.start();
    started = true;
    const stays = "It stays on in this thread until you send `/autopilot` again.";
    fakes.setCommandResult({ kind: "text", text: "Switched." });
    yield* runtime.prompt({ prompt: [{ type: "text", text: "/autopilot" }] });
    fakes.setCommandResult({ kind: "agent-prompt", prompt: "Objective", displayPrompt: "fix it" });
    const dispatched = yield* Deferred.make<void>();
    const task = yield* runtime
      .prompt({ prompt: [{ type: "text", text: "/autopilot fix it" }] }, { dispatched })
      .pipe(Effect.forkChild);
    yield* Deferred.await(dispatched);
    fakes.emit(event("session.idle"));
    yield* Fiber.join(task);

    assert.deepEqual(shown, [`Switched.\n\n${stays}`, stays]);
    assert.strictEqual((yield* runtime.getModeState)?.currentModeId, `${MODE_URL}autopilot`);
  }).pipe(Effect.scoped),
);

// regression: "Always allow ... this turn" went on approving in later turns
it.effect("offers no remembered approval when the CLI refused Assisted", () =>
  Effect.gen(function* () {
    const optionsOffered = Effect.fnUntraced(function* (refused: boolean) {
      const fakes = makeFakes();
      if (refused) fakes.refuseAssisted("manual");
      const runtime = yield* makeCopilotSdkRuntime({
        cwd: "/repo",
        client: fakes.client,
        runtimePolicy: { cwd: "/repo", interactionMode: "default", runtimeMode: "auto" },
      });
      const offered: Array<string> = [];
      yield* runtime.handleRequestPermission(({ options }) =>
        Effect.sync(() => {
          offered.push(...options.map(({ kind }) => kind));
          return { outcome: { outcome: "selected", optionId: "allow_once" } };
        }),
      );
      yield* runtime.start();
      const write = { kind: "write", canOfferSessionApproval: true, fileName: "a.txt" };
      yield* Effect.promise(async () =>
        fakes.sessionConfig().permissions!.onRequest!(write as unknown as PermissionRequest, {
          sessionId: "session-1",
          hostAutoApprovalAllowed: true,
          promptRequest: write as never,
        }),
      );
      return offered;
    });

    assert.include(yield* optionsOffered(false), "allow_always");
    assert.notInclude(yield* optionsOffered(true), "allow_always");
  }).pipe(Effect.scoped),
);

it.effect("does not send a steer that Stop overtook during its permission check", () =>
  Effect.gen(function* () {
    const fakes = makeFakes();
    const runtime = yield* makeCopilotSdkRuntime({ cwd: "/repo", client: fakes.client });
    const prompt = yield* startPrompt(runtime);
    fakes.emit(event("assistant.turn_start"));
    const gate = fakes.holdPermissionChecks();
    const steer = yield* runtime.copilotSdk
      .steer({ text: "change course" })
      .pipe(Effect.flip, Effect.forkChild);
    yield* Effect.promise(() => gate.entered);

    yield* runtime.cancel;
    gate.release();

    assert.include((yield* Fiber.join(steer)).message, "before the steer was sent");
    assert.deepEqual(fakes.calls, ["send:go", "abort"]);
    fakes.emit(event("session.idle", { aborted: true }));
    assert.strictEqual((yield* Fiber.join(prompt)).stopReason, "cancelled");
  }).pipe(Effect.scoped),
);

it.effect("answers the commands T3 Code owns without running them in Copilot", () =>
  Effect.gen(function* () {
    const fakes = makeFakes();
    const replies: Array<string> = [];
    const turnIds = new Set<string | undefined>();
    const runtime = yield* makeCopilotSdkRuntime({ cwd: "/repo", client: fakes.client });
    yield* runtime.handleSessionUpdate((notification) =>
      Effect.sync(() => {
        const { update } = notification;
        if (update.sessionUpdate === "agent_message_chunk" && update.content.type === "text") {
          replies.push(update.content.text);
        }
        if (update.sessionUpdate === "session_info_update") {
          turnIds.add(copilotSdkForkFromTurn.nativeTurnId(notification));
        }
      }),
    );
    yield* runtime.start();
    fakes.setHistory([
      { ...event("user.message"), id: "first" },
      { ...event("user.message"), id: "second" },
      { ...event("user.message", {}, "agent-1"), id: "child" },
    ] as ReadonlyArray<SessionEvent>);
    const say = (text: string) => runtime.prompt({ prompt: [{ type: "text", text }] });

    for (const text of [
      "/Allow-All off",
      "/yolo",
      " /PLAN add a page",
      "/fleet go",
      "/every list",
    ]) {
      assert.strictEqual((yield* say(text)).stopReason, "end_turn");
    }
    yield* say("/loop 5m say hi");
    yield* say("/after cancel #3");
    yield* say("/reset-allowed-tools");

    assert.deepEqual(fakes.calls, ["stop-schedule:3", "reset-approvals"]);
    assert.strictEqual(replies.length, 8);
    assert.include(replies[0], "set to Supervised");
    assert.include(replies[4], "3: say hi");
    assert.include(replies[5], "did not schedule this");
    // Rewinding to one of these turns keeps everything up to the prompt before it.
    assert.deepEqual([...turnIds], ["second"]);
  }).pipe(Effect.scoped),
);

it.effect("does not run a native command stopped during its permission check", () =>
  Effect.gen(function* () {
    const fakes = makeFakes();
    const runtime = yield* makeCopilotSdkRuntime({ cwd: "/repo", client: fakes.client });
    yield* runtime.start();
    const gate = fakes.holdPermissionChecks();
    const prompt = yield* runtime
      .prompt({ prompt: [{ type: "text", text: "/usage" }] })
      .pipe(Effect.forkChild);
    yield* Effect.promise(() => gate.entered);

    yield* runtime.cancel;
    gate.release();

    assert.strictEqual((yield* Fiber.join(prompt)).stopReason, "cancelled");
    assert.deepEqual(fakes.calls, ["abort"]);
  }).pipe(Effect.scoped),
);

it.effect("fails the turn when a steer's own request fails", () =>
  Effect.gen(function* () {
    const fakes = makeFakes();
    const runtime = yield* makeCopilotSdkRuntime({ cwd: "/repo", client: fakes.client });
    const prompt = yield* startPrompt(runtime);
    fakes.emit(event("assistant.turn_start"));
    yield* runtime.copilotSdk.steer({ text: "change course" });

    fakes.emit(
      event("session.error", { originatingMessageId: "message:change course", message: "boom" }),
    );

    assert.include((yield* Fiber.join(prompt).pipe(Effect.flip)).message, "boom");
  }).pipe(Effect.scoped),
);

it.effect("reports a real cancel after an earlier steer finished", () =>
  Effect.gen(function* () {
    const fakes = makeFakes();
    const runtime = yield* makeCopilotSdkRuntime({ cwd: "/repo", client: fakes.client });
    const prompt = yield* startPrompt(runtime);
    fakes.emit(event("assistant.turn_start"));
    yield* runtime.copilotSdk.steer({ text: "change course" });
    fakes.emit(event("assistant.turn_start"));

    yield* runtime.cancel;
    fakes.emit(event("session.idle", { aborted: true }));

    assert.strictEqual((yield* Fiber.join(prompt)).stopReason, "cancelled");
  }).pipe(Effect.scoped),
);

const commandEnded = (shellId: string, exitCode = 0) =>
  event("system.notification", {
    content: "",
    kind: { type: "shell_completed", shellId, exitCode, description: `Run ${shellId}` },
  });
const turnEnd = (id: string) => ({ ...event("assistant.turn_end"), id }) as SessionEvent;

const ReplyDelta = Schema.Struct({ data: Schema.Struct({ deltaContent: Schema.String }) });

/** For work that sets each of its timers only once the one before it is over. */
const overTime = Effect.fn("overTime")(function* <A, E>(work: Effect.Effect<A, E>) {
  const fiber = yield* work.pipe(Effect.forkChild({ startImmediately: true }));
  yield* TestClock.adjust("1 second").pipe(Effect.repeat({ times: 13 }));
  return yield* Fiber.join(fiber);
});

/** A runtime whose turns can end with commands running, and what it showed and reported. */
const openWithCommands = Effect.fn("openWithCommands")(function* (
  options: Partial<Parameters<typeof makeCopilotSdkRuntime>[0]> = {},
) {
  const fakes = makeFakes();
  const runtime = yield* makeCopilotSdkRuntime({ cwd: "/repo", client: fakes.client, ...options });
  const shown: Array<string> = [];
  const offers: Array<string> = [];
  let running: ReadonlyArray<string> = [];
  yield* runtime.handleSessionUpdate(({ update }) =>
    Effect.sync(() => {
      if (update.sessionUpdate === "notice") shown.push(`notice: ${update.title}`);
      const end = copilotSdkForkFromTurn.nativeTurnEndId({ sessionId: "session-1", update });
      if (end !== undefined) shown.push(end);
    }),
  );
  yield* runtime.handleExtNotification(COPILOT_SESSION_EVENT, ReplyDelta, ({ data }) =>
    Effect.sync(() => void shown.push(data.deltaContent)),
  );
  yield* reportCopilotSdkCommands({
    runtime,
    offerContinuation: ({ report }) =>
      Effect.sync(() => void offers.push(`${report.label}: ${report.outcome}`)),
    reportBackgroundCommands: ({ commands }) =>
      Effect.sync(() => void (running = commands.map(({ command }) => command))),
  });
  const say = (text: string) => {
    fakes.emit(event("assistant.message_delta", { messageId: text, deltaContent: text }));
    fakes.emit(event("assistant.message", { messageId: text, content: text }));
    fakes.emit(turnEnd(`end:${text}`));
    fakes.emit(event("assistant.idle"));
  };
  /** Runs the first turn, which leaves these commands behind. */
  const leaveRunning = Effect.fn("leaveRunning")(function* (...ids: ReadonlyArray<string>) {
    const prompt = yield* startPrompt(runtime);
    fakes.runShells(...ids);
    say("STARTED");
    return yield* Fiber.join(prompt);
  });
  const prompt = (text: string) => runtime.prompt({ prompt: [{ type: "text", text }] });
  return {
    fakes,
    runtime,
    shown,
    offers,
    running: () => running,
    say,
    leaveRunning,
    prompt,
    follow: followCopilotSdkReaction(runtime),
  };
});

it.effect("ends a turn while its command runs, and follows Copilot's reaction to its end", () =>
  Effect.gen(function* () {
    const t = yield* openWithCommands();
    assert.strictEqual((yield* t.leaveRunning("a", "b")).stopReason, "end_turn");
    assert.deepEqual(t.running(), ["run a", "run b"]);

    t.fakes.runShells("b");
    t.fakes.emit(commandEnded("a", 1));
    t.fakes.emit(event("assistant.usage", { inputTokens: 5, outputTokens: 2 }));
    t.say("A FAILED");
    // Held until a turn is there to show it, approvals included.
    const approval = t.fakes.sessionConfig().permissions!.onRequest!(
      { kind: "shell", toolCallId: "tool-1" } as PermissionRequest,
      { sessionId: "session-1" },
    );
    yield* t.runtime.handleRequestPermission(() =>
      Effect.succeed({ outcome: { outcome: "selected", optionId: "allow_once" } }),
    );
    yield* Effect.yieldNow;
    assert.deepEqual(t.offers, ["Run a: failed"]);
    assert.deepEqual(t.shown, ["STARTED", "end:STARTED"]);

    const followed = yield* t.follow;
    assert.strictEqual(followed.stopReason, "end_turn");
    assert.strictEqual(followed.usage?.totalTokens, 7);
    assert.deepEqual(t.shown.slice(2), ["A FAILED", "end:A FAILED"]);
    assert.deepEqual(t.running(), ["run b"]);
    assert.strictEqual((yield* Effect.promise(async () => approval)).kind, "reject");

    // The last command: Copilot goes fully idle after reacting to it.
    t.fakes.runShells();
    t.fakes.emit(commandEnded("b"));
    t.say("B DONE");
    t.fakes.emit(event("session.idle"));
    assert.strictEqual((yield* t.follow).stopReason, "end_turn");
    assert.deepEqual(t.running(), []);
    assert.deepEqual(t.shown.slice(4), ["B DONE", "end:B DONE"]);
    assert.strictEqual((yield* t.follow).stopReason, "end_turn");
  }).pipe(Effect.scoped),
);

it.effect("asks for approval in the follow-up turn that shows the reaction", () =>
  Effect.gen(function* () {
    const t = yield* openWithCommands();
    let asked = 0;
    yield* t.runtime.handleRequestPermission(() =>
      Effect.sync(() => {
        asked += 1;
        return { outcome: { outcome: "selected" as const, optionId: "allow_once" } };
      }),
    );
    yield* t.leaveRunning("a");
    t.fakes.runShells();
    t.fakes.emit(commandEnded("a"));
    const approval = t.fakes.sessionConfig().permissions!.onRequest!(
      { kind: "shell", toolCallId: "tool-1" } as PermissionRequest,
      { sessionId: "session-1" },
    );
    yield* Effect.yieldNow;
    assert.strictEqual(asked, 0);
    const followed = yield* t.follow.pipe(Effect.forkChild);
    assert.strictEqual((yield* Effect.promise(async () => approval)).kind, "approve-once");
    t.say("DONE");
    t.fakes.emit(event("session.idle"));
    yield* Fiber.join(followed);
  }).pipe(Effect.scoped),
);

// regression: Copilot reads a message and a command's end together and answers only the command
it.effect("shows a reaction before sending a message written as the command ended", () =>
  Effect.gen(function* () {
    const t = yield* openWithCommands();
    yield* t.leaveRunning("a", "b");
    t.fakes.runShells("b");
    const blue = yield* t.prompt("BLUE").pipe(Effect.forkChild);
    yield* TestClock.adjust("1 second");
    assert.notInclude(t.fakes.calls, "send:BLUE");

    t.fakes.emit(commandEnded("a"));
    t.fakes.emit(event("assistant.usage", { inputTokens: 5, outputTokens: 2 }));
    yield* TestClock.adjust("1 minute");
    assert.notInclude(t.fakes.calls, "send:BLUE");
    t.say("A DONE");
    yield* Effect.promise(() => vi.waitFor(() => assert.include(t.fakes.calls, "send:BLUE")));
    t.fakes.emit(event("assistant.usage", { inputTokens: 10, outputTokens: 1 }));
    t.say("BLUE");
    assert.strictEqual((yield* Fiber.join(blue)).usage?.totalTokens, 18);
    assert.deepEqual(t.offers, []);
    assert.deepEqual(
      t.shown.filter((text) => !/^(end|asked):/.test(text)),
      ["STARTED", "A DONE", "BLUE"],
    );
  }).pipe(Effect.scoped),
);

// regression: the turn kept the reaction's end as its own, so a rewind to it cut the message
it.effect("rewinds to the message, not to the reaction shown before it", () =>
  Effect.gen(function* () {
    const t = yield* openWithCommands();
    yield* t.leaveRunning("a");
    t.fakes.runShells();
    const blue = yield* t.prompt("BLUE").pipe(Effect.forkChild);
    t.fakes.emit(commandEnded("a"));
    t.say("A DONE");
    t.fakes.emit(event("session.idle"));
    yield* Effect.promise(() => vi.waitFor(() => assert.include(t.fakes.calls, "send:BLUE")));
    t.say("BLUE");
    t.fakes.emit(event("session.idle"));
    yield* Fiber.join(blue);
    assert.deepEqual(t.shown.slice(2), ["A DONE", "end:A DONE", "asked:BLUE", "BLUE"]);
  }).pipe(Effect.scoped),
);

// regression: the message took the place of a reaction nobody had shown, and every event waited
it.effect("shows a reaction that starts while a message is being prepared", () =>
  Effect.gen(function* () {
    const t = yield* openWithCommands();
    yield* t.leaveRunning("a");
    const gate = t.fakes.holdPermissionChecks();
    const blue = yield* t.prompt("BLUE").pipe(Effect.forkChild);
    yield* Effect.promise(() => gate.entered);
    t.fakes.runShells();
    t.fakes.emit(commandEnded("a"));
    t.say("A DONE");
    t.fakes.emit(event("session.idle"));
    gate.release();
    yield* Effect.promise(() => vi.waitFor(() => assert.include(t.fakes.calls, "send:BLUE")));
    t.say("BLUE");
    t.fakes.emit(event("session.idle"));
    assert.strictEqual((yield* Fiber.join(blue)).stopReason, "end_turn");
    assert.deepEqual(
      t.shown.filter((text) => !/^(end|asked):/.test(text)),
      ["STARTED", "A DONE", "BLUE"],
    );
  }).pipe(Effect.scoped),
);

it.effect("sends a waiting message after three seconds and says when a command overtook it", () =>
  Effect.gen(function* () {
    const t = yield* openWithCommands();
    yield* t.leaveRunning("a");
    t.fakes.runShells();
    const blue = yield* t.prompt("BLUE").pipe(Effect.forkChild);
    yield* TestClock.adjust("2 seconds");
    assert.notInclude(t.fakes.calls, "send:BLUE");
    yield* TestClock.adjust("1 second");
    yield* Effect.promise(() => vi.waitFor(() => assert.include(t.fakes.calls, "send:BLUE")));

    t.fakes.emit(commandEnded("a"));
    t.say("DONE");
    t.fakes.emit(event("session.idle"));
    yield* Fiber.join(blue);
    assert.include(t.shown, "notice: A command finished as you sent this");
    assert.deepEqual(t.offers, []);
  }).pipe(Effect.scoped),
);

it.effect.each([
  "background agent",
  "older agent",
  "autopilot",
  "unread steer",
  "no task list",
] as const)("keeps a turn open past its reply: %s", (reason) =>
  Effect.gen(function* () {
    const t = yield* openWithCommands();
    const prompt = yield* startPrompt(t.runtime);
    t.fakes.runShells("a");
    if (reason === "background agent") {
      t.fakes.emit(
        event("subagent.started", { toolCallId: "agent-1", executionMode: "background" }),
      );
    }
    if (reason === "older agent") t.fakes.runAgent();
    if (reason === "autopilot") t.fakes.setMode("autopilot");
    if (reason === "unread steer") {
      t.fakes.leaveUnread("also");
      yield* copilotSdkSteering.send(t.runtime, "session-1", "also", []);
    }
    if (reason === "no task list") t.fakes.failTasks();
    t.say("STARTED");
    yield* TestClock.adjust("1 second");
    yield* Effect.promise(() => vi.waitFor(() => assert.include(t.shown, "STARTED")));
    assert.isUndefined(prompt.pollUnsafe());
    t.fakes.emit(event("session.idle"));
    if (reason === "unread steer") {
      yield* TestClock.adjust("2 seconds");
      assert.isUndefined(prompt.pollUnsafe());
      yield* TestClock.adjust("1 second");
    }
    assert.strictEqual((yield* Fiber.join(prompt)).stopReason, "end_turn");
  }).pipe(Effect.scoped),
);

// regression: the turn ended first, so T3 Code sent the same message again
it.effect("answers a steer that reached Copilot as it went idle in the same turn", () =>
  Effect.gen(function* () {
    const t = yield* openWithCommands();
    const prompt = yield* startPrompt(t.runtime);
    t.fakes.leaveUnread("also");
    yield* copilotSdkSteering.send(t.runtime, "session-1", "also", []);
    t.say("DONE");
    t.fakes.emit(event("session.idle"));
    t.fakes.emit(event("user.message", { messageId: "message:also" }));
    yield* TestClock.adjust("1 minute");
    assert.isUndefined(prompt.pollUnsafe());
    t.say("ALSO");
    t.fakes.emit(event("session.idle"));
    assert.strictEqual((yield* Fiber.join(prompt)).stopReason, "end_turn");
    assert.include(t.shown, "ALSO");
  }).pipe(Effect.scoped),
);

it.effect("ends a turn past events it cannot read", () =>
  Effect.gen(function* () {
    const fakes = makeFakes();
    const runtime = yield* makeCopilotSdkRuntime({ cwd: "/repo", client: fakes.client });
    const prompt = yield* startPrompt(runtime);
    fakes.emit(event("assistant.service_tier_wait", { discardedMessageIds: 1 }));
    fakes.emit(event("subagent.started", null));
    fakes.emit(event("session.idle"));
    assert.strictEqual((yield* Fiber.join(prompt)).stopReason, "end_turn");
  }).pipe(Effect.scoped),
);

it.effect("lists detached commands past an idle session, and ends them on Stop and rewind", () =>
  Effect.gen(function* () {
    let isEnded = false;
    const t = yield* openWithCommands({ endShells: () => Effect.sync(() => isEnded) });
    const run = Effect.fn("run")(function* (id: string) {
      const prompt = yield* startPrompt(t.runtime);
      t.fakes.runDetachedShell(id);
      t.say("STARTED");
      t.fakes.emit(event("session.idle"));
      yield* Fiber.join(prompt);
    });
    yield* run("d");
    assert.deepEqual(t.running(), ["run d"]);

    // Copilot no longer lists it, but what it started is still there.
    yield* t.runtime.cancel;
    assert.include(t.fakes.calls, "cancel-task:d");
    assert.deepEqual(t.running(), ["run d"]);
    yield* Effect.flip(quietCopilotSdkSession(t.runtime));
    isEnded = true;
    yield* quietCopilotSdkSession(t.runtime);
    assert.deepEqual(t.running(), []);

    // Copilot need not say that one ended, and nothing waits for a reaction to it.
    yield* run("e");
    t.fakes.runShells();
    yield* TestClock.adjust("10 seconds");
    yield* Effect.promise(() => vi.waitFor(() => assert.deepEqual(t.running(), [])));
  }).pipe(Effect.scoped),
);

it.effect("ends a turn whose agent has finished while an older command runs", () =>
  Effect.gen(function* () {
    const t = yield* openWithCommands();
    yield* t.leaveRunning("a");
    const prompt = yield* startPrompt(t.runtime);
    t.fakes.emit(event("subagent.started", { toolCallId: "agent-1", executionMode: "sync" }));
    t.fakes.emit(event("subagent.completed", { toolCallId: "agent-1" }));
    t.say("EXPLORED");
    assert.strictEqual((yield* Fiber.join(prompt)).stopReason, "end_turn");
  }).pipe(Effect.scoped),
);

it.effect("gives every command that ends as a turn closes a turn of its own", () =>
  Effect.gen(function* () {
    const t = yield* openWithCommands();
    const prompt = yield* startPrompt(t.runtime);
    t.fakes.runShells("a", "b", "c");
    const list = t.fakes.holdTasks();
    t.say("STARTED");
    yield* Effect.promise(() => list.entered);
    t.fakes.emit(commandEnded("a"));
    t.say("A DONE");
    t.fakes.emit(commandEnded("b"));
    t.say("B DONE");
    list.release();
    yield* Fiber.join(prompt);
    assert.deepEqual(t.shown, ["STARTED", "end:STARTED"]);
    yield* t.follow;
    assert.deepEqual(t.shown.slice(2), ["A DONE", "end:A DONE"]);
    yield* t.follow;
    assert.deepEqual(t.shown.slice(4), ["B DONE", "end:B DONE"]);
    assert.deepEqual(t.offers, ["Run a: completed", "Run b: completed"]);
  }).pipe(Effect.scoped),
);

it.effect("Stop ends the wait, the reaction and every command", () =>
  Effect.gen(function* () {
    const ended: Array<ReadonlyArray<number>> = [];
    const t = yield* openWithCommands({
      endShells: (shells) =>
        Effect.sync(() => {
          ended.push(shells.map(({ pid }) => pid));
          return true;
        }),
    });
    yield* t.leaveRunning("a", "b");
    t.fakes.runShells("b");
    const waiting = yield* t.prompt("BLUE").pipe(Effect.forkChild);
    yield* Effect.yieldNow;
    yield* t.runtime.cancel;
    assert.strictEqual((yield* Fiber.join(waiting)).stopReason, "cancelled");
    assert.notInclude(t.fakes.calls, "send:BLUE");
    assert.include(t.fakes.calls, "cancel-task:b");
    assert.deepEqual(t.running(), []);

    yield* t.leaveRunning("c", "d");
    t.fakes.runShells("d");
    t.fakes.emit(commandEnded("c"));
    const followed = yield* t.follow.pipe(Effect.forkChild);
    yield* Effect.yieldNow;
    yield* t.runtime.cancel;
    t.fakes.emit(event("assistant.idle", { aborted: true }));
    t.fakes.emit(event("session.idle", { aborted: true }));
    assert.strictEqual((yield* Fiber.join(followed)).stopReason, "cancelled");
    assert.include(t.fakes.calls, "cancel-task:d");
    assert.deepEqual(ended, [["b".charCodeAt(0)], ["d".charCodeAt(0)]]);

    yield* t.leaveRunning("e");
    t.fakes.failAbort(new Error("abort failed"));
    assert.include(String(yield* Effect.flip(t.runtime.cancel)), "abort failed");
    assert.include(t.fakes.calls, "cancel-task:e");

    // Copilot may never answer the abort. The commands end all the same.
    yield* t.leaveRunning("f");
    t.fakes.hangAbort();
    const stop = yield* t.runtime.cancel.pipe(Effect.forkChild({ startImmediately: true }));
    yield* TestClock.adjust("3 seconds");
    assert.include(t.fakes.calls, "cancel-task:f");
    yield* Fiber.interrupt(stop);
  }).pipe(Effect.scoped),
);

it.effect("finishes Stop within the server's 15 seconds when nothing answers", () =>
  Effect.gen(function* () {
    const t = yield* openWithCommands({
      endShells: () => Effect.as(Effect.sleep("6 seconds"), true),
    });
    yield* t.leaveRunning("a");
    t.fakes.hangTasks(true);
    const stop = yield* t.runtime.cancel.pipe(Effect.forkChild({ startImmediately: true }));
    // One second at a time, because each step sets its own limit once the one before it is over.
    yield* TestClock.adjust("1 second").pipe(Effect.repeat({ times: 13 }));
    const stopped = stop.pollUnsafe();
    const running = t.running();
    t.fakes.hangTasks(false);
    t.fakes.runShells();
    assert.isDefined(stopped);
    // Nothing confirmed that the command ended.
    assert.deepEqual(running, ["run a"]);
  }).pipe(Effect.scoped),
);

it.effect.each(["runtime", "session"] as const)(
  "ends a reply and its commands on closing the %s",
  (closes) =>
    Effect.gen(function* () {
      const ended: Array<number> = [];
      const calls = yield* Effect.gen(function* () {
        const t = yield* openWithCommands({
          endShells: (shells) =>
            Effect.sync(() => {
              ended.push(...shells.map(({ pid }) => pid));
              return true;
            }),
        });
        const prompt = yield* startPrompt(t.runtime);
        t.fakes.runShells("a");
        // Copilot starts one of these so that it goes on after the session.
        if (closes === "runtime") t.fakes.runDetachedShell("d");
        // The thread's turn goes away before its runtime does.
        yield* Fiber.interrupt(prompt);
        if (closes === "session") yield* t.runtime.closeSession();
        return t.fakes.calls;
      }).pipe(Effect.scoped);
      // The reply first, or Copilot could go on and start another.
      assert.deepEqual(
        calls.filter((call) => /^(abort|cancel-task)/.test(call)),
        ["abort", "cancel-task:a"],
      );
      assert.deepEqual(ended, ["a".charCodeAt(0)]);
    }),
);

const failed = event("session.error", { errorType: "query", message: "Rate limited" });
const blocked = event("session.warning", { warningType: "policy_blocked", message: "Blocked" });

it.effect.each([
  ["error", failed],
  ["policy", blocked],
] as const)("fails a follow-up, but not the message that waited for it: %s", ([, failure]) =>
  Effect.gen(function* () {
    const t = yield* openWithCommands();
    yield* t.leaveRunning("a", "b", "c");
    t.fakes.runShells("b", "c");
    t.fakes.emit(commandEnded("a"));
    t.fakes.emit(failed);
    assert.include(String(yield* Effect.flip(t.follow)), "Rate limited");
    assert.deepEqual(t.running(), ["run b", "run c"]);

    t.fakes.runShells("c");
    t.fakes.emit(commandEnded("b"));
    t.fakes.emit(failure);
    const blue = yield* t.prompt("BLUE").pipe(Effect.forkChild);
    yield* Effect.promise(() => vi.waitFor(() => assert.include(t.fakes.calls, "send:BLUE")));
    t.say("BLUE");
    assert.strictEqual((yield* Fiber.join(blue)).stopReason, "end_turn");
    assert.include(t.shown, "notice: Copilot could not respond to a finished command");
  }).pipe(Effect.scoped),
);

it.effect("lists the commands of a turn that failed, or that Autopilot left", () =>
  Effect.gen(function* () {
    const t = yield* openWithCommands();
    const prompt = yield* startPrompt(t.runtime);
    t.fakes.runShells("a");
    t.fakes.emit(failed);
    yield* Effect.flip(Fiber.join(prompt));
    assert.deepEqual(t.running(), ["run a"]);

    const autopilot = yield* startPrompt(t.runtime);
    t.fakes.failTasks();
    t.fakes.emit(
      event("session.autopilot_stopped", { reason: "task_complete", requestId: "message:go" }),
    );
    yield* Fiber.join(autopilot);
    assert.deepEqual(t.running(), ["run a"]);
    t.fakes.failTasks(false);
    // Copilot does not react to this one, so only the list says that it ended.
    t.fakes.runShells();
    yield* Effect.promise(() => vi.waitFor(() => assert.deepEqual(t.running(), [])));
  }).pipe(Effect.scoped),
);

it.effect("follows up on a command that ends while its turn fails, and strands no approval", () =>
  Effect.gen(function* () {
    const t = yield* openWithCommands();
    yield* t.leaveRunning("a", "b");
    const prompt = yield* startPrompt(t.runtime);
    const list = t.fakes.holdTasks();
    t.fakes.emit(failed);
    yield* Effect.promise(() => list.entered);
    t.fakes.emit(commandEnded("a"));
    t.say("A DONE");
    list.release();
    yield* Effect.flip(Fiber.join(prompt));
    assert.deepEqual(t.offers, ["Run a: completed"]);
    yield* t.follow;
    assert.include(t.shown, "A DONE");

    // The turn fails before T3 Code gets to the end of its reply.
    const failing = yield* startPrompt(t.runtime);
    t.fakes.emit(failed);
    t.fakes.emit(event("assistant.idle"));
    const approval = t.fakes.sessionConfig().permissions!.onRequest!(
      { kind: "shell", toolCallId: "tool-1" } as PermissionRequest,
      { sessionId: "session-1" },
    );
    yield* Effect.flip(Fiber.join(failing));
    assert.strictEqual((yield* Effect.promise(async () => approval)).kind, "reject");
  }).pipe(Effect.scoped),
);

it.effect("does not ask what Copilot settled before a turn could show it", () =>
  Effect.gen(function* () {
    const t = yield* openWithCommands();
    let asked = 0;
    yield* t.runtime.handleRequestPermission(() =>
      Effect.sync(() => {
        asked += 1;
        return { outcome: { outcome: "selected" as const, optionId: "allow_once" } };
      }),
    );
    yield* t.leaveRunning("a");
    t.fakes.runShells();
    t.fakes.emit(commandEnded("a"));
    const approval = t.fakes.sessionConfig().permissions!.onRequest!(
      { kind: "shell", toolCallId: "tool-1" } as PermissionRequest,
      { sessionId: "session-1", requestId: "request-1" },
    );
    t.fakes.emit(event("permission.completed", { requestId: "request-1" }));
    const followed = yield* t.follow.pipe(Effect.forkChild);
    assert.strictEqual((yield* Effect.promise(async () => approval)).kind, "no-result");
    assert.strictEqual(asked, 0);
    t.say("DONE");
    t.fakes.emit(event("session.idle"));
    yield* Fiber.join(followed);
  }).pipe(Effect.scoped),
);

it.effect("holds a message when the task list cannot say whether a command ended", () =>
  Effect.gen(function* () {
    const t = yield* openWithCommands();
    yield* t.leaveRunning("a");
    t.fakes.failTasks();
    t.fakes.runShells();
    const blue = yield* t.prompt("BLUE").pipe(Effect.forkChild);
    yield* TestClock.adjust("2 seconds");
    assert.notInclude(t.fakes.calls, "send:BLUE");
    yield* TestClock.adjust("1 second");
    yield* Effect.promise(() => vi.waitFor(() => assert.include(t.fakes.calls, "send:BLUE")));
    yield* Fiber.interrupt(blue);
  }).pipe(Effect.scoped),
);

it.effect.each([false, true])("notices a lost connection between turns, reaction: %s", (reacts) =>
  Effect.gen(function* () {
    const lost = yield* Deferred.make<string>();
    const t = yield* openWithCommands({
      onTermination: (error) => Deferred.succeed(lost, error.message).pipe(Effect.asVoid),
    });
    yield* t.leaveRunning("a", "b");
    t.fakes.runShells("b");
    if (reacts) t.fakes.emit(commandEnded("a"));
    t.fakes.failPing(new Error("connection closed"));
    yield* TestClock.adjust("10 seconds");
    assert.include(yield* Deferred.await(lost), "connection closed");
  }).pipe(Effect.scoped),
);

it.effect("rewinds to before a reaction, after stopping what still runs", () =>
  Effect.gen(function* () {
    const t = yield* openWithCommands();
    yield* t.leaveRunning("a", "b");
    const history = [
      { ...event("user.message", { messageId: "message:go" }), id: "asked" },
      turnEnd("end:STARTED"),
      { ...commandEnded("a"), id: "a-ended" },
      turnEnd("end:A DONE"),
    ] as ReadonlyArray<SessionEvent>;
    t.fakes.setHistory(history);
    yield* quietCopilotSdkSession(t.runtime);
    yield* rollbackCopilotSdkSession(t.runtime, "session-1", "end:STARTED");
    assert.deepEqual(t.fakes.calls.slice(-3), [
      "cancel-task:a",
      "cancel-task:b",
      "truncate:a-ended",
    ]);
    assert.deepEqual(t.running(), []);

    // Files are restored after this, so nothing may still write to them.
    yield* t.leaveRunning("b");
    t.fakes.refuseCancel();
    yield* overTime(Effect.flip(quietCopilotSdkSession(t.runtime)));
    assert.deepEqual(t.running(), ["run b"]);

    // A session that is left takes its commands off the list, and its MCP servers with it.
    t.fakes.setHistory([]);
    yield* overTime(t.runtime.loadSession("session-2"));
    assert.deepEqual(t.running(), []);
    assert.include(t.fakes.calls, "disconnect:session-1");
    t.fakes.runShells();
  }).pipe(Effect.scoped),
);

it.effect("does not rewind while Copilot still reacts to a command", () =>
  Effect.gen(function* () {
    const t = yield* openWithCommands();
    yield* t.leaveRunning("a");
    t.fakes.runShells();
    t.fakes.emit(commandEnded("a"));
    t.fakes.failAbort(new Error("abort failed"));
    yield* Effect.flip(quietCopilotSdkSession(t.runtime));
    // The server tries again by itself.
    yield* Effect.flip(quietCopilotSdkSession(t.runtime));
  }).pipe(Effect.scoped),
);

it.effect("does not rewind while Copilot cannot say what runs", () =>
  Effect.gen(function* () {
    const t = yield* openWithCommands();
    const prompt = yield* startPrompt(t.runtime);
    t.fakes.failTasks();
    t.fakes.runShells("a");
    t.fakes.emit(event("session.autopilot_stopped", { requestId: "message:go" }));
    yield* Fiber.join(prompt);
    assert.deepEqual(t.running(), []);
    yield* Effect.flip(quietCopilotSdkSession(t.runtime));
    t.fakes.failTasks(false);
    yield* quietCopilotSdkSession(t.runtime);
    assert.include(t.fakes.calls, "cancel-task:a");
  }).pipe(Effect.scoped),
);

it.effect("does not list a left session's commands when its task list comes in late", () =>
  Effect.gen(function* () {
    const t = yield* openWithCommands();
    yield* t.leaveRunning("a", "b");
    const failing = yield* startPrompt(t.runtime);
    const list = t.fakes.holdTasks();
    t.fakes.refuseCancel();
    t.fakes.emit(failed);
    yield* Effect.promise(() => list.entered);
    yield* overTime(t.runtime.loadSession("session-2"));
    list.release();
    t.say("NEXT");
    yield* Effect.promise(() => vi.waitFor(() => assert.include(t.shown, "NEXT")));
    assert.deepEqual(t.running(), []);
    t.fakes.runShells();
    yield* Fiber.interrupt(failing);
  }).pipe(Effect.scoped),
);

// regression: Autopilot can finish while background work is still running
it.effect("settles an Autopilot turn on session.autopilot_stopped", () =>
  Effect.gen(function* () {
    const fakes = makeFakes();
    const runtime = yield* makeCopilotSdkRuntime({ cwd: "/repo", client: fakes.client });
    const prompt = yield* startPrompt(runtime);
    fakes.emit(event("assistant.turn_start"));
    fakes.emit(event("session.idle", { aborted: true }, "child"));
    fakes.emit(event("session.idle", { aborted: true, mode: "autopilot" }));
    fakes.emit(event("session.error", { originatingMessageId: "previous", message: "old error" }));
    fakes.emit(event("session.error", { errorType: "hook", message: "postToolUse hook failed" }));
    fakes.emit(event("session.autopilot_stopped", { requestId: "previous", reason: "error" }));
    fakes.emit(
      event("session.autopilot_stopped", { reason: "task_complete", requestId: "message:go" }),
    );
    assert.strictEqual((yield* Fiber.join(prompt)).stopReason, "end_turn");
  }).pipe(Effect.scoped),
);

it.effect("shows Autopilot's summary in the turn it belongs to, and not after Stop", () =>
  Effect.gen(function* () {
    const fakes = makeFakes();
    const runtime = yield* makeCopilotSdkRuntime({ cwd: "/repo", client: fakes.client });
    const shown: Array<string> = [];
    yield* runtime.handleSessionUpdate(({ update }) =>
      Effect.sync(() => {
        if (update.sessionUpdate === "agent_message_chunk" && update.content.type === "text") {
          shown.push(update.content.text);
        }
      }),
    );
    const done = (summary: string) => event("session.task_complete", { success: true, summary });
    const stopped = (requestId: string) =>
      event("session.autopilot_stopped", { reason: "task_complete", requestId });

    const finished = yield* startPrompt(runtime);
    fakes.emit(done("Live."));
    fakes.emit(stopped("previous"));
    fakes.emit(stopped("message:go"));
    yield* Fiber.join(finished);
    assert.deepEqual(shown, ["Live."]);

    const cancelled = yield* startPrompt(runtime);
    fakes.emit(done("Stopped."));
    yield* runtime.cancel;
    fakes.emit(stopped("message:go"));
    assert.strictEqual((yield* Fiber.join(cancelled)).stopReason, "cancelled");
    assert.deepEqual(shown, ["Live."]);

    const asked = event("user.message", { content: "Next" });
    fakes.setHistory([asked, done("First."), asked, done("Second.")]);
    yield* runtime.loadSession("session-2");
    assert.deepEqual(shown, ["Live.", "First.", "Second."]);
  }).pipe(Effect.scoped),
);

it.effect("clears a task list from before a resume or rewind once Copilot has none", () =>
  Effect.gen(function* () {
    const fakes = makeFakes();
    const runtime = yield* makeCopilotSdkRuntime({
      cwd: "/repo",
      client: fakes.client,
      resumeSessionId: "session-1",
    });
    const lists: Array<string> = [];
    yield* runtime.handleSessionUpdate(({ update }) =>
      Effect.sync(() => {
        if (update.sessionUpdate === "plan") {
          lists.push(update.entries.map(({ content }) => content).join());
        }
      }),
    );
    const todo = (id: string, second: string) => ({
      id,
      createdAt: `2026-01-01 10:00:${second}`,
    });
    const change = Effect.fnUntraced(function* (...todos: ReadonlyArray<ReturnType<typeof todo>>) {
      const prompt = yield* startPrompt(runtime);
      fakes.emit(event("session.todos_changed"));
      fakes.setTodos([...todos]);
      fakes.emit(event("session.idle"));
      // A change that arrives behind the end of the turn still belongs to it.
      fakes.emit(event("session.todos_changed"));
      yield* Fiber.join(prompt);
    });
    yield* change();
    yield* change();
    assert.deepEqual(lists, [""]);
    yield* change(todo("kept", "01"), todo("old", "20"));
    const write = (id: string, second: string) => ({
      ...event("assistant.message", {
        content: "",
        toolRequests: [
          {
            toolCallId: id,
            name: "sql",
            arguments: { query: `UPDATE todos SET status = 'done' WHERE id = '${id}'` },
          },
        ],
      }),
      timestamp: `2026-01-01T10:00:${second}.500Z`,
    });
    const turn = (id: string) => ({ ...event("user.message"), id });
    fakes.setHistory([
      turn("u1"),
      write("kept", "01"),
      turn("u2"),
      write("old", "20"),
    ] as ReadonlyArray<SessionEvent>);
    yield* TestClock.setTime(Date.parse("2026-01-01T10:00:30Z"));
    yield* runtime.copilotSdk.rollback("u1");
    const todos = [todo("kept", "01"), todo("old", "20"), todo("new", "40")];
    yield* change(...todos);
    assert.deepEqual(lists, ["", "kept,old", "kept,new"]);
    // One the model takes up again is back, and a change between turns waits for the next message.
    fakes.emit(write("old", "41") as SessionEvent);
    fakes.emit(event("session.todos_changed"));
    yield* Effect.yieldNow;
    assert.lengthOf(lists, 3);
    const prompt = yield* startPrompt(runtime);
    fakes.emit(event("user.message"));
    fakes.emit(event("session.idle"));
    yield* Fiber.join(prompt);
    assert.deepEqual(lists.slice(3), ["kept,old,new"]);
    // A subagent works on the same list.
    const delegated = yield* startPrompt(runtime);
    fakes.setTodos(todos.slice(0, 1));
    fakes.emit(event("session.todos_changed", {}, "child"));
    fakes.emit(event("session.idle"));
    yield* Fiber.join(delegated);
    assert.deepEqual(lists.slice(4), ["kept"]);
  }).pipe(Effect.scoped),
);

it.effect("does not report a capped or blocked prompt as finished", () =>
  Effect.gen(function* () {
    const fakes = makeFakes();
    const runtime = yield* makeCopilotSdkRuntime({ cwd: "/repo", client: fakes.client });
    const capped = yield* startPrompt(runtime);
    fakes.emit(
      event("session.autopilot_stopped", { reason: "cap_reached", requestId: "message:go" }),
    );
    assert.strictEqual((yield* Fiber.join(capped)).stopReason, "max_turn_requests");

    const blocked = yield* startPrompt(runtime);
    const warning = { warningType: "policy_blocked", message: "Company rule" };
    fakes.emit(event("session.warning", { ...warning, originatingMessageId: "previous" }));
    fakes.emit(event("session.warning", { ...warning, originatingMessageId: "message:go" }));
    fakes.emit(event("session.idle"));
    assert.strictEqual((yield* Fiber.join(blocked).pipe(Effect.flip)).message, "Company rule");

    const stopped = yield* startPrompt(runtime);
    yield* runtime.cancel;
    fakes.emit(event("session.warning", { ...warning, originatingMessageId: "message:go" }));
    fakes.emit(event("session.idle", { mode: "autopilot" }));
    assert.strictEqual((yield* Fiber.join(stopped)).stopReason, "cancelled");
  }).pipe(Effect.scoped),
);

it.effect("cancels an Autopilot turn when session.autopilot_stopped reports aborted", () =>
  Effect.gen(function* () {
    const fakes = makeFakes();
    const runtime = yield* makeCopilotSdkRuntime({ cwd: "/repo", client: fakes.client });
    const prompt = yield* startPrompt(runtime);
    yield* runtime.cancel;
    fakes.emit(event("session.autopilot_stopped", { reason: "aborted", requestId: "message:go" }));
    assert.strictEqual((yield* Fiber.join(prompt)).stopReason, "cancelled");
  }).pipe(Effect.scoped),
);

it.effect("fails an Autopilot turn when session.autopilot_stopped reports error", () =>
  Effect.gen(function* () {
    const fakes = makeFakes();
    const runtime = yield* makeCopilotSdkRuntime({ cwd: "/repo", client: fakes.client });
    const prompt = yield* startPrompt(runtime);
    fakes.emit(event("session.autopilot_stopped", { reason: "error", requestId: "message:go" }));
    const failure = yield* Fiber.join(prompt).pipe(Effect.flip);
    assert.isTrue(isAcpRequestError(failure) && failure.code === -32603);
  }).pipe(Effect.scoped),
);

it.effect("settles a turn only after its output reached the adapter", () =>
  Effect.gen(function* () {
    const fakes = makeFakes();
    const runtime = yield* makeCopilotSdkRuntime({ cwd: "/repo", client: fakes.client });
    const seen: Array<string> = [];
    yield* runtime.handleSessionUpdate((notification) =>
      Effect.yieldNow.pipe(
        Effect.andThen(
          Effect.sync(() => {
            seen.push(notification.update.sessionUpdate);
          }),
        ),
      ),
    );
    const prompt = yield* startPrompt(runtime);

    fakes.emit(event("assistant.message_delta", { deltaContent: "last words" }));
    fakes.emit(event("session.idle"));
    yield* Fiber.join(prompt);

    assert.strictEqual(seen.at(-1), "agent_message_chunk");
  }).pipe(Effect.scoped),
);

it.effect("discards queued output when replacing the session", () =>
  Effect.gen(function* () {
    const fakes = makeFakes();
    const runtime = yield* makeCopilotSdkRuntime({ cwd: "/repo", client: fakes.client });
    const entered = yield* Deferred.make<void>();
    const release = yield* Deferred.make<void>();
    const received = yield* Deferred.make<void>();
    const text: string[] = [];
    yield* runtime.handleSessionUpdate(({ sessionId, update }) =>
      Effect.gen(function* () {
        if (update.sessionUpdate !== "agent_message_chunk" || update.content.type !== "text")
          return;
        if (update.content.text === "first") {
          yield* Deferred.succeed(entered, undefined);
          yield* Deferred.await(release);
        }
        text.push(`${sessionId}:${update.content.text}`);
        if (update.content.text === "new") yield* Deferred.succeed(received, undefined);
      }),
    );
    yield* runtime.start();
    fakes.emit(event("assistant.message_delta", { deltaContent: "first" }));
    yield* Deferred.await(entered);
    fakes.emit(event("assistant.message_delta", { deltaContent: "stale" }));
    yield* runtime.loadSession("session-2");
    fakes.emit(event("assistant.message_delta", { deltaContent: "new" }));
    yield* Deferred.succeed(release, undefined);
    yield* Deferred.await(received);
    assert.deepEqual(text, ["session-1:first", "session-2:new"]);
  }).pipe(Effect.scoped),
);

it.effect("fails the prompt with an error the lost-session restart recognises", () =>
  Effect.gen(function* () {
    const fakes = makeFakes();
    const runtime = yield* makeCopilotSdkRuntime({ cwd: "/repo", client: fakes.client });
    const prompt = yield* startPrompt(runtime);

    fakes.emit(
      event("session.error", {
        errorType: "internal",
        message: "session event delivery failed: session not found: session-1",
      }),
    );

    const failure = yield* Fiber.join(prompt).pipe(Effect.flip);
    assert.isTrue(isCopilotLostSessionError(failure));
  }).pipe(Effect.scoped),
);

const STATIC_CONTEXT_ERROR =
  "No response was returned because static system messages and tool definitions exceed this model's context budget.";

it.effect("says how to fix a turn whose instructions and tools outgrow the context window", () =>
  Effect.gen(function* () {
    const fakes = makeFakes();
    fakes.setModels(
      [
        {
          id: "model-a",
          name: "A",
          billing: { tokenPrices: { longContext: { maxPromptTokens: 936_000 } } },
        } as Model,
      ],
      undefined,
    );
    const failWith = Effect.fnUntraced(function* (
      deferMcpTools: boolean,
      longContext: boolean,
      error: { errorCode?: string; message: string } = { message: STATIC_CONTEXT_ERROR },
    ) {
      const runtime = yield* makeCopilotSdkRuntime({
        cwd: "/repo",
        client: fakes.client,
        deferMcpTools,
      });
      const prompt = yield* startPrompt(runtime);
      assert.strictEqual(fakes.sessionConfig().tools?.search?.enabled, deferMcpTools);
      if (longContext) yield* runtime.setConfigOption("context_tier", "long_context");
      fakes.emit(event("session.error", { errorType: "context_limit", ...error }));
      const failure = yield* Fiber.join(prompt).pipe(Effect.flip);
      return isAcpRequestError(failure) ? failure.errorMessage : "";
    });

    assert.strictEqual(
      yield* failWith(false, false),
      `${STATIC_CONTEXT_ERROR} To fix this, turn on "Load MCP tools on demand" in Settings > Providers > GitHub Copilot, or choose the Long context for this model, or remove MCP servers you do not use from Copilot's configuration.`,
    );
    assert.strictEqual(
      yield* failWith(true, true),
      `${STATIC_CONTEXT_ERROR} To fix this, remove MCP servers you do not use from Copilot's configuration.`,
    );
    // Copilot's wording can change; its code does not.
    assert.include(
      yield* failWith(true, true, { errorCode: "static_context_blocked", message: "Too long." }),
      "Too long. To fix this,",
    );
    assert.include(
      yield* failWith(true, true, { errorCode: "request_too_large", message: "Too big." }),
      "Too big. To continue, start a new thread",
    );
  }).pipe(Effect.scoped),
);

it.effect("fails an open prompt and reports termination when the runtime dies", () =>
  Effect.gen(function* () {
    const fakes = makeFakes();
    const terminated = yield* Deferred.make<AcpErrors.AcpError>();
    const runtime = yield* makeCopilotSdkRuntime({
      cwd: "/repo",
      client: fakes.client,
      onTermination: (error) => Deferred.succeed(terminated, error).pipe(Effect.asVoid),
    });
    const prompt = yield* startPrompt(runtime);

    fakes.failPing(new Error("connection closed"));
    yield* TestClock.adjust("10 seconds");

    const failure = yield* Fiber.join(prompt).pipe(Effect.flip);
    assert.strictEqual(failure, yield* Deferred.await(terminated));
  }).pipe(Effect.scoped),
);

it.effect("reports termination when the runtime stops answering pings", () =>
  Effect.gen(function* () {
    const fakes = makeFakes();
    const terminated = yield* Deferred.make<AcpErrors.AcpError>();
    const runtime = yield* makeCopilotSdkRuntime({
      cwd: "/repo",
      client: fakes.client,
      onTermination: (error) => Deferred.succeed(terminated, error).pipe(Effect.asVoid),
    });
    const prompt = yield* startPrompt(runtime);

    fakes.hangPing();
    yield* TestClock.adjust("40 seconds");

    const failure = yield* Fiber.join(prompt).pipe(Effect.flip);
    assert.strictEqual(failure, yield* Deferred.await(terminated));
  }).pipe(Effect.scoped),
);

it.effect("keeps the prompt open when only a sub-agent fails", () =>
  Effect.gen(function* () {
    const fakes = makeFakes();
    const runtime = yield* makeCopilotSdkRuntime({ cwd: "/repo", client: fakes.client });
    const prompt = yield* startPrompt(runtime);

    fakes.emit(event("session.error", { errorType: "query", message: "agent failed" }, "agent-1"));
    fakes.emit(event("session.idle"));

    assert.strictEqual((yield* Fiber.join(prompt)).stopReason, "end_turn");
  }).pipe(Effect.scoped),
);

it.effect("rebuilds messages when resuming a session", () =>
  Effect.gen(function* () {
    const fakes = makeFakes();
    fakes.setHistory([
      event("user.message", { content: "hi" }),
      event("assistant.message", { content: "yo", messageId: "m1" }),
    ]);
    const runtime = yield* makeCopilotSdkRuntime({
      cwd: "/repo",
      client: fakes.client,
      resumeSessionId: "session-1",
    });
    const seen: Array<AcpSchema.SessionUpdate> = [];
    yield* runtime.handleSessionUpdate((notification) =>
      Effect.sync(() => {
        seen.push(notification.update);
      }),
    );

    yield* runtime.start();

    assert.deepEqual(
      seen.flatMap((update) =>
        update.sessionUpdate === "user_message_chunk" ||
        update.sessionUpdate === "agent_message_chunk"
          ? [update.sessionUpdate]
          : [],
      ),
      ["user_message_chunk", "agent_message_chunk"],
    );
  }).pipe(Effect.scoped),
);

it.effect("forks another session using that session's own history", () =>
  Effect.gen(function* () {
    const fakes = makeFakes();
    fakes.setSourceHistory([
      { id: "u1", type: "user.message" } as SessionEvent,
      { id: "u2", type: "user.message" } as SessionEvent,
    ]);
    const runtime = yield* makeCopilotSdkRuntime({ cwd: "/repo", client: fakes.client });
    yield* runtime.start();

    yield* runtime.forkSession("source", undefined, copilotSdkForkFromTurn.forkMeta("u1"));

    assert.deepEqual(fakes.calls, [
      "sessionHistory:source",
      "fork:source:u2",
      "reset-approvals",
      "disconnect:session-1",
    ]);
  }).pipe(Effect.scoped),
);

it.effect("refuses to fork from a turn its session does not have", () =>
  Effect.gen(function* () {
    const fakes = makeFakes();
    const runtime = yield* makeCopilotSdkRuntime({ cwd: "/repo", client: fakes.client });
    yield* runtime.start();

    const failure = yield* runtime
      .forkSession("source", undefined, copilotSdkForkFromTurn.forkMeta("gone"))
      .pipe(Effect.flip);

    assert.include(failure.message, "gone");
    assert.deepEqual(fakes.calls, ["sessionHistory:source"]);
  }).pipe(Effect.scoped),
);

it("keeps background text sessions bare, with read-only tools only for an investigation", async () => {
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
    investigate: true,
    mcpServers: async () => Promise.reject(new Error("no list")),
  }).then(
    () => assert.fail("expected server discovery to fail"),
    (error) => assert.include(String(error), "no list"),
  );
  assert.lengthOf(configs, 1);
  await generateCopilotText(client, { ...input, investigate: true, mcpServers: async () => [] });

  assert.deepEqual(configs[0]?.tools?.availableTools, []);
  assert.deepEqual(configs[0]?.skills, { enabled: false });
  assert.deepEqual(configs[0]?.mcp, { disabledServers: ["mine"] });
  assert.deepEqual(configs[0]?.instructions, { skipCustomInstructions: true });
  assert.deepEqual(configs[1]?.mcp, { disabledServers: [] });
  assert.isUndefined(configs[1]?.instructions);
  assert.deepEqual(configs[0]?.hooks, { enableRepositoryHooks: false, enableHostHooks: false });
  assert.deepEqual(configs[1]?.tools?.availableTools, ["view", "grep", "glob", "bash"]);
  assert.isDefined(configs[1]?.hooks?.handlers?.onPreToolUse);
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

it.effect("runs a known slash command through invoke and shows its output", () =>
  Effect.gen(function* () {
    const fakes = makeFakes();
    const runtime = yield* makeCopilotSdkRuntime({ cwd: "/repo", client: fakes.client });
    const seen: Array<AcpSchema.SessionUpdate> = [];
    yield* runtime.handleSessionUpdate((notification) =>
      Effect.sync(() => {
        seen.push(notification.update);
      }),
    );
    yield* runtime.start();

    fakes.setHistory([event("session.start")]);
    const result = yield* runtime.prompt({ prompt: [{ type: "text", text: "/usage" }] });

    assert.strictEqual(result.stopReason, "end_turn");
    assert.deepEqual(fakes.calls, ["invoke:usage:"]);
    // With no prompt before it, a thread's first command still has a place to rewind to.
    assert.deepEqual(
      seen.map((update) => update.sessionUpdate),
      ["available_commands_update", "agent_message_chunk", "session_info_update"],
    );
    fakes.setHistory([]);

    const reload = yield* runtime.prompt({ prompt: [{ type: "text", text: "/skills reload" }] });
    assert.strictEqual(reload.stopReason, "end_turn");
    assert.deepEqual(fakes.calls, ["invoke:usage:", "reload"]);
    assert.equal(seen.at(-2)?.sessionUpdate, "available_commands_update");
    assert.deepEqual(seen.at(-1), {
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: "Error: Invalid skill\nWarning: Duplicate name" },
    });
  }).pipe(Effect.scoped),
);

it.effect("runs threads in the sandbox the user saved, with their own rules", () =>
  Effect.gen(function* () {
    const fakes = makeFakes();
    const rules = { userPolicy: { network: { allowOutbound: false } } };
    const invokeSandbox = (runtimeSettingsChanged: boolean) => {
      fakes.setCommandResult({ kind: "text", text: "ok", runtimeSettingsChanged });
      return runtime.prompt({ prompt: [{ type: "text", text: "/sandbox" }] });
    };
    const client: CopilotSdkClient = {
      ...fakes.client,
      createSession: async (config) => ({
        ...(await fakes.client.createSession(config)),
        commands: async () => [{ name: "sandbox", description: "Sandbox" }],
      }),
    };
    const open = (instanceId: string) =>
      makeCopilotSdkRuntime({ cwd: "/repo", client, instanceId }).pipe(
        Effect.provideService(AgentScopeThreadId, "sandbox-thread"),
      );
    const runtime = yield* open("work");
    yield* runtime.start();
    assert.isUndefined(fakes.sessionConfig().permissions?.sandbox);

    fakes.saveSandbox({ enabled: true, ...rules });
    // A choice for this thread only is already in force.
    yield* invokeSandbox(false);
    assert.deepEqual(fakes.calls, ["invoke:sandbox:"]);
    yield* invokeSandbox(true);
    assert.strictEqual(
      fakes.calls.at(-1),
      'sandbox:{"enabled":true,"userPolicy":{"network":{"allowOutbound":false}}}',
    );

    yield* runtime.loadSession("session-2");
    assert.deepEqual(fakes.sessionConfig().permissions?.sandbox, { enabled: true, ...rules });

    // A thread's own choice outlives the resume a Permissions change causes.
    fakes.saveSandbox({ enabled: false, ...rules });
    fakes.chooseSandboxForSession(true);
    const before = fakes.calls.filter((call) => call.startsWith("sandbox:")).length;
    yield* runtime.loadSession("session-2");
    assert.isUndefined(fakes.sessionConfig().permissions?.sandbox);
    assert.lengthOf(
      fakes.calls.filter((call) => call.startsWith("sandbox:")),
      before,
    );

    // Copilot forgets that choice once the session was closed, and a fork starts without it.
    fakes.emit(event("session.sandbox_state_changed", { sessionOverride: false }));
    fakes.forgetSandbox();
    yield* runtime.loadSession("session-2");
    assert.include(fakes.calls, "invoke:sandbox:disable session");
    fakes.emit(event("session.sandbox_state_changed", { sessionOverride: true }));
    fakes.forgetSandbox();
    // As `/clear` does, or a session Copilot could not load.
    const replaced = yield* Effect.flip((yield* open("work")).newSession());
    assert.include(replaced.message, "could not turn this thread's sandbox back on");
    // The choice was made for one Copilot account, not for the thread under another.
    yield* (yield* open("home")).newSession();
    const failure = yield* Effect.flip(runtime.forkSession("session-2"));
    assert.include(failure.message, "could not turn this thread's sandbox back on");
    assert.strictEqual(fakes.calls.at(-1), "invoke:sandbox:enable session");
    fakes.emit(event("session.sandbox_state_changed", { sessionOverride: null }));
  }).pipe(Effect.scoped),
);

it.effect("stops the turn when the user cancels an approval, but not when they decline", () =>
  Effect.gen(function* () {
    const fakes = makeFakes();
    const aborted = Promise.withResolvers<void>();
    const client: CopilotSdkClient = {
      ...fakes.client,
      createSession: async (config) => {
        const created = await fakes.client.createSession(config);
        return { ...created, abort: () => created.abort().then(() => aborted.promise) };
      },
    };
    const runtime = yield* makeCopilotSdkRuntime({ cwd: "/repo", client });
    let cancels = false;
    yield* runtime.handleRequestPermission(() =>
      Effect.succeed({
        outcome: cancels
          ? { outcome: "cancelled" }
          : { outcome: "selected", optionId: "reject_once" },
      }),
    );
    const turn = yield* startPrompt(runtime);
    const ask = Effect.promise(async () =>
      fakes.sessionConfig().permissions!.onRequest!(
        { kind: "shell", toolCallId: "t1", requestSandboxBypass: true } as PermissionRequest,
        { sessionId: "session-1" },
      ),
    );
    yield* ask;
    assert.notInclude(fakes.calls, "abort");
    cancels = true;
    // Stop answers the open card as well; a second abort could end the next turn.
    const stopping = yield* Effect.all([ask, runtime.cancel], { concurrency: "unbounded" }).pipe(
      Effect.forkChild({ startImmediately: true }),
    );
    yield* Effect.yieldNow;
    aborted.resolve();
    yield* Fiber.join(stopping);
    assert.deepEqual(
      fakes.calls.filter((call) => call === "abort"),
      ["abort"],
    );
    // Copilot can still ask until it has stopped, even for a command that needs no approval.
    const { permissions, interaction } = fakes.sessionConfig();
    const late = { kind: "shell", toolCallId: "t2", readOnly: true } as PermissionRequest;
    const askLate = () => permissions!.onRequest!(late, { sessionId: "session-1" });
    assert.deepEqual(askLate(), { kind: "reject" });
    yield* runtime.handleElicitation(() => Effect.die("a stopping turn asked a question"));
    const question = yield* Effect.promise(async () =>
      Promise.resolve(
        interaction!.onUserInputRequest!({ question: "Which one?" }, { sessionId: "session-1" }),
      ).then(() => "answered", String),
    );
    assert.include(question, "declined");
    fakes.emit(event("tool.execution_start", { toolCallId: "t2", toolName: "bash" }));
    fakes.emit(event("assistant.idle", { aborted: true }));
    fakes.emit(event("session.idle", { aborted: true }));
    assert.strictEqual((yield* Fiber.join(turn)).stopReason, "cancelled");
    assert.deepEqual(askLate(), { kind: "reject" });
  }).pipe(Effect.scoped),
);

it.effect("sends the prompt a slash command expands to", () =>
  Effect.gen(function* () {
    const fakes = makeFakes();
    fakes.setCommandResult({ kind: "agent-prompt", prompt: "expanded", displayPrompt: "/usage" });
    const runtime = yield* makeCopilotSdkRuntime({ cwd: "/repo", client: fakes.client });
    yield* runtime.start();
    const dispatched = yield* Deferred.make<void>();
    const prompt = yield* runtime
      .prompt(
        {
          prompt: [
            { type: "text", text: "/usage" },
            { type: "image", data: "aGk=", mimeType: "image/png" },
          ],
        },
        { dispatched },
      )
      .pipe(Effect.forkChild);
    yield* Deferred.await(dispatched);
    fakes.emit(event("session.idle"));
    yield* Fiber.join(prompt);

    assert.deepEqual(fakes.calls, ["invoke:usage:", "send:expanded"]);
    assert.deepEqual(fakes.sentAttachments(), [
      [{ type: "blob", data: "aGk=", mimeType: "image/png" }],
    ]);
  }).pipe(Effect.scoped),
);

it.effect("preserves T3 prompt envelopes around an expanded slash command", () =>
  Effect.gen(function* () {
    const fakes = makeFakes();
    fakes.setCommandResult({ kind: "agent-prompt", prompt: "expanded", displayPrompt: "/usage" });
    const runtime = yield* makeCopilotSdkRuntime({ cwd: "/repo", client: fakes.client });
    yield* runtime.start();
    const dispatched = yield* Deferred.make<void>();
    const prompt = yield* runtime
      .prompt(
        {
          prompt: [
            {
              type: "text",
              text: "<t3_code_instructions>\nrules\n</t3_code_instructions>\n\n<user_request>\n/usage now\n</user_request>\n\n<runtime_info>info</runtime_info>",
            },
          ],
        },
        { dispatched },
      )
      .pipe(Effect.forkChild);
    yield* Deferred.await(dispatched);
    fakes.emit(event("session.idle"));
    yield* Fiber.join(prompt);

    assert.deepEqual(fakes.calls, [
      "invoke:usage:now",
      "send:<t3_code_instructions>\nrules\n</t3_code_instructions>\n\n<user_request>\nexpanded\n</user_request>\n\n<runtime_info>info</runtime_info>",
    ]);
  }).pipe(Effect.scoped),
);

it.effect("sends an unknown slash command to the model as text", () =>
  Effect.gen(function* () {
    const fakes = makeFakes();
    const runtime = yield* makeCopilotSdkRuntime({ cwd: "/repo", client: fakes.client });
    yield* runtime.start();
    const dispatched = yield* Deferred.make<void>();
    const prompt = yield* runtime
      .prompt({ prompt: [{ type: "text", text: "/not-a-command" }] }, { dispatched })
      .pipe(Effect.forkChild);
    yield* Deferred.await(dispatched);
    fakes.emit(event("session.idle"));
    yield* Fiber.join(prompt);

    assert.deepEqual(fakes.calls, ["send:/not-a-command"]);
  }).pipe(Effect.scoped),
);

it.effect("reports a failed compaction", () =>
  Effect.gen(function* () {
    const fakes = makeFakes();
    fakes.failCompact();
    const runtime = yield* makeCopilotSdkRuntime({ cwd: "/repo", client: fakes.client });
    yield* runtime.start();

    const failure = yield* runtime.copilotSdk.compact.pipe(
      Effect.as(""),
      Effect.catch((error) => Effect.succeed(error.message)),
    );

    assert.include(failure, "could not compact");
  }).pipe(Effect.scoped),
);

it.effect("fails to stop a task Copilot does not report as cancelled", () =>
  Effect.gen(function* () {
    const fakes = makeFakes();
    const runtime = yield* makeCopilotSdkRuntime({ cwd: "/repo", client: fakes.client });
    yield* runtime.start();

    yield* runtime.copilotSdk.stopTask("task-1");
    const failure = yield* runtime.copilotSdk.stopTask("finished").pipe(
      Effect.as(""),
      Effect.catch((error) => Effect.succeed(error.message)),
    );

    assert.include(failure, "no running task");
  }).pipe(Effect.scoped),
);

it.effect("totals the main agent's usage across a turn and ignores subagents", () =>
  Effect.gen(function* () {
    const fakes = makeFakes();
    const runtime = yield* makeCopilotSdkRuntime({ cwd: "/repo", client: fakes.client });
    const prompt = yield* startPrompt(runtime);
    fakes.emit(event("assistant.usage", { inputTokens: 10, outputTokens: 2, cacheReadTokens: 4 }));
    fakes.emit(event("assistant.usage", { inputTokens: 5, outputTokens: 1 }));
    fakes.emit(event("assistant.usage", { inputTokens: 99, parentToolCallId: "task-1" }));
    fakes.emit(event("session.idle"));

    assert.deepEqual((yield* Fiber.join(prompt)).usage, {
      inputTokens: 15,
      outputTokens: 3,
      cachedReadTokens: 4,
      totalTokens: 18,
    });
  }).pipe(Effect.scoped),
);

// regression: an unacknowledged answer shows "Answer delivery not confirmed" and fails the turn
it.effect("reports each permission and question answer as sent, and keeps question choices", () =>
  Effect.gen(function* () {
    const fakes = makeFakes();
    const sent: Array<string> = [];
    const runtime = yield* makeCopilotSdkRuntime({
      cwd: "/repo",
      client: fakes.client,
      onOutgoingResponse: (requestId) =>
        Effect.sync(() => {
          sent.push(requestId);
        }),
    });
    const contexts: Array<string> = [];
    let schema: unknown;
    yield* runtime.handleRequestPermission((_, context) =>
      Effect.sync(() => {
        contexts.push(context.requestId);
        return { outcome: { outcome: "selected", optionId: "reject_once" } };
      }),
    );
    yield* runtime.handleElicitation((request, context) =>
      Effect.sync(() => {
        contexts.push(context.requestId);
        schema = "requestedSchema" in request ? request.requestedSchema : undefined;
        return { action: "accept", content: { answer: "red" } };
      }),
    );
    yield* runtime.start();
    const onPermissionRequest = fakes.sessionConfig().permissions?.onRequest;
    const onUserInputRequest = fakes.sessionConfig().interaction?.onUserInputRequest;

    const decision = yield* Effect.promise(async () =>
      onPermissionRequest!({ kind: "shell", toolCallId: "t1" } as PermissionRequest, {
        sessionId: "session-1",
      }),
    );
    const answer = yield* Effect.promise(async () =>
      onUserInputRequest!(
        { question: "Pick", choices: ["red", "blue"], allowFreeform: true },
        { sessionId: "session-1" },
      ),
    );

    assert.strictEqual(decision.kind, "reject");
    assert.deepEqual(answer, { answer: "red", wasFreeform: false });
    assert.deepEqual(sent, contexts);
    assert.deepEqual(
      (schema as { properties: { answer: { enum: Array<string> } } }).properties.answer.enum,
      ["red", "blue"],
    );
  }).pipe(Effect.scoped),
);

it.effect.each([
  { allowFreeform: false, typed: undefined },
  { allowFreeform: true, typed: { answer: "Green", wasFreeform: true } },
])("takes a typed answer to a choice question only when allowed: $allowFreeform", (testCase) =>
  Effect.gen(function* () {
    const fakes = makeFakes();
    const runtime = yield* makeCopilotSdkRuntime({ cwd: "/repo", client: fakes.client });
    let reply = "Green";
    yield* runtime.handleElicitation((request) =>
      Effect.sync(() => {
        if (!("requestedSchema" in request)) return { action: "cancel" };
        const content = parseElicitationForm(request.requestedSchema, request.message, {
          allowOther: request._meta?.["cognition.ai/allowOther"] === true,
        })?.content({ answer: reply });
        return content === undefined ? { action: "cancel" } : { action: "accept", content };
      }),
    );
    yield* runtime.start();
    const ask = Effect.promise(async () => {
      try {
        return await fakes.sessionConfig().interaction!.onUserInputRequest!(
          {
            question: "Pick",
            choices: ["Red", "Blue"],
            ...(testCase.allowFreeform === undefined
              ? {}
              : { allowFreeform: testCase.allowFreeform }),
          },
          { sessionId: "session-1" },
        );
      } catch {
        return undefined;
      }
    });

    assert.deepEqual(yield* ask, testCase.typed);
    reply = "Red";
    assert.deepEqual(yield* ask, { answer: "Red", wasFreeform: false });
  }).pipe(Effect.scoped),
);

it.effect("puts an MCP server's question to the user, but only while a turn runs", () =>
  Effect.gen(function* () {
    const fakes = makeFakes();
    const runtime = yield* makeCopilotSdkRuntime({ cwd: "/repo", client: fakes.client });
    const messages: Array<string> = [];
    yield* runtime.handleElicitation((request) =>
      Effect.sync(() => {
        const form = parseElicitationForm(
          "requestedSchema" in request ? request.requestedSchema : undefined,
          request.message,
        );
        messages.push(form?.questions[0]?.question ?? request.message);
        return { action: "accept", content: { count: 2, env: "dev" } };
      }),
    );
    const ask = (url?: string) =>
      Effect.promise(async () =>
        fakes.sessionConfig().interaction!.onElicitationRequest!({
          sessionId: "session-1",
          message: "Deploy where?",
          elicitationSource: "fx",
          requestedSchema: {
            type: "object",
            properties: { env: { type: "string", description: "Target" } },
          },
          ...(url === undefined ? {} : { mode: "url" as const, url }),
        }),
      );
    yield* runtime.start();
    assert.deepEqual(yield* ask(), { action: "decline" });

    const prompt = yield* startPrompt(runtime);
    assert.deepEqual(yield* ask("file:///etc/passwd"), { action: "decline" });
    assert.deepEqual(messages, []);
    assert.deepEqual(yield* ask("https://fx.test/pay"), { action: "accept" });
    assert.deepEqual(messages.splice(0), ["fx: Deploy where?\nhttps://fx.test/pay"]);
    assert.deepEqual(yield* ask(), { action: "accept", content: { count: 2, env: "dev" } });
    assert.deepEqual(messages, ["fx: Deploy where?\nTarget"]);
    fakes.emit(event("session.idle"));
    yield* Fiber.join(prompt);
  }).pipe(Effect.scoped),
);

it.effect("closes a question nobody answered when its turn ends", () =>
  Effect.gen(function* () {
    const fakes = makeFakes();
    const runtime = yield* makeCopilotSdkRuntime({ cwd: "/repo", client: fakes.client });
    const asked = yield* Deferred.make<void>();
    yield* runtime.handleElicitation((_, context) =>
      Deferred.succeed(asked, undefined).pipe(
        Effect.andThen(context.withdrawn ?? Effect.never),
        Effect.as({ action: "cancel" as const }),
      ),
    );
    const prompt = yield* startPrompt(runtime);
    const answer = Promise.resolve(
      fakes.sessionConfig().interaction!.onElicitationRequest!({
        requestId: "q1",
        sessionId: "session-1",
        message: "Deploy where?",
        requestedSchema: { type: "object", properties: { env: { type: "string" } } },
      }),
    );
    yield* Deferred.await(asked);
    // The MCP tool timed out; Copilot goes on and never mentions its question again.
    fakes.emit(event("session.idle"));
    yield* Fiber.join(prompt);
    assert.deepEqual(yield* Effect.promise(() => answer), { action: "cancel" });
  }).pipe(Effect.scoped),
);

it.effect("rewinds to just after a turn, keeping that turn", () =>
  Effect.gen(function* () {
    const fakes = makeFakes();
    fakes.setHistory([
      { ...event("user.message"), id: "u1" } as SessionEvent,
      { ...event("assistant.message"), id: "a1" } as SessionEvent,
      { ...event("user.message"), id: "u2" } as SessionEvent,
    ]);
    const runtime = yield* makeCopilotSdkRuntime({ cwd: "/repo", client: fakes.client });
    yield* runtime.start();

    yield* runtime.copilotSdk.rollback("u1");
    yield* runtime.copilotSdk.rollback("u2");

    assert.deepEqual(fakes.calls, ["truncate:u2"]);
  }).pipe(Effect.scoped),
);

it.effect("fails a rewind to a turn the session does not have", () =>
  Effect.gen(function* () {
    const fakes = makeFakes();
    fakes.setHistory([{ id: "u1", type: "user.message" } as SessionEvent]);
    const runtime = yield* makeCopilotSdkRuntime({ cwd: "/repo", client: fakes.client });
    yield* runtime.start();

    const failure = yield* runtime.copilotSdk.rollback("gone").pipe(
      Effect.as(""),
      Effect.catch((error) => Effect.succeed(error.message)),
    );

    assert.include(failure, "gone");
    assert.deepEqual(fakes.calls, []);
  }).pipe(Effect.scoped),
);

it.effect("carries a steer's images to Copilot", () =>
  Effect.gen(function* () {
    const fakes = makeFakes();
    const runtime = yield* makeCopilotSdkRuntime({ cwd: "/repo", client: fakes.client });
    const prompt = yield* startPrompt(runtime);
    fakes.emit(event("assistant.turn_start"));

    yield* runtime.copilotSdk.steer({
      text: "see this",
      images: [{ data: "aGk=", mimeType: "image/png" }],
    });

    assert.deepEqual(fakes.sentAttachments(), [
      [{ type: "blob", data: "aGk=", mimeType: "image/png" }],
    ]);
    fakes.emit(event("session.idle"));
    yield* Fiber.join(prompt);
  }).pipe(Effect.scoped),
);

it.effect("offers a model the catalog gained before a later session load", () =>
  Effect.gen(function* () {
    const fakes = makeFakes();
    fakes.setModels([{ id: "model-a", name: "A" } as Model], undefined);
    const runtime = yield* makeCopilotSdkRuntime({ cwd: "/repo", client: fakes.client });
    yield* runtime.start();

    fakes.setModels(
      [{ id: "model-a", name: "A" } as Model, { id: "model-b", name: "B" } as Model],
      undefined,
    );
    yield* runtime.loadSession("session-2");

    yield* runtime.setConfigOption("model", "model-b");
    assert.include(fakes.calls, "model:model-b");
  }).pipe(Effect.scoped),
);
