import type {
  ElicitationContext,
  ElicitationResult,
  Model,
  PermissionRequestResult,
  SessionEvent,
} from "@microsoft/copilot-sdk";
import { assert, it } from "@effect/vitest";
import { AgentScopeThreadId } from "@t3tools/shared/AgentScope";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Struct from "effect/Struct";
import * as TestClock from "effect/testing/TestClock";

import type {
  CopilotSdkClient,
  CopilotSdkCommandResult,
  CopilotSdkSession,
  CopilotSdkTask,
} from "./copilotSdkClient.ts";
import { type CopilotFailure, isUsageLimit } from "./errors.ts";
import {
  fakeSdkEvent,
  type FakeSdkClientOptions,
  makeFakeSdkClient,
  sdkEvent,
  withEventId,
} from "./fakeCopilotSdkClient.ts";
import {
  type CopilotInbound,
  type CopilotPermissionMode,
  type CopilotSession,
  type CopilotSessionOptions,
  type CopilotSettings,
  makeCopilotConnection,
} from "./session.ts";

const yes = () => true;
const hang = () => new Promise<never>(() => undefined);

interface ConnectOptions {
  readonly instanceId?: string;
  readonly client?: Partial<CopilotSdkClient>;
  readonly endShells?: Parameters<typeof makeCopilotConnection>[0]["endShells"];
}

const connect = Effect.fnUntraced(function* (
  fake: ReturnType<typeof makeFakeSdkClient>,
  { instanceId = "work", client, endShells = () => Effect.succeed(true) }: ConnectOptions = {},
) {
  const connection = yield* makeCopilotConnection({
    instanceId,
    client: { ...fake.client, ...client },
    customModels: ["custom-model"],
    endShells,
  });
  // Closing would wait for a call the test left hanging, on a clock nobody moves any more.
  yield* Effect.addFinalizer(() =>
    Effect.sync(() => {
      for (const name of Struct.keys(fake.override)) delete fake.override[name];
    }),
  );
  return connection;
});

const sessionOptions = (overrides: Partial<CopilotSessionOptions> = {}): CopilotSessionOptions => ({
  cwd: "/repo",
  extraRoots: [],
  mcpServers: {},
  disabledMcpServers: [],
  deferMcpTools: true,
  permissionMode: "manual",
  deliver: () => undefined,
  ...overrides,
});

/** One open session, with `calls` counted from after it opened. */
const openSession = Effect.fnUntraced(function* (
  options: FakeSdkClientOptions & {
    readonly connection?: ConnectOptions;
    readonly session?: Partial<CopilotSessionOptions>;
  } = {},
) {
  const fake = makeFakeSdkClient(options);
  const connection = yield* connect(fake, options.connection);
  const inbox: Array<CopilotInbound> = [];
  const session = yield* connection.open(
    sessionOptions({ deliver: (inbound) => inbox.push(inbound), ...options.session }),
  );
  fake.calls.length = 0;
  return { fake, connection, session, inbox };
});

const shell = (id: string, more: Partial<Extract<CopilotSdkTask, { type: "shell" }>> = {}) =>
  ({
    type: "shell",
    id,
    description: id,
    command: `run ${id}`,
    status: "running",
    attachmentMode: "attached",
    pid: id.charCodeAt(0),
    startedAt: "2026-01-01T00:00:00Z",
    ...more,
  }) satisfies CopilotSdkTask;

const userMessage = (id: string) =>
  withEventId(id, fakeSdkEvent("user.message", { content: id, messageId: id }));

it.effect("opens a session with the thread's setup, and Copilot's process once", () =>
  Effect.gen(function* () {
    const fake = makeFakeSdkClient();
    const connection = yield* connect(fake);
    yield* Effect.all(
      [connection.open(sessionOptions()), connection.open(sessionOptions()), connection.models],
      { concurrency: "unbounded" },
    );
    yield* connection.open(
      sessionOptions({
        extraRoots: ["/shared"],
        systemInstructions: "Follow T3 instructions.",
        mcpServers: {
          "t3-code": { type: "http", url: "http://127.0.0.1/mcp" },
          user: { command: "npx", args: ["server"] },
        },
        disabledMcpServers: ["noisy"],
        deferMcpTools: false,
      }),
    );

    assert.strictEqual(fake.starts(), 1);
    const config = fake.sessionConfig();
    assert.strictEqual(config.workingDirectory, "/repo");
    assert.isTrue(config.enableConfigDiscovery);
    assert.deepEqual(config.extensionSources, {
      user: false,
      project: false,
      plugins: false,
      session: false,
    });
    assert.deepEqual(config.filesystem, { additionalDirectories: ["/shared"] });
    assert.deepEqual(config.systemMessage, { mode: "append", content: "Follow T3 instructions." });
    assert.deepEqual(config.mcp, {
      enableApps: true,
      servers: {
        "t3-code": {
          type: "http",
          url: "http://127.0.0.1/mcp",
          tools: ["*"],
          deferTools: "never",
        },
        user: { command: "npx", args: ["server"], tools: ["*"] },
      },
      disabledServers: ["noisy"],
    });
    assert.isFalse(config.tools?.search?.enabled);
  }).pipe(Effect.scoped),
);

it.effect("says why Copilot did not start, and tries again on the next call", () =>
  Effect.gen(function* () {
    const mismatch = (version: number) => async () => {
      throw new Error(
        `SDK protocol version mismatch: SDK supports versions 4-4, but server reports version ${version}.`,
      );
    };
    const starts = [mismatch(3), mismatch(5), hang];
    const fake = makeFakeSdkClient();
    const connection = yield* connect(fake, { client: { start: () => starts.shift()!() } });

    assert.include(
      (yield* Effect.flip(connection.models)).message,
      "Update the GitHub Copilot CLI",
    );
    assert.include((yield* Effect.flip(connection.models)).message, "Update T3 Code");
    const hanging = yield* connection.models.pipe(
      Effect.flip,
      Effect.forkChild({ startImmediately: true }),
    );
    yield* TestClock.adjust("60 seconds");
    assert.strictEqual(
      (yield* Fiber.join(hanging)).message,
      "Copilot did not start within 60 seconds.",
    );
  }).pipe(Effect.scoped),
);

it.effect.each([
  // Answers given under Auto must not go on approving in Supervised.
  ["manual", ["resume:old", "reset-approvals", "mode:interactive"]],
  ["assisted", ["resume:old", "mode:interactive"]],
] satisfies ReadonlyArray<[CopilotPermissionMode, Array<string>]>)(
  "resumes a session in %s, out of a saved Plan mode",
  ([permissionMode, calls]) =>
    Effect.gen(function* () {
      const fake = makeFakeSdkClient();
      fake.remember("old", []);
      fake.setMode("plan");
      const connection = yield* connect(fake);
      const session = yield* connection.resume("old", sessionOptions({ permissionMode }));

      assert.deepEqual(fake.calls, calls);
      assert.strictEqual(session.permissionMode(), permissionMode);
      assert.strictEqual(yield* session.mode, "interactive");
    }).pipe(Effect.scoped),
);

type Message = (
  session: CopilotSession,
  stillWanted: () => boolean,
) => Effect.Effect<unknown, CopilotFailure>;
const messages = {
  send: (session, stillWanted) => session.send({ prompt: "go", images: [] }, stillWanted),
  steer: (session, stillWanted) => session.steer({ prompt: "go", images: [] }, stillWanted),
  command: (session, stillWanted) => session.runCommand("grilling", "me", stillWanted),
} satisfies Record<string, Message>;
const messageKinds = Object.entries<Message>(messages);

it.effect.each(messageKinds)("holds a %s back while Copilot is in allow-all", ([, deliver]) =>
  Effect.gen(function* () {
    const { fake, session } = yield* openSession();
    fake.override.permissionMode = async () => "allow-all";
    fake.override.setPermissionMode = async () => ({ mode: "allow-all", success: false });

    const failure = yield* Effect.flip(Effect.asVoid(deliver(session, yes)));

    assert.include(failure.message, "could not restore");
    assert.deepEqual(fake.calls, []);
  }).pipe(Effect.scoped),
);

it.effect.each<readonly [string, "Stop" | "leaving the session" | "closing", Message]>([
  ["message", "Stop", messages.send],
  ["steer", "leaving the session", messages.steer],
  ["command", "closing", messages.command],
])("does not deliver a %s that %s overtook during its permission check", ([, overtakes, deliver]) =>
  Effect.gen(function* () {
    const { fake, connection, session } = yield* openSession();
    let isStopped = false;
    const gate = fake.hold("permissionMode");
    const sending = yield* deliver(session, () => !isStopped).pipe(
      Effect.exit,
      Effect.forkChild({ startImmediately: true }),
    );
    yield* Effect.promise(() => gate.entered);
    if (overtakes === "Stop") isStopped = true;
    else yield* overtakes === "closing" ? connection.close : session.disconnect;
    gate.release();

    const exit = yield* Fiber.join(sending);
    if (overtakes !== "closing") assert.deepEqual(exit, Exit.succeed(undefined));
    assert.deepEqual(fake.calls, []);
  }).pipe(Effect.scoped),
);

it.effect("runs in Manual where managed policy refuses Assisted", () =>
  Effect.gen(function* () {
    const { fake, session } = yield* openSession({
      refusesAssisted: true,
      session: { permissionMode: "assisted" },
    });
    assert.strictEqual(session.permissionMode(), "manual");
    // A command can have left the CLI in allow-all, where refusing Assisted leaves it.
    let current: "manual" | "allow-all" = "allow-all";
    fake.override.permissionMode = async () => current;
    fake.override.setPermissionMode = async (mode) => {
      if (mode === "manual") current = "manual";
      return { mode: current, success: mode === "manual" };
    };
    yield* session.send({ prompt: "go", images: [] }, yes);

    assert.strictEqual(session.permissionMode(), "manual");
    assert.strictEqual(current, "manual");
    assert.deepEqual(fake.calls, ["send:go"]);
  }).pipe(Effect.scoped),
);

it.effect("marks a steer as one, and carries images and the user's own words", () =>
  Effect.gen(function* () {
    const { fake, session } = yield* openSession();
    const message = {
      prompt: "context, see this",
      displayPrompt: "see this",
      images: [{ data: "aGk=", mimeType: "image/png" }],
    };
    const { images: _, ...text } = message;
    const attachments = [{ type: "blob", data: "aGk=", mimeType: "image/png" }];

    assert.strictEqual(yield* session.send(message, yes), "message-1");
    assert.strictEqual(yield* session.steer(message, yes), "message-2");

    assert.deepEqual(fake.sent, [
      { ...text, attachments, messageId: "message-1" },
      {
        ...text,
        attachments,
        clientTurnId: "t3-code-steer",
        mode: "immediate",
        messageId: "message-2",
      },
    ] as typeof fake.sent);
  }).pipe(Effect.scoped),
);

const MODELS = [
  {
    id: "model-a",
    name: "A",
    supportedReasoningEfforts: ["medium", "high"],
    defaultReasoningEffort: "medium",
    billing: { tokenPrices: { longContext: { maxPromptTokens: 936_000 } } },
  },
  { id: "model-b", name: "B" },
  { id: "auto", name: "Auto" },
] as unknown as ReadonlyArray<Model>;
const TIER = { displayName: "Fast", description: "", type: "fusion" };
const AUTO = {
  defaultTier: "balance",
  tiers: [
    { ...TIER, id: "fast", status: { enabled: true, pickerVisible: true } },
    { ...TIER, id: "off", status: { enabled: false, pickerVisible: true } },
  ],
} as unknown as NonNullable<FakeSdkClientOptions["auto"]>;

it.effect.each<readonly [CopilotSettings, ReadonlyArray<string>]>([
  [{ model: "model-b" }, ["model:model-b"]],
  [{ model: "custom-model" }, ["model:custom-model"]],
  [{ reasoningEffort: "high" }, ["effort:high"]],
  [{ reasoningEffort: "max" }, []],
  [{ contextTier: "default" }, []],
  [{ contextTier: "long_context" }, ["model:model-a:long_context:medium"]],
  [
    { reasoningEffort: "high", contextTier: "long_context" },
    ["effort:high", "model:model-a:long_context:high"],
  ],
  [{ model: "model-b", contextTier: "long_context" }, ["model:model-b"]],
  [{ autoTier: "fast" }, []],
  [{ model: "auto", autoTier: "fast" }, ["model:auto", "auto-tier:fast"]],
  [{ model: "auto", autoTier: "off" }, ["model:auto"]],
  [{ mode: "plan" }, ["mode:plan"]],
  [{ permissionMode: "manual" }, []],
  [{ permissionMode: "assisted" }, ["permissions:assisted"]],
])("sets %o", ([settings, calls]) =>
  Effect.gen(function* () {
    const { fake, session } = yield* openSession({ models: MODELS, auto: AUTO });
    yield* session.configure(settings);
    assert.deepEqual(fake.calls, calls);
  }).pipe(Effect.scoped),
);

it.effect("clears Always allow answers when a thread goes from Auto to Supervised", () =>
  Effect.gen(function* () {
    const { fake, session } = yield* openSession({ session: { permissionMode: "assisted" } });
    fake.override.resetSessionApprovals = async () => ({ success: false });
    const failure = yield* Effect.flip(session.configure({ permissionMode: "manual" }));
    assert.include(failure.message, "could not clear");
    delete fake.override.resetSessionApprovals;
    yield* session.configure({ permissionMode: "manual" });
    assert.deepEqual(fake.calls, ["reset-approvals", "permissions:manual"]);
    assert.strictEqual(session.permissionMode(), "manual");
  }).pipe(Effect.scoped),
);

it.effect("fails a model change Copilot did not make", () =>
  Effect.gen(function* () {
    const { fake, session } = yield* openSession({ models: MODELS });
    const change = (result: Partial<Awaited<ReturnType<CopilotSdkSession["switchModel"]>>>) => {
      fake.override.switchModel = async ({ modelId }) => ({ modelId, ...result });
      return Effect.flip(session.configure({ model: "model-b" })).pipe(
        Effect.map(({ message }) => message),
      );
    };

    assert.include(yield* change({ deferred: true }), "Retry after the current turn");
    assert.include(yield* change({ status: "confirmation_required" }), "/compact");
    assert.strictEqual(yield* change({ persistenceError: "Disk full." }), "Disk full.");
    assert.include(yield* change({ modelState: { modelId: "model-a" } }), "did not apply");
    const unlisted = yield* Effect.flip(session.configure({ model: "gone" }));
    assert.include(unlisted.message, `"gone"`);
  }).pipe(Effect.scoped),
);

const errorEvent = (data: Partial<Parameters<CopilotSession["explain"]>[0]>) =>
  ({ errorType: "query", message: "Failed.", ...data }) as Parameters<CopilotSession["explain"]>[0];
const TOO_MUCH_CONTEXT = {
  message: "The static system messages and tool definitions exceed this model's context budget.",
};

it.effect("says what to do about an error, for the model and settings in use", () =>
  Effect.gen(function* () {
    const preloading = yield* openSession({ models: MODELS, session: { deferMcpTools: false } });
    const deferring = yield* openSession({ models: MODELS });
    yield* deferring.session.configure({ contextTier: "long_context" });

    assert.strictEqual(
      preloading.session.explain(errorEvent(TOO_MUCH_CONTEXT)).message,
      `${TOO_MUCH_CONTEXT.message} To fix this, turn on "Load MCP tools on demand" in Settings > Providers > GitHub Copilot, or choose the Long context for this model, or remove MCP servers you do not use from Copilot's configuration.`,
    );
    // Copilot's wording can change; its code does not.
    assert.strictEqual(
      deferring.session.explain(errorEvent({ errorCode: "static_context_blocked" })).message,
      "Failed. To fix this, remove MCP servers you do not use from Copilot's configuration.",
    );
    for (const [data, hint] of [
      [{ errorCode: "request_too_large" }, "start a new thread, or go back"],
      [
        { message: "Missing namespace for function_call 1" },
        "switch this thread to a Claude model",
      ],
    ] as const) {
      assert.include(deferring.session.explain(errorEvent(data)).message, hint);
    }
  }).pipe(Effect.scoped),
);

it.effect("tells a usage limit, a lost process and an ordinary error apart", () =>
  Effect.gen(function* () {
    const { fake, session } = yield* openSession();
    const kind = (data: Parameters<typeof errorEvent>[0]) => {
      const error = session.explain(errorEvent(data));
      if (error._tag === "CopilotProcessLostError") return "lost";
      return isUsageLimit(error) ? "limit" : "error";
    };

    assert.strictEqual(kind({ errorType: "quota" }), "limit");
    assert.strictEqual(kind({ errorType: "rate_limit" }), "limit");
    assert.strictEqual(kind({ errorType: "session_limits" }), "limit");
    assert.strictEqual(kind({ statusCode: 402 }), "limit");
    assert.strictEqual(kind({ statusCode: 429 }), "limit");
    assert.strictEqual(kind({ statusCode: 500 }), "error");
    const text = "session event delivery failed: session not found: copilot-session-1";
    assert.strictEqual(kind({ message: text }), "lost");
    fake.disconnect();
    assert.strictEqual(kind({}), "lost");
  }).pipe(Effect.scoped),
);

it.effect.each([
  ["Copilot has no session old.", "CopilotSessionMissingError"],
  ["Request failed: Session not found: old", "CopilotSessionMissingError"],
  ["Hook failed.", "CopilotSessionError"],
  ["session event delivery failed: session not found: old", "CopilotProcessLostError"],
] as const)("reads a resume that fails with %s", ([message, expected]) =>
  Effect.gen(function* () {
    const fake = makeFakeSdkClient({
      onResume: async () => {
        throw new Error(message);
      },
    });
    const connection = yield* connect(fake);
    const failure = yield* Effect.flip(connection.resume("old", sessionOptions()));
    assert.strictEqual(failure._tag, expected);
    assert.strictEqual(failure.message, message);
  }).pipe(Effect.scoped),
);

it.effect("does not take an MCP server's lost session for Copilot's", () =>
  Effect.gen(function* () {
    const { fake, session } = yield* openSession();
    fake.override.callMcpAppTool = async () => {
      throw new Error("Session not found");
    };
    const call = session.mcp.callTool({ server: "docs", tool: "search", arguments: {} });
    assert.strictEqual((yield* Effect.flip(call))._tag, "CopilotSessionError");
  }).pipe(Effect.scoped),
);

it.effect("answers each of Copilot's callbacks once, and refuses those left open", () =>
  Effect.gen(function* () {
    const { fake, session, inbox } = yield* openSession();
    const { permissions, interaction } = fake.sessionConfig();
    const invocation = { sessionId: session.sessionId };
    const ask = () => [
      Promise.resolve(permissions!.onRequest!({ kind: "read" } as never, invocation as never)),
      Promise.resolve(
        interaction!.onUserInputRequest!({ question: "Which?" } as never, invocation as never),
      ).catch((error: Error) => error.message),
      Promise.resolve(
        interaction!.onElicitationRequest!({ message: "Name?" } as ElicitationContext),
      ),
    ];

    const settled = (asked: ReturnType<typeof ask>) =>
      Effect.forEach(asked, (one) => Effect.promise<unknown>(() => one));

    const answered = ask();
    const approve = { kind: "approve-once" } satisfies PermissionRequestResult;
    const filled = { action: "accept", content: { name: "x" } } satisfies ElicitationResult;
    for (const inbound of inbox) {
      if (inbound.type === "approval") {
        inbound.answer(approve);
        inbound.answer({ kind: "reject" });
      } else if (inbound.type === "question") {
        inbound.answer({ answer: "This", wasFreeform: false });
        inbound.answer(undefined);
      } else if (inbound.type === "form") {
        inbound.answer(filled);
        inbound.answer({ action: "decline" });
      }
    }
    assert.deepEqual(yield* settled(answered), [
      approve,
      { answer: "This", wasFreeform: false },
      filled,
    ]);

    const refused = [{ kind: "reject" }, "The question was declined.", { action: "decline" }];
    const open = ask();
    assert.lengthOf(inbox, 6);
    yield* session.disconnect;
    assert.deepEqual(yield* settled(open), refused);
    assert.deepEqual(yield* settled(ask()), refused);
    fake.emit(fakeSdkEvent("session.idle"), session.sessionId);
    assert.lengthOf(inbox, 6);
  }).pipe(Effect.scoped),
);

it.effect("goes on in one handle when a session is resumed in place", () =>
  Effect.gen(function* () {
    const { fake, connection, session, inbox } = yield* openSession({
      connection: { endShells: () => Effect.succeed(false) },
    });
    const disconnected: Array<string> = [];
    fake.override.disconnect = async () => void disconnected.push("disconnect");
    fake.override.tasks = async () => [shell("a")];
    const { commands } = yield* session.tasks;
    fake.override.tasks = async () => [];
    yield* session.stopCommands(commands);

    const events: Array<CopilotInbound> = [];
    const resumed = yield* connection.resume(
      session.sessionId,
      sessionOptions({ deliver: (inbound) => events.push(inbound) }),
    );
    fake.emit(fakeSdkEvent("session.idle"));
    yield* session.disconnect;

    assert.deepEqual(inbox, []);
    assert.lengthOf(events, 1);
    // Closing the old handle would close the new one: to Copilot both are this session.
    assert.deepEqual(disconnected, []);
    assert.deepEqual(
      (yield* resumed.tasks).commands.map(({ shellId }) => shellId),
      ["a"],
    );
    yield* resumed.disconnect;
    assert.deepEqual(disconnected, ["disconnect"]);
  }).pipe(Effect.scoped),
);

it.effect("closes a session it could not finish opening", () =>
  Effect.gen(function* () {
    const fake = makeFakeSdkClient();
    const connection = yield* connect(fake);
    let disconnects = 0;
    fake.override.disconnect = async () => void disconnects++;
    fake.setMode("plan");
    fake.override.setMode = async () => undefined;

    const failure = yield* Effect.flip(connection.open(sessionOptions()));

    assert.include(failure.message, "could not leave its saved Plan mode");
    assert.strictEqual(disconnects, 1);
  }).pipe(Effect.scoped),
);

it.effect("asks Copilot to stop once, however often it is asked, and anew for the next turn", () =>
  Effect.gen(function* () {
    const { fake, session } = yield* openSession();
    let aborts = 0;
    fake.override.abort = () => {
      aborts += 1;
      return hang();
    };
    const stops = yield* Effect.all([Effect.flip(session.abort), Effect.flip(session.abort)], {
      concurrency: "unbounded",
    }).pipe(Effect.forkChild({ startImmediately: true }));
    yield* TestClock.adjust("3 seconds");
    assert.lengthOf(yield* Fiber.join(stops), 2);
    assert.strictEqual(aborts, 1);

    yield* session.send({ prompt: "next", images: [] }, yes);
    fake.override.abort = async () => void aborts++;
    yield* session.abort;
    assert.strictEqual(aborts, 2);
  }).pipe(Effect.scoped),
);

it.effect("names a command by the tool call that started it", () =>
  Effect.gen(function* () {
    const { fake, session } = yield* openSession();
    fake.override.tasks = async () => [
      shell("0"),
      shell("1", { executionMode: "sync" }),
      shell("2", { attachmentMode: "detached", executionMode: "sync" }),
      shell("3", { status: "completed" }),
    ];
    const run = (toolCallId: string, toolName: string, content: string) => {
      fake.emit(fakeSdkEvent("tool.execution_start", { toolCallId, toolName }));
      fake.emit(
        fakeSdkEvent("tool.execution_complete", { toolCallId, success: true, result: { content } }),
      );
    };
    run("call-0", "powershell", "<command started in background with shellId: 0>");
    run("call-9", "read_powershell", "<command with shellId: 2 is still running>");
    // Another command can print what Copilot said about the first.
    run("call-1", "powershell", "<command started in background with shellId: 0>");

    const { commands, foreground } = yield* session.tasks;
    assert.deepEqual(
      commands.map(({ id, shellId, isDetached }) => [id, shellId, isDetached]),
      [
        ["call-0", "0", false],
        ["2", "2", true],
      ],
    );
    assert.deepEqual(
      foreground.map(({ shellId }) => shellId),
      ["1"],
    );
  }).pipe(Effect.scoped),
);

it.effect("goes on listing a stopped command until all it started has ended", () =>
  Effect.gen(function* () {
    let isEnded = false;
    const { fake, session } = yield* openSession({
      connection: { endShells: () => Effect.sync(() => isEnded) },
    });
    fake.override.tasks = async () => [shell("a")];
    const { commands } = yield* session.tasks;
    // Copilot no longer lists it, but what it started is still there.
    fake.override.tasks = async () => [];

    assert.deepEqual(yield* session.stopCommands(commands), commands);
    assert.deepEqual(fake.calls, ["cancel-task:a"]);
    const left = (yield* session.tasks).commands;
    assert.deepEqual(left, [{ ...commands[0]!, isDetached: true }]);
    isEnded = true;
    assert.deepEqual(yield* session.stopCommands(left), []);
    assert.deepEqual((yield* session.tasks).commands, []);
  }).pipe(Effect.scoped),
);

it.effect("looks again when a command ends just after it was stopped", () =>
  Effect.gen(function* () {
    const { fake, session } = yield* openSession();
    const lists = [[shell("a")], [shell("a")], [shell("a")], []];
    fake.override.tasks = async () => lists.shift() ?? [];
    const { commands } = yield* session.tasks;
    const stopping = yield* session
      .stopCommands(commands)
      .pipe(Effect.forkChild({ startImmediately: true }));
    yield* TestClock.adjust("250 millis").pipe(Effect.repeat({ times: 1 }));
    assert.deepEqual(yield* Fiber.join(stopping), []);
  }).pipe(Effect.scoped),
);

it.effect("gives up on commands that cannot be stopped, within the server's 15 seconds", () =>
  Effect.gen(function* () {
    const { fake, session } = yield* openSession({
      connection: { endShells: () => Effect.as(Effect.sleep("5 seconds"), true) },
    });
    fake.override.tasks = async () => [shell("a")];
    const { commands } = yield* session.tasks;
    fake.override.tasks = hang;
    fake.override.cancelTaskById = hang;
    const stopping = yield* session
      .stopCommands(commands)
      .pipe(Effect.forkChild({ startImmediately: true }));
    // One second at a time, because each step sets its own limit once the one before it is over.
    yield* TestClock.adjust("1 second").pipe(Effect.repeat({ times: 9 }));
    assert.deepEqual(stopping.pollUnsafe(), Exit.succeed(commands));
  }).pipe(Effect.scoped),
);

it.effect("ends the reply and its commands before Copilot, and leaves detached ones", () =>
  Effect.gen(function* () {
    const ended: Array<number> = [];
    const order: Array<string> = [];
    const { fake, connection, session, inbox } = yield* openSession({
      connection: {
        endShells: (shells) =>
          Effect.sync(() => {
            ended.push(...shells.map(({ pid }) => pid));
            return true;
          }),
        client: { stop: async () => void order.push("stop") },
      },
    });
    let tasks: ReadonlyArray<CopilotSdkTask> = [
      shell("a"),
      shell("d", { attachmentMode: "detached" }),
    ];
    fake.override.tasks = async () => tasks;
    fake.override.cancelTaskById = async (id) => {
      order.push(`cancel:${id}`);
      tasks = tasks.filter((task) => task.id !== id);
      return true;
    };
    fake.override.abort = async () => void order.push("abort");
    yield* session.send({ prompt: "go", images: [] }, yes);
    const invoked = Promise.withResolvers<void>();
    fake.override.invokeCommand = () => {
      invoked.resolve();
      return hang();
    };
    const running = yield* messages.command(session, yes).pipe(Effect.forkChild);
    yield* Effect.promise(() => invoked.promise);

    yield* connection.close;
    yield* connection.close;

    assert.deepEqual(order, ["abort", "cancel:a", "stop"]);
    assert.deepEqual(ended, ["a".charCodeAt(0)]);
    assert.isUndefined(yield* Fiber.join(running));
    const late = yield* Effect.flip(session.history);
    assert.strictEqual(late._tag, "CopilotProcessLostError");
    assert.strictEqual(late.message, "Copilot was closed.");
    fake.emit(fakeSdkEvent("session.idle"), session.sessionId);
    assert.deepEqual(inbox, []);
  }).pipe(Effect.scoped),
);

it.effect("forces Copilot to end when it does not end by itself", () =>
  Effect.gen(function* () {
    let isForced = false;
    const { connection } = yield* openSession({
      connection: {
        client: {
          stop: hang,
          forceStop: async () => {
            isForced = true;
          },
        },
      },
    });
    const closing = yield* connection.close.pipe(Effect.forkChild({ startImmediately: true }));
    yield* TestClock.adjust("1 second").pipe(Effect.repeat({ times: 9 }));
    yield* Fiber.join(closing);
    assert.isTrue(isForced);
  }).pipe(Effect.scoped),
);

it.effect("rewinds and forks to just after a turn, and only to one the session has", () =>
  Effect.gen(function* () {
    const fake = makeFakeSdkClient();
    fake.remember("source", [
      userMessage("u1"),
      withEventId("a1", sdkEvent("assistant.turn_end", { turnId: "0" })),
      userMessage("u2"),
    ]);
    const connection = yield* connect(fake);
    const ids = (events: ReadonlyArray<SessionEvent>) => events.map(({ id }) => id);

    // A fork needs no open session.
    const forked = yield* connection.fork("source", "u1");
    assert.deepEqual(ids(yield* connection.history(forked)), ["u1", "a1"]);
    assert.strictEqual(yield* connection.fork("source", "u2"), "copilot-session-2");
    const missing = yield* Effect.flip(connection.fork("source", "gone"));
    assert.strictEqual(missing._tag, "CopilotTurnMissingError");
    assert.deepEqual(fake.calls, ["fork:source:u2", "fork:source:"]);

    const session = yield* connection.resume("source", sessionOptions());
    fake.calls.length = 0;
    assert.deepEqual(ids(yield* session.rewindTo("u2")), ["u1", "a1", "u2"]);
    const gone = yield* Effect.flip(session.rewindTo("gone"));
    assert.strictEqual(gone.message, "Copilot session source has no turn gone.");
    assert.deepEqual(fake.calls, []);
    assert.deepEqual(ids(yield* session.rewindTo("u1")), ["u1", "a1"]);
    assert.deepEqual(fake.calls, ["truncate:u2"]);
  }).pipe(Effect.scoped),
);

it.effect("tells a compaction with nothing to do from one that failed", () =>
  Effect.gen(function* () {
    const { fake, session } = yield* openSession();
    assert.strictEqual(yield* session.compact, "compacted");
    fake.override.compact = async () => {
      throw new Error("Request history.compact failed with message: Nothing to compact.");
    };
    assert.strictEqual(yield* session.compact, "nothing-to-compact");
    fake.override.compact = async () => ({ success: false });
    assert.include((yield* Effect.flip(session.compact)).message, "could not compact");
  }).pipe(Effect.scoped),
);

it.effect("fails to stop an agent Copilot does not report as cancelled", () =>
  Effect.gen(function* () {
    const { fake, session } = yield* openSession();
    yield* session.stopAgent("task-1");
    fake.override.cancelTask = async () => false;
    assert.include((yield* Effect.flip(session.stopAgent("done"))).message, "no running task");
  }).pipe(Effect.scoped),
);

it.effect("answers the commands T3 Code owns without running them in Copilot", () =>
  Effect.gen(function* () {
    const { fake, session } = yield* openSession();
    for (const [name, input, answer] of [
      ["Allow-All", "off", "Permissions menu"],
      ["yolo", undefined, "Nothing was changed"],
      ["plan", "add a page", "Use Plan mode in the composer"],
      ["fleet", "go", "did not run this"],
      ["every", "list", "3: say hi"],
      ["loop", "5m say hi", "did not schedule this"],
      ["after", "cancel #3", "Stopped schedule 3."],
      ["after", "stop 4", "There is no schedule 4."],
      ["reset-allowed-tools", undefined, "Cleared this session's Always allow answers."],
    ] as const) {
      const outcome = yield* session.runCommand(name, input, yes);
      assert.include(outcome?.type === "answer" ? outcome.text : "", answer);
    }
    assert.deepEqual(fake.calls, ["stop-schedule:3", "stop-schedule:4", "reset-approvals"]);
  }).pipe(Effect.scoped),
);

it.effect("runs a command Copilot has, and says what came of it", () =>
  Effect.gen(function* () {
    const { fake, session } = yield* openSession({
      savedSandbox: { enabled: true },
      commands: ["usage", "grilling", "model", "sandbox", "autopilot", "compact"].map((name) => ({
        name,
        description: "",
      })),
    });
    const run = (name: string, result: CopilotSdkCommandResult, input?: string) => {
      fake.override.invokeCommand = async () => result;
      return session.runCommand(name, input, yes);
    };
    const prompt = { kind: "agent-prompt", prompt: "Expanded.", displayPrompt: "/x" } as const;

    assert.deepEqual(yield* run("usage", { kind: "text", text: "Used." }), {
      type: "answer",
      text: "Used.",
    });
    assert.deepEqual(yield* run("grilling", prompt), { type: "prompt", prompt: "Expanded." });
    assert.deepEqual(yield* run("model", { kind: "set-model", model: "model-b" }), {
      type: "model",
      model: "model-b",
      text: undefined,
    });
    assert.deepEqual(yield* run("nonsense", prompt), { type: "unknown" });
    // Copilot saves this setting without changing the open session.
    assert.deepEqual(
      yield* run("sandbox", { kind: "text", text: "On.", runtimeSettingsChanged: true }),
      { type: "answer", text: "On.\n\nCopilot's sandbox is on in this thread." },
    );
    const autopilot = yield* run(
      "autopilot",
      { ...prompt, mode: "autopilot", notice: "Up to 5 rounds." },
      "do it",
    );
    assert.match(autopilot?.type === "prompt" ? autopilot.notice! : "", /5 rounds.*stays on/s);
    assert.strictEqual(yield* session.mode, "autopilot");
    assert.deepEqual(yield* session.runCommand("skills", "reload", yes), {
      type: "answer",
      text: "Reloaded skills.",
    });

    let isStopped = false;
    fake.override.invokeCommand = async () => {
      isStopped = true;
      throw new Error("Compaction was cancelled.");
    };
    assert.isUndefined(yield* session.runCommand("compact", undefined, () => !isStopped));
  }).pipe(Effect.scoped),
);

it.effect("runs in the sandbox the user saved", () =>
  Effect.gen(function* () {
    const rules = { userPolicy: { network: { allowOutbound: false } } };
    // Opening with it off fails where an organization requires the sandbox.
    for (const enabled of [true, false]) {
      const savedSandbox = { enabled, ...rules };
      const fake = makeFakeSdkClient({ savedSandbox });
      yield* (yield* connect(fake)).open(sessionOptions());
      assert.strictEqual(fake.calls.includes("sandbox:false"), !enabled);
      assert.deepEqual(
        fake.sessionConfig().permissions?.sandbox,
        enabled ? savedSandbox : undefined,
      );
    }
  }).pipe(Effect.scoped),
);

it.effect("keeps a thread's own sandbox choice when Copilot forgets it", () =>
  Effect.gen(function* () {
    const fake = makeFakeSdkClient();
    let canEnable = true;
    let sandbox = { enabled: false, sessionChoice: false };
    let restored: Array<string> = [];
    fake.override.sandboxState = async () => sandbox;
    fake.override.invokeCommand = async (name, input) => {
      restored.push(`${name} ${input}`);
      sandbox = { enabled: canEnable && input === "enable session", sessionChoice: true };
      return { kind: "text", text: "ok" };
    };
    const on = <A, E, R>(thread: string, effect: Effect.Effect<A, E, R>) =>
      Effect.provideService(effect, AgentScopeThreadId, thread);
    const restoredBy = <A, E, R>(opening: Effect.Effect<A, E, R>) => {
      restored = [];
      sandbox = { enabled: false, sessionChoice: false };
      return opening.pipe(Effect.map(() => restored));
    };
    const choose = (sessionOverride: boolean | null) =>
      fake.emit(fakeSdkEvent("session.sandbox_state_changed", { sessionOverride }));

    const work = yield* on("sandbox-thread", connect(fake, { instanceId: "sandbox" }));
    const { sessionId } = yield* work.open(sessionOptions());
    choose(true);

    assert.deepEqual(yield* restoredBy(work.resume(sessionId, sessionOptions())), [
      "sandbox enable session",
    ]);
    // `/clear`, or a session Copilot could not load.
    assert.deepEqual(yield* restoredBy(work.open(sessionOptions())), ["sandbox enable session"]);
    const forked = yield* work.fork(sessionId);
    const other = yield* on("other-thread", connect(fake, { instanceId: "sandbox" }));
    assert.deepEqual(yield* restoredBy(other.resume(forked, sessionOptions())), [
      "sandbox enable session",
    ]);
    // The choice was made for one Copilot account, not for the thread under another.
    const home = yield* on("sandbox-thread", connect(fake, { instanceId: "sandbox-home" }));
    assert.deepEqual(yield* restoredBy(home.open(sessionOptions())), []);

    canEnable = false;
    const failure = yield* restoredBy(Effect.flip(work.open(sessionOptions())));
    assert.deepEqual(failure, ["sandbox enable session"]);
    canEnable = true;
    yield* restoredBy(work.open(sessionOptions()));
    choose(null);
    assert.deepEqual(yield* restoredBy(work.open(sessionOptions())), []);
  }).pipe(Effect.scoped),
);

it.effect("says once per thread that Copilot does not trust the folder", () =>
  Effect.gen(function* () {
    const fake = makeFakeSdkClient();
    const connection = yield* connect(fake, {
      client: {
        createSession: async (config) => ({
          ...(await fake.client.createSession(config)),
          untrusted: true,
        }),
      },
    }).pipe(Effect.provideService(AgentScopeThreadId, "untrusted-thread"));
    const first = yield* connection.open(sessionOptions());
    const second = yield* connection.open(sessionOptions());

    assert.isTrue(first.takeUntrustedNotice());
    assert.isFalse(first.takeUntrustedNotice());
    assert.isFalse(second.takeUntrustedNotice());
  }).pipe(Effect.scoped),
);
