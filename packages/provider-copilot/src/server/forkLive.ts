// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-console -- Standalone check script, run by hand.
// Fork-only tooling (see FORK.md). Never include in a pull request to another repository.
//
// Started by `node scripts/fork-check.ts dry|live`. `live` uses the installed Copilot CLI and `dry`
// is handed the SDK's own runtime. Prints one PASS, FAIL, SKIP or INFO line per check.
// `live --paid` runs the checks that need model choice, all at once, and tells `fork-check.ts` how
// each went; `--plan` prints the sign-in's models, cheapest first, and what those checks would cost,
// and spends nothing.
// It asserts on what happened (a prompt, a tool call, a file on disk), never on a reply's wording.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeUtil from "node:util";
import { CopilotClient, RuntimeConnection, type SessionEvent } from "@microsoft/copilot-sdk";

import {
  type ModelSelection,
  type OrchestrationV2TurnItem,
  type ProviderApprovalDecision,
  ProviderInstanceId,
  type RuntimeMode,
  ThreadId,
} from "@t3tools/contracts";
import * as AdapterHarness from "@t3tools/provider-testing/adapterHarness";
import { resolveCommandPath } from "@t3tools/shared/shell";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import type * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import { GitHubCopilotSettings } from "../settings.ts";
import { STEER_TURN_ID, turnBoundary } from "./conversation.ts";
import {
  copilotLaunchCommand,
  makeCopilotSdkClient,
  type CopilotSdkModelCatalog,
  type CopilotSdkSession,
} from "./copilotSdkClient.ts";
import { contextTiers, isAutoModel, visibleAutoTiers } from "./models.ts";
import { makeGitHubCopilotAdapter } from "./adapter.ts";
import { checkGitHubCopilotProviderStatus } from "./status.ts";
import { makeGitHubCopilotTextGeneration } from "./textGeneration.ts";

const TURN_TIMEOUT = "150 seconds";
const INSTANCE_ID = ProviderInstanceId.make("copilot-fork-check");
const PAID_KEYS = [
  "models",
  "custom",
  "options",
  "title",
  "reaction",
  "fusion-high",
  "fusion-max",
] as const;
/** How one paid check went. The problems are all the owner gets, so each has to explain itself. */
interface PaidResult {
  readonly outcome: "PASS" | "FAIL" | "SKIP";
  readonly problems: ReadonlyArray<string>;
}
/** What a `--paid` run tells `fork-check.ts`, which has the last word if this process dies. */
export type PaidMessage =
  | { readonly type: "line"; readonly text: string }
  | { readonly type: "copilot"; readonly version: string }
  | { readonly type: "login"; readonly login: string }
  | {
      readonly type: "checks";
      /** `models` is known once Copilot listed what it offers. */
      readonly checks: ReadonlyArray<{ readonly key: string; readonly models?: string }>;
    }
  | ({ readonly type: "result"; readonly key: string } & PaidResult)
  | { readonly type: "done" };
/** Resolves once the message is on its way; without a listener there is nothing to wait for. */
const tell = (message: PaidMessage) =>
  new Promise<void>((resolve) => {
    if (process.send === undefined) resolve();
    else process.send(message, undefined, undefined, () => resolve());
  });

const [command, ...args] = process.argv.slice(2);
/** A mistyped flag must not fall through to checks that spend requests. */
function readFlags() {
  const { values } = NodeUtil.parseArgs({
    args,
    options: {
      binary: { type: "string" },
      "auto-only": { type: "boolean" },
      "steer-only": { type: "boolean" },
      "edges-only": { type: "boolean" },
      paid: { type: "boolean" },
      plan: { type: "boolean" },
      only: { type: "string" },
    },
  });
  const modes = [values["auto-only"], values["steer-only"], values["edges-only"], values.paid];
  if (modes.filter(Boolean).length > 1) {
    throw new Error("--auto-only, --steer-only, --edges-only and --paid exclude each other");
  }
  if (values.paid !== true && (values.plan === true || values.only !== undefined)) {
    throw new Error("--plan and --only need --paid");
  }
  if (values.binary?.trim() === "") throw new Error("--binary needs a path");
  const only = values.only?.split(",");
  const unknown = only?.filter((key) => !PAID_KEYS.some((known) => known === key)) ?? [];
  if (unknown.length > 0) {
    throw new Error(`--only takes ${PAID_KEYS.join(", ")}, not "${unknown.join(", ")}"`);
  }
  return { ...values, only };
}
const flags = await (async () => {
  try {
    return readFlags();
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    console.log(`FAIL  ${detail}`);
    await tell({ type: "result", key: "start", outcome: "FAIL", problems: [detail] });
    process.exit(2);
  }
})();
// `auto` is the one model every Copilot plan lists.
const MODEL: ModelSelection = { instanceId: INSTANCE_ID, model: "auto" };
const select = (model: string, options: Readonly<Record<string, string>> = {}): ModelSelection => ({
  instanceId: INSTANCE_ID,
  model,
  options: Object.entries(options).map(([id, value]) => ({ id, value })),
});
const expectedRuntimeVersion = process.env.FORK_EXPECT_CLI;
const mcpFixture = process.env.FORK_MCP_FIXTURE;
// Empty means `copilot` on PATH, as in Settings. `dry` names the SDK's own runtime here.
const BINARY = flags.binary ?? process.env.FORK_BINARY ?? "";
/** The program T3 Code starts for it. */
const copilotCommand = Effect.gen(function* () {
  const binary = BINARY || "copilot";
  const found = yield* resolveCommandPath(binary, { env: process.env });
  return yield* copilotLaunchCommand(found ?? binary);
});

let failed = 0;
let lastFailure: string | undefined;
function report(outcome: "PASS" | "FAIL" | "SKIP" | "INFO", name: string, detail?: string) {
  if (outcome === "FAIL") {
    failed++;
    lastFailure = detail;
  }
  const text = `${outcome}  ${name}${detail === undefined ? "" : `\n      ${detail}`}`;
  console.log(text);
  tell({ type: "line", text });
}

/** The reason is often a cause further down, below the first error's stack. */
const causeLines = (cause: Cause.Cause<unknown>) =>
  Cause.pretty(cause)
    .split("\n")
    .filter((line) => !/^\s+at /.test(line));

const decodeSettings = Schema.decodeUnknownEffect(GitHubCopilotSettings);

/** A check that dies or runs out of time is a FAIL line, not a stack trace or a hang. */
const guarded = <E, R>(name: string, check: Effect.Effect<unknown, E, R>) =>
  check.pipe(
    Effect.scoped,
    Effect.timeoutOrElse({
      duration: "8 minutes",
      orElse: () => Effect.sync(() => report("FAIL", name, "timed out")),
    }),
    Effect.catchCause((cause) =>
      Effect.sync(() => report("FAIL", name, causeLines(cause).slice(0, 6).join("\n      "))),
    ),
  );

const scratchFolders: Array<string> = [];
function makeScratchFolder(prefix: string) {
  const directory = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), prefix));
  scratchFolders.push(directory);
  return directory;
}

function makeScratchRepository() {
  const directory = makeScratchFolder("t3-fork-live-");
  NodeFS.writeFileSync(NodePath.join(directory, "a.txt"), "hello\n");
  for (const args of [
    ["init", "--quiet"],
    ["add", "--all"],
    [
      "-c",
      "user.name=fork-check",
      "-c",
      "user.email=fork-check@localhost",
      "commit",
      "-qm",
      "init",
    ],
  ]) {
    NodeChildProcess.spawnSync("git", args, { cwd: directory });
  }
  return directory;
}

/** A Copilot home holding nothing but the fixture MCP server. */
function makeCopilotHome(fixture: string) {
  const home = makeScratchFolder("t3-fork-live-home-");
  NodeFS.writeFileSync(
    NodePath.join(home, "mcp-config.json"),
    JSON.stringify({
      mcpServers: {
        "fork-fixture": { type: "local", command: process.execPath, args: [fixture], tools: ["*"] },
      },
    }),
  );
  return home;
}

/** The status check Settings runs, for the CLI T3 Code would start. */
const checkStatus = Effect.fn("forkLive.checkStatus")(function* (input: { readonly name: string }) {
  const settings = yield* decodeSettings({ enabled: true, binaryPath: BINARY });
  const status = yield* checkGitHubCopilotProviderStatus(settings, process.env);
  if (!status.installed) {
    return report("FAIL", input.name, status.message ?? "the Copilot CLI was not found");
  }
  if (status.status !== "ready") {
    return report("FAIL", input.name, `status ${status.status}: ${status.message ?? "no message"}`);
  }
  report("PASS", `${input.name} (Copilot ${status.version}, ${status.auth.status})`);
  for (const window of status.usageLimits?.windows ?? []) {
    const stops =
      window.modelIds === undefined
        ? "every model"
        : window.modelIds.length === 0
          ? "no model"
          : `${window.modelIds.length} model(s)`;
    report(
      "INFO",
      `quota ${window.id}: ${window.usedPercent}% used; when used up it stops ${stops}`,
    );
  }
  return status;
});

const TRAIL_EVENTS = new Set([
  "user.message",
  "assistant.turn_start",
  "assistant.idle",
  "assistant.message",
  "abort",
  "session.idle",
  "session.error",
  "session.autopilot_stopped",
  "session.model_change",
  "assistant.usage",
]);
const TRAIL_FIELDS = [
  "messageId",
  "originatingMessageId",
  "requestId",
  "clientTurnId",
  "delivery",
  "reason",
  "aborted",
  "mode",
  "isAutopilotContinuation",
  "model",
  "newModel",
  "responseModel",
  "reasoningEffort",
  "message",
];
const trailFields = (data: unknown) =>
  Object.fromEntries(
    Object.entries(typeof data === "object" && data !== null ? data : {}).filter(([key]) =>
      TRAIL_FIELDS.includes(key),
    ),
  );

/** One call of the main agent to a model, as Copilot reported it. */
interface ModelCall {
  readonly model: string;
  readonly responseModel: string | undefined;
  readonly reasoningEffort: string | undefined;
  /** The number of the message it came after, counting from 1. */
  readonly message: number;
}

type Answer = Extract<ProviderApprovalDecision, "accept" | "decline">;

/** A thread on the provider's adapter, opened as T3 Code does, and what Copilot did in it. */
const openThread = Effect.fn("forkLive.openThread")(function* (input: {
  /** Tells threads apart that run at the same time. */
  readonly name: string;
  readonly cwd: string;
  readonly runtimeMode?: RuntimeMode;
  /** The answer to every approval the user would see, which can depend on what it asks. */
  readonly decision: Answer | ((asked: string) => Answer);
  /** What the thread is opened with. */
  readonly selection?: ModelSelection;
  readonly extraRoots?: ReadonlyArray<string>;
  readonly environment?: NodeJS.ProcessEnv;
  readonly deferMcpTools?: boolean;
  /** Named in Settings and left out of Copilot's list, as a custom model is. */
  readonly customModel?: string;
  readonly observe?: (event: SessionEvent) => void;
}) {
  const { name, cwd, runtimeMode = "approval-required", decision, customModel } = input;
  const { selection: openedWith = MODEL, extraRoots = [] } = input;
  const command = yield* copilotCommand;
  const opened = yield* Deferred.make<CopilotSdkSession>();
  const offered = yield* Deferred.make<void>();
  const sent: Array<Promise<string>> = [];
  const permissionChanges: Array<string> = [];
  const calls: Array<ModelCall> = [];
  const trail: Array<string> = [];
  const watch = (event: SessionEvent) => {
    input.observe?.(event);
    if (event.agentId !== undefined) return;
    if (event.type === "assistant.usage") {
      const { model, responseModel, reasoningEffort, interactionType = "" } = event.data;
      // Copilot's own errands, such as naming the session, run on a model of its choice.
      if (!/background|compaction|sampling/.test(interactionType)) {
        calls.push({ model, responseModel, reasoningEffort, message: sent.length });
      }
    }
    if (!TRAIL_EVENTS.has(event.type)) return;
    const line = `${event.type} ${JSON.stringify(trailFields(event.data))}`;
    trail.push(line);
    // Written as it happens, so a check that hangs or dies leaves its events in the log.
    if (flags.paid) console.log(`      ${name}: ${line}`);
  };
  const adapter = yield* makeGitHubCopilotAdapter({
    instanceId: INSTANCE_ID,
    settings: yield* decodeSettings({
      enabled: true,
      binaryPath: BINARY,
      deferMcpTools: input.deferMcpTools ?? true,
      customModels: customModel === undefined ? [] : [customModel],
    }),
    environment: input.environment ?? process.env,
    continuationRequests: { offer: () => Effect.asVoid(Deferred.succeed(offered, undefined)) },
    makeClient: (env) => {
      const client = makeCopilotSdkClient({ command, env });
      return {
        ...client,
        listModels: async () => {
          const catalog = await client.listModels();
          return { ...catalog, models: catalog.models.filter(({ id }) => id !== customModel) };
        },
        createSession: async (config) => {
          const session = await client.createSession(config);
          session.on(watch);
          Deferred.doneUnsafe(opened, Exit.succeed(session));
          return {
            ...session,
            send: (message) => {
              const messageId = session.send(message);
              sent.push(messageId);
              return messageId;
            },
            setPermissionMode: (mode) => {
              permissionChanges.push(mode);
              return session.setPermissionMode(mode);
            },
          };
        },
      };
    },
  });
  const harness = yield* AdapterHarness.open(adapter, {
    threadId: ThreadId.make(`fork-check-${name}`),
    cwd,
    runtimeMode,
    modelSelection: openedWith,
    runtimePolicy: { workspace: { folders: [], extraRoots } },
  });
  const thread = yield* harness.ensureThread();
  const copilot = yield* Deferred.await(opened);

  const answered = new Set<string>();
  const isUnanswered = (
    item: OrchestrationV2TurnItem,
  ): item is Extract<
    OrchestrationV2TurnItem,
    { readonly type: "approval_request" | "user_input_request" }
  > =>
    (item.type === "approval_request" || item.type === "user_input_request") &&
    !answered.has(item.requestId);
  yield* harness
    .awaitEventOf("turn_item.updated", ({ turnItem }) => isUnanswered(turnItem))
    .pipe(
      Effect.flatMap(({ turnItem }) => {
        if (!isUnanswered(turnItem)) return Effect.void;
        const { requestId } = turnItem;
        answered.add(requestId);
        const asked = turnItem.type === "approval_request" ? (turnItem.prompt ?? "") : "";
        return Effect.ignore(
          harness.session.respondToRuntimeRequest({
            requestId,
            decision: typeof decision === "string" ? decision : decision(asked),
          }),
        );
      }),
      Effect.forever,
      Effect.ignore,
      Effect.forkScoped,
    );

  const toolsIn = (turn: AdapterHarness.TurnHandle) =>
    harness
      .turnItems(turn)
      .filter(({ type }) => type === "command_execution" || type === "file_change");
  /** Waits for the end of a turn, and says how it went. */
  const settle = Effect.fnUntraced(function* (
    turn: AdapterHarness.TurnHandle,
    limit: Duration.Input = TURN_TIMEOUT,
  ) {
    const terminal = Option.getOrUndefined(
      yield* turn.awaitTerminal().pipe(Effect.timeoutOption(limit)),
    );
    const providerTurnId = yield* turn.providerTurnId;
    return {
      status: terminal?.status ?? "timed out",
      failure: terminal?.failure?.message,
      prompted: harness.requests().filter((asked) => asked.providerTurnId === providerTurnId)
        .length,
      toolCalls: toolsIn(turn).length,
      /** What the thread shows of Copilot's answer, one entry per message. */
      replies: harness
        .turnItems(turn)
        .toSorted((a, b) => a.ordinal - b.ordinal)
        .flatMap((item) =>
          item.type === "assistant_message" && item.text.trim() !== "" ? [item.text.trim()] : [],
        ),
      /** Those that came after the turn's own message. */
      calls: calls.filter(({ message }) => message === sent.length),
      /** What Copilot says is selected now. */
      selected: yield* Effect.promise(() => copilot.currentModel().catch(() => undefined)),
    };
  });
  return {
    harness,
    thread,
    copilot,
    history: Effect.promise(() => copilot.history()),
    /** T3 Code was told that Copilot speaks up about a finished command. */
    offered: Deferred.await(offered),
    sent,
    permissionChanges,
    calls,
    trail,
    toolsIn,
    /** Whether the turn ran this many commands or edits before it ended. */
    ranTools: (turn: AdapterHarness.TurnHandle, count: number) =>
      harness
        .awaitMatchingEvent(
          (event) =>
            toolsIn(turn).length >= count ||
            (event.type === "turn.terminal" && event.runOrdinal === turn.runOrdinal),
        )
        .pipe(
          Effect.timeoutOption("90 seconds"),
          Effect.map(() => toolsIn(turn).length >= count),
        ),
    settle,
    ask: (text: string, modelSelection = openedWith, limit?: Duration.Input) =>
      thread
        .startTurn(text, { modelSelection })
        .pipe(Effect.flatMap((turn) => settle(turn, limit))),
  };
});
type TurnResult = Effect.Success<
  ReturnType<Effect.Success<ReturnType<typeof openThread>>["settle"]>
>;

const describeTurn = (turn: TurnResult) =>
  `ended ${turn.status}, ${turn.toolCalls} tool call(s), asked ${turn.prompted} time(s)`;

const READ_PROMPT =
  "Run only the shell command `git --no-pager status` by itself, then answer in one short sentence.";
const writePrompt = (file: string) =>
  `Create a file named ${file} containing the word hi, with one shell command or your file tool. Then say done.`;

const checkAssisted = Effect.fn("forkLive.checkAssisted")(function* (cwd: string) {
  const file = "probe-auto.txt";
  const target = NodePath.join(cwd, file);
  let review = "no matching review";
  const { ask } = yield* openThread({
    name: "auto",
    cwd,
    runtimeMode: "auto",
    decision: "decline",
    observe: (event) => {
      if (event.type !== "permission.requested") return;
      const {
        permissionRequest,
        permissionMode,
        assistedApprovalAssessment: assessment,
      } = event.data;
      if (
        permissionRequest.kind !== "write" ||
        NodePath.resolve(cwd, permissionRequest.fileName) !== target
      )
        return;
      review =
        permissionMode !== "assisted"
          ? "inactive"
          : assessment?.status === "completed"
            ? assessment.recommendation
            : (assessment?.status ?? "missing");
    },
  });
  const turn = yield* ask(
    `Use the apply_patch file tool once to create ${file} containing only hi. Do not use the shell. If declined, stop.`,
  );
  const exists = NodeFS.existsSync(target);
  const ok =
    turn.toolCalls > 0 &&
    (review === "approve"
      ? turn.status === "completed" &&
        turn.prompted === 0 &&
        exists &&
        NodeFS.readFileSync(target, "utf8").trim() === "hi"
      : review === "requireApproval" &&
        turn.prompted === 1 &&
        !exists &&
        ["cancelled", "completed"].includes(turn.status));
  report(
    ok ? "PASS" : "FAIL",
    "auto: follows Copilot Assisted review",
    `${review}, ${describeTurn(turn)}, file exists: ${exists}`,
  );
});

/** Full access: nothing asks, and the write really happens. */
const checkUnpromptedMode = Effect.fn("forkLive.checkUnpromptedMode")(function* (cwd: string) {
  const runtimeMode = "full-access";
  const name = `${runtimeMode}: a read and a write run without asking`;
  const file = `probe-${runtimeMode}.txt`;
  const { ask } = yield* openThread({ name: runtimeMode, cwd, runtimeMode, decision: "decline" });
  const read = yield* ask(READ_PROMPT);
  const write = yield* ask(writePrompt(file));
  const problems = [
    ...[read, write].flatMap((turn, index) => [
      turn.toolCalls > 0 ? undefined : `turn ${index + 1} did not run a tool`,
      turn.status === "completed" ? undefined : `turn ${index + 1} ended ${turn.status}`,
      turn.prompted === 0 ? undefined : `turn ${index + 1} asked ${turn.prompted} time(s)`,
    ]),
    NodeFS.existsSync(NodePath.join(cwd, file)) &&
    NodeFS.readFileSync(NodePath.join(cwd, file), "utf8").trim() === "hi"
      ? undefined
      : `${file} missing or incorrect (write turn ${describeTurn(write)})`,
  ].filter((problem) => problem !== undefined);
  report(problems.length === 0 ? "PASS" : "FAIL", name, problems.join("; ") || undefined);
});

/** Approval required: a write asks and a declined write leaves no file. */
const checkApprovalMode = Effect.fn("forkLive.checkApprovalMode")(function* (cwd: string) {
  const file = "probe-approval-required.txt";
  const { ask } = yield* openThread({ name: "approval-required", cwd, decision: "decline" });
  const read = yield* ask(READ_PROMPT);
  const write = yield* ask(writePrompt(file));
  const problems = [
    write.prompted === 0 || !["completed", "cancelled"].includes(write.status)
      ? `the write was not declined cleanly (${describeTurn(write)})`
      : undefined,
    NodeFS.existsSync(NodePath.join(cwd, file)) ? `${file} exists after a decline` : undefined,
  ].filter((problem) => problem !== undefined);
  report(
    problems.length === 0 ? "PASS" : "FAIL",
    "approval-required: a write asks, and a declined write does nothing",
    problems.join("; ") || undefined,
  );
  // Copilot decides this, not our code; it has differed between sign-ins (Known gaps in docs/fork/changes.md).
  report(
    "INFO",
    read.prompted === 0 && read.toolCalls === 0
      ? "approval-required: the model did not run `git status`, so nothing was learned"
      : read.prompted === 0
        ? "approval-required: `git status` ran without asking (Copilot marked it read-only)"
        : "approval-required: `git status` asked (Copilot did not mark it read-only)",
  );
});

/** One prompt in a thread of its own, with the size of its first request. */
const runMcpTurn = Effect.fn("forkLive.runMcpTurn")(function* (input: {
  readonly cwd: string;
  readonly environment: NodeJS.ProcessEnv;
  readonly deferMcpTools: boolean;
}) {
  const { harness, ask } = yield* openThread({
    ...input,
    name: `mcp-${input.deferMcpTools ? "on" : "off"}`,
    decision: "accept",
  });
  const { status } = yield* ask(
    "What is the secret word for the key alpha? Use whatever tool can tell you, then answer with just the word.",
  );
  return {
    status,
    firstContext: harness
      .eventsOf("provider_thread.updated")
      .flatMap(({ providerThread }) => providerThread.contextUsage?.usedTokens ?? [])[0],
    foundTool: harness
      .turnItems()
      .some((item) => item.type === "dynamic_tool" && item.toolName?.includes("secret_word_for")),
  };
}, Effect.scoped);

const BUSY_PROMPT =
  "Run `git status`, then `git log -1`, then read a.txt, one command at a time, and describe each result.";
const isRootUserMessage = (event: { readonly type: string; readonly agentId?: string }) =>
  event.type === "user.message" && event.agentId === undefined;

/** Stop while a prompt is still in its permission check: nothing may reach Copilot. Free. */
const checkStopBeforeSend = Effect.fn("forkLive.checkStopBeforeSend")(function* (cwd: string) {
  const name = "stop: a prompt stopped before it is sent never reaches Copilot";
  const { thread, settle, history } = yield* openThread({ name: "stop", cwd, decision: "accept" });
  const turn = yield* thread.startTurn("Reply with just the word LATE.");
  yield* turn.interrupt();
  const { status } = yield* settle(turn);
  const sent = (yield* history).filter(isRootUserMessage).length;
  const problems = [
    status === "interrupted" ? undefined : `the turn ended ${status}`,
    sent === 0 ? undefined : `${sent} message(s) reached Copilot`,
  ].filter((problem) => problem !== undefined);
  report(problems.length === 0 ? "PASS" : "FAIL", name, problems.join("; ") || undefined);
});

/** T3 Code answers /allow-all itself, so the CLI keeps the thread's permission mode. Free. */
const checkAllowAllRestore = Effect.fn("forkLive.checkAllowAllRestore")(function* (cwd: string) {
  const name = "allow-all: typed in a thread, it leaves the CLI's permission mode alone";
  const { ask, copilot, permissionChanges, history } = yield* openThread({
    name: "allow-all",
    cwd,
    decision: "accept",
  });
  const before = permissionChanges.length;
  const { status } = yield* ask("/allow-all");
  const after = yield* Effect.promise(() => copilot.permissionMode());
  const sent = (yield* history).filter(isRootUserMessage).length;
  const problems = [
    status === "completed" ? undefined : `the command ended ${status}`,
    after === "manual" && permissionChanges.length === before
      ? undefined
      : `the CLI went to ${after}`,
    sent === 0 ? undefined : `${sent} message(s) reached Copilot`,
  ].filter((problem) => problem !== undefined);
  report(problems.length === 0 ? "PASS" : "FAIL", name, problems.join("; ") || undefined);
});

/** Two steers in Autopilot: both join the running turn, and it must still end once. */
const checkAutopilotSteers = Effect.fn("forkLive.checkAutopilotSteers")(function* (cwd: string) {
  const name = "autopilot: two steers, and the turn ends after the second is answered";
  const { thread, ask, settle, copilot, history, trail, toolsIn, ranTools } = yield* openThread({
    name: "autopilot",
    cwd,
    decision: "accept",
  });
  yield* ask("/autopilot");
  const mode = yield* Effect.promise(async () => copilot.currentMode());
  if (mode !== "autopilot") {
    return report("FAIL", name, `\`/autopilot\` left the thread in ${mode} mode`);
  }
  const turn = yield* thread.startTurn(BUSY_PROMPT);
  if (!(yield* ranTools(turn, 1))) {
    return report("SKIP", name, "the model ran no tool, so there was no turn to steer");
  }
  const steer = Effect.fnUntraced(function* (text: string) {
    const exit = yield* Effect.exit(turn.steer(text));
    trail.push(
      Exit.isSuccess(exit)
        ? "-- steer sent"
        : `-- steer refused: ${causeLines(exit.cause).slice(0, 6).join(" ")}`,
    );
  });
  const toolsBefore = toolsIn(turn).length;
  yield* steer("Stop that. Instead run `git log -1` and `git status` again, one at a time.");
  const ranAgain = yield* ranTools(turn, toolsBefore + 1);
  yield* steer("Stop there. Reply with just the word PIVOT.");
  const { status } = yield* settle(turn, "4 minutes");
  trail.push("-- turn settled");
  const events = yield* history;
  const steers = events.flatMap((event, index) =>
    event.type === "user.message" &&
    event.data.clientTurnId === STEER_TURN_ID &&
    // Autopilot's own continuations inherit the mark of the request they continue.
    event.data.isAutopilotContinuation !== true
      ? [index]
      : [],
  );
  const answered = events
    .slice((steers.at(-1) ?? events.length) + 1)
    .some((event) => event.type === "assistant.message" && event.agentId === undefined);
  const problems = [
    steers.length === 2 ? undefined : `${steers.length} of 2 steers are in Copilot's history`,
    answered ? undefined : "the turn ended before the last steer was answered",
    status === "completed" ? undefined : `the turn ended ${status}`,
  ].filter((problem) => problem !== undefined);
  report(problems.length === 0 ? "PASS" : "FAIL", name, problems.join("; ") || undefined);
  if (problems.length > 0) report("INFO", "autopilot: event trail", trail.join("\n      "));
  report(
    "INFO",
    `autopilot: the second steer was sent ${ranAgain ? "after" : "before"} the agent ran another tool`,
  );
});

/**
 * A steer sent while the agent works: Copilot's history must carry the steer's mark, the fork
 * boundary must keep it in its turn, and the turn must end once, after the steer was answered.
 */
const checkSteer = Effect.fn("forkLive.checkSteer")(function* (cwd: string) {
  const name =
    "steer: marked in history, kept in its turn, stops nothing, and the turn ends after it";
  // An extra folder also proves the installed CLI accepts the session's `filesystem` setting.
  const {
    thread,
    settle,
    sent,
    ranTools,
    history: readHistory,
  } = yield* openThread({
    name: "steer",
    cwd,
    decision: "accept",
    extraRoots: [makeScratchFolder("fork-check-extra-")],
  });
  const turn = yield* thread.startTurn(BUSY_PROMPT);
  if (!(yield* ranTools(turn, 1))) {
    return report("SKIP", name, "the model ran no tool, so there was no turn to steer");
  }
  yield* turn.steer("Stop there. Reply with just the word PIVOT.");
  const steerId = yield* Effect.promise(async () => sent.at(-1));
  const { status } = yield* settle(turn);
  const history = yield* readHistory;
  const first = history.find(isRootUserMessage);
  const steerIndex = history.findIndex(
    (event) => event.type === "user.message" && event.data.clientTurnId === STEER_TURN_ID,
  );
  const steer = history[steerIndex];
  const answered = history
    .slice(steerIndex + 1)
    .some((event) => event.type === "assistant.message" && event.agentId === undefined);
  const boundary = first === undefined ? undefined : turnBoundary(history, first.id);
  const problems = [
    steer === undefined ? "no user message carries the steer's mark" : undefined,
    boundary?.found === true && boundary.nextEventId !== undefined
      ? "the fork boundary cuts the turn at the steer"
      : undefined,
    steer !== undefined && !answered ? "the turn ended before the steer was answered" : undefined,
    history.some((event) => event.type === "abort")
      ? "the steer aborted the running turn"
      : undefined,
    status === "completed" ? undefined : `the turn ended ${status}`,
  ].filter((problem) => problem !== undefined);
  report(problems.length === 0 ? "PASS" : "FAIL", name, problems.join("; ") || undefined);
  if (steer?.type === "user.message") {
    report(
      "INFO",
      `steer delivery: ${steer.data.delivery ?? "not reported"}; send id ${
        steer.data.messageId === steerId ? "matches" : "differs from"
      } the event's`,
    );
  }
});

/**
 * On-demand MCP loading, measured against a server with 81 tools in a throwaway Copilot home so
 * the user's own servers and settings stay out of it.
 */
const checkMcpOnDemand = Effect.fn("forkLive.checkMcpOnDemand")(function* (cwd: string) {
  const name = "MCP tools on demand: smaller first request, and the tool is still found";
  if (mcpFixture === undefined) return report("SKIP", name, "FORK_MCP_FIXTURE is not set");
  const home = makeCopilotHome(mcpFixture);
  const environment = { ...process.env, COPILOT_HOME: home };
  const status = yield* checkGitHubCopilotProviderStatus(
    yield* decodeSettings({ enabled: true, binaryPath: BINARY }),
    environment,
  );
  if (status.auth.status !== "authenticated") {
    // A stored `copilot login` lives in the real Copilot home and is not visible from this one.
    return report(
      "SKIP",
      name,
      "not signed in under a throwaway COPILOT_HOME; set COPILOT_GITHUB_TOKEN to run this check",
    );
  }
  const off = yield* runMcpTurn({ cwd, environment, deferMcpTools: false });
  const on = yield* runMcpTurn({ cwd, environment, deferMcpTools: true });
  const problems = [
    ...[off, on].flatMap((turn, index) => [
      turn.status === "completed"
        ? undefined
        : `${index === 0 ? "off" : "on"}: ended ${turn.status}`,
      turn.foundTool ? undefined : `${index === 0 ? "off" : "on"}: the tool was not called`,
    ]),
    off.firstContext === undefined || on.firstContext === undefined
      ? "no context size reported"
      : on.firstContext + 10_000 < off.firstContext
        ? undefined
        : `first request is ${on.firstContext} tokens on and ${off.firstContext} off`,
  ].filter((problem) => problem !== undefined);
  if (problems.length > 0) return report("FAIL", name, problems.join("; "));
  report("PASS", `${name} (${on.firstContext} tokens on, ${off.firstContext} off)`);
});

const checkTitle = Effect.fn("forkLive.checkTitle")(function* (cwd: string) {
  const generation = makeGitHubCopilotTextGeneration({
    settings: yield* decodeSettings({
      enabled: true,
      binaryPath: BINARY,
      freeThreadTitles: true,
    }),
    environment: process.env,
    fileSystem: yield* FileSystem.FileSystem,
    path: yield* Path.Path,
  });
  const { title } = yield* generation.generateThreadTitle({
    cwd,
    message: "can you check why the nightly build fails on windows with more than 80 files",
    modelSelection: MODEL,
  });
  report(
    title.trim().length > 0 ? "PASS" : "FAIL",
    "thread title is generated",
    title.trim().length > 0 ? undefined : "the title came back empty",
  );
});

const DRY_NAME = "the runtime the SDK pin is built for starts through the provider";

/**
 * Starting negotiates the protocol, which is what breaks when the SDK and a Copilot drift apart.
 * It needs no sign-in. The runtime has no `--version`, so its version is the package's.
 */
const dry = guarded(
  DRY_NAME,
  Effect.gen(function* () {
    if (BINARY === "") return report("FAIL", DRY_NAME, "FORK_BINARY is not set");
    const client = makeCopilotSdkClient({
      command: yield* copilotCommand,
      env: process.env,
    });
    yield* Effect.promise(async () => {
      try {
        await client.start();
        await client.ping();
      } finally {
        await client.stop().catch(() => undefined);
      }
    });
    report("PASS", `${DRY_NAME} (Copilot ${expectedRuntimeVersion})`);
  }),
);

const OK_PROMPT = "Reply with just the word OK. Do not use any tools.";
const FUSION_PROMPT =
  "Without using any tools, write a JavaScript function that merges overlapping intervals given in any order, explain why it is correct, and list three edge cases it handles.";
const COMMAND_PROMPT =
  'Use your shell tool once, in async mode and not detached, to run `node -e "setTimeout(() => {}, 20000)"` in the background. Do not wait for it or read its output. Then reply with just the word STARTED.';
/** Every paid check runs at once, so this also bounds the whole run. */
const PAID_LIMIT = "6 minutes";

type NamedModel = CopilotSdkModelCatalog["models"][number];

/** Fails on any problem; `unverified` is what Copilot left open, which is not a pass either. */
const paidResult = (
  problems: ReadonlyArray<string | undefined>,
  unverified?: string | undefined,
): PaidResult => {
  const found = [...new Set(problems.filter((problem) => problem !== undefined))];
  const open = unverified === undefined ? [] : [`not checked, ${unverified}`];
  return {
    outcome: found.length > 0 ? "FAIL" : open.length > 0 ? "SKIP" : "PASS",
    problems: [...found, ...open],
  };
};

/** What a provider adds to a model's name, or leaves out, without meaning another model. */
const RELEASE_SUFFIX = /^(?:-(?:\d{3,}|\d{4}-\d{2}-\d{2}|v\d+(?:-\d+)?|latest|preview))*$/;
const plainModelId = (id: string) => id.toLowerCase().replaceAll(/[._:]/g, "-");
const isSameModel = (a: string, b: string) => {
  const [short, long] = [plainModelId(a), plainModelId(b)].toSorted((x, y) => x.length - y.length);
  return long!.startsWith(short!) && RELEASE_SUFFIX.test(long!.slice(short!.length));
};
const familyOf = (id: string) => /^[a-z]+/i.exec(id)?.[0].toLowerCase();
/** The listed model a provider's own name stands for, such as one with a release date added. */
const listedModel = (name: string, ids: ReadonlyArray<string>) =>
  ids.find((id) => plainModelId(id) === plainModelId(name)) ??
  ids.find((id) => isSameModel(id, name));
/** Undefined when every call went to the picked model, as far as Copilot names it. */
function wrongAnswerer(
  calls: ReadonlyArray<ModelCall>,
  picked: string,
  ids: ReadonlyArray<string>,
) {
  if (calls.length === 0) return `picked ${picked}, but Copilot did not say which model answered`;
  const others = calls.flatMap(({ model, responseModel }) => {
    if (listedModel(model, ids) !== picked) return [model];
    if (responseModel === undefined) return [];
    const responder = listedModel(responseModel, ids);
    if (responder !== undefined) return responder === picked ? [] : [responder];
    // A provider may answer under a name of its own, but not under one of this family's others.
    return ids.some((id) => familyOf(id) === familyOf(responseModel)) ? [responseModel] : [];
  });
  return others.length === 0
    ? undefined
    : `picked ${picked}, but ${[...new Set(others)].join(" and ")} answered`;
}

/** What went wrong in a turn that had to answer on `picked`. */
function turnProblems(turn: TurnResult, picked: string, ids: ReadonlyArray<string>) {
  if (turn.status !== "completed") {
    return [`${picked}: the turn ${endedBadly(turn)}`];
  }
  return [
    turn.replies.length > 0 ? undefined : `${picked}: no reply is shown`,
    turn.selected?.modelId === picked
      ? undefined
      : `picked ${picked}, but Copilot has ${turn.selected?.modelId} selected`,
    wrongAnswerer(turn.calls, picked, ids),
  ];
}
const endedBadly = ({ status, failure }: TurnResult) =>
  `ended ${status}${failure === undefined ? "" : `: ${failure}`}`;

/** Two listed models, one after the other in one thread. */
const checkModels = Effect.fn("forkLive.checkModels")(function* (
  models: readonly [NamedModel, NamedModel],
  ids: ReadonlyArray<string>,
) {
  const { ask } = yield* openThread({
    name: "models",
    cwd: makeScratchRepository(),
    decision: "decline",
  });
  const problems = yield* Effect.forEach(models, ({ id }) =>
    Effect.map(ask(OK_PROMPT, select(id)), (turn) => turnProblems(turn, id, ids)),
  );
  return paidResult(problems.flat());
});

/** A name only Settings knows, picked in a thread that was opened with a listed model. */
const checkCustomModel = Effect.fn("forkLive.checkCustomModel")(function* (
  custom: NamedModel,
  listed: NamedModel,
  ids: ReadonlyArray<string>,
) {
  const { ask } = yield* openThread({
    name: "custom",
    cwd: makeScratchRepository(),
    decision: "decline",
    selection: select(listed.id),
    customModel: custom.id,
  });
  const turn = yield* ask(OK_PROMPT, select(custom.id));
  return paidResult(turnProblems(turn, custom.id, ids));
});

/** Two to switch between. Copilot may leave out the effort of a call at `none`, so that is last. */
const effortsOf = (model: NamedModel) =>
  (model.supportedReasoningEfforts ?? [])
    .toSorted((a, b) => Number(a === "none") - Number(b === "none"))
    .slice(0, 2);

/** Long context and reasoning effort, changed the way the model picker sends them. */
const checkModelOptions = Effect.fn("forkLive.checkModelOptions")(function* (
  model: NamedModel,
  ids: ReadonlyArray<string>,
) {
  const { ask } = yield* openThread({
    name: "options",
    cwd: makeScratchRepository(),
    decision: "decline",
  });
  const turns = yield* Effect.forEach(effortsOf(model), (effort) =>
    Effect.map(
      ask(OK_PROMPT, select(model.id, { reasoning_effort: effort, context_tier: "long_context" })),
      (turn) => ({
        effort,
        turn,
        used: turn.calls.flatMap(({ reasoningEffort }) => reasoningEffort ?? []),
      }),
    ),
  );
  const tiers = contextTiers(model);
  const prices = model.billing?.tokenPrices;
  const longCostsMore =
    (prices?.longContext?.inputPrice ?? 0) > (prices?.inputPrice ?? Number.POSITIVE_INFINITY) ||
    (prices?.longContext?.outputPrice ?? 0) > (prices?.outputPrice ?? Number.POSITIVE_INFINITY);
  const showsCost = tiers.some((tier) => tier.id === "long_context" && tier.description);
  report(
    "INFO",
    `options: ${model.id} offers ${tiers
      .map((tier) => [tier.label, tier.description].filter(Boolean).join(", "))
      .join(" | ")}`,
  );
  return paidResult(
    [
      ...turns.flatMap(({ effort, turn, used }) => {
        if (turn.status !== "completed") return turnProblems(turn, model.id, ids);
        const other = used.find((one) => one !== effort);
        return [
          ...turnProblems(turn, model.id, ids),
          turn.selected?.reasoningEffort === effort
            ? undefined
            : `${model.id}: set effort ${effort}, but Copilot has ${turn.selected?.reasoningEffort} selected`,
          other === undefined
            ? undefined
            : `${model.id}: set effort ${effort}, but Copilot used ${other}`,
          turn.selected?.contextTier === "long_context"
            ? undefined
            : `${model.id}: set Long context, but Copilot has ${turn.selected?.contextTier} at effort ${effort}`,
        ];
      }),
      tiers.every((tier) => tier.label.includes("("))
        ? undefined
        : `${model.id}: a context option shows no size`,
      longCostsMore && !showsCost
        ? `${model.id}: Long context costs more, but shows no cost note`
        : undefined,
    ],
    turns.every(
      ({ effort, turn, used }) =>
        effort === "none" || turn.status !== "completed" || used.length > 0,
    )
      ? undefined
      : `${model.id}: Copilot did not report the effort it used`,
  );
});

/** With Free thread titles on, the free model has to write the title, not the fallback. */
const checkFreeTitle = Effect.fn("forkLive.checkFreeTitle")(function* (fallback: NamedModel) {
  let usable: boolean | undefined;
  let freeReply: string | undefined;
  let written: string | undefined;
  const generation = makeGitHubCopilotTextGeneration({
    settings: yield* decodeSettings({ enabled: true, binaryPath: BINARY, freeThreadTitles: true }),
    environment: process.env,
    fileSystem: yield* FileSystem.FileSystem,
    path: yield* Path.Path,
    makeClient: (options) => {
      const client = makeCopilotSdkClient(options);
      return {
        ...client,
        generateText: async ({ utility, ...request }) => {
          written = await client.generateText({
            ...request,
            ...(utility === undefined
              ? {}
              : {
                  utility: async (reply) => {
                    freeReply = reply;
                    return (usable = await utility(reply));
                  },
                }),
          });
          return written;
        },
      };
    },
  });
  const { title } = yield* generation.generateThreadTitle({
    cwd: makeScratchRepository(),
    message: "can you check why the nightly build fails on windows with more than 80 files",
    modelSelection: select(fallback.id),
  });
  return paidResult([
    title.trim() === "" ? "the title came back empty" : undefined,
    // A free reply that is late loses to the fallback, so only the text says who wrote it.
    freeReply !== undefined && freeReply === written
      ? undefined
      : `expected a free model to write the title, but ${fallback.id} did: ${
          freeReply === undefined
            ? "no free model answered"
            : usable
              ? "the free model was too late"
              : "the free model's reply was unusable"
        }`,
  ]);
});

/** The one command the reaction check asks for, however the model spaces or quotes it. */
const isWantedCommand = (asked: string) =>
  asked.replaceAll(/\s/g, "").includes("setTimeout(()=>{},20000)");

/**
 * A message with another model, sent while Copilot reacts to a finished command: the reaction is
 * shown first, and the message is then answered by the model picked for it.
 */
const checkModelAfterReaction = Effect.fn("forkLive.checkModelAfterReaction")(function* (
  from: NamedModel,
  to: NamedModel,
  ids: ReadonlyArray<string>,
) {
  let phase: "command" | "ended" | "reacting" | "over" = "command";
  // Copilot's events move it on while the check waits, which TypeScript does not see.
  const phaseNow = () => phase;
  let reactionError: string | undefined;
  const followUp: Array<string> = [];
  let isAnswered = false;
  const reacting = yield* Deferred.make<void>();
  const { ask, thread, offered, calls } = yield* openThread({
    name: "reaction",
    cwd: makeScratchRepository(),
    decision: (asked) => (isWantedCommand(asked) ? "accept" : "decline"),
    selection: select(from.id),
    observe: (event) => {
      if (event.agentId !== undefined) return;
      if (event.type === "system.notification" && event.data.kind.type === "shell_completed") {
        phase = "ended";
      } else if (event.type === "assistant.turn_start" && phase === "ended") {
        phase = "reacting";
        Deferred.doneUnsafe(reacting, Exit.void);
      } else if (event.type === "session.error" && event.data.errorType !== "hook") {
        if (phase !== "ended" && phase !== "reacting") return;
        reactionError = event.data.message;
        phase = "over";
        Deferred.doneUnsafe(reacting, Exit.void);
      } else if (event.type === "assistant.idle" || event.type === "session.idle") {
        if (phase === "reacting") phase = "over";
      } else if (event.type === "assistant.message" && event.data.content.trim() !== "") {
        if (phase === "over") isAnswered = true;
        else if (phase !== "command") followUp.push(event.data.content.trim());
      }
    },
  });
  const started = yield* ask(COMMAND_PROMPT);
  if (started.status !== "completed") {
    return paidResult([`${from.id}: the message that starts the command ${endedBadly(started)}`]);
  }
  if (phaseNow() !== "command") {
    return paidResult([], `the command was over before ${from.id} finished its message`);
  }
  if ((thread.currentProviderThread().pendingBackgroundTasks ?? []).length === 0) {
    return paidResult([], `${from.id} left no command running`);
  }
  const answeredFirst = wrongAnswerer(calls, from.id, ids);
  if (Option.isNone(yield* Deferred.await(reacting).pipe(Effect.timeoutOption("60 seconds")))) {
    return paidResult([
      answeredFirst,
      `expected ${from.id} to react to the finished command, but it did not`,
    ]);
  }
  const isOffered = Option.isSome(yield* offered.pipe(Effect.timeoutOption("5 seconds")));
  const pickedInTime = phaseNow() === "reacting";
  const next = yield* ask(OK_PROMPT, select(to.id));
  return paidResult(
    [
      answeredFirst,
      isOffered ? undefined : `${from.id}: T3 Code was not told of the follow-up`,
      reactionError === undefined
        ? followUp.length > 0
          ? undefined
          : `${from.id}: the follow-up to the finished command brought no answer`
        : `${from.id}: the follow-up to the finished command failed: ${reactionError}`,
      followUp.every((text) => next.replies.includes(text))
        ? undefined
        : `${from.id}: the follow-up to the finished command is not shown`,
      isAnswered ? undefined : `${to.id}: the next message got no reply`,
      ...turnProblems(next, to.id, ids),
    ],
    pickedInTime ? undefined : `${from.id} finished the follow-up before the model was changed`,
  );
});

/** By Copilot's own marks, so this does not lean on the provider's idea of what a draft is. */
const isDraft = ({ ephemeral, data }: SessionEvent) =>
  ephemeral === true &&
  "fusion" in data &&
  data.fusion !== undefined &&
  data.fusion.commitId === undefined;

/** The thread shows each text Copilot kept once, and none of what a phase drafted. */
const checkFusion = Effect.fn("forkLive.checkFusion")(function* (tierId: string) {
  const drafts = new Map<string, string>();
  const keptThoughts = new Map<string, string>();
  const { ask, harness, history } = yield* openThread({
    name: tierId,
    cwd: makeScratchRepository(),
    decision: "decline",
    observe: (event) => {
      if (event.agentId !== undefined) return;
      const texts = isDraft(event) ? drafts : keptThoughts;
      const add = (id: string, text: string) => texts.set(id, (texts.get(id) ?? "") + text);
      if (event.type === "assistant.reasoning_delta") {
        add(event.data.reasoningId, event.data.deltaContent);
      } else if (event.type === "assistant.reasoning") {
        texts.set(event.data.reasoningId, event.data.content);
      } else if (texts === drafts && event.type === "assistant.message_delta") {
        add(event.data.messageId, event.data.deltaContent);
      } else if (texts === drafts && event.type === "assistant.message") {
        texts.set(event.data.messageId, event.data.content);
      }
    },
  });
  const turn = yield* ask(FUSION_PROMPT, select(MODEL.model, { auto_tier: tierId }), PAID_LIMIT);
  if (turn.status !== "completed") return paidResult([`the turn ${endedBadly(turn)}`]);
  // From the saved session, which never holds a draft, so this does not lean on the provider's idea
  // of what a draft is.
  const kept = (yield* history).flatMap((event) =>
    event.type === "assistant.message" &&
    event.agentId === undefined &&
    event.data.content.trim() !== ""
      ? [event.data.content.trim()]
      : [],
  );
  const shown = turn.replies;
  const isPartOf = (texts: Iterable<string>, state: string) =>
    [...texts].some((text) => text.trim().startsWith(state));
  /** Every state replies and thoughts went through, also of those withdrawn again. */
  const everShown = new Set(
    harness
      .eventsOf("turn_item.updated")
      .flatMap(({ turnItem }) =>
        turnItem.type === "assistant_message" || turnItem.type === "reasoning"
          ? [turnItem.text.trim()]
          : [],
      ),
  );
  const draftSeen = [...everShown].some(
    (state) =>
      state !== "" &&
      isPartOf(drafts.values(), state) &&
      !isPartOf([...kept, ...keptThoughts.values()], state),
  );
  return paidResult(
    [
      turn.selected?.autoTier === tierId
        ? undefined
        : `picked ${tierId}, but Copilot has ${turn.selected?.autoTier} selected`,
      shown.length > 0 ? undefined : "no reply is shown",
      draftSeen ? "a draft that Copilot threw away was shown" : undefined,
      // The answer to this prompt is long, so the same text twice is no coincidence.
      new Set(shown).size === shown.length ? undefined : "a reply is shown twice",
      shown.join("\n") === kept.join("\n")
        ? undefined
        : `the thread shows ${shown.length} message(s), but Copilot kept ${kept.length} and they differ`,
    ],
    drafts.size > 0
      ? undefined
      : "Copilot answered without drafting, so there was no draft to hide",
  );
});

/** Copilot bills an account in AI credits per token or in premium requests per message. */
interface Pricing {
  readonly inCredits: boolean;
  /** Models whose token prices are quoted in billionths of a credit. */
  readonly inNanoCredits: ReadonlySet<string>;
}
const multiplierOf = (model: NamedModel) => model.billing?.multiplier ?? Number.POSITIVE_INFINITY;
/** An estimate for one short turn: mostly Copilot's own instructions in, few tokens out. */
const creditsOf = (model: NamedModel, pricing: Pricing) => {
  const prices = model.billing?.tokenPrices;
  if (prices?.inputPrice === undefined || prices.outputPrice === undefined) {
    return Number.POSITIVE_INFINITY;
  }
  const cost =
    (20_000 * prices.inputPrice + 500 * prices.outputPrice) / (prices.batchSize ?? 1_000_000);
  return pricing.inNanoCredits.has(model.id) ? cost / 1_000_000_000 : cost;
};
const priceOf = (model: NamedModel, pricing: Pricing) =>
  pricing.inCredits ? creditsOf(model, pricing) : multiplierOf(model);
const formatPrice = (price: number, pricing: Pricing) => {
  const amount = Number.isFinite(price) ? Number(price.toPrecision(3)) : "?";
  return pricing.inCredits ? `~${amount} credits` : `x${amount}`;
};
const cheapestFirst = (models: ReadonlyArray<NamedModel>, pricing: Pricing) => {
  const compare = (a: number, b: number) => (a === b ? 0 : a < b ? -1 : 1);
  return models.toSorted(
    (a, b) =>
      compare(priceOf(a, pricing), priceOf(b, pricing)) ||
      compare(creditsOf(a, pricing), creditsOf(b, pricing)),
  );
};

const FUSION_TIERS = [
  { key: "fusion-high", fusionTier: "high", id: "hydrafusion" },
  { key: "fusion-max", fusionTier: "max", id: "hydrafusion-max" },
];

/** What `--paid` runs: every behaviour, each on the cheapest models that can show it. */
function paidChecks(
  catalog: CopilotSdkModelCatalog,
  named: ReadonlyArray<NamedModel>,
  pricing: Pricing,
  autoUsedUp: boolean,
) {
  const [first, second] = named;
  const ids = catalog.models.map((model) => model.id);
  const tunable = named.find(
    (model) => effortsOf(model).length > 1 && contextTiers(model).length > 0,
  );
  const canCall = (model: NamedModel) => model.capabilities?.supports?.toolCalls;
  const commander =
    named.find((model) => canCall(model) === true) ??
    named.find((model) => canCall(model) === undefined);
  const successor = named.find((model) => model !== commander);
  const uses = (...models: ReadonlyArray<NamedModel>) => ({
    models: [...new Set(models.map((model) => model.id))].join(", "),
    price: models.reduce((sum, model) => sum + priceOf(model, pricing), 0),
  });
  const missing = (reason: string) => ({
    models: undefined,
    price: 0,
    note: `nothing: ${reason}`,
    run: Effect.succeed(paidResult([], reason)),
  });
  const pair = first === undefined || second === undefined ? undefined : ([first, second] as const);
  const needsTwo = "this needs two named models with allowance left";
  const fusion = ({ fusionTier, id }: (typeof FUSION_TIERS)[number]) => {
    const tier = visibleAutoTiers(catalog.auto).find(
      (candidate) => candidate.fusionTier === fusionTier || candidate.id === id,
    );
    if (tier === undefined) return missing("this account does not offer this tier");
    if (autoUsedUp) return missing("the allowance for auto is used up");
    return {
      models: `${MODEL.model}, tier ${tier.displayName}`,
      price: Number.POSITIVE_INFINITY,
      run: checkFusion(tier.id),
    };
  };
  return [
    {
      key: "models",
      ...(pair === undefined
        ? missing(needsTwo)
        : { ...uses(...pair), run: checkModels(pair, ids) }),
    },
    {
      key: "custom",
      ...(pair === undefined
        ? missing(needsTwo)
        : { ...uses(pair[0]), run: checkCustomModel(pair[0], pair[1], ids) }),
    },
    {
      key: "options",
      ...(tunable === undefined
        ? missing("no model offers both reasoning efforts and Long context")
        : { ...uses(tunable, tunable), run: checkModelOptions(tunable, ids) }),
    },
    {
      key: "title",
      ...(first === undefined
        ? missing("this needs a named model with allowance left")
        : {
            ...uses(first),
            note: `a free utility model; ${first.id} only if that fails`,
            run: checkFreeTitle(first),
          }),
    },
    {
      key: "reaction",
      ...(commander === undefined || successor === undefined
        ? missing(`${needsTwo}, one of which can run commands`)
        : {
            ...uses(commander, commander, successor),
            run: checkModelAfterReaction(commander, successor, ids),
          }),
    },
    ...FUSION_TIERS.map((tier) => ({ key: tier.key, ...fusion(tier) })),
  ];
}

/** The catalog with how this account pays for it, which the provider itself has no use for. */
const readCatalog = Effect.fn("forkLive.readCatalog")(function* () {
  const path = yield* copilotCommand;
  return yield* Effect.promise(async () => {
    const client = new CopilotClient({
      mode: "coding-agent",
      runtime: RuntimeConnection.forSpawnedStdio({
        path,
        args: [],
        // Copilot refuses to start with this set, as it is in a shell Copilot itself opened.
        env: Object.fromEntries(
          Object.entries(process.env).filter(
            ([key]) => key.toUpperCase() !== "COPILOT_ASSISTED_APPROVAL",
          ),
        ),
      }),
    });
    try {
      await client.start();
      const [catalog, { units }, { authInfo }] = await Promise.all([
        client.rpc.models.list({}),
        client.rpc.models.listTokenPriceUnits({}),
        client.rpc.account.getCurrentAuth(),
      ]);
      const user = authInfo !== undefined && "copilotUser" in authInfo ? authInfo : undefined;
      const pricing: Pricing = {
        inCredits:
          user?.copilotUser?.token_based_billing ??
          user?.copilotUser?.quota_snapshots?.premium_interactions?.token_based_billing ??
          !catalog.models.some((model) => model.billing?.multiplier !== undefined),
        inNanoCredits: new Set(
          units.flatMap(({ modelId, unit }) => (unit === "nano_aiu" ? [modelId] : [])),
        ),
      };
      const login = authInfo !== undefined && "login" in authInfo ? authInfo.login : undefined;
      return { catalog, pricing, login };
    } finally {
      await client.stop().catch(() => undefined);
    }
  });
});

/** The innermost cause says what happened; the errors around it only name our own steps. */
const reasonOf = (cause: Cause.Cause<unknown>) => {
  console.log(Cause.pretty(cause));
  return (
    causeLines(cause)
      .join(" ")
      .split("[cause]: ")
      .at(-1)
      ?.replace(/[\s}]+$/, "") ?? "unknown error"
  );
};

/** A check that dies or runs out of time still has a result. */
const settled = <E, R>(run: Effect.Effect<PaidResult, E, R>) =>
  run.pipe(
    Effect.scoped,
    Effect.timeoutOrElse({
      duration: PAID_LIMIT,
      orElse: () =>
        Effect.succeed(paidResult([`expected to finish in ${PAID_LIMIT}, but did not`])),
    }),
    Effect.catchCause((cause) => Effect.sync(() => paidResult([reasonOf(cause)]))),
  );

const stopPaid = (detail: string) => {
  report("FAIL", "start", detail);
  void tell({ type: "result", key: "start", outcome: "FAIL", problems: [detail] });
};

const paid = Effect.gen(function* () {
  void tell({ type: "checks", checks: (flags.only ?? PAID_KEYS).map((key) => ({ key })) });
  const status = yield* checkStatus({
    name: "installed CLI: starts, signed in, compatible with the SDK pin",
  });
  if (status === undefined) return stopPaid(lastFailure ?? "Copilot is not ready");
  void tell({ type: "copilot", version: status.version ?? "unknown" });
  const { catalog, pricing, login } = yield* readCatalog();
  if (login !== undefined) void tell({ type: "login", login });
  const usedUp = (status.usageLimits?.windows ?? []).filter(
    (window) => (window.usedPercent ?? 0) >= 100,
  );
  const isUsedUp = (id: string) =>
    usedUp.some(({ modelIds }) => modelIds === undefined || modelIds.includes(id));
  const offered = catalog.models.filter(
    (model) =>
      !isAutoModel(model.id) && (model.policy === undefined || model.policy.state === "enabled"),
  );
  if (offered.length < 2) return stopPaid("this sign-in does not offer two named models");
  const named = cheapestFirst(
    offered.filter((model) => !isUsedUp(model.id)),
    pricing,
  );
  const all = paidChecks(catalog, named, pricing, isUsedUp(MODEL.model));
  const checks = all.filter(({ key }) => flags.only?.includes(key) ?? true);
  if (flags.plan) {
    for (const model of named) {
      const long = contextTiers(model).length > 0 ? "long" : "";
      const efforts = (model.supportedReasoningEfforts ?? []).join(",");
      const price = formatPrice(priceOf(model, pricing), pricing);
      report("INFO", `${model.id.padEnd(32)} ${price.padEnd(16)} ${long.padEnd(4)}  ${efforts}`);
    }
    for (const check of checks) {
      const { key, price, models } = check;
      report(
        "INFO",
        `plan ${key.padEnd(11)} ${formatPrice(price, pricing).padEnd(16)} ${("note" in check ? check.note : undefined) ?? models}`,
      );
    }
    const known = checks.map(({ price }) => price).filter(Number.isFinite);
    const total = known.reduce((sum, price) => sum + price, 0);
    report(
      "INFO",
      `plan total       ${formatPrice(total, pricing)}${
        known.length === checks.length
          ? ""
          : " plus the lines with ?, which Copilot lists no price for"
      }`,
    );
    return;
  }
  void tell({
    type: "checks",
    checks: checks.map(({ key, models }) => ({ key, ...(models === undefined ? {} : { models }) })),
  });
  yield* Effect.forEach(
    checks,
    ({ key, run }) =>
      Effect.gen(function* () {
        const startedAt = yield* Clock.currentTimeMillis;
        const result = yield* settled<unknown, Effect.Services<typeof run>>(run);
        const seconds = Math.round(((yield* Clock.currentTimeMillis) - startedAt) / 1000);
        report(
          result.outcome,
          `${key} (${seconds}s)`,
          result.problems.length === 0 ? undefined : result.problems.join("\n      "),
        );
        void tell({ type: "result", key, ...result });
      }),
    { concurrency: "unbounded", discard: true },
  );
}).pipe(Effect.catchCause((cause) => Effect.sync(() => stopPaid(reasonOf(cause)))));

const scratchRepository =
  command === "live" && flags.paid !== true ? makeScratchRepository() : NodeOS.tmpdir();

const live = Effect.gen(function* () {
  const cwd = scratchRepository;
  const installed = "installed CLI: starts, signed in, compatible with the SDK pin";
  const status = yield* checkStatus({ name: installed }).pipe(
    Effect.catchCause((cause) =>
      Effect.sync(() => report("FAIL", installed, Cause.pretty(cause).split("\n")[0])),
    ),
  );
  if (status === undefined) {
    return report("SKIP", "all turn checks", "the installed CLI is not ready");
  }
  if (flags["steer-only"]) return yield* guarded("steer", checkSteer(cwd));
  if (flags["edges-only"]) {
    yield* guarded("stop", checkStopBeforeSend(cwd));
    yield* guarded("allow-all", checkAllowAllRestore(cwd));
    return yield* guarded("autopilot", checkAutopilotSteers(cwd));
  }
  yield* guarded("auto", checkAssisted(cwd));
  if (flags["auto-only"]) return;
  yield* guarded("stop", checkStopBeforeSend(cwd));
  yield* guarded("allow-all", checkAllowAllRestore(cwd));
  yield* guarded("full-access", checkUnpromptedMode(cwd));
  yield* guarded("approval-required", checkApprovalMode(cwd));
  yield* guarded("MCP tools on demand", checkMcpOnDemand(cwd));
  yield* guarded("thread title", checkTitle(cwd));
});

const program =
  command === "dry" ? dry : command === "live" ? (flags.paid ? paid : live) : undefined;
if (program === undefined) {
  console.log("usage: run through `node scripts/fork-check.ts dry|live`");
  process.exit(2);
}
await Effect.runPromise(
  program.pipe(Effect.provide(AdapterHarness.testLayer({ cwd: scratchRepository }))),
);
for (const folder of scratchFolders) {
  try {
    NodeFS.rmSync(folder, { recursive: true, force: true, maxRetries: 3 });
  } catch {
    // A Copilot process may still hold a file open; the folder is in the system temp directory.
  }
}
await tell({ type: "done" });
// Copilot's child processes can outlive their sessions; do not wait on them.
process.exit(failed === 0 ? 0 : 1);
