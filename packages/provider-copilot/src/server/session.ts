import type {
  ElicitationContext,
  ElicitationResult,
  MCPServerConfig,
  PermissionHandler,
  PermissionRequest,
  PermissionRequestResult,
  SessionEvent,
  UserInputRequest,
} from "@microsoft/copilot-sdk";
import { AgentScopeThreadId } from "@t3tools/shared/AgentScope";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";

import { REFUSED } from "./approvals.ts";
import { commandResultText, t3OwnedCommand } from "./commands.ts";
import { PLAN_DECLINED_FEEDBACK, STEER_TURN_ID, turnBoundary } from "./conversation.ts";
import {
  copilotProtocolMismatchMessage,
  type CopilotSdkClient,
  type CopilotSdkCommand,
  type CopilotSdkModelCatalog,
  type CopilotSdkSession,
  type CopilotSdkSessionConfig,
  type CopilotSdkTask,
  type CopilotSdkTodo,
  type CopilotShellProcess,
  type SdkMode,
} from "./copilotSdkClient.ts";
import { contextTiers, isAutoModel, visibleAutoTiers } from "./models.ts";

const REQUEST_LIMIT = Duration.seconds(60);
const PING_LIMIT = Duration.seconds(30);
const CLOSE_LIMIT = Duration.seconds(10);
/** What a turn waits for before it can go on or end. */
const READ_LIMIT = Duration.seconds(5);
// Stop needs a few of these in a row, and the server waits 15 seconds for all of it.
const STOP_LIMIT = Duration.seconds(3);
const STOP_CHECK_INTERVAL = Duration.millis(250);
const STOP_CHECK_LIMIT = Duration.seconds(1);

const NOTHING_TO_COMPACT = "Nothing to compact.";
const AUTOPILOT_NOTICE = "It stays on in this thread until you send `/autopilot` again.";

const ReportedFailure = Schema.Struct({
  errorType: Schema.optionalKey(Schema.String),
  errorCode: Schema.optionalKey(Schema.String),
  statusCode: Schema.optionalKey(Schema.Number),
});

export class CopilotSessionError extends Schema.TaggedError<CopilotSessionError>()(
  "CopilotSessionError",
  {
    /** What Copilot was asked to do, as a verb phrase. */
    operation: Schema.String,
    /** Ready to show, with what to do about it where Copilot's error allows that. */
    detail: Schema.String,
    /** Set when Copilot itself reported the failure, so its process is still usable. */
    reported: Schema.optionalKey(ReportedFailure),
    /** The process has to be replaced before anything works again. */
    sessionLost: Schema.Boolean,
    /** Copilot has no session of the id it was asked for. */
    isMissing: Schema.Boolean,
    cause: Schema.optionalKey(Schema.Defect()),
  },
) {
  override get message(): string {
    return this.detail;
  }
}

export class CopilotTurnMissing extends Schema.TaggedError<CopilotTurnMissing>()(
  "CopilotTurnMissing",
  { sessionId: Schema.String, turnEventId: Schema.String },
) {
  override get message(): string {
    return `Copilot session ${this.sessionId} has no turn ${this.turnEventId}.`;
  }
}

/**
 * Copilot reports a used-up quota as `quota`, or as an ordinary `query` error with HTTP 402, and a
 * credit cap the user set as `session_limits`.
 */
export const isUsageLimit = ({ reported }: CopilotSessionError) =>
  reported?.errorType === "quota" ||
  reported?.errorType === "rate_limit" ||
  reported?.errorType === "session_limits" ||
  reported?.statusCode === 402 ||
  reported?.statusCode === 429;

/** Everything Copilot says by itself, in its order. `answer` works once; later calls do nothing. */
export type CopilotInbound =
  | { readonly type: "event"; readonly sessionId: string; readonly event: SessionEvent }
  | {
      readonly type: "approval";
      readonly request: PermissionRequest;
      readonly invocation: Parameters<PermissionHandler>[1];
      readonly answer: (result: PermissionRequestResult) => void;
    }
  | {
      readonly type: "question";
      readonly request: UserInputRequest;
      /** `undefined` declines it. */
      readonly answer: (
        reply: { readonly answer: string; readonly wasFreeform: boolean } | undefined,
      ) => void;
    }
  | {
      readonly type: "form";
      readonly request: ElicitationContext;
      readonly answer: (result: ElicitationResult) => void;
    };

export type CopilotPermissionMode = "manual" | "assisted";

/** Absent fields stay as they are, so "Default" is never sent. */
export interface CopilotSettings {
  readonly model?: string;
  readonly reasoningEffort?: string;
  readonly autoTier?: string;
  readonly contextTier?: string;
  readonly mode?: SdkMode;
  readonly permissionMode?: CopilotPermissionMode;
}

export type CopilotMcpServers = Readonly<Record<string, MCPServerConfig>>;

export interface CopilotSessionOptions {
  readonly cwd: string;
  readonly extraRoots: ReadonlyArray<string>;
  readonly systemInstructions?: string;
  readonly mcpServers: CopilotMcpServers;
  readonly disabledMcpServers: ReadonlyArray<string>;
  readonly deferMcpTools: boolean;
  readonly permissionMode: CopilotPermissionMode;
  /** Runs on the SDK's callback: put it in the queue and return. */
  readonly deliver: (inbound: CopilotInbound) => void;
}

export interface CopilotMessage {
  readonly prompt: string;
  /** Kept in the session's history in place of `prompt`. */
  readonly displayPrompt?: string;
  readonly images: ReadonlyArray<{ readonly data: string; readonly mimeType: string }>;
}

export interface CopilotCommand {
  /** The tool call that started it, or `shellId` while Copilot has not said which one did. */
  readonly id: string;
  /** Copilot's own name for it, as in the notification that it ended. */
  readonly shellId: string;
  readonly command: string;
  readonly pid?: number;
  readonly startedAt: string;
  /** Copilot neither waits for it nor speaks up when it ends. */
  readonly isDetached: boolean;
}

export interface CopilotTasks {
  /** In the background, with those that were stopped and left something running. */
  readonly commands: ReadonlyArray<CopilotCommand>;
  /** The ones the reply waits for. Stop has to end these too. */
  readonly foreground: ReadonlyArray<CopilotCommand>;
  readonly agentRunning: boolean;
}

export type CopilotCommandOutcome =
  | { readonly type: "answer"; readonly text: string | undefined }
  /** `notice` is for the user, next to the reply. */
  | { readonly type: "prompt"; readonly prompt: string; readonly notice?: string }
  | { readonly type: "model"; readonly model: string; readonly text: string | undefined }
  /** Copilot has no such command, so the message is ordinary text. */
  | { readonly type: "unknown" };

type Asked<A> = Effect.Effect<A, CopilotSessionError>;

export interface CopilotMcp {
  /** `undefined` when the session has no server of this name. */
  readonly status: (server: string) => Asked<string | undefined>;
  /** The page to approve on; `undefined` when saved credentials already connected the server. */
  readonly signIn: (server: string) => Asked<string | undefined>;
  readonly listTools: (
    server: string,
  ) => Asked<Awaited<ReturnType<CopilotSdkSession["mcpAppTools"]>>>;
  readonly callTool: (
    input: Parameters<CopilotSdkSession["callMcpAppTool"]>[0],
  ) => Asked<Awaited<ReturnType<CopilotSdkSession["callMcpAppTool"]>>>;
  readonly readResource: (input: {
    readonly server: string;
    readonly uri: string;
  }) => Asked<Awaited<ReturnType<CopilotSdkSession["readMcpAppResource"]>>>;
}

/** One open Copilot session. It knows nothing about turns. */
export interface CopilotSession {
  readonly sessionId: string;
  /** True once for each thread whose folder Copilot does not trust. */
  readonly takeUntrustedNotice: () => boolean;
  /** The mode Copilot really runs in: "manual" when it refused Assisted. */
  readonly permissionMode: () => CopilotPermissionMode;
  readonly configure: (settings: CopilotSettings) => Asked<void>;
  readonly mode: Asked<SdkMode>;
  /**
   * These three restore the thread's permission mode, then ask `stillWanted`, then call Copilot
   * with nothing in between. `undefined` means Copilot did not get it, or was stopped at it.
   */
  readonly send: (message: CopilotMessage, stillWanted: () => boolean) => Asked<string | undefined>;
  readonly steer: (
    message: CopilotMessage,
    stillWanted: () => boolean,
  ) => Asked<string | undefined>;
  readonly runCommand: (
    name: string,
    input: string | undefined,
    stillWanted: () => boolean,
  ) => Asked<CopilotCommandOutcome | undefined>;
  /**
   * Shared while one is under way: a second abort could arrive late and end the next turn. Read
   * `tasks` first, as Copilot no longer lists the commands this ends.
   */
  readonly abort: Asked<void>;
  /** Ends a running `compact`, which `abort` leaves alone. */
  readonly abortCompaction: Effect.Effect<void>;
  readonly compact: Asked<"compacted" | "nothing-to-compact">;
  readonly tasks: Asked<CopilotTasks>;
  /** Returns those not known to have ended. */
  readonly stopCommands: (
    commands: ReadonlyArray<CopilotCommand>,
  ) => Effect.Effect<ReadonlyArray<CopilotCommand>>;
  readonly stopAgent: (toolCallId: string) => Asked<void>;
  readonly history: Asked<ReadonlyArray<SessionEvent>>;
  /** Removes everything after this turn and returns what is left. */
  readonly rewindTo: (
    turnEventId: string,
  ) => Effect.Effect<ReadonlyArray<SessionEvent>, CopilotSessionError | CopilotTurnMissing>;
  readonly todos: Asked<ReadonlyArray<CopilotSdkTodo>>;
  readonly commands: Asked<ReadonlyArray<CopilotSdkCommand>>;
  readonly mcp: CopilotMcp;
  /** The failure Copilot reports in a `session.error`, with what the user can do about it. */
  readonly explain: (
    data: Extract<SessionEvent, { readonly type: "session.error" }>["data"],
  ) => CopilotSessionError;
  /** Stops nothing: a reply or command that still runs would go on unseen. */
  readonly disconnect: Effect.Effect<void>;
}

/** One Copilot process. */
export interface CopilotConnection {
  readonly connected: () => boolean;
  readonly ping: Asked<void>;
  readonly models: Asked<CopilotSdkModelCatalog>;
  readonly open: (options: CopilotSessionOptions) => Asked<CopilotSession>;
  readonly resume: (sessionId: string, options: CopilotSessionOptions) => Asked<CopilotSession>;
  /** Copies a session up to and including this turn; the whole session without one. */
  readonly fork: (
    sessionId: string,
    turnEventId?: string,
  ) => Effect.Effect<string, CopilotSessionError | CopilotTurnMissing>;
  readonly history: (sessionId: string) => Asked<ReadonlyArray<SessionEvent>>;
  readonly close: Effect.Effect<void>;
}

/** What goes on in a session, which outlives one handle on it when it is resumed in place. */
interface SessionWork {
  isReplying: boolean;
  /** The commands as last listed. */
  shells: ReadonlyArray<CopilotCommand>;
  /** Stopped, but something they started is still there. Copilot no longer lists these. */
  readonly unended: Map<string, CopilotCommand>;
  /** Command calls that have not ended, which is when Copilot names their shell. */
  readonly openCalls: Set<string>;
  readonly toolCallIds: Map<string, string>;
}

interface LiveSession {
  readonly work: SessionWork;
  readonly leave: () => void;
  readonly history: Asked<ReadonlyArray<SessionEvent>>;
  /** Returns whether there was a command to end. */
  readonly endWork: Effect.Effect<boolean>;
}

const makeWork = (): SessionWork => ({
  isReplying: false,
  shells: [],
  unended: new Map(),
  openCalls: new Set(),
  toolCallIds: new Map(),
});

const COMMAND_TOOLS: ReadonlySet<string> = new Set(["bash", "powershell", "local_shell"]);
const SHELL_ID = /<[^<>\n]*\bshellId: ([^\s<>]+)[^<>\n]*>/u;

/** Copilot lists a command by shell id, and names that shell only in the text of its tool call. */
const followWork = (work: SessionWork, event: SessionEvent) => {
  switch (event.type) {
    case "tool.execution_start":
      if (COMMAND_TOOLS.has(event.data.toolName)) work.openCalls.add(event.data.toolCallId);
      break;
    case "tool.execution_complete": {
      const { toolCallId, result } = event.data;
      if (!work.openCalls.delete(toolCallId)) break;
      const shellId = SHELL_ID.exec(result?.content ?? "")?.[1];
      // A later command can print the same text.
      if (shellId !== undefined && !work.toolCallIds.has(shellId)) {
        work.toolCallIds.set(shellId, toolCallId);
      }
      break;
    }
    case "assistant.turn_start":
      if (event.agentId === undefined) work.isReplying = true;
      break;
    case "assistant.idle":
    case "session.idle":
      if (event.agentId === undefined) work.isReplying = false;
      break;
  }
};

/** Copilot's three callbacks and its events, which all end when the session is left. */
const makeInbox = (deliver: CopilotSessionOptions["deliver"]) => {
  const refusals = new Set<() => void>();
  let isLeft = false;
  const ask = <Reply>(
    refusal: Reply,
    inbound: (answer: (reply: Reply) => void) => CopilotInbound,
  ) => {
    if (isLeft) return Promise.resolve(refusal);
    const { promise, resolve } = Promise.withResolvers<Reply>();
    const refuse = () => resolve(refusal);
    refusals.add(refuse);
    deliver(
      inbound((reply) => {
        refusals.delete(refuse);
        resolve(reply);
      }),
    );
    return promise;
  };
  return {
    isLeft: () => isLeft,
    leave: () => {
      isLeft = true;
      for (const refuse of refusals) refuse();
      refusals.clear();
    },
    event: (sessionId: string, event: SessionEvent) => {
      if (!isLeft) deliver({ type: "event", sessionId, event });
    },
    onApproval: ((request, invocation) =>
      ask<PermissionRequestResult>(REFUSED, (answer) => ({
        type: "approval",
        request,
        invocation,
        answer,
      }))) satisfies PermissionHandler,
    onQuestion: async (request: UserInputRequest) => {
      const reply = await ask<
        { readonly answer: string; readonly wasFreeform: boolean } | undefined
      >(undefined, (answer) => ({ type: "question", request, answer }));
      if (reply === undefined) throw new Error("The question was declined.");
      return reply;
    },
    onForm: (request: ElicitationContext) =>
      ask<ElicitationResult>({ action: "decline" }, (answer) => ({
        type: "form",
        request,
        answer,
      })),
  };
};

const sessionConfig = (
  options: CopilotSessionOptions,
  sandbox: Awaited<ReturnType<CopilotSdkClient["savedSandbox"]>>,
  inbox: ReturnType<typeof makeInbox>,
) =>
  ({
    clientName: "t3-code",
    workingDirectory: options.cwd,
    // Without this the runtime skips the user's own skills and the hooks in their Copilot home.
    enableConfigDiscovery: true,
    // Discovery would also start every Copilot extension, which T3 Code cannot show or approve.
    extensionSources: { user: false, project: false, plugins: false, session: false },
    // Copilot keeps no grant across a resume, so every open supplies it again.
    ...(options.extraRoots.length === 0
      ? {}
      : { filesystem: { additionalDirectories: [...options.extraRoots] } }),
    ...(options.systemInstructions === undefined
      ? {}
      : { systemMessage: { mode: "append" as const, content: options.systemInstructions } }),
    events: { streaming: true, includeSubAgentStreamingEvents: true },
    mcp: {
      enableApps: true,
      servers: Object.fromEntries(
        Object.entries(options.mcpServers).map(([name, server]) => [
          name,
          {
            ...server,
            tools: ["*"],
            // The model has to see T3 Code's own tools without searching for them.
            ...(name === "t3-code" ? { deferTools: "never" as const } : {}),
          },
        ]),
      ),
      ...(options.disabledMcpServers.length === 0
        ? {}
        : { disabledServers: [...options.disabledMcpServers] }),
    },
    // Preloading every tool of the user's own MCP servers can outgrow the default context window.
    tools: { search: { enabled: options.deferMcpTools } },
    permissions: {
      mode: options.permissionMode,
      onRequest: inbox.onApproval,
      ...(sandbox?.enabled === true ? { sandbox } : {}),
    },
    interaction: {
      onUserInputRequest: inbox.onQuestion,
      onElicitationRequest: inbox.onForm,
      // T3 Code owns plan approval: it shows the plan, and a later turn implements it.
      onExitPlanModeRequest: () => ({ approved: false, feedback: PLAN_DECLINED_FEEDBACK }),
    },
  }) satisfies CopilotSdkSessionConfig;

const isRunning = ({ status }: CopilotSdkTask) => status === "running" || status === "idle";

const isNothingToCompact = ({ detail }: CopilotSessionError) =>
  detail.endsWith(`failed with message: ${NOTHING_TO_COMPACT}`);

const failure = (
  operation: string,
  detail: string,
  more: Partial<Pick<CopilotSessionError, "reported" | "sessionLost" | "isMissing" | "cause">> = {},
) => new CopilotSessionError({ operation, detail, sessionLost: false, isMissing: false, ...more });

/** The process cannot serve any session once it says one of these. */
const LOST_SESSION_TEXTS = [
  "session event delivery failed: session not found: ",
  "session lock unavailable during is_session_generation_current: acquisition timed out",
];

/**
 * The last `/sandbox … session` choice, by session and by thread, for each provider instance.
 * Copilot forgets it when a session is reopened, and a thread can get a new session: `/clear`, a
 * rewind, or one that failed to load.
 */
const sandboxChoices = new Map<string, "enable" | "disable">();

/** Threads told that their folder is not trusted. Sessions reopen too often to repeat it. */
const toldUntrusted = new Set<string>();

/** Closing the scope closes the process. */
export const makeCopilotConnection = Effect.fn("makeCopilotConnection")(function* (options: {
  readonly instanceId: string;
  readonly client: CopilotSdkClient;
  readonly customModels: ReadonlyArray<string>;
  /** Ends these shells and all they started. Returns whether everything is known to have ended. */
  readonly endShells: (shells: ReadonlyArray<CopilotShellProcess>) => Effect.Effect<boolean>;
}) {
  const { client, customModels, endShells } = options;
  const threadId = yield* AgentScopeThreadId;
  const memoryKey = (id: string) => `${options.instanceId}:${id}`;
  const live = new Map<string, LiveSession>();
  const closed = yield* Deferred.make<never, CopilotSessionError>();
  let isClosing = false;
  let starting: Promise<void> | undefined;
  let catalog: CopilotSdkModelCatalog = { models: [] };

  const rememberSandbox = (sessionId: string, choice: "enable" | "disable" | undefined) => {
    for (const id of threadId === undefined ? [sessionId] : [sessionId, threadId]) {
      if (choice === undefined) sandboxChoices.delete(memoryKey(id));
      else sandboxChoices.set(memoryKey(id), choice);
    }
  };

  const isLost = (text: string) =>
    !client.connected() || LOST_SESSION_TEXTS.some((lost) => text.includes(lost));

  /** Only a call that names a session can find it missing: an MCP server has its own sessions. */
  const call = <A>(
    operation: string,
    run: () => Promise<A>,
    { limit = REQUEST_LIMIT, namesSession = false } = {},
  ) =>
    Effect.tryPromise({
      try: run,
      catch: (cause) => {
        const detail = cause instanceof Error ? cause.message : String(cause);
        const sessionLost = isLost(detail);
        const isMissing =
          namesSession && !sessionLost && /session not found|copilot has no session/i.test(detail);
        return failure(operation, detail, { sessionLost, isMissing, cause });
      },
    }).pipe(
      Effect.timeoutOrElse({
        duration: limit,
        orElse: () => {
          const detail = `Copilot did not ${operation} within ${Duration.toSeconds(limit)} seconds.`;
          return Effect.fail(failure(operation, detail, { sessionLost: isLost(detail) }));
        },
      }),
    );

  /** Asks Copilot for one thing. Nothing starts or goes on once the connection has closed. */
  const request: typeof call = (operation, run, limits) =>
    Effect.raceFirst(Deferred.await(closed), call(operation, run, limits));

  /** Starts the client once; after a failure the next call tries again. */
  const startClient = () =>
    (starting ??= client.start().catch((cause: unknown) => {
      starting = undefined;
      const mismatch = copilotProtocolMismatchMessage(cause);
      throw mismatch === undefined ? cause : new Error(mismatch, { cause });
    }));
  const start = request("start", startClient);

  const models = request("start", async () => {
    await startClient();
    catalog = await client.listModels();
    return catalog;
  });

  const makeSession = Effect.fnUntraced(function* (
    sdk: CopilotSdkSession,
    sessionOptions: CopilotSessionOptions,
    inbox: ReturnType<typeof makeInbox>,
    isResumed: boolean,
    savedSandbox: Awaited<ReturnType<CopilotSdkClient["savedSandbox"]>>,
  ) {
    const { sessionId } = sdk;
    // A native command can switch Copilot to allow-all; nothing is sent until it is switched back.
    const permissionLock = yield* Semaphore.make(1);
    let wantedPermissions = sessionOptions.permissionMode;
    let permissionsInForce = wantedPermissions;
    let model: {
      readonly modelId?: string | undefined;
      readonly reasoningEffort?: string | null | undefined;
      readonly contextTier?: string | null | undefined;
    } = {};
    /** The mode Copilot last changed to while a command ran. */
    let reportedMode: SdkMode | undefined;
    let aborting: Promise<void> | undefined;

    const isWanted = (stillWanted: () => boolean) => !isClosing && !inbox.isLeft() && stillWanted();
    const catalogModel = () => catalog.models.find(({ id }) => id === model.modelId);

    const mode = request(
      "say which mode it is in",
      async () => (await sdk.currentMode?.()) ?? "interactive",
      { limit: READ_LIMIT },
    );
    const history = request("read the conversation", () => sdk.history(), { namesSession: true });
    const commands = request("list its commands", () => sdk.commands());
    const setMode = (next: SdkMode) => request("change the mode", () => sdk.setMode(next));

    const applyPermissionMode = Effect.fnUntraced(function* (next: CopilotPermissionMode) {
      const operation = "change the permission mode";
      const set = (to: CopilotPermissionMode) =>
        request(operation, () => sdk.setPermissionMode(to));
      let result = yield* set(next);
      // Managed policy can refuse Assisted, which leaves the CLI where a command put it. Manual
      // still routes the request to the user, and the thread's own mode is kept so it does not
      // gain Manual's read-only shortcut.
      if (next === "assisted" && result.mode === "allow-all") result = yield* set("manual");
      if (result.mode !== "manual" && (!result.success || result.mode !== next)) {
        return yield* failure(operation, "Copilot could not restore the thread's permission mode.");
      }
      wantedPermissions = next;
      permissionsInForce = result.mode === "manual" ? "manual" : next;
    });

    const ensurePermissionMode = Effect.gen(function* () {
      const current = yield* request("say which permission mode it is in", () =>
        sdk.permissionMode(),
      );
      if (current !== permissionsInForce) yield* applyPermissionMode(wantedPermissions);
    });

    const resetApprovals = Effect.gen(function* () {
      const operation = "clear its session approvals";
      const { success } = yield* request(operation, () => sdk.resetSessionApprovals());
      if (!success) {
        return yield* failure(operation, "Copilot could not clear its session approvals.");
      }
    });

    const switchModel = Effect.fnUntraced(function* (
      input: Parameters<CopilotSdkSession["switchModel"]>[0],
    ) {
      const operation = "change the model";
      const result = yield* request(operation, () => sdk.switchModel(input));
      if (result.deferred || result.status === "confirmation_required") {
        return yield* failure(
          operation,
          result.message ??
            (result.deferred
              ? "Copilot queued the model change. Retry after the current turn finishes."
              : "Copilot needs confirmation to compact this conversation. Use /compact before retrying or keep the current model."),
        );
      }
      model = result.modelState ?? (yield* request(operation, () => sdk.currentModel()));
      if (
        result.persistenceError ||
        model.modelId !== input.modelId ||
        (input.contextTier != null && (model.contextTier ?? "default") !== input.contextTier)
      ) {
        return yield* failure(
          operation,
          result.persistenceError ??
            result.message ??
            "Copilot did not apply the requested model or context window.",
        );
      }
    });

    /** A saved choice can outlive what Copilot offers; its own default then does. */
    const skipOption = (option: string, value: string) =>
      Effect.logWarning("Copilot does not offer a chosen model option.", {
        option,
        value,
        model: model.modelId,
      });

    const configure = Effect.fn("CopilotSession.configure")(
      function* (settings: CopilotSettings) {
        const { permissionMode, reasoningEffort, autoTier, contextTier } = settings;
        if (permissionMode !== undefined && permissionMode !== wantedPermissions) {
          // First, so that a failure here is made up for by the next attempt.
          if (permissionMode === "manual") yield* resetApprovals;
          yield* applyPermissionMode(permissionMode);
        }
        if (settings.model !== undefined) {
          const modelId = settings.model;
          if (!catalog.models.some(({ id }) => id === modelId) && !customModels.includes(modelId)) {
            return yield* failure(
              "change the model",
              `The agent did not accept the model "${modelId}". Choose another model for this provider, then retry.`,
            );
          }
          yield* switchModel({ modelId });
        }
        if (reasoningEffort !== undefined) {
          if (catalogModel()?.supportedReasoningEfforts?.some((id) => id === reasoningEffort)) {
            yield* request("change the reasoning level", () =>
              sdk.setReasoningEffort(reasoningEffort),
            );
            model = { ...model, reasoningEffort };
          } else yield* skipOption("reasoning effort", reasoningEffort);
        }
        if (autoTier !== undefined) {
          if (
            isAutoModel(model.modelId ?? "") &&
            visibleAutoTiers(catalog.auto).some(({ id }) => id === autoTier)
          ) {
            yield* request("change the tier", () => sdk.setAutoTier(autoTier));
          } else yield* skipOption("tier", autoTier);
        }
        // Selecting the context window already in use would switch the model for nothing.
        if (contextTier !== undefined && contextTier !== (model.contextTier ?? "default")) {
          const tier = contextTiers(catalogModel()).find(({ id }) => id === contextTier);
          const effort = model.reasoningEffort ?? catalogModel()?.defaultReasoningEffort;
          if (tier !== undefined && model.modelId !== undefined) {
            yield* switchModel({
              modelId: model.modelId,
              contextTier: tier.id,
              ...(effort === undefined ? {} : { reasoningEffort: effort }),
            });
          } else yield* skipOption("context window", contextTier);
        }
        if (settings.mode !== undefined) {
          yield* setMode(settings.mode);
          yield* ensurePermissionMode;
        }
      },
      (effect) => permissionLock.withPermits(1)(effect),
    );

    const dispatch = (
      operation: string,
      { prompt, displayPrompt, images }: CopilotMessage,
      delivery: Pick<Parameters<CopilotSdkSession["send"]>[0], "clientTurnId" | "mode">,
      stillWanted: () => boolean,
    ) =>
      ensurePermissionMode.pipe(
        Effect.andThen(
          request(operation, async () => {
            if (!isWanted(stillWanted)) return undefined;
            work.isReplying = true;
            // One that never came back belongs to an earlier turn.
            if (delivery.mode === undefined) aborting = undefined;
            return sdk.send({
              prompt,
              ...(displayPrompt === undefined ? {} : { displayPrompt }),
              ...(images.length === 0
                ? {}
                : {
                    attachments: images.map(({ data, mimeType }) => ({
                      type: "blob" as const,
                      data,
                      mimeType,
                    })),
                  }),
              ...delivery,
            });
          }),
        ),
        permissionLock.withPermits(1),
      );

    const abort = request(
      "stop",
      () => {
        if (aborting !== undefined) return aborting;
        const own = sdk.abort().finally(() => {
          if (aborting === own) aborting = undefined;
        });
        aborting = own;
        return own;
      },
      { limit: STOP_LIMIT },
    );

    const listTasks = request("list its commands and agents", () => sdk.tasks(), {
      limit: STOP_LIMIT,
    }).pipe(
      Effect.map((tasks) => {
        const shells = tasks.flatMap((task) =>
          task.type === "shell" && isRunning(task)
            ? [
                {
                  isForeground: task.executionMode === "sync" && task.attachmentMode !== "detached",
                  command: {
                    id: work.toolCallIds.get(task.id) ?? task.id,
                    shellId: task.id,
                    command: task.command,
                    ...(task.pid === undefined ? {} : { pid: task.pid }),
                    startedAt: task.startedAt,
                    isDetached: task.attachmentMode === "detached",
                  } satisfies CopilotCommand,
                },
              ]
            : [],
        );
        work.shells = shells.map(({ command }) => command);
        return {
          commands: shells.flatMap((one) => (one.isForeground ? [] : [one.command])),
          foreground: shells.flatMap((one) => (one.isForeground ? [one.command] : [])),
          agentRunning: tasks.some((task) => task.type === "agent" && task.status === "running"),
        };
      }),
    );
    const isListed = ({ shellId }: CopilotCommand) =>
      work.shells.some((shell) => shell.shellId === shellId);
    const unlisted = () => [...work.unended.values()].filter((command) => !isListed(command));

    const stopCommands = Effect.fn("CopilotSession.stopCommands")(function* (
      stopped: ReadonlyArray<CopilotCommand>,
    ) {
      if (stopped.length === 0) return [];
      yield* Effect.forEach(
        stopped,
        ({ shellId }) =>
          request("stop a command", () => sdk.cancelTaskById(shellId), { limit: STOP_LIMIT }).pipe(
            Effect.ignore,
          ),
        { concurrency: "unbounded", discard: true },
      );
      const shells = stopped.flatMap(({ pid, startedAt }) =>
        pid === undefined ? [] : [{ pid, startedAt }],
      );
      let listed = stopped;
      const readListed = listTasks.pipe(
        Effect.tap(() =>
          Effect.sync(() => {
            listed = stopped.filter(isListed);
          }),
        ),
      );
      const [, isEnded] = yield* Effect.all(
        [Effect.ignore(readListed), shells.length === 0 ? Effect.succeed(true) : endShells(shells)],
        { concurrency: "unbounded" },
      );
      if (listed.length > 0) {
        // The list was read while the shells were still being ended.
        yield* readListed.pipe(
          Effect.delay(STOP_CHECK_INTERVAL),
          Effect.repeat({ while: () => listed.length > 0 }),
          Effect.timeout(STOP_CHECK_LIMIT),
          Effect.ignore,
        );
      }
      for (const command of stopped) {
        const { shellId } = command;
        if (isEnded || command.pid === undefined) work.unended.delete(shellId);
        else work.unended.set(shellId, work.unended.get(shellId) ?? command);
      }
      const left = stopped.filter(
        (command) => listed.includes(command) || work.unended.has(command.shellId),
      );
      if (left.length > 0) {
        yield* Effect.logWarning("Not every Copilot command is known to have stopped.");
      }
      return left;
    });

    const reloadSkills = request("reload its skills", () => sdk.reloadSkills()).pipe(
      Effect.map(({ errors, warnings }) => ({
        kind: "text" as const,
        text:
          [
            ...errors.map((error) => `Error: ${error}`),
            ...warnings.map((warning) => `Warning: ${warning}`),
          ].join("\n") || "Reloaded skills.",
      })),
    );

    /**
     * Copilot saves `/sandbox enable` without changing the open session, yet reports it as on. Says
     * what the sandbox really is, as managed policy or another thread can decide otherwise.
     */
    const applySavedSandbox = Effect.gen(function* () {
      const saved = yield* request("read the sandbox setting", () => client.savedSandbox());
      const { enabled } = yield* request("apply the sandbox setting", () =>
        sdk.applySandbox(saved ?? { enabled: false }),
      );
      return `Copilot's sandbox is ${enabled ? "on" : "off"} in this thread.`;
    }).pipe(
      Effect.mapError(({ operation, detail, sessionLost, cause }) =>
        failure(
          operation,
          `Copilot saved the sandbox setting but could not apply it to this thread. ${detail}`,
          { sessionLost, cause },
        ),
      ),
    );

    const answerSchedule = Effect.fnUntraced(function* (input: string) {
      const stop = /^(?:stop|cancel)\s+#?(\d+)$/i.exec(input);
      if (stop !== null) {
        const isStopped = yield* request("stop a schedule", () =>
          sdk.stopSchedule(Number(stop[1])),
        );
        return isStopped ? `Stopped schedule ${stop[1]}.` : `There is no schedule ${stop[1]}.`;
      }
      if (input !== "" && !/^(?:list|stop|cancel)\b/i.test(input)) {
        return "T3 Code cannot follow work Copilot starts on a schedule, so it did not schedule this. Use a scheduled task in T3 Code instead. `/every list` and `/every stop <id>` manage schedules this session already has.";
      }
      const schedules = yield* request("list its schedules", () => sdk.schedules());
      return schedules.length === 0
        ? "This session has no schedules."
        : schedules
            .map(({ id, prompt, nextRunAt }) => `- ${id}: ${prompt} (next run ${nextRunAt})`)
            .join("\n");
    });

    const answerOwnedCommand = Effect.fnUntraced(function* (
      owned: NonNullable<ReturnType<typeof t3OwnedCommand>>,
      input: string,
    ) {
      switch (owned) {
        case "permissions":
          return "T3 Code decides what Copilot may do. Nothing was changed. Use the thread's Permissions menu to see or change it.";
        case "reset-approvals":
          yield* resetApprovals;
          return "Cleared this session's Always allow answers.";
        case "plan":
          return "T3 Code did not run this. Use Plan mode in the composer and send your request without `/plan`.";
        case "fleet":
          return "T3 Code cannot follow the agents /fleet starts, so it did not run this. Ask Copilot to use background agents instead.";
        case "schedule":
          return yield* answerSchedule(input);
      }
    });

    const runCommand = Effect.fn("CopilotSession.runCommand")(function* (
      name: string,
      input: string | undefined,
      stillWanted: () => boolean,
    ): Effect.fn.Return<CopilotCommandOutcome | undefined, CopilotSessionError> {
      const owned = t3OwnedCommand(name);
      if (owned !== undefined) {
        if (!isWanted(stillWanted)) return undefined;
        const text = yield* answerOwnedCommand(owned, input ?? "");
        return isWanted(stillWanted) ? { type: "answer", text } : undefined;
      }
      const known = (yield* commands).find((command) => command.name === name);
      const isReload =
        known?.kind !== "skill" &&
        ((name === "skills" && input?.toLowerCase() === "reload") ||
          (name === "reload-skills" && input === undefined));
      if (known === undefined && !isReload) return { type: "unknown" };

      const result = yield* permissionLock.withPermits(1)(
        Effect.gen(function* () {
          yield* ensurePermissionMode;
          if (!isWanted(stillWanted)) return undefined;
          reportedMode = undefined;
          const invoked = yield* isReload
            ? reloadSkills
            : request("run the command", () => sdk.invokeCommand(name, input), {
                limit: Duration.infinity,
              }).pipe(
                Effect.catchIf(isNothingToCompact, () =>
                  Effect.succeed({ kind: "text" as const, text: NOTHING_TO_COMPACT }),
                ),
              );
          // Copilot leaves the mode a command asks for to the host.
          if ("mode" in invoked && invoked.mode !== undefined) {
            yield* setMode(invoked.mode);
            reportedMode = invoked.mode;
          }
          yield* ensurePermissionMode;
          return invoked;
        }).pipe(
          // Stopping a compaction makes the command fail.
          Effect.catchIf(
            () => !isWanted(stillWanted),
            () => Effect.undefined,
          ),
        ),
      );
      if (result === undefined) return undefined;
      const autopilotNotice =
        name === "autopilot" &&
        (reportedMode ?? (yield* Effect.orElseSucceed(mode, () => undefined))) === "autopilot"
          ? AUTOPILOT_NOTICE
          : undefined;
      if (result.kind === "agent-prompt") {
        const notice = [result.notice, autopilotNotice].filter(Boolean).join("\n\n");
        return {
          type: "prompt",
          prompt: result.prompt,
          ...(notice === "" ? {} : { notice }),
        };
      }
      const sandboxNotice =
        name === "sandbox" &&
        "runtimeSettingsChanged" in result &&
        result.runtimeSettingsChanged === true
          ? yield* applySavedSandbox
          : undefined;
      const text =
        [commandResultText(result), sandboxNotice, autopilotNotice].filter(Boolean).join("\n\n") ||
        undefined;
      return result.kind === "set-model"
        ? { type: "model", model: result.model, text }
        : { type: "answer", text };
    });

    const hintFor = ({ message, errorCode }: Parameters<CopilotSession["explain"]>[0]) => {
      if (errorCode === "request_too_large") {
        return "To continue, start a new thread, or go back to before large images or files were added.";
      }
      // Copilot can save an on-demand tool call without its namespace, and GPT models then refuse
      // every later request in the conversation (github/copilot-cli#5400).
      if (message.includes("Missing namespace for function_call")) {
        return "To continue, switch this thread to a Claude model, or start a new thread.";
      }
      // Copilot refuses a turn whose instructions and tool definitions alone exceed the window.
      if (errorCode !== "static_context_blocked" && !message.includes("static system messages")) {
        return undefined;
      }
      const hasLongContext = contextTiers(catalogModel()).some(({ id }) => id === "long_context");
      const remedies = [
        ...(sessionOptions.deferMcpTools
          ? []
          : ['turn on "Load MCP tools on demand" in Settings > Providers > GitHub Copilot']),
        ...(hasLongContext && model.contextTier !== "long_context"
          ? ["choose the Long context for this model"]
          : []),
        "remove MCP servers you do not use from Copilot's configuration",
      ];
      return `To fix this, ${remedies.join(", or ")}.`;
    };

    // Copilot leaves its saved sandbox setting to the host. Opening with a disabled policy fails
    // where an organization requires the sandbox. Applied afterwards it yields to that policy, and
    // its rules still serve `/sandbox enable session`.
    const { sessionChoice } = yield* request("read the sandbox state", () => sdk.sandboxState());
    if (savedSandbox?.enabled === false && !sessionChoice) {
      yield* request("apply the sandbox setting", () => sdk.applySandbox(savedSandbox));
    }
    const choice =
      sandboxChoices.get(memoryKey(sessionId)) ??
      (threadId === undefined ? undefined : sandboxChoices.get(memoryKey(threadId)));
    if (choice !== undefined && !sessionChoice) {
      const operation = "restore the thread's sandbox";
      yield* request(operation, () => sdk.invokeCommand("sandbox", `${choice} session`));
      const { enabled } = yield* request(operation, () => sdk.sandboxState());
      if (choice === "enable" && !enabled) {
        return yield* failure(operation, "Copilot could not turn this thread's sandbox back on.");
      }
      rememberSandbox(sessionId, choice);
    }
    // Changing Permissions resumes the session. Copilot documents "Always allow" answers as lasting
    // through a resume, and those given under Auto must not go on approving in Supervised.
    if (isResumed && wantedPermissions === "manual") yield* resetApprovals;

    const previous = live.get(sessionId);
    const work = previous?.work ?? makeWork();
    previous?.leave();
    const unsubscribe = sdk.on((event) => {
      followWork(work, event);
      if (event.type === "session.sandbox_state_changed") {
        const { sessionOverride } = event.data;
        rememberSandbox(
          sessionId,
          sessionOverride === null ? undefined : sessionOverride ? "enable" : "disable",
        );
      } else if (event.type === "session.mode_changed" && event.agentId === undefined) {
        reportedMode = event.data.newMode;
      } else if (event.type === "session.model_change" && event.agentId === undefined) {
        const { newModel, reasoningEffort, contextTier } = event.data;
        model = { modelId: newModel, reasoningEffort, contextTier };
      }
      inbox.event(sessionId, event);
    });
    const leave = () => {
      unsubscribe();
      inbox.leave();
    };
    const self: LiveSession = {
      work,
      leave,
      history,
      endWork: Effect.gen(function* () {
        if (client.connected()) {
          yield* Effect.all(
            [
              // First, as Copilot no longer lists the commands an abort has ended.
              Effect.ignore(listTasks),
              // A reply that goes on could start another command.
              work.isReplying ? Effect.ignore(abort) : Effect.void,
            ],
            { concurrency: "unbounded", discard: true },
          );
        }
        // Copilot starts a command detached so that it outlives the session.
        const running = [...work.shells, ...unlisted()].filter(({ isDetached }) => !isDetached);
        yield* stopCommands(running);
        return running.length > 0;
      }),
    };
    live.set(sessionId, self);

    // Copilot restores Plan with the session. T3 Code applies Plan itself while the thread is in
    // it, so a restored one would outlast the user leaving Plan mode.
    if ((yield* mode) === "plan") {
      yield* setMode("interactive");
      if ((yield* mode) === "plan") {
        return yield* failure("change the mode", "Copilot could not leave its saved Plan mode.");
      }
    }
    yield* ensurePermissionMode;
    model = yield* request("say which model it uses", () => sdk.currentModel());

    const session: CopilotSession = {
      sessionId,
      takeUntrustedNotice: () => {
        const key = memoryKey(threadId ?? sessionId);
        if (sdk.untrusted !== true || toldUntrusted.has(key)) return false;
        toldUntrusted.add(key);
        return true;
      },
      permissionMode: () => permissionsInForce,
      configure,
      mode,
      send: Effect.fn("CopilotSession.send")((message, stillWanted) =>
        dispatch("take the message", message, {}, stillWanted),
      ),
      steer: Effect.fn("CopilotSession.steer")((message, stillWanted) =>
        // Copilot reads it before its next model request in this turn; nothing running stops.
        dispatch(
          "take the message",
          message,
          { clientTurnId: STEER_TURN_ID, mode: "immediate" },
          stillWanted,
        ),
      ),
      runCommand,
      abort,
      abortCompaction: request("stop compacting", () => sdk.abortCompaction(), {
        limit: STOP_LIMIT,
      }).pipe(Effect.ignore),
      compact: request("compact the conversation", () => sdk.compact(), {
        limit: Duration.infinity,
      }).pipe(
        Effect.flatMap(({ success }) =>
          success
            ? Effect.succeed("compacted" as const)
            : Effect.fail(
                failure("compact the conversation", "Copilot could not compact the conversation."),
              ),
        ),
        Effect.catchIf(isNothingToCompact, () => Effect.succeed("nothing-to-compact" as const)),
      ),
      tasks: listTasks.pipe(
        Effect.map((listed) => ({
          ...listed,
          // Copilot does not react to the end of these any more.
          commands: [
            ...listed.commands,
            ...unlisted().map((command) => ({ ...command, isDetached: true })),
          ],
        })),
      ),
      stopCommands,
      stopAgent: Effect.fn("CopilotSession.stopAgent")(function* (toolCallId) {
        const operation = "stop the agent";
        if (
          !(yield* request(operation, () => sdk.cancelTask(toolCallId), { limit: CLOSE_LIMIT }))
        ) {
          return yield* failure(operation, `Copilot has no running task for ${toolCallId}.`);
        }
      }),
      history,
      rewindTo: Effect.fn("CopilotSession.rewindTo")(function* (turnEventId) {
        const events = yield* history;
        const boundary = turnBoundary(events, turnEventId);
        if (!boundary.found) return yield* new CopilotTurnMissing({ sessionId, turnEventId });
        const { nextEventId } = boundary;
        if (nextEventId === undefined) return events;
        yield* request("rewind the conversation", () => sdk.truncate(nextEventId));
        return events.slice(
          0,
          events.findIndex(({ id }) => id === nextEventId),
        );
      }),
      todos: request("read its task list", () => sdk.todos(), { limit: READ_LIMIT }),
      commands,
      mcp: {
        status: (server) => request("list its MCP servers", () => sdk.mcpServerStatus(server)),
        signIn: (server) =>
          request("sign in to the MCP server", () => sdk.signInToMcpServer(server)),
        listTools: (server) => request("list the MCP tools", () => sdk.mcpAppTools(server)),
        callTool: (input) =>
          request("call the MCP tool", () => sdk.callMcpAppTool(input), {
            limit: Duration.infinity,
          }),
        readResource: ({ server, uri }) =>
          request("read the MCP resource", () => sdk.readMcpAppResource(server, uri)),
      },
      explain: (data) => {
        const { message, errorType, errorCode, statusCode } = data;
        const hint = hintFor(data);
        return failure("answer", hint === undefined ? message : `${message} ${hint}`, {
          reported: {
            errorType,
            ...(errorCode === undefined ? {} : { errorCode }),
            ...(statusCode === undefined ? {} : { statusCode }),
          },
          sessionLost: isLost(message),
        });
      },
      disconnect: Effect.suspend(() => {
        leave();
        // Closing a handle the session was resumed past would close the new one with it.
        if (live.get(sessionId) !== self) return Effect.void;
        live.delete(sessionId);
        return request("close the session", () => sdk.disconnect(), { limit: READ_LIMIT }).pipe(
          Effect.ignore,
        );
      }),
    };
    return session;
  });

  const openSession = Effect.fnUntraced(function* (
    sessionOptions: CopilotSessionOptions,
    resumedId?: string,
  ) {
    yield* models;
    const sandbox = yield* request("read the sandbox setting", () => client.savedSandbox());
    const inbox = makeInbox(sessionOptions.deliver);
    const config = sessionConfig(sessionOptions, sandbox, inbox);
    const sdk = yield* resumedId === undefined
      ? request("open a session", () => client.createSession(config))
      : request("resume the session", () => client.resumeSession(resumedId, config), {
          namesSession: true,
        });
    const before = live.get(sdk.sessionId);
    return yield* makeSession(sdk, sessionOptions, inbox, resumedId !== undefined, sandbox).pipe(
      Effect.onError(() =>
        Effect.suspend(() => {
          const current = live.get(sdk.sessionId);
          inbox.leave();
          // To Copilot the handle from before this one is the same session.
          if (current !== undefined && current === before) return Effect.void;
          current?.leave();
          live.delete(sdk.sessionId);
          return request("close the session", () => sdk.disconnect(), { limit: READ_LIMIT }).pipe(
            Effect.ignore,
          );
        }),
      ),
    );
  });

  const history = (sessionId: string) =>
    start.pipe(
      Effect.andThen(
        Effect.suspend(
          () =>
            live.get(sessionId)?.history ??
            request("read the conversation", () => client.sessionHistory(sessionId), {
              namesSession: true,
            }),
        ),
      ),
    );

  const shutDown = yield* Effect.cached(
    Effect.gen(function* () {
      isClosing = true;
      const open = [...live.values()];
      for (const { leave } of open) leave();
      // Closing only suspends a session's work, which can leave a command running.
      const hadCommands = yield* Effect.forEach(open, ({ endWork }) => endWork, {
        concurrency: "unbounded",
      });
      yield* Deferred.fail(closed, failure("answer", "Copilot was closed.", { sessionLost: true }));
      yield* call("close", () => client.stop(), {
        // Stop between turns ends here too, and the server's 15 seconds cover all of it.
        limit: hadCommands.includes(true) ? STOP_LIMIT : CLOSE_LIMIT,
      }).pipe(
        Effect.catch(() => call("close", () => client.forceStop(), { limit: CLOSE_LIMIT })),
        Effect.ignore,
      );
    }),
  );
  // A close that was given up halfway would start over with the next one.
  const close = Effect.uninterruptible(shutDown);
  yield* Effect.addFinalizer(() => close);

  const connection: CopilotConnection = {
    connected: client.connected,
    ping: request("respond", () => client.ping(), { limit: PING_LIMIT }).pipe(
      Effect.mapError(({ operation, detail, cause }) =>
        failure(operation, detail, { sessionLost: true, cause }),
      ),
      Effect.asVoid,
    ),
    models,
    open: Effect.fn("CopilotConnection.open")((sessionOptions) => openSession(sessionOptions)),
    resume: Effect.fn("CopilotConnection.resume")((sessionId, sessionOptions) =>
      openSession(sessionOptions, sessionId),
    ),
    fork: Effect.fn("CopilotConnection.fork")(function* (sessionId, turnEventId) {
      yield* start;
      let nextEventId: string | undefined;
      if (turnEventId !== undefined) {
        const boundary = turnBoundary(yield* history(sessionId), turnEventId);
        if (!boundary.found) return yield* new CopilotTurnMissing({ sessionId, turnEventId });
        nextEventId = boundary.nextEventId;
      }
      const forked = yield* request("copy the session", () => client.fork(sessionId, nextEventId), {
        namesSession: true,
      });
      // The copy starts without the sandbox choice of the thread it came from.
      const choice = sandboxChoices.get(memoryKey(sessionId));
      if (choice !== undefined) sandboxChoices.set(memoryKey(forked), choice);
      return forked;
    }),
    history,
    close,
  };
  return connection;
});
