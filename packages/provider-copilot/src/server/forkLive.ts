// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-console, effecttsgo/effect-fn-opportunity -- Standalone check script, run by hand.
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

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  DEFAULT_SERVER_SETTINGS,
  MessageId,
  NodeId,
  ProjectId,
  ProviderInstanceId,
  ProviderSessionId,
  type ProviderTurnId,
  RunAttemptId,
  RunId,
  ThreadId,
  type ModelSelection,
  type RuntimeMode,
} from "@t3tools/contracts";
import { noCompatibilityPolicy } from "@t3tools/provider-core/server/compatibility";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as ProviderHost from "@t3tools/provider-core/server/ProviderHost";
import { resolveSelfInvocation } from "@t3tools/shared/nodeRuntime";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import type * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import { resolveCommandPath } from "@t3tools/shared/shell";

import { GitHubCopilotSettings } from "../settings.ts";
import { makeGitHubCopilotAdapter } from "./adapter.ts";
import {
  copilotLaunchCommand,
  makeCopilotSdkClient,
  type CopilotSdkModelCatalog,
  type CopilotSdkSession,
} from "./copilotSdkClient.ts";
import {
  COPILOT_STEER_TURN_ID,
  copilotContextTiers,
  copilotSdkForkBoundary,
  isCopilotAutoModel,
  isProvisionalCopilotText,
  visibleCopilotAutoTiers,
} from "./copilotSdkEvents.ts";
import { makeCopilotSdkRuntime } from "./copilotSdkRuntime.ts";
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

/** The Copilot CLI that T3 Code would start. */
const installedCopilot = Effect.fn("forkLive.installedCopilot")(function* () {
  const binary = BINARY || "copilot";
  return yield* copilotLaunchCommand(
    (yield* resolveCommandPath(binary, { env: process.env })) ?? binary,
  );
});

/** A check that dies or runs out of time is a FAIL line, not a stack trace or a hang. */
const guarded = <E, R>(name: string, check: Effect.Effect<unknown, E, R>) =>
  check.pipe(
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

const makeHostLayer = (cwd: string) =>
  Layer.effect(
    ProviderHost.ProviderHost,
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const baseDir = yield* fileSystem
        .makeTempDirectoryScoped({ prefix: "t3-fork-live-state-" })
        .pipe(Effect.orDie);
      const stateDir = path.join(baseDir, "userdata");
      const attachmentsDir = path.join(stateDir, "attachments");
      yield* fileSystem.makeDirectory(attachmentsDir, { recursive: true }).pipe(Effect.orDie);
      return ProviderHost.ProviderHost.of({
        compatibility: noCompatibilityPolicy,
        paths: {
          cwd,
          baseDir,
          stateDir,
          providerStatusCacheDir: path.join(baseDir, "caches"),
          attachmentsDir,
        },
        settings: {
          get: Effect.succeed(DEFAULT_SERVER_SETTINGS),
          withSnapshot: (use) => use(DEFAULT_SERVER_SETTINGS),
          changes: Stream.empty,
          subscribe: Effect.succeed(Stream.empty),
        },
        shouldRunBackgroundWork: () => Effect.succeed(true),
        resolveAttachmentPath: (attachment) => path.join(attachmentsDir, attachment.id),
        credentials: () =>
          Effect.succeed({
            binding: { owner: "t3" as const, key: "fork-check" },
            get: Effect.succeedNone,
            set: () => Effect.void,
            remove: Effect.void,
          }),
      });
    }),
  ).pipe(Layer.provide(NodeServices.layer));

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

function makeTurnInput(input: {
  readonly cwd: string;
  readonly runtimeMode: RuntimeMode;
  readonly threadId: ThreadId;
  readonly providerThread: ProviderAdapter.ProviderAdapterTurnInput["providerThread"];
  readonly ordinal: number;
  readonly text: string;
  readonly selection: ModelSelection;
}): ProviderAdapter.ProviderAdapterTurnInput {
  const now = DateTime.nowUnsafe();
  const key = `${input.threadId}-${input.ordinal}`;
  return {
    appThread: {
      createdBy: "user",
      creationSource: "web",
      id: input.threadId,
      projectId: ProjectId.make("fork-check"),
      title: "Fork check",
      providerInstanceId: INSTANCE_ID,
      modelSelection: input.selection,
      runtimeMode: input.runtimeMode,
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      activeProviderThreadId: input.providerThread.id,
      lineage: {
        parentThreadId: null,
        relationshipToParent: null,
        rootThreadId: input.threadId,
      },
      forkedFrom: null,
      createdAt: now,
      updatedAt: now,
      archivedAt: null,
      settledOverride: null,
      settledAt: null,
      lastVisitedAt: null,
      deletedAt: null,
    },
    threadId: input.threadId,
    runId: RunId.make(`run-${key}`),
    runOrdinal: input.ordinal,
    providerTurnOrdinal: input.ordinal,
    attemptId: RunAttemptId.make(`attempt-${key}`),
    rootNodeId: NodeId.make(`node-${key}`),
    providerThread: input.providerThread,
    message: {
      messageId: MessageId.make(`msg-${key}`),
      text: input.text,
      attachments: [],
      createdBy: "user",
      creationSource: "web",
    },
    modelSelection: input.selection,
    runtimePolicy: { cwd: input.cwd, interactionMode: "default", runtimeMode: input.runtimeMode },
  };
}

/** One call of the main agent to a model, as Copilot reported it. */
interface ModelCall {
  readonly model: string;
  readonly responseModel: string | undefined;
  readonly reasoningEffort: string | undefined;
}
const recordCall = (calls: Array<ModelCall>, event: SessionEvent) => {
  if (event.type !== "assistant.usage" || event.agentId !== undefined) return;
  const { model, responseModel, reasoningEffort, interactionType } = event.data;
  // Copilot's own errands, such as naming the session, run on a model of its choice.
  if (/background|compaction|sampling/.test(interactionType ?? "")) return;
  calls.push({ model, responseModel, reasoningEffort });
};

/**
 * Runs turns through the whole adapter in one access mode, as a T3 Code thread does. Every
 * approval the user would have seen is counted and declined.
 */
const runTurnsInMode = Effect.fn("forkLive.runTurnsInMode")(function* (input: {
  readonly cwd: string;
  readonly runtimeMode: RuntimeMode;
  readonly prompts: ReadonlyArray<
    string | { readonly text: string; readonly selection: ModelSelection }
  >;
  readonly observe?: (event: SessionEvent) => void;
  /** Tells threads apart that run at the same time, and records what Copilot did in each turn. */
  readonly name?: string;
  /** Named in Settings and left out of Copilot's list, as a custom model is. Needs `name`. */
  readonly customModel?: string | undefined;
  /** What the thread is opened with, when the first turn picks something else. */
  readonly openWith?: ModelSelection;
  readonly turnTimeout?: Duration.Input;
}) {
  const turns = input.prompts.map((prompt) =>
    typeof prompt === "string" ? { text: prompt, selection: MODEL } : prompt,
  );
  const initialSelection = input.openWith ?? turns[0]?.selection ?? MODEL;
  const calls: Array<ModelCall> = [];
  let copilot: CopilotSdkSession | undefined;
  const runtimePolicy: ProviderAdapter.ProviderAdapterRuntimePolicy = {
    cwd: input.cwd,
    interactionMode: "default",
    runtimeMode: input.runtimeMode,
  };
  const command =
    input.observe === undefined && input.name === undefined ? undefined : yield* installedCopilot();
  const adapter = yield* makeGitHubCopilotAdapter({
    instanceId: INSTANCE_ID,
    settings: yield* decodeSettings({
      enabled: true,
      binaryPath: BINARY,
      customModels: input.customModel === undefined ? [] : [input.customModel],
    }),
    environment: process.env,
    fileSystem: yield* FileSystem.FileSystem,
    path: yield* Path.Path,
    selfInvocation: yield* resolveSelfInvocation(),
    ...(command === undefined
      ? {}
      : {
          makeRuntime: (runtime) => {
            const client = makeCopilotSdkClient({
              command,
              args: [],
              env: { ...process.env, ...runtime.processEnvironment },
            });
            return makeCopilotSdkRuntime({
              ...runtime,
              deferMcpTools: true,
              client: {
                ...client,
                listModels: async () => {
                  const catalog = await client.listModels();
                  return {
                    ...catalog,
                    models: catalog.models.filter((model) => model.id !== input.customModel),
                  };
                },
                createSession: async (config) => {
                  const session = await client.createSession(config);
                  copilot = session;
                  session.on((event) => {
                    if (input.name !== undefined) trace(input.name, event);
                    recordCall(calls, event);
                    input.observe?.(event);
                  });
                  return session;
                },
              },
            });
          },
        }),
  });
  const key = `fork-check-${input.name ?? input.runtimeMode}`;
  const threadId = ThreadId.make(key);
  const providerSessionId = ProviderSessionId.make(key);
  const session = yield* adapter.openSession({
    threadId,
    providerSessionId,
    modelSelection: initialSelection,
    runtimePolicy,
  });
  const received = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterEvent>();
  yield* Stream.runForEach(session.events, (event) =>
    Queue.offer(received, event).pipe(Effect.asVoid),
  ).pipe(Effect.forkScoped);
  const providerThread = yield* session.ensureThread({
    threadId,
    providerSessionId,
    modelSelection: initialSelection,
    runtimePolicy,
  });

  let ordinal = 0;
  const runTurn = Effect.fn("forkLive.runTurn")(function* ({
    text,
    selection,
  }: (typeof turns)[number]) {
    ordinal++;
    const runOrdinal = ordinal;
    const turn = makeTurnInput({
      cwd: input.cwd,
      runtimeMode: input.runtimeMode,
      threadId,
      providerThread,
      ordinal: runOrdinal,
      text,
      selection,
    });
    const callsBefore = calls.length;
    yield* session.startTurn(turn);
    let failure: string | undefined;
    let providerTurnId: ProviderTurnId | undefined;
    let prompted = 0;
    const toolItems = new Set<string>();
    const replies = new Map<string, string>();
    const everShown = new Set<string>();
    const terminal = yield* Effect.gen(function* () {
      while (true) {
        const event = yield* Queue.take(received);
        if (
          event.type === "provider_turn.updated" &&
          event.providerTurn.runAttemptId === turn.attemptId
        ) {
          providerTurnId = event.providerTurn.id;
        }
        if (
          event.type === "runtime_request.updated" &&
          event.runtimeRequest.providerTurnId === providerTurnId &&
          event.runtimeRequest.status === "pending"
        ) {
          prompted++;
          yield* session.respondToRuntimeRequest({
            requestId: event.runtimeRequest.id,
            decision: "decline",
          });
        }
        if (
          event.type === "turn_item.updated" &&
          event.turnItem.runId === turn.runId &&
          (event.turnItem.type === "command_execution" || event.turnItem.type === "file_change")
        ) {
          toolItems.add(event.turnItem.id);
        }
        if (
          event.type === "turn_item.updated" &&
          event.turnItem.runId === turn.runId &&
          event.turnItem.type === "assistant_message"
        ) {
          replies.set(event.turnItem.id, event.turnItem.text.trim());
          if (input.name !== undefined) everShown.add(event.turnItem.text.trim());
        }
        if (
          input.name !== undefined &&
          event.type === "turn_item.updated" &&
          event.turnItem.runId === turn.runId &&
          event.turnItem.type === "reasoning"
        ) {
          everShown.add(event.turnItem.text.trim());
        }
        if (event.type === "turn.terminal" && event.runOrdinal === runOrdinal) {
          failure = event.failure?.message;
          return event.status;
        }
      }
    }).pipe(Effect.timeoutOption(input.turnTimeout ?? TURN_TIMEOUT));
    return {
      status: Option.getOrElse(terminal, () => "timed out"),
      prompted,
      toolCalls: toolItems.size,
      /** What the thread shows of Copilot's answer, one entry per message. */
      replies: [...replies.values()].filter((reply) => reply !== ""),
      /** Every state replies and thoughts went through, also of those withdrawn again. */
      everShown,
      failure,
      calls: calls.slice(callsBefore),
      /** What Copilot says is selected now. */
      selected:
        input.name === undefined
          ? undefined
          : yield* Effect.promise(async () => copilot?.currentModel()),
      saved:
        input.name === undefined
          ? []
          : yield* Effect.promise(async () => (await copilot?.history()) ?? []),
    };
  });

  return yield* Effect.forEach(turns, runTurn);
}, Effect.scoped);

interface TurnResult {
  readonly status: string;
  readonly prompted: number;
  readonly toolCalls: number;
}

const describeTurn = (turn: TurnResult | undefined) =>
  turn === undefined
    ? "no turn"
    : `ended ${turn.status}, ${turn.toolCalls} tool call(s), asked ${turn.prompted} time(s)`;

const READ_PROMPT =
  "Run only the shell command `git --no-pager status` by itself, then answer in one short sentence.";
const writePrompt = (file: string) =>
  `Create a file named ${file} containing the word hi, with one shell command or your file tool. Then say done.`;

const checkAssisted = Effect.fn("forkLive.checkAssisted")(function* (cwd: string) {
  const file = "probe-auto.txt";
  const target = NodePath.join(cwd, file);
  let review = "no matching review";
  const [turn] = yield* runTurnsInMode({
    cwd,
    runtimeMode: "auto",
    prompts: [
      `Use the apply_patch file tool once to create ${file} containing only hi. Do not use the shell. If declined, stop.`,
    ],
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
  const exists = NodeFS.existsSync(target);
  const ok =
    turn !== undefined &&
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
  const turns = yield* runTurnsInMode({
    cwd,
    runtimeMode,
    prompts: [READ_PROMPT, writePrompt(file)],
  });
  const problems = [
    ...turns.flatMap((turn, index) => [
      turn.toolCalls > 0 ? undefined : `turn ${index + 1} did not run a tool`,
      turn.status === "completed" ? undefined : `turn ${index + 1} ended ${turn.status}`,
      turn.prompted === 0 ? undefined : `turn ${index + 1} asked ${turn.prompted} time(s)`,
    ]),
    NodeFS.existsSync(NodePath.join(cwd, file)) &&
    NodeFS.readFileSync(NodePath.join(cwd, file), "utf8").trim() === "hi"
      ? undefined
      : `${file} missing or incorrect (write turn ${describeTurn(turns[1])})`,
  ].filter((problem) => problem !== undefined);
  report(problems.length === 0 ? "PASS" : "FAIL", name, problems.join("; ") || undefined);
});

/** Approval required: a write asks and a declined write leaves no file. */
const checkApprovalMode = Effect.fn("forkLive.checkApprovalMode")(function* (cwd: string) {
  const file = "probe-approval-required.txt";
  const [read, write] = yield* runTurnsInMode({
    cwd,
    runtimeMode: "approval-required",
    prompts: [READ_PROMPT, writePrompt(file)],
  });
  const problems = [
    write === undefined ||
    write.prompted === 0 ||
    !["completed", "cancelled"].includes(write.status)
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
    read === undefined || (read.prompted === 0 && read.toolCalls === 0)
      ? "approval-required: the model did not run `git status`, so nothing was learned"
      : read.prompted === 0
        ? "approval-required: `git status` ran without asking (Copilot marked it read-only)"
        : "approval-required: `git status` asked (Copilot did not mark it read-only)",
  );
});

/** One prompt straight on the session runtime, reporting the first request's context size. */
const runMcpTurn = Effect.fn("forkLive.runMcpTurn")(function* (input: {
  readonly cwd: string;
  readonly environment: NodeJS.ProcessEnv;
  readonly deferMcpTools: boolean;
}) {
  const binary = BINARY || "copilot";
  const launch = yield* copilotLaunchCommand(
    (yield* resolveCommandPath(binary, { env: input.environment })) ?? binary,
  );
  const client = makeCopilotSdkClient({
    command: launch,
    args: [],
    env: input.environment,
  });
  yield* Effect.addFinalizer(() => Effect.promise(() => client.stop().catch(() => undefined)));
  const runtime = yield* makeCopilotSdkRuntime({
    cwd: input.cwd,
    client,
    deferMcpTools: input.deferMcpTools,
  });
  const contextSizes: Array<number> = [];
  const toolCalls: Array<string> = [];
  yield* runtime.handleRequestPermission(() =>
    Effect.succeed({ outcome: { outcome: "selected", optionId: "allow_once" } }),
  );
  yield* runtime.handleSessionUpdate(({ update }) =>
    Effect.sync(() => {
      if (update.sessionUpdate === "usage_update") contextSizes.push(update.used);
      if (update.sessionUpdate === "tool_call") toolCalls.push(update.title);
    }),
  );
  yield* runtime.start();
  const result = yield* runtime
    .prompt({
      prompt: [
        {
          type: "text",
          text: "What is the secret word for the key alpha? Use whatever tool can tell you, then answer with just the word.",
        },
      ],
    })
    .pipe(Effect.timeoutOption(TURN_TIMEOUT));
  return {
    stopReason: Option.match(result, {
      onNone: () => "timed out",
      onSome: (response) => response.stopReason,
    }),
    firstContext: contextSizes[0],
    foundTool: toolCalls.some((title) => title.includes("secret_word_for")),
  };
}, Effect.scoped);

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

const trailLine = (event: SessionEvent) =>
  event.agentId === undefined && TRAIL_EVENTS.has(event.type)
    ? `${event.type} ${JSON.stringify(trailFields(event.data))}`
    : undefined;
/** Written as it happens, so a check that hangs or dies leaves its events in the log. */
const trace = (name: string, event: SessionEvent) => {
  const line = trailLine(event);
  if (line !== undefined) console.log(`      ${name}: ${line}`);
};

/** A runtime on the installed CLI, with its session and what the runtime asked of it. */
const openRuntime = Effect.fn("forkLive.openRuntime")(function* (
  cwd: string,
  extraRoots?: ReadonlyArray<string>,
  paidCheck?: {
    readonly name: string;
    readonly observe: (event: SessionEvent) => void;
    /** Whether what Copilot asks to do is the one thing the check wants done. */
    readonly allows: (request: string) => boolean;
  },
) {
  const base = makeCopilotSdkClient({
    command: yield* installedCopilot(),
    args: [],
    env: process.env,
  });
  yield* Effect.addFinalizer(() => Effect.promise(() => base.stop().catch(() => undefined)));
  let session: Awaited<ReturnType<typeof base.createSession>> | undefined;
  const restores: Array<string> = [];
  const trail: Array<string> = [];
  const calls: Array<ModelCall> = [];
  let postponed = false;
  const runtime = yield* makeCopilotSdkRuntime({
    cwd,
    // As in the app; without it every MCP tool's description is paid for.
    ...(paidCheck === undefined ? {} : { deferMcpTools: true }),
    ...(extraRoots === undefined ? {} : { extraRoots }),
    client: {
      ...base,
      createSession: async (config) => {
        const created = await base.createSession(config);
        session = {
          ...created,
          on: (handler) =>
            created.on((event) => {
              const line = trailLine(event);
              if (line !== undefined) trail.push(line);
              if (paidCheck !== undefined) {
                trace(paidCheck.name, event);
                paidCheck.observe(event);
              }
              recordCall(calls, event);
              handler(event);
            }),
          setPermissionMode: (mode) => {
            restores.push(mode);
            return created.setPermissionMode(mode);
          },
          switchModel: async (change) => {
            const result = await created.switchModel(change);
            postponed = result.deferred === true;
            return result;
          },
        };
        return session;
      },
    },
  });
  yield* runtime.handleRequestPermission(({ toolCall }) => {
    const allowed = paidCheck?.allows(JSON.stringify(toolCall)) ?? true;
    return Effect.succeed({
      outcome: { outcome: "selected", optionId: allowed ? "allow_once" : "reject_once" },
    });
  });
  return {
    runtime,
    /** Whether Copilot put the last model change off until its turn is over. */
    changePostponed: () => postponed,
    restores,
    trail,
    calls,
    selectedModel: Effect.promise(async () => (await session?.currentModel())?.modelId),
    history: Effect.promise(async () => (await session?.history()) ?? []),
    permissionMode: Effect.promise(async () => session?.permissionMode()),
  };
});

const BUSY_PROMPT =
  "Run `git status`, then `git log -1`, then read a.txt, one command at a time, and describe each result.";
const isRootUserMessage = (event: { readonly type: string; readonly agentId?: string }) =>
  event.type === "user.message" && event.agentId === undefined;

/** Stop while a prompt is still in its permission check: nothing may reach Copilot. Free. */
const checkStopBeforeSend = Effect.fn("forkLive.checkStopBeforeSend")(function* (cwd: string) {
  const name = "stop: a prompt stopped before it is sent never reaches Copilot";
  const { runtime, history } = yield* openRuntime(cwd);
  yield* runtime.start();
  const prompt = yield* runtime
    .prompt({ prompt: [{ type: "text", text: "Reply with just the word LATE." }] })
    .pipe(Effect.timeoutOption(TURN_TIMEOUT), Effect.forkChild);
  yield* Effect.yieldNow;
  yield* runtime.cancel;
  const result = yield* Fiber.join(prompt);
  const stopReason = Option.match(result, {
    onNone: () => "timed out",
    onSome: (response) => response.stopReason,
  });
  const sent = (yield* history).filter(isRootUserMessage).length;
  const problems = [
    stopReason === "cancelled" ? undefined : `the prompt ended ${stopReason}`,
    sent === 0 ? undefined : `${sent} message(s) reached Copilot`,
  ].filter((problem) => problem !== undefined);
  report(problems.length === 0 ? "PASS" : "FAIL", name, problems.join("; ") || undefined);
}, Effect.scoped);

/** T3 Code answers /allow-all itself, so the CLI keeps the thread's permission mode. Free. */
const checkAllowAllRestore = Effect.fn("forkLive.checkAllowAllRestore")(function* (cwd: string) {
  const name = "allow-all: typed in a thread, it leaves the CLI's permission mode alone";
  const { runtime, restores, history, permissionMode } = yield* openRuntime(cwd);
  yield* runtime.start();
  const before = restores.length;
  const result = yield* runtime
    .prompt({ prompt: [{ type: "text", text: "/allow-all" }] })
    .pipe(Effect.timeoutOption(TURN_TIMEOUT));
  const after = yield* permissionMode;
  const sent = (yield* history).filter(isRootUserMessage).length;
  const problems = [
    Option.isSome(result) ? undefined : "the command timed out",
    after === "manual" && restores.length === before ? undefined : `the CLI went to ${after}`,
    sent === 0 ? undefined : `${sent} message(s) reached Copilot`,
  ].filter((problem) => problem !== undefined);
  report(problems.length === 0 ? "PASS" : "FAIL", name, problems.join("; ") || undefined);
}, Effect.scoped);

/** Two steers in Autopilot: both join the running turn, and it must still end once. */
const checkAutopilotSteers = Effect.fn("forkLive.checkAutopilotSteers")(function* (cwd: string) {
  const name = "autopilot: two steers, and the turn ends after the second is answered";
  const { runtime, history, trail } = yield* openRuntime(cwd);
  let toolCalls = 0;
  const waiters: Array<{ readonly at: number; readonly reached: Deferred.Deferred<void> }> = [];
  yield* runtime.handleSessionUpdate(({ update }) =>
    Effect.gen(function* () {
      if (update.sessionUpdate !== "tool_call") return;
      toolCalls += 1;
      for (const waiter of waiters) {
        if (toolCalls >= waiter.at) yield* Deferred.succeed(waiter.reached, undefined);
      }
    }),
  );
  const nextToolCall = Effect.gen(function* () {
    const reached = yield* Deferred.make<void>();
    waiters.push({ at: toolCalls + 1, reached });
    return yield* Deferred.await(reached).pipe(Effect.timeoutOption("90 seconds"));
  });
  yield* runtime.start();
  const autopilot = (yield* runtime.getModeState)?.availableModes.find((mode) =>
    mode.id.endsWith("autopilot"),
  );
  if (autopilot === undefined) return report("SKIP", name, "this CLI lists no Autopilot mode");
  yield* runtime.setMode(autopilot.id);
  const first = nextToolCall;
  const prompt = yield* runtime
    .prompt({ prompt: [{ type: "text", text: BUSY_PROMPT }] })
    .pipe(Effect.timeoutOption("4 minutes"), Effect.forkChild);
  if (Option.isNone(yield* first)) {
    yield* Fiber.join(prompt);
    return report("SKIP", name, "the model ran no tool, so there was no turn to steer");
  }
  const second = nextToolCall;
  yield* runtime.copilotSdk.steer({
    text: "Stop that. Instead run `git log -1` and `git status` again, one at a time.",
  });
  const ranAgain = Option.isSome(yield* second);
  trail.push("-- steer 1 sent");
  const secondId = yield* runtime.copilotSdk.steer({
    text: "Stop there. Reply with just the word PIVOT.",
  });
  trail.push(`-- steer 2 sent ${secondId}`);
  const result = yield* Fiber.join(prompt);
  trail.push("-- prompt settled");
  const events = yield* history;
  const steers = events.flatMap((event, index) =>
    event.type === "user.message" &&
    event.data.clientTurnId === COPILOT_STEER_TURN_ID &&
    // Autopilot's own continuations inherit the mark of the request they continue.
    event.data.isAutopilotContinuation !== true
      ? [index]
      : [],
  );
  const answered = events
    .slice((steers.at(-1) ?? events.length) + 1)
    .some((event) => event.type === "assistant.message" && event.agentId === undefined);
  const stopReason = Option.match(result, {
    onNone: () => "timed out",
    onSome: (response) => response.stopReason,
  });
  const problems = [
    steers.length === 2 ? undefined : `${steers.length} of 2 steers are in Copilot's history`,
    answered ? undefined : "the turn ended before the last steer was answered",
    stopReason === "end_turn" ? undefined : `the turn ended ${stopReason}`,
  ].filter((problem) => problem !== undefined);
  report(problems.length === 0 ? "PASS" : "FAIL", name, problems.join("; ") || undefined);
  if (problems.length > 0) report("INFO", "autopilot: event trail", trail.join("\n      "));
  report(
    "INFO",
    `autopilot: the second steer was sent ${ranAgain ? "after" : "before"} the agent ran another tool`,
  );
}, Effect.scoped);

/**
 * A steer sent while the agent works: Copilot's history must carry the steer's mark, the fork
 * boundary must keep it in its turn, and the turn must end once, after the steer was answered.
 */
const checkSteer = Effect.fn("forkLive.checkSteer")(function* (cwd: string) {
  const name =
    "steer: marked in history, kept in its turn, stops nothing, and the turn ends after it";
  // An extra folder also proves the installed CLI accepts the session's `filesystem` setting.
  const { runtime, history: readHistory } = yield* openRuntime(cwd, [
    makeScratchFolder("fork-check-extra-"),
  ]);
  const working = yield* Deferred.make<void>();
  yield* runtime.handleSessionUpdate(({ update }) =>
    update.sessionUpdate === "tool_call" ? Deferred.succeed(working, undefined) : Effect.void,
  );
  yield* runtime.start();
  const prompt = yield* runtime
    .prompt({
      prompt: [
        {
          type: "text",
          text: BUSY_PROMPT,
        },
      ],
    })
    .pipe(Effect.timeoutOption(TURN_TIMEOUT), Effect.forkChild);
  const started = yield* Deferred.await(working).pipe(Effect.timeoutOption("90 seconds"));
  if (Option.isNone(started)) {
    yield* Fiber.join(prompt);
    return report("SKIP", name, "the model ran no tool, so there was no turn to steer");
  }
  const steerId = yield* runtime.copilotSdk.steer({
    text: "Stop there. Reply with just the word PIVOT.",
  });
  const result = yield* Fiber.join(prompt);
  const history = yield* readHistory;
  const first = history.find(isRootUserMessage);
  const steerIndex = history.findIndex(
    (event) => event.type === "user.message" && event.data.clientTurnId === COPILOT_STEER_TURN_ID,
  );
  const steer = history[steerIndex];
  const answered = history
    .slice(steerIndex + 1)
    .some((event) => event.type === "assistant.message" && event.agentId === undefined);
  const stopReason = Option.match(result, {
    onNone: () => "timed out",
    onSome: (response) => response.stopReason,
  });
  const problems = [
    steer === undefined ? "no user message carries the steer's mark" : undefined,
    first !== undefined && copilotSdkForkBoundary(history, first.id) !== undefined
      ? "the fork boundary cuts the turn at the steer"
      : undefined,
    steer !== undefined && !answered ? "the turn ended before the steer was answered" : undefined,
    history.some((event) => event.type === "abort")
      ? "the steer aborted the running turn"
      : undefined,
    stopReason === "end_turn" ? undefined : `the turn ended ${stopReason}`,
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
}, Effect.scoped);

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
      turn.stopReason === "end_turn"
        ? undefined
        : `${index === 0 ? "off" : "on"}: ended ${turn.stopReason}`,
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
      command: yield* copilotLaunchCommand(BINARY),
      args: [],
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
function turnProblems(
  turn: Effect.Success<ReturnType<typeof runTurnsInMode>>[number] | undefined,
  picked: string,
  ids: ReadonlyArray<string>,
) {
  if (turn?.status !== "completed") {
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
const endedBadly = (
  turn: { readonly status: string; readonly failure?: string | undefined } | undefined,
) =>
  `ended ${turn?.status ?? "before it started"}${turn?.failure === undefined ? "" : `: ${turn.failure}`}`;

/** Two listed models, one after the other in one thread. */
const checkModels = Effect.fn("forkLive.checkModels")(function* (
  models: readonly [NamedModel, NamedModel],
  ids: ReadonlyArray<string>,
) {
  const turns = yield* runTurnsInMode({
    cwd: makeScratchRepository(),
    runtimeMode: "approval-required",
    name: "models",
    prompts: models.map((model) => ({ text: OK_PROMPT, selection: select(model.id) })),
  });
  return paidResult(models.flatMap((model, index) => turnProblems(turns[index], model.id, ids)));
});

/** A name only Settings knows, picked in a thread that was opened with a listed model. */
const checkCustomModel = Effect.fn("forkLive.checkCustomModel")(function* (
  custom: NamedModel,
  listed: NamedModel,
  ids: ReadonlyArray<string>,
) {
  const [turn] = yield* runTurnsInMode({
    cwd: makeScratchRepository(),
    runtimeMode: "approval-required",
    name: "custom",
    customModel: custom.id,
    openWith: select(listed.id),
    prompts: [{ text: OK_PROMPT, selection: select(custom.id) }],
  });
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
  const efforts = effortsOf(model);
  const turns = yield* runTurnsInMode({
    cwd: makeScratchRepository(),
    runtimeMode: "approval-required",
    name: "options",
    prompts: efforts.map((effort) => ({
      text: OK_PROMPT,
      selection: select(model.id, { reasoning_effort: effort, context_tier: "long_context" }),
    })),
  });
  const tiers = copilotContextTiers(model);
  const prices = model.billing?.tokenPrices;
  const longCostsMore =
    (prices?.longContext?.inputPrice ?? 0) > (prices?.inputPrice ?? Number.POSITIVE_INFINITY) ||
    (prices?.longContext?.outputPrice ?? 0) > (prices?.outputPrice ?? Number.POSITIVE_INFINITY);
  const showsCost = tiers.some((tier) => tier.id === "long_context" && tier.description);
  const usedIn = (index: number) =>
    (turns[index]?.calls ?? []).flatMap(({ reasoningEffort }) => reasoningEffort ?? []);
  report(
    "INFO",
    `options: ${model.id} offers ${tiers
      .map((tier) => [tier.label, tier.description].filter(Boolean).join(", "))
      .join(" | ")}`,
  );
  return paidResult(
    [
      ...efforts.flatMap((effort, index) => {
        const turn = turns[index];
        if (turn?.status !== "completed") return turnProblems(turn, model.id, ids);
        const other = usedIn(index).find((used) => used !== effort);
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
    efforts.every(
      (effort, index) =>
        effort === "none" || turns[index]?.status !== "completed" || usedIn(index).length > 0,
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
const isWantedCommand = (request: string) =>
  request.includes('"kind":"execute"') &&
  request.replaceAll(/\s/g, "").includes("setTimeout(()=>{},20000)");

/**
 * The model is picked while Copilot reacts to a finished command. Copilot may postpone that, which
 * T3 Code shows as an error; the next message then picks it again, as a thread does.
 */
const checkModelAfterReaction = Effect.fn("forkLive.checkModelAfterReaction")(function* (
  from: NamedModel,
  to: NamedModel,
  ids: ReadonlyArray<string>,
) {
  // Read from Copilot's own events: the runtime holds a reaction back until it is followed.
  const reacting = yield* Deferred.make<void>();
  let answers = 0;
  let offered = false;
  let phase: "command" | "ended" | "reacting" | "over" = "command";
  const { runtime, calls, selectedModel, changePostponed } = yield* openRuntime(
    makeScratchRepository(),
    undefined,
    {
      name: "reaction",
      allows: isWantedCommand,
      observe: (event) => {
        if (event.agentId !== undefined) return;
        if (event.type === "system.notification" && event.data.kind.type === "shell_completed") {
          phase = "ended";
        } else if (event.type === "assistant.turn_start" && phase === "ended") {
          phase = "reacting";
          Deferred.doneUnsafe(reacting, Exit.void);
        } else if (event.type === "session.idle" && phase === "reacting") {
          phase = "over";
        } else if (event.type === "assistant.message" && event.data.content.trim() !== "") {
          answers++;
        }
      },
    },
  );
  let leftRunning = false;
  yield* runtime.copilotSdk.reportCommands({
    reportBackgroundCommands: ({ commands }) =>
      Effect.sync(() => {
        leftRunning ||= commands.length > 0;
      }),
    offerContinuation: () =>
      Effect.sync(() => {
        offered = true;
      }),
  });
  yield* runtime.start();
  yield* runtime.setModel(from.id);
  const ask = (text: string) =>
    runtime.prompt({ prompt: [{ type: "text", text }] }).pipe(Effect.timeoutOption(TURN_TIMEOUT));
  const ended = (response: Effect.Success<ReturnType<typeof ask>>) =>
    Option.match(response, { onNone: () => "by timeout", onSome: ({ stopReason }) => stopReason });
  const first = ended(yield* ask(COMMAND_PROMPT));
  if (first !== "end_turn") {
    return paidResult([`${from.id}: the message that starts the command ended ${first}`]);
  }
  if (!leftRunning) return paidResult([], `${from.id} left no command running`);
  if (phase !== "command") {
    return paidResult([], `the command was over before ${from.id} finished its message`);
  }
  const answeredFirst = wrongAnswerer(calls, from.id, ids);
  const reacted = yield* Deferred.await(reacting).pipe(Effect.timeoutOption("60 seconds"));
  if (Option.isNone(reacted)) {
    return paidResult([
      answeredFirst,
      `expected ${from.id} to react to the finished command, but it did not`,
    ]);
  }
  const answersBefore = answers;
  const following = yield* runtime.copilotSdk.followReaction.pipe(
    Effect.timeoutOption(TURN_TIMEOUT),
    Effect.forkChild,
  );
  yield* Effect.yieldNow;
  const changedInTime = String(phase) === "reacting";
  const change = yield* runtime.setModel(to.id).pipe(Effect.exit);
  const refused =
    Exit.isFailure(change) && !changePostponed()
      ? `changing to ${to.id} during the follow-up failed: ${reasonOf(change.cause)}`
      : undefined;
  const followUp = ended(yield* Fiber.join(following));
  const answeredCommand = answers > answersBefore;
  if (Exit.isFailure(change)) yield* runtime.setModel(to.id);
  const before = calls.length;
  const answersToCommand = answers;
  const next = ended(yield* ask(OK_PROMPT));
  const selected = yield* selectedModel;
  return paidResult(
    [
      answeredFirst,
      refused,
      followUp === "end_turn"
        ? undefined
        : `${from.id}: the follow-up to the finished command ended ${followUp}`,
      offered ? undefined : `${from.id}: T3 Code was not told of the follow-up`,
      answers > answersToCommand ? undefined : `${to.id}: the next message got no reply`,
      answeredCommand
        ? undefined
        : `${from.id}: the follow-up to the finished command brought no answer`,
      next === "end_turn" ? undefined : `${to.id}: the next message ended ${next}`,
      selected === to.id ? undefined : `picked ${to.id}, but Copilot has ${selected} selected`,
      wrongAnswerer(calls.slice(before), to.id, ids),
    ],
    changedInTime ? undefined : `${from.id} finished the follow-up before the model was changed`,
  );
}, Effect.scoped);

/** The thread shows each text Copilot kept once, and none of what a phase drafted. */
const checkFusion = Effect.fn("forkLive.checkFusion")(function* (tierId: string) {
  const drafts = new Map<string, string>();
  const keptThoughts = new Map<string, string>();
  const [turn] = yield* runTurnsInMode({
    cwd: makeScratchRepository(),
    runtimeMode: "approval-required",
    name: tierId,
    prompts: [{ text: FUSION_PROMPT, selection: select(MODEL.model, { auto_tier: tierId }) }],
    turnTimeout: PAID_LIMIT,
    observe: (event) => {
      if (event.agentId !== undefined) return;
      const texts = isProvisionalCopilotText(event) ? drafts : keptThoughts;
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
  if (turn?.status !== "completed") return paidResult([`the turn ${endedBadly(turn)}`]);
  // From the saved session, which never holds a draft, so this does not lean on the provider's idea
  // of what a draft is.
  const kept = turn.saved.flatMap((event) =>
    event.type === "assistant.message" &&
    event.agentId === undefined &&
    event.data.content.trim() !== ""
      ? [event.data.content.trim()]
      : [],
  );
  const shown = turn.replies;
  const isPartOf = (texts: Iterable<string>, state: string) =>
    [...texts].some((text) => text.trim().startsWith(state));
  const draftSeen = [...turn.everShown].some(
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
    (model) => effortsOf(model).length > 1 && copilotContextTiers(model).length > 0,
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
    const tier = visibleCopilotAutoTiers(catalog.auto).find(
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
  const path = yield* installedCopilot();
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
      !isCopilotAutoModel(model.id) &&
      (model.policy === undefined || model.policy.state === "enabled"),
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
      const long = copilotContextTiers(model).length > 0 ? "long" : "";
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
}).pipe(
  Effect.catchCause((cause) => Effect.sync(() => stopPaid(reasonOf(cause)))),
  Effect.provide(makeHostLayer(NodeOS.tmpdir())),
);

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
}).pipe(Effect.provide(makeHostLayer(scratchRepository)));

const program =
  command === "dry" ? dry : command === "live" ? (flags.paid ? paid : live) : undefined;
if (program === undefined) {
  console.log("usage: run through `node scripts/fork-check.ts dry|live`");
  process.exit(2);
}
await Effect.runPromise(
  program.pipe(
    Effect.provide(
      Layer.mergeAll(
        NodeServices.layer,
        NodeCrypto.layer,
        IdAllocator.layer.pipe(Layer.provide(NodeCrypto.layerSecureRandom)),
        McpProviderSessions.layer,
      ),
    ),
  ),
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
