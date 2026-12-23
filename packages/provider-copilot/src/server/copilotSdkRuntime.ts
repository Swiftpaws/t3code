import type {
  ElicitationResult,
  Model,
  PermissionRequestResult,
  SessionEvent,
  SessionOptionsBase,
} from "@microsoft/copilot-sdk";

import type { AcpAdapterExtensionContext } from "@t3tools/provider-acp/server/adapter";
import type { AcpSessionRuntimeOptions } from "@t3tools/provider-acp/server/AcpSessionRuntime";
import * as AcpSessionRuntime from "@t3tools/provider-acp/server/AcpSessionRuntime";
import { unknownRecord } from "@t3tools/provider-acp/server/clientPolicy";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import { AgentScopeThreadId } from "@t3tools/shared/AgentScope";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import type * as AcpSchema from "effect-acp/compat";
import * as AcpErrors from "effect-acp/errors";

import {
  ACP_MODES,
  ACP_MODE_BY_SDK_MODE,
  copilotProtocolMismatchMessage,
  DEFAULT_ACP_MODE_ID,
  sdkModeForAcpMode,
  type CopilotSdkClient,
  type CopilotSdkCommand,
  type CopilotSdkModelCatalog,
  type CopilotSdkSession,
  type CopilotSdkSessionConfig,
  type CopilotSdkTask,
  type CopilotShellProcess,
  type SdkMode,
} from "./copilotSdkClient.ts";
import {
  COPILOT_META_KEY,
  COPILOT_STEER_TURN_ID,
  COPILOT_SESSION_EVENT,
  FORK_EVENT_META_KEY,
  FORWARDED_SESSION_EVENTS,
  PERMISSION_OPTIONS,
  PLAN_DECLINED_FEEDBACK,
  copilotApprovalPresentation,
  copilotCommandResultText,
  copilotPermissionDecision,
  copilotPermissionToolCall,
  copilotSdkConfigOptions,
  copilotSdkForkBoundary,
  copilotSdkHistoryMessage,
  copilotSdkInjectedSteerId,
  copilotSdkMcpServers,
  copilotSdkPrompt,
  copilotSdkTodoPlan,
  copilotSdkTurnEnd,
  copilotSessionApproval,
  copilotSlashCommand,
  splitT3PromptEnvelope,
  mcpSignInNotice,
  copilotContextTiers,
  currentAutoTier,
  makeCopilotAutopilotSummary,
  makeCopilotSdkEventTranslator,
  makeCopilotTodoScope,
  makeInitializeResult,
  stringField,
  t3OwnedCopilotCommand,
  visibleCopilotAutoTiers,
} from "./copilotSdkEvents.ts";

const CONNECTION_WATCHDOG_INTERVAL = Duration.seconds(10);
const CONNECTION_PING_TIMEOUT = Duration.seconds(30);
const STOP_TIMEOUT = Duration.seconds(10);
/** Output waits for the read, so a CLI that does not answer must not hold it for long. */
const TODOS_TIMEOUT = Duration.seconds(5);
// Stop needs a few of these in a row, and the server waits 15 seconds for all of it.
const TASKS_TIMEOUT = Duration.seconds(3);
const STOP_CHECK_INTERVAL = Duration.millis(250);
const STOP_CHECK_TIMEOUT = Duration.seconds(1);
/** An answered turn stays open without this answer, so it gets longer. */
const CLOSE_TIMEOUT = Duration.seconds(5);
/** Copilot reacts to a finished command about a second after listing it as finished. */
const REACTION_WAIT = Duration.seconds(3);

const ignoreHandler = () => Effect.void;

const UNUSED_ACP_CLIENT_HANDLERS = {
  handleMcpConnect: ignoreHandler,
  handleMcpMessage: ignoreHandler,
  handleMcpDisconnect: ignoreHandler,
  handleMcpNotification: ignoreHandler,
  handleReadTextFile: ignoreHandler,
  handleWriteTextFile: ignoreHandler,
  handleCreateTerminal: ignoreHandler,
  handleTerminalOutput: ignoreHandler,
  handleTerminalWaitForExit: ignoreHandler,
  handleTerminalKill: ignoreHandler,
  handleTerminalRelease: ignoreHandler,
  handleElicitationComplete: ignoreHandler,
  handleUnknownExtRequest: ignoreHandler,
  handleUnknownExtNotification: ignoreHandler,
  handleExtRequest: ignoreHandler,
} as const;

const requestError = (method: string, cause: unknown, data?: unknown) =>
  new AcpErrors.AcpRequestError({
    code: -32603,
    errorMessage: cause instanceof Error ? cause.message : String(cause),
    method,
    data,
  });

const NOTHING_TO_COMPACT = "Nothing to compact.";
const NOTHING_TO_COMPACT_MESSAGE = {
  sessionUpdate: "agent_message_chunk",
  content: { type: "text", text: NOTHING_TO_COMPACT },
} satisfies AcpSchema.SessionUpdate;
/** Copilot answers a `/compact` it has no use for with an error. */
const isNothingToCompact = (error: AcpErrors.AcpRequestError) =>
  error.errorMessage.endsWith(`failed with message: ${NOTHING_TO_COMPACT}`);

const COMMAND_ENDED_FIRST_NOTICE = {
  sessionUpdate: "notice",
  severity: "info",
  title: "A command finished as you sent this",
  description: "Copilot may answer the command instead. If it does, send your message again.",
} satisfies AcpSchema.SessionUpdate;

const UNTRUSTED_NOTICE = {
  sessionUpdate: "notice",
  severity: "warning",
  title: "Copilot does not trust this folder",
  description:
    "This project's hooks, skills, agents and MCP servers are off, and so are language servers and your plugins. To turn them on, run `copilot` on the server in the main folder of each project this thread uses, choose to remember it, then start a new thread.",
} satisfies AcpSchema.SessionUpdate;

const addUsage = (
  first: AcpSchema.PromptResponse["usage"],
  second: AcpSchema.PromptResponse["usage"],
): AcpSchema.PromptResponse["usage"] =>
  first == null || second == null
    ? (first ?? second)
    : {
        inputTokens: first.inputTokens + second.inputTokens,
        outputTokens: first.outputTokens + second.outputTokens,
        cachedReadTokens: (first.cachedReadTokens ?? 0) + (second.cachedReadTokens ?? 0),
        totalTokens: first.totalTokens + second.totalTokens,
      };

const unsupported = (method: string) =>
  Effect.fail(
    new AcpErrors.AcpRequestError({
      code: -32601,
      errorMessage: `Copilot's SDK transport does not support ${method}.`,
      method,
      data: undefined,
    }),
  );

type CopilotSdkCommandReports = Pick<
  AcpAdapterExtensionContext,
  "offerContinuation" | "reportBackgroundCommands"
>;

export interface CopilotSdkControls {
  readonly steer: (input: {
    readonly text: string;
    readonly images?: ReadonlyArray<{ readonly data: string; readonly mimeType: string }>;
  }) => Effect.Effect<string, AcpErrors.AcpError>;
  readonly disconnected: () => boolean;
  readonly compact: Effect.Effect<"nothing-to-compact" | void, AcpErrors.AcpError>;
  readonly quiet: Effect.Effect<void, AcpErrors.AcpError>;
  readonly rollback: (turnEventId: string) => Effect.Effect<void, AcpErrors.AcpError>;
  readonly stopTask: (taskId: string) => Effect.Effect<void, AcpErrors.AcpError>;
  readonly reportCommands: (to: CopilotSdkCommandReports) => Effect.Effect<void>;
  /** Runs Copilot's waiting reaction to a finished command, if there is one. */
  readonly followReaction: Effect.Effect<AcpSchema.PromptResponse, AcpErrors.AcpError>;
  readonly mcpApps: {
    readonly listTools: (
      server: string,
    ) => Effect.Effect<ReadonlyArray<ProviderAdapter.ProviderAdapterMcpTool>, AcpErrors.AcpError>;
    readonly callTool: (input: {
      readonly server: string;
      readonly tool: string;
      readonly arguments: Record<string, unknown>;
    }) => Effect.Effect<ProviderAdapter.ProviderAdapterMcpCallToolResult, AcpErrors.AcpError>;
    readonly readResource: (input: {
      readonly server: string;
      readonly uri: string;
    }) => Effect.Effect<{ readonly contents: ReadonlyArray<unknown> }, AcpErrors.AcpError>;
  };
  readonly mcpServers: {
    readonly sessionId: () => string | undefined;
    readonly status: (server: string) => Effect.Effect<string | undefined, AcpErrors.AcpError>;
    readonly signIn: (server: string) => Effect.Effect<string | undefined, AcpErrors.AcpError>;
  };
}

export type CopilotSdkSessionRuntime = AcpSessionRuntime.AcpSessionRuntime["Service"] & {
  readonly copilotSdk: CopilotSdkControls;
};

const controlsByRuntime = new WeakMap<
  AcpSessionRuntime.AcpSessionRuntime["Service"],
  CopilotSdkControls
>();

const requireControls = (
  runtime: AcpSessionRuntime.AcpSessionRuntime["Service"],
  method: string,
): Effect.Effect<CopilotSdkControls, AcpErrors.AcpError> => {
  const controls = controlsByRuntime.get(runtime);
  return controls === undefined ? unsupported(method) : Effect.succeed(controls);
};

export const isCopilotSdkDisconnected = (runtime: AcpSessionRuntime.AcpSessionRuntime["Service"]) =>
  controlsByRuntime.get(runtime)?.disconnected() === true;

export const copilotSdkSteering = {
  send: (
    runtime: AcpSessionRuntime.AcpSessionRuntime["Service"],
    _sessionId: string,
    text: string,
    images: ReadonlyArray<AcpSchema.ContentBlock>,
  ) =>
    requireControls(runtime, "copilot/steer").pipe(
      Effect.flatMap((controls) =>
        controls.steer({
          text,
          images: images.flatMap((block) =>
            block.type === "image" ? [{ data: block.data, mimeType: block.mimeType }] : [],
          ),
        }),
      ),
    ),
  injectedSteerId: copilotSdkInjectedSteerId,
};

export const compactCopilotSdkSession = (
  runtime: AcpSessionRuntime.AcpSessionRuntime["Service"],
  _sessionId: string,
) =>
  requireControls(runtime, "copilot/compact").pipe(Effect.flatMap((controls) => controls.compact));

export const rollbackCopilotSdkSession = (
  runtime: AcpSessionRuntime.AcpSessionRuntime["Service"],
  _sessionId: string,
  turnEventId: string,
) =>
  requireControls(runtime, "copilot/rollback").pipe(
    Effect.flatMap((controls) => controls.rollback(turnEventId)),
  );

/** Ends what Copilot still runs. Fails when something could not be stopped. */
export const quietCopilotSdkSession = (runtime: AcpSessionRuntime.AcpSessionRuntime["Service"]) =>
  requireControls(runtime, "copilot/rollback").pipe(Effect.flatMap((controls) => controls.quiet));

export const stopCopilotSdkTask = (
  runtime: AcpSessionRuntime.AcpSessionRuntime["Service"],
  taskId: string,
) =>
  requireControls(runtime, "copilot/stop-task").pipe(
    Effect.flatMap((controls) => controls.stopTask(taskId)),
  );

/** Lets a turn end while its commands run. Without it a turn lasts until they have ended. */
export const reportCopilotSdkCommands = (
  context: CopilotSdkCommandReports & Pick<AcpAdapterExtensionContext, "runtime">,
) =>
  requireControls(context.runtime, "copilot/commands").pipe(
    Effect.flatMap((controls) => controls.reportCommands(context)),
    Effect.ignore,
  );

export const followCopilotSdkReaction = (runtime: AcpSessionRuntime.AcpSessionRuntime["Service"]) =>
  requireControls(runtime, "copilot/reaction").pipe(
    Effect.flatMap((controls) => controls.followReaction),
  );

export const copilotSdkMcpAppControls = (
  runtime: AcpSessionRuntime.AcpSessionRuntime["Service"],
): Effect.Effect<CopilotSdkControls["mcpApps"], AcpErrors.AcpError> =>
  requireControls(runtime, "copilot/mcp-app").pipe(Effect.map((controls) => controls.mcpApps));

export const copilotSdkMcpServerControls = (
  runtime: AcpSessionRuntime.AcpSessionRuntime["Service"],
): Effect.Effect<CopilotSdkControls["mcpServers"], AcpErrors.AcpError> =>
  requireControls(runtime, "copilot/mcp-server").pipe(
    Effect.map((controls) => controls.mcpServers),
  );

type ElicitationContent = NonNullable<ElicitationResult["content"]>;

/** The shared question card shows forms only, so a link becomes a question with one answer. */
function openLinkForm(request: { readonly url?: string }) {
  if (!/^https?:\/\//i.test(request.url ?? "")) return undefined;
  return {
    type: "object" as const,
    properties: {
      link: {
        type: "string" as const,
        description: request.url,
        enum: ["I opened the link"],
      },
    },
    required: ["link"],
  };
}

type CopilotSdkSavedSandbox = Awaited<ReturnType<CopilotSdkClient["savedSandbox"]>>;

type CommandEnd = Extract<
  Extract<SessionEvent, { type: "system.notification" }>["data"]["kind"],
  { type: "shell_completed" }
>;

interface TokenUsage {
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly cachedReadTokens: number;
}

interface ActivePrompt {
  readonly sessionId: string;
  readonly done: Deferred.Deferred<AcpSchema.PromptResponse, AcpErrors.AcpError>;
  readonly messageId: Deferred.Deferred<string | undefined>;
  /** Steers run as their own Copilot requests but belong to this turn. */
  readonly steerIds: Set<string>;
  readonly readMessages: Set<string>;
  steerSent?: Deferred.Deferred<void>;
  /** Copilot began this reply itself, because a command ended. Held until a turn shows it. */
  readonly reaction?: {
    readonly command: CommandEnd;
    readonly shown: Deferred.Deferred<void>;
    state: "held" | "shown" | "dropped";
  };
  /** Open while Copilot has answered and its commands decide whether the turn is over. */
  closing?: Deferred.Deferred<void> | undefined;
  /** The reaction that owns what Copilot sent while this turn was closing. */
  successor?: ActivePrompt | undefined;
  /** The turn a successor became part of, because that turn was not over. */
  joined?: ActivePrompt;
  backgroundAgentStarted: boolean;
  answering: boolean;
  /** Sent while commands ran, so one of them can end before Copilot reads it. */
  readonly sentOverCommands: boolean;
  /** Its turn already showed a reaction, which a rewind must not take for the turn's end. */
  readonly followsReaction: boolean;
  commandEndedFirst: boolean;
  started: boolean;
  userCancelled: boolean;
  aborting?: Promise<void> | undefined;
}

const makePrompt = (
  sessionId: string,
  own: Pick<ActivePrompt, "messageId"> & Partial<ActivePrompt>,
): ActivePrompt => ({
  sessionId,
  done: Deferred.makeUnsafe(),
  steerIds: new Set(),
  readMessages: new Set(),
  started: false,
  userCancelled: false,
  backgroundAgentStarted: false,
  answering: false,
  sentOverCommands: false,
  followsReaction: false,
  commandEndedFirst: false,
  ...own,
});

/** What the reactions shown ahead of a message add to its turn. */
interface ShownReactions {
  count: number;
  usage: AcpSchema.PromptResponse["usage"];
}

/** An approval or question the user has not answered yet. */
interface OpenRequest {
  readonly copilotRequestId: string | undefined;
  readonly prompt: ActivePrompt | undefined;
  readonly isQuestion: boolean;
  /** Done once Copilot no longer waits for the answer. */
  readonly withdrawn: Deferred.Deferred<void>;
  readonly closed: Deferred.Deferred<void>;
}

const wasWithdrawn = (response: AcpSchema.RequestPermissionResponse) =>
  unknownRecord(response._meta)?.withdrawn === true;

interface QueuedEvent {
  readonly source: CopilotSdkSession;
  readonly prompt: ActivePrompt | undefined;
  readonly event: SessionEvent;
}

export type CopilotSdkRuntimeOptions = Pick<
  AcpSessionRuntimeOptions,
  | "cwd"
  | "httpMcpServers"
  | "mcpServers"
  | "onIncomingRequest"
  | "onOutgoingResponse"
  | "resumeSessionId"
  | "transformSessionUpdate"
> & {
  readonly client: CopilotSdkClient;
  readonly runtimePolicy?: ProviderAdapter.ProviderAdapterRuntimePolicy;
  /** Folders the thread may use besides `cwd`. */
  readonly extraRoots?: ReadonlyArray<string>;
  /** Model IDs the user added in Settings, which Copilot may accept without listing them. */
  readonly customModels?: ReadonlyArray<string>;
  readonly systemInstructions?: string;
  /** Copilot's tool search for the user's own MCP servers; T3's servers always stay loaded. */
  readonly deferMcpTools?: boolean;
  /** Servers of the user's own Copilot configuration they turned off in T3 Code. */
  readonly disabledMcpServers?: Effect.Effect<ReadonlyArray<string>>;
  readonly mcpSignInDismissed?: (server: string) => Effect.Effect<boolean>;
  readonly onCommands?: (sessionId: string, commands: ReadonlyArray<CopilotSdkCommand>) => void;
  /** Whether the session is working on a prompt it has received, which a steer can join. */
  readonly onSteerable?: (sessionId: string, steerable: boolean) => void;
  readonly onTermination?: (error: AcpErrors.AcpError) => Effect.Effect<void>;
  /** Ends the shells of stopped commands and what they started. Returns whether all of it ended. */
  readonly endShells?: (shells: ReadonlyArray<CopilotShellProcess>) => Effect.Effect<boolean>;
  /** What this session remembers past its own runtime belongs to this provider instance. */
  readonly instanceId?: string;
};

interface RunningCommand {
  readonly id: string;
  readonly command: string;
  readonly pid?: number | undefined;
  readonly startedAt: string;
  /** Copilot neither waits for it nor speaks up when it ends. */
  readonly isDetached: boolean;
}

const CANCELLED_IDLE_GRACE = "250 millis";

/**
 * The last `/sandbox … session` choice, by session and by thread, for each provider instance.
 * Copilot forgets it when a session is reopened, and a thread can get a new session: `/clear`, a
 * rewind, or one that failed to load.
 */
const sandboxChoices = new Map<string, "enable" | "disable">();

/** Threads told that their folder is not trusted: sessions reopen too often to repeat it in each. */
const toldUntrusted = new Set<string>();

export const makeCopilotSdkRuntime = Effect.fn("makeCopilotSdkRuntime")(function* (
  options: CopilotSdkRuntimeOptions,
): Effect.fn.Return<CopilotSdkSessionRuntime, never, Scope.Scope> {
  const scope = yield* Scope.Scope;
  const threadId = yield* AgentScopeThreadId;
  const memoryKey = (id: string) => `${options.instanceId ?? ""}:${id}`;
  const rememberSandbox = (sessionId: string, choice: "enable" | "disable" | undefined) => {
    for (const id of threadId === undefined ? [sessionId] : [sessionId, threadId]) {
      if (choice === undefined) sandboxChoices.delete(memoryKey(id));
      else sandboxChoices.set(memoryKey(id), choice);
    }
  };
  const runPromise = Effect.runPromiseWith(yield* Effect.context<never>());
  const client = options.client;
  const initializeResult = makeInitializeResult(options.systemInstructions !== undefined);
  const updates = yield* Queue.unbounded<QueuedEvent>();
  /** Commands an abort ended. Copilot can still ask about one when the next turn has begun. */
  const droppedTools = new Set<string>();
  const configOptions = yield* SubscriptionRef.make<ReadonlyArray<AcpSchema.SessionConfigOption>>(
    [],
  );
  const started = yield* Ref.make<AcpSessionRuntime.AcpSessionRuntimeStartResult | undefined>(
    undefined,
  );

  let startPromise: Promise<void> | undefined;
  let session: CopilotSdkSession | undefined;
  let models: ReadonlyArray<Model> = [];
  let auto: CopilotSdkModelCatalog["auto"];
  let modeId: string = DEFAULT_ACP_MODE_ID;
  /** The mode Copilot last changed to while a command ran. */
  let reportedMode: SdkMode | undefined;
  let modelId = "";
  let reasoningEffort: string | undefined;
  let autoTier: string | undefined;
  let contextTier: string | undefined;
  let permissionMode: "assisted" | "manual" =
    options.runtimePolicy?.runtimeMode === "auto" ? "assisted" : "manual";
  // The mode the CLI last accepted; it is Manual when Assisted was refused.
  let cliPermissionMode: "assisted" | "manual" | "allow-all" = permissionMode;
  let activePrompt: ActivePrompt | undefined;
  /** Its turn went away before Copilot finished, as when the thread closes during a reply. */
  let leftReplying = false;
  let cancelCount = 0;
  // A native command can switch the CLI to allow-all; nothing is sent until it is switched back.
  const permissionLock = yield* Semaphore.make(1);
  let unsubscribe: (() => void) | undefined;
  let commands: ReadonlyArray<CopilotSdkCommand> = [];
  let promptUsage: TokenUsage | undefined;
  let commandReports: CopilotSdkCommandReports | undefined;
  /** The commands still running after the last turn that ended with some. */
  let runningCommands: ReadonlyArray<RunningCommand> = [];
  /** Stopped, but something they started is still there. Copilot no longer lists these. */
  const unendedCommands = new Map<string, RunningCommand>();
  let hasHadTasks = false;
  /** After Autopilot, Copilot keeps a command's result for the next message instead of reacting. */
  let commandsWake = true;
  /** Open from a change in the running commands until Copilot reacts, or is known not to. */
  let commandEnd: Deferred.Deferred<void> | undefined;
  let lastTurnEndId: string | undefined;
  let promptsWaiting = 0;

  const openRequests = new Set<OpenRequest>();
  /** Requests waiting for a turn that can show them, by Copilot's id. */
  const heldRequests = new Set<string>();

  let sessionUpdateHandler:
    | ((notification: AcpSchema.SessionNotification) => Effect.Effect<void, AcpErrors.AcpError>)
    | undefined;
  let permissionHandler:
    | Parameters<AcpSessionRuntime.AcpSessionRuntime["Service"]["handleRequestPermission"]>[0]
    | undefined;
  let elicitationHandler:
    | Parameters<AcpSessionRuntime.AcpSessionRuntime["Service"]["handleElicitation"]>[0]
    | undefined;
  const extNotificationHandlers = new Map<
    string,
    (params: unknown) => Effect.Effect<void, AcpErrors.AcpError>
  >();

  let translate = makeCopilotSdkEventTranslator();
  let autopilotSummary = makeCopilotAutopilotSummary();
  const requestSequence = { next: 0 };
  const nextRequestContext = (method: string) => ({
    requestId: `copilot-sdk:${requestSequence.next++}`,
    method,
  });

  const sdk = <A>(method: string, run: () => Promise<A>) =>
    Effect.tryPromise({ try: run, catch: (cause) => requestError(method, cause) });

  // Only for setup and acknowledgements. Model generation and human decisions have no deadline.
  const boundedRpc = <A>(method: string, run: () => Promise<A>) =>
    sdk(method, run).pipe(
      Effect.timeoutOrElse({
        duration: "60 seconds",
        orElse: () =>
          Effect.fail(
            requestError(method, `Copilot did not respond to ${method} within 60 seconds.`),
          ),
      }),
    );

  const ping = sdk("session/prompt", () => client.ping()).pipe(
    Effect.timeoutOrElse({
      duration: CONNECTION_PING_TIMEOUT,
      orElse: () =>
        Effect.fail(
          new AcpErrors.AcpRequestError({
            code: -32603,
            errorMessage: "Copilot stopped responding.",
            method: "session/prompt",
          }),
        ),
    }),
  );

  const updateModel = (
    current: Awaited<ReturnType<CopilotSdkSession["currentModel"]>>,
    fallback = modelId,
  ) => {
    modelId = current.modelId ?? fallback;
    reasoningEffort =
      current.reasoningEffort ??
      models.find((model) => model.id === modelId)?.defaultReasoningEffort;
    autoTier = currentAutoTier(current, auto);
    contextTier = current.contextTier;
  };

  const publishConfig = Effect.suspend(() =>
    SubscriptionRef.set(
      configOptions,
      copilotSdkConfigOptions({
        models,
        auto,
        modeId,
        modelId,
        reasoningEffort,
        autoTier,
        contextTier,
        permissionMode,
      }),
    ),
  );

  const emit = (sessionId: string, update: AcpSchema.SessionUpdate) => {
    const notification: AcpSchema.SessionNotification = { sessionId, update };
    const handler = sessionUpdateHandler;
    return handler === undefined
      ? Effect.void
      : handler(options.transformSessionUpdate?.(notification) ?? notification);
  };

  const signInNotices = new Set<string>();
  // Servers can report outside a turn, where the thread would drop the notice.
  let unannouncedSignIns: ReadonlyArray<string> = [];
  let inTurn = false;
  const announceSignIns = Effect.suspend(() => {
    const active = session;
    if (!inTurn || active === undefined) return Effect.void;
    const names = unannouncedSignIns;
    unannouncedSignIns = [];
    return Effect.forEach(
      names,
      Effect.fnUntraced(function* (name) {
        if (yield* options.mcpSignInDismissed?.(name) ?? Effect.succeed(false)) return;
        signInNotices.add(name);
        yield* emit(active.sessionId, mcpSignInNotice(name));
      }),
      { discard: true },
    );
  });

  const announceUntrusted = Effect.suspend(() => {
    if (session?.untrusted !== true) return Effect.void;
    const key = memoryKey(threadId ?? session.sessionId);
    if (toldUntrusted.has(key)) return Effect.void;
    toldUntrusted.add(key);
    return emit(session.sessionId, UNTRUSTED_NOTICE);
  });

  /** One read covers every change that came in before it. */
  let todosChanged = false;
  let todoScope = makeCopilotTodoScope();
  /** Unknown after a resume or rewind: the thread can show an older list, so even none is news. */
  let shownTodos: AcpSchema.SessionUpdate | undefined;
  const publishTodos = Effect.fnUntraced(function* (source: CopilotSdkSession) {
    todosChanged = false;
    const todos = yield* sdk("plan/readSqlTodos", () => source.todos()).pipe(
      Effect.timeout(TODOS_TIMEOUT),
      Effect.option,
    );
    if (session !== source || todos._tag === "None") return;
    const plan = copilotSdkTodoPlan(todos.value.filter(todoScope.includes));
    if (Equal.equals(plan, shownTodos)) return;
    shownTodos = plan;
    yield* emit(source.sessionId, plan);
  });
  const scopeTodosTo = (history: ReadonlyArray<SessionEvent>) =>
    Effect.map(Clock.currentTimeMillis, (now) => {
      todoScope = makeCopilotTodoScope(history, now);
      shownTodos = undefined;
    });

  /** The reaction that owns what Copilot sends now; the open turn when none is waiting behind it. */
  const latestPrompt = () => {
    let latest = activePrompt;
    while (latest?.successor !== undefined) latest = latest.successor;
    return latest;
  };

  const drop = (first: ActivePrompt | undefined) => {
    for (let dropped = first; dropped !== undefined; dropped = dropped.successor) {
      if (dropped.reaction === undefined) continue;
      dropped.reaction.state = "dropped";
      Deferred.doneUnsafe(dropped.reaction.shown, Exit.void);
      if (dropped.closing !== undefined) Deferred.doneUnsafe(dropped.closing, Exit.void);
      Deferred.doneUnsafe(dropped.done, Exit.succeed({ stopReason: "cancelled" }));
    }
  };

  const settlePrompt = Effect.fnUntraced(function* (
    result: Effect.Effect<AcpSchema.PromptResponse, AcpErrors.AcpError>,
  ) {
    const prompt = activePrompt;
    if (prompt === undefined) return;
    activePrompt = undefined;
    options.onSteerable?.(prompt.sessionId, false);
    if (prompt.userCancelled) drop(prompt.successor);
    else if (prompt.successor !== undefined) openReaction(prompt.successor);
    prompt.successor = undefined;
    // A request held for the turn's end must not wait for a check that no longer comes.
    if (prompt.closing !== undefined) yield* Deferred.succeed(prompt.closing, undefined);
    yield* Deferred.completeWith(prompt.done, result);
  });

  // A reaction has no message of its own, so a rewind can only find it by where the turn before
  // it ended.
  const nameTurnEnd = (prompt: ActivePrompt) =>
    lastTurnEndId !== undefined && (prompt.reaction !== undefined || awaitedCommands().length > 0)
      ? emit(prompt.sessionId, copilotSdkTurnEnd(lastTurnEndId)).pipe(Effect.ignore)
      : Effect.void;

  const promptResponse = (stopReason: AcpSchema.StopReason): AcpSchema.PromptResponse => {
    const usage = promptUsage;
    promptUsage = undefined;
    return {
      stopReason,
      ...(usage === undefined
        ? {}
        : { usage: { ...usage, totalTokens: usage.inputTokens + usage.outputTokens } }),
    };
  };

  const listTasks = (source: CopilotSdkSession, limit = TASKS_TIMEOUT) =>
    sdk("tasks/list", () => source.tasks()).pipe(Effect.timeout(limit));

  const openShells = (tasks: ReadonlyArray<CopilotSdkTask>) =>
    tasks.flatMap((task) =>
      task.type === "shell" && (task.status === "running" || task.status === "idle")
        ? [{ ...task, isDetached: task.attachmentMode === "detached" }]
        : [],
    );
  const backgroundCommands = (
    tasks: ReadonlyArray<CopilotSdkTask>,
  ): ReadonlyArray<RunningCommand> =>
    openShells(tasks).filter(
      ({ executionMode, isDetached }) => isDetached || executionMode !== "sync",
    );

  const listCommands = (source: CopilotSdkSession) =>
    listTasks(source).pipe(Effect.map(backgroundCommands));

  const withUnended = (commands: ReadonlyArray<RunningCommand>) => [
    ...commands,
    ...[...unendedCommands.values()].filter(({ id }) => !commands.some((one) => one.id === id)),
  ];

  /** Every shell a Stop has to end, the one Copilot waits for included. */
  const listShells = (source: CopilotSdkSession) =>
    listTasks(source).pipe(
      Effect.map((tasks): ReadonlyArray<RunningCommand> => withUnended(openShells(tasks))),
    );

  /** The running commands whose end Copilot reacts to. */
  const awaitedCommands = () =>
    runningCommands.filter(({ id, isDetached }) => !isDetached && !unendedCommands.has(id));

  let watchingCommands = false;
  /** No prompt watches the connection until a turn shows it, and the commands go with it. */
  const watchCommands = Effect.suspend(() => {
    if (watchingCommands) return Effect.void;
    watchingCommands = true;
    return Effect.sleep(CONNECTION_WATCHDOG_INTERVAL).pipe(
      Effect.andThen(
        Effect.suspend(() =>
          activePrompt === undefined || activePrompt.reaction?.state === "held"
            ? ping.pipe(Effect.andThen(refreshDetached))
            : Effect.void,
        ),
      ),
      Effect.repeat({
        while: () => runningCommands.length > 0 || activePrompt?.reaction?.state === "held",
      }),
      Effect.catch((error) => options.onTermination?.(error) ?? Effect.void),
      Effect.ensuring(
        Effect.sync(() => {
          watchingCommands = false;
        }),
      ),
      Effect.forkIn(scope),
      Effect.asVoid,
    );
  });

  const showCommands = Effect.fnUntraced(function* (
    source: CopilotSdkSession,
    listed: ReadonlyArray<RunningCommand>,
  ) {
    // A list read for a session that has been left can come in late.
    if (session !== source) return;
    const commands = withUnended(listed);
    if (commands.length === 0 && runningCommands.length === 0) return;
    runningCommands = commands;
    yield* (
      commandReports?.reportBackgroundCommands({
        sessionId: source.sessionId,
        commands: commands.map(({ id, command }) => ({ id, command })),
      }) ?? Effect.void
    );
    if (commands.length > 0) yield* watchCommands;
  });

  const refreshRunningCommands = (source: CopilotSdkSession) =>
    listCommands(source).pipe(
      Effect.flatMap((listed) => showCommands(source, listed)),
      Effect.ignore,
    );

  /** Copilot need not say when a detached command ends. */
  const refreshDetached: Effect.Effect<void> = Effect.suspend(() =>
    session !== undefined && runningCommands.some(({ isDetached }) => isDetached)
      ? refreshRunningCommands(session)
      : Effect.void,
  );

  const settleCommandEnd = () => {
    const settled = commandEnd;
    commandEnd = undefined;
    if (settled !== undefined) Deferred.doneUnsafe(settled, Exit.void);
  };

  const makeReaction = (source: CopilotSdkSession, command: CommandEnd): ActivePrompt => {
    const messageId = Deferred.makeUnsafe<string | undefined>();
    Deferred.doneUnsafe(messageId, Exit.succeed(undefined));
    return makePrompt(source.sessionId, {
      messageId,
      reaction: { command, shown: Deferred.makeUnsafe(), state: "held" },
      started: true,
      answering: true,
    });
  };

  const openReaction = (reaction: ActivePrompt) => {
    activePrompt = reaction;
    leftReplying = false;
    promptUsage = undefined;
    lastTurnEndId = undefined;
    settleCommandEnd();
    const command = reaction.reaction?.command;
    // A message that is already waiting shows the reaction in its own turn.
    if (command !== undefined && commandReports !== undefined && promptsWaiting === 0) {
      void runPromise(
        commandReports.offerContinuation({
          sessionId: reaction.sessionId,
          taskId: command.shellId,
          report: {
            kind: "command",
            label: command.description,
            exitCode: command.exitCode,
            outcome: (command.exitCode ?? 0) === 0 ? "completed" : "failed",
          },
        }),
      );
    }
  };

  const dropReactions = () => {
    const prompt = activePrompt;
    if (prompt === undefined) return;
    drop(prompt);
    prompt.successor = undefined;
    if (prompt.reaction !== undefined) activePrompt = undefined;
  };

  /** Ends these commands, and goes on listing those that are not known to have ended. */
  const stopCommands = Effect.fnUntraced(function* (
    source: CopilotSdkSession,
    commands: ReadonlyArray<RunningCommand>,
  ) {
    settleCommandEnd();
    yield* Effect.forEach(
      commands,
      ({ id }) =>
        sdk("tasks/cancel", () => source.cancelTaskById(id)).pipe(
          Effect.timeout(TASKS_TIMEOUT),
          Effect.ignore,
        ),
      { concurrency: "unbounded", discard: true },
    );
    const shells = commands.flatMap(({ pid, startedAt }) =>
      pid === undefined ? [] : [{ pid, startedAt }],
    );
    const readLeft = listTasks(source).pipe(Effect.map(openShells));
    const [listed, isEnded] = yield* Effect.all(
      [
        readLeft.pipe(Effect.option),
        shells.length === 0
          ? Effect.succeed(true)
          : (options.endShells?.(shells) ?? Effect.succeed(true)),
      ],
      { concurrency: "unbounded" },
    );
    for (const command of commands) {
      if (isEnded || command.pid === undefined) unendedCommands.delete(command.id);
      else unendedCommands.set(command.id, command);
    }
    const isStillListed = (open: ReadonlyArray<RunningCommand>) =>
      commands.some(({ id }) => open.some((shell) => shell.id === id));
    // The list was read while the shells were still being ended.
    const left =
      Option.isSome(listed) && isStillListed(listed.value)
        ? yield* readLeft.pipe(
            Effect.delay(STOP_CHECK_INTERVAL),
            Effect.repeat({ while: isStillListed }),
            Effect.timeout(STOP_CHECK_TIMEOUT),
            Effect.orElseSucceed(() => listed.value),
          )
        : Option.getOrElse(listed, () => commands);
    yield* showCommands(source, left);
    if (!isEnded || isStillListed(left)) {
      yield* Effect.logWarning("Not every Copilot command is known to have stopped.");
    }
  });

  /** Returns whether Copilot no longer replies. After a failure the next call tries again. */
  const abortReply = Effect.fnUntraced(function* (source: CopilotSdkSession) {
    if (activePrompt === undefined && !leftReplying) return true;
    const aborted = yield* sdk("session/cancel", () => abortOnce(source)).pipe(
      Effect.timeout(TASKS_TIMEOUT),
      Effect.option,
    );
    if (aborted._tag === "None") return false;
    leftReplying = false;
    dropReactions();
    return true;
  });

  /**
   * For a session that is left or rewound: nothing it still runs may speak up later. Returns
   * whether everything is known to have stopped.
   */
  const silence = Effect.fnUntraced(function* (source: CopilotSdkSession) {
    // Asked for first: once an abort has ended the commands, Copilot no longer lists them.
    const listed = yield* listShells(source).pipe(Effect.option);
    const running = Option.getOrElse(listed, () => runningCommands);
    const replying = activePrompt;
    const aborted = yield* abortReply(source);
    if (running.length > 0 || runningCommands.length > 0) yield* stopCommands(source, running);
    // Another command can have ended meanwhile, and Copilot reacts to it.
    const isQuiet =
      activePrompt === undefined || activePrompt === replying || (yield* abortReply(source));
    const isListed = Option.isSome(listed) || !hasHadTasks;
    return isListed && aborted && isQuiet && runningCommands.length === 0;
  });

  const closePrompt = Effect.fnUntraced(function* (
    source: CopilotSdkSession,
    prompt: ActivePrompt,
    closing: Deferred.Deferred<void>,
  ) {
    const left = yield* Effect.all({
      tasks: listTasks(source, CLOSE_TIMEOUT),
      mode: sdk("session/mode", async () => source.currentMode?.()).pipe(
        Effect.timeout(CLOSE_TIMEOUT),
      ),
    }).pipe(Effect.option);
    if (prompt.steerSent !== undefined) yield* Deferred.await(prompt.steerSent);
    const commands = left._tag === "Some" ? backgroundCommands(left.value.tasks) : [];
    const isOver =
      left._tag === "Some" &&
      commands.some(({ isDetached }) => !isDetached) &&
      left.value.mode !== "autopilot" &&
      prompt.started &&
      !prompt.backgroundAgentStarted &&
      !left.value.tasks.some(({ type, status }) => type === "agent" && status === "running") &&
      !hasUnreadSteer(prompt);
    const stillOpen = () => activePrompt === prompt && session === source && !prompt.userCancelled;
    if (isOver && stillOpen()) {
      commandsWake = true;
      yield* showCommands(source, commands);
      yield* nameTurnEnd(prompt);
    }
    if (isOver && stillOpen()) {
      prompt.closing = undefined;
      yield* settlePrompt(Effect.succeed(promptResponse("end_turn")));
    } else {
      // Copilot goes on in this turn, so what came while it was closing belongs to it.
      const next = prompt.successor;
      prompt.closing = next?.closing;
      prompt.successor = next?.successor;
      if (next !== undefined) next.joined = prompt;
      if (activePrompt === prompt && prompt.reaction === undefined && next?.closing === undefined) {
        options.onSteerable?.(prompt.sessionId, true);
      }
    }
    yield* Deferred.succeed(closing, undefined);
  });

  /** Fails the turn. Copilot survives this kind of failure, and so do its commands. */
  const failPrompt = Effect.fnUntraced(function* (
    source: CopilotSdkSession,
    prompt: ActivePrompt,
    error: AcpErrors.AcpError,
  ) {
    if (commandReports !== undefined && hasHadTasks) {
      // A command that ends during this read is answered in a turn of its own.
      prompt.closing ??= Deferred.makeUnsafe();
      yield* refreshRunningCommands(source);
    }
    if (prompt === activePrompt) yield* nameTurnEnd(prompt);
    if (prompt === activePrompt) yield* settlePrompt(Effect.fail(error));
  });

  /** Settling from the queue keeps a turn from ending ahead of its own output. */
  const endPrompt = Effect.fnUntraced(function* (
    source: CopilotSdkSession,
    prompt: ActivePrompt,
    event: Extract<SessionEvent, { type: "session.idle" | "session.autopilot_stopped" }>,
  ) {
    const isIdle = event.type === "session.idle";
    const cancelled =
      prompt.userCancelled ||
      (isIdle ? event.data.aborted === true : event.data.reason === "aborted");
    const capped = !isIdle && event.data.reason === "cap_reached";
    const response = promptResponse(
      cancelled ? "cancelled" : capped ? "max_turn_requests" : "end_turn",
    );
    if (commandReports !== undefined && hasHadTasks) {
      commandsWake = isIdle;
      // Stop reads the list itself, and the turn does not wait for that.
      const left = prompt.userCancelled
        ? runningCommands
        : yield* listCommands(source).pipe(Effect.orElseSucceed(() => runningCommands));
      // Autopilot can stop with any command running; an idle session has only detached ones.
      yield* showCommands(source, isIdle ? left.filter(({ isDetached }) => isDetached) : left);
    }
    const summary = autopilotSummary.take();
    if (!isIdle && event.data.reason === "task_complete" && !cancelled) {
      for (const update of summary) yield* emit(prompt.sessionId, update);
    }
    yield* nameTurnEnd(prompt);
    if (prompt === activePrompt) yield* settlePrompt(Effect.succeed(response));
  });

  const hasUnreadSteer = (prompt: ActivePrompt) =>
    [...prompt.steerIds].some((id) => !prompt.readMessages.has(id));

  /** Tells a command that ended from one that only changed, and gives Copilot time to react. */
  const checkCommandEnd = Effect.fnUntraced(function* (source: CopilotSdkSession) {
    const checked = commandEnd;
    if (activePrompt !== undefined || runningCommands.length === 0) return;
    if (checked === undefined) return yield* refreshRunningCommands(source);
    const listed = yield* listCommands(source).pipe(Effect.option);
    if (commandEnd !== checked) return;
    if (
      listed._tag === "Some" &&
      awaitedCommands().every(({ id }) => listed.value.some((command) => command.id === id))
    ) {
      settleCommandEnd();
      yield* showCommands(source, listed.value);
      return;
    }
    yield* Effect.sleep(REACTION_WAIT).pipe(
      Effect.andThen(
        Effect.suspend(() => {
          if (commandEnd !== checked || session !== source) return Effect.void;
          settleCommandEnd();
          return refreshRunningCommands(source);
        }),
      ),
      Effect.forkIn(scope),
    );
  });

  const refreshCommands = Effect.gen(function* () {
    const active = session;
    if (active === undefined) return;
    const listed = yield* boundedRpc("session/commands", () => active.commands());
    if (session !== active) return;
    commands = listed;
    options.onCommands?.(active.sessionId, commands);
    yield* emit(active.sessionId, {
      sessionUpdate: "available_commands_update",
      availableCommands: commands
        .filter(
          (command) =>
            command.kind !== "skill" && t3OwnedCopilotCommand(command.name) === undefined,
        )
        .map((command) => ({
          name: command.name,
          description: command.description,
          ...(command.input === undefined
            ? {}
            : { input: { type: "text" as const, hint: command.input.hint } }),
        })),
    });
  });

  /** An event this cannot read shows nothing, but still counts for the turn it belongs to. */
  const readEvent = (event: SessionEvent, read: () => ReadonlyArray<AcpSchema.SessionUpdate>) =>
    Effect.try({
      try: () => [...read()],
      catch: (cause) => requestError("session/update", cause),
    }).pipe(
      Effect.tapError((cause) =>
        Effect.logWarning("Could not read a Copilot event.", { type: event.type, cause }),
      ),
      Effect.orElseSucceed((): ReadonlyArray<AcpSchema.SessionUpdate> => []),
    );

  const dispatch = Effect.fnUntraced(function* ({ source, event, ...queued }: QueuedEvent) {
    let prompt = queued.prompt;
    while (prompt?.joined !== undefined) prompt = prompt.joined;
    if (prompt?.reaction !== undefined) {
      // Events come in order, so waiting here holds everything after them too.
      yield* Deferred.await(prompt.reaction.shown);
      if (prompt.reaction.state === "dropped") return;
    }
    if (session !== source) return;
    const { sessionId } = source;
    if (FORWARDED_SESSION_EVENTS.has(event.type)) {
      yield* (
        extNotificationHandlers.get(COPILOT_SESSION_EVENT)?.({
          sessionId,
          type: event.type,
          ...(event.agentId === undefined ? {} : { agentId: event.agentId }),
          data: event.data,
        }) ?? Effect.void
      );
    }
    if (session !== source) return;
    const read = yield* readEvent(event, () => {
      autopilotSummary.observe(event);
      todoScope.observe(event);
      return translate(event);
    });
    for (const update of read) {
      if (
        (event.type === "abort" || event.type === "assistant.idle") &&
        update.sessionUpdate === "tool_call_update"
      ) {
        droppedTools.add(update.toolCallId);
      }
      yield* emit(sessionId, update);
    }
    if (session !== source) return;
    if (
      event.type === "assistant.usage" &&
      prompt === activePrompt &&
      event.agentId === undefined &&
      stringField(unknownRecord(event.data), "parentToolCallId") === undefined
    ) {
      promptUsage = {
        inputTokens: (promptUsage?.inputTokens ?? 0) + (event.data.inputTokens ?? 0),
        outputTokens: (promptUsage?.outputTokens ?? 0) + (event.data.outputTokens ?? 0),
        cachedReadTokens: (promptUsage?.cachedReadTokens ?? 0) + (event.data.cacheReadTokens ?? 0),
      };
    }
    if (event.type === "commands.changed") yield* refreshCommands.pipe(Effect.ignore);
    if (
      event.type === "session.background_tasks_changed" ||
      (event.type === "system.notification" && event.data.kind.type === "shell_detached_completed")
    ) {
      yield* checkCommandEnd(source);
    }
    // Copilot has the result of any other agent before it answers.
    if (
      event.type === "subagent.started" &&
      prompt !== undefined &&
      event.data.executionMode !== "sync"
    ) {
      prompt.backgroundAgentStarted = true;
    }
    // Copilot reports here once all MCP servers have settled.
    if (event.type === "session.mcp_servers_loaded" && event.agentId === undefined) {
      unannouncedSignIns = event.data.servers.flatMap(({ name, status }) =>
        status === "needs-auth" && !signInNotices.has(name) ? [name] : [],
      );
      yield* announceSignIns;
    }
    if (event.type === "session.mcp_server_status_changed" && event.data.status === "connected") {
      const { serverName } = event.data;
      unannouncedSignIns = unannouncedSignIns.filter((name) => name !== serverName);
      signInNotices.delete(serverName);
    }
    // Between turns the thread would drop the list, so the next message brings a late change.
    if (
      (event.type === "session.todos_changed" || event.type === "user.message") &&
      todosChanged &&
      prompt !== undefined &&
      prompt === activePrompt
    ) {
      yield* publishTodos(source);
    }
    if (event.type === "session.model_change" || event.type === "session.auto_tier_switch_failed") {
      const current = yield* sdk("session/model", () => source.currentModel()).pipe(Effect.option);
      if (session === source && current._tag === "Some") {
        updateModel(current.value);
        yield* publishConfig;
      }
    }
    if (event.agentId !== undefined || !prompt || prompt !== activePrompt) return;
    if (event.type === "assistant.turn_end") lastTurnEndId = event.id;
    if (event.type === "system.notification" && prompt.commandEndedFirst) {
      prompt.commandEndedFirst = false;
      yield* emit(sessionId, COMMAND_ENDED_FIRST_NOTICE);
    }
    if (event.type === "assistant.idle" && event.data.aborted !== true) {
      if (prompt.closing !== undefined) yield* closePrompt(source, prompt, prompt.closing);
      return;
    }
    if (event.type === "assistant.idle" && event.data.aborted === true && prompt.userCancelled) {
      // Copilot sends no session.idle when only background agents were left to stop. Where it does,
      // that follows at once and settles the turn first.
      yield* Effect.sleep(CANCELLED_IDLE_GRACE).pipe(
        Effect.andThen(
          Effect.suspend(() =>
            prompt === activePrompt
              ? nameTurnEnd(prompt).pipe(
                  Effect.andThen(
                    Effect.suspend(() =>
                      prompt === activePrompt
                        ? settlePrompt(Effect.succeed({ stopReason: "cancelled" }))
                        : Effect.void,
                    ),
                  ),
                )
              : Effect.void,
          ),
        ),
        Effect.forkIn(scope),
      );
      return;
    }
    if (
      event.type !== "user.message" &&
      event.type !== "assistant.message" &&
      event.type !== "session.warning" &&
      event.type !== "session.error" &&
      event.type !== "session.idle" &&
      event.type !== "session.autopilot_stopped"
    )
      return;
    // The SDK can emit user.message before send resolves. Idle has no request ID.
    const messageId = yield* Deferred.await(prompt.messageId);
    if (prompt.steerSent !== undefined) yield* Deferred.await(prompt.steerSent);
    // Copilot files a reaction under an earlier message, so its events match no id of its own.
    const isReaction = prompt.reaction !== undefined;
    if ((!messageId && !isReaction) || session !== source || prompt !== activePrompt) return;
    if (event.type === "user.message" && event.data.messageId !== undefined) {
      prompt.readMessages.add(event.data.messageId);
      if (prompt.steerIds.has(event.data.messageId) && prompt.closing === undefined) {
        options.onSteerable?.(sessionId, true);
      }
      if (prompt.followsReaction && event.data.messageId === messageId) {
        yield* emit(sessionId, copilotSdkTurnEnd(event.id)).pipe(Effect.ignore);
      }
    }
    if (
      (event.type === "user.message" && event.data.messageId === messageId) ||
      (event.type === "assistant.message" && event.data.originatingMessageId === messageId) ||
      (event.type === "session.warning" &&
        event.data.warningType === "policy_blocked" &&
        event.data.originatingMessageId === messageId)
    ) {
      prompt.started = true;
    }
    if (
      event.type === "session.idle" &&
      ((!prompt.started && !prompt.userCancelled) || event.data.mode === "autopilot")
    )
      return;
    const ours = (id: string | undefined) =>
      isReaction || (id !== undefined && (id === messageId || prompt.steerIds.has(id)));
    if (event.type === "session.autopilot_stopped" && !ours(event.data.requestId)) return;
    if (
      event.type === "session.error" &&
      event.data.originatingMessageId &&
      !ours(event.data.originatingMessageId)
    )
      return;
    // A prompt a hook or policy blocked never runs: Copilot only warns and goes idle.
    if (
      event.type === "session.warning" &&
      event.data.warningType === "policy_blocked" &&
      ours(event.data.originatingMessageId)
    ) {
      if (prompt.userCancelled) {
        yield* settlePrompt(Effect.succeed({ stopReason: "cancelled" }));
      } else {
        const { message, warningType } = event.data;
        yield* failPrompt(source, prompt, requestError("session/prompt", message, { warningType }));
      }
      return;
    }
    if (event.type === "session.autopilot_stopped" && event.data.reason === "error") {
      commandsWake = false;
      yield* failPrompt(
        source,
        prompt,
        new AcpErrors.AcpRequestError({
          code: -32603,
          errorMessage: "Autopilot request failed",
          method: "session/prompt",
        }),
      );
    } else if (
      event.type === "session.idle" &&
      event.data.aborted !== true &&
      !prompt.userCancelled &&
      hasUnreadSteer(prompt)
    ) {
      // Copilot got it while going idle, and now answers it in a run of its own.
      options.onSteerable?.(sessionId, false);
      yield* Effect.sleep(REACTION_WAIT).pipe(
        Effect.andThen(
          Effect.suspend(() =>
            prompt === activePrompt && hasUnreadSteer(prompt)
              ? endPrompt(source, prompt, event)
              : Effect.void,
          ),
        ),
        Effect.forkIn(scope),
      );
    } else if (event.type === "session.idle" || event.type === "session.autopilot_stopped") {
      yield* endPrompt(source, prompt, event);
    }
    if (event.type === "session.error" && event.data.errorType === "hook") {
      // Copilot carries on after a hook it could not run, so the turn is not over.
      yield* emit(sessionId, {
        sessionUpdate: "notice",
        severity: "warning",
        title: "A Copilot hook failed",
        description: event.data.message,
      });
    } else if (event.type === "session.error") {
      const hint = errorHint(event.data);
      commandsWake = true;
      yield* failPrompt(
        source,
        prompt,
        new AcpErrors.AcpRequestError({
          code: -32603,
          errorMessage: hint === undefined ? event.data.message : `${event.data.message} ${hint}`,
          method: "session/prompt",
          data: {
            errorType: event.data.errorType,
            errorCode: event.data.errorCode,
            statusCode: event.data.statusCode,
          },
        }),
      );
    }
  });

  yield* Queue.take(updates).pipe(
    Effect.flatMap((entry) =>
      dispatch(entry).pipe(
        Effect.ignoreCause({ log: "Warn", message: "Could not handle a Copilot event." }),
      ),
    ),
    Effect.forever,
    Effect.forkIn(scope),
  );

  // Runs on the SDK's delivery callback so a steer always sees the current turn state.
  const observe = (source: CopilotSdkSession, event: SessionEvent) => {
    if (source !== session) return;
    if (event.type === "session.sandbox_state_changed") {
      const { sessionOverride } = event.data;
      rememberSandbox(
        source.sessionId,
        sessionOverride === null ? undefined : sessionOverride ? "enable" : "disable",
      );
    }
    if (event.type === "session.mode_changed" && event.agentId === undefined) {
      reportedMode = event.data.newMode;
    }
    // Copilot settles some requests itself, as when "Always allow" on one covers another.
    if (
      event.type === "permission.completed" ||
      event.type === "elicitation.completed" ||
      event.type === "user_input.completed"
    ) {
      const { requestId } = event.data;
      if (requestId !== undefined) heldRequests.delete(requestId);
      for (const request of openRequests) {
        if (requestId !== undefined && request.copilotRequestId === requestId) {
          Deferred.doneUnsafe(request.withdrawn, Exit.void);
        }
      }
    }
    if (commandReports !== undefined) trackCommands(source, event);
    // Subagents share the main agent's todo table.
    if (event.type === "session.todos_changed") todosChanged = true;
    Queue.offerUnsafe(updates, { source, prompt: latestPrompt(), event });
  };

  const trackCommands = (source: CopilotSdkSession, event: SessionEvent) => {
    const prompt = latestPrompt();
    if (event.type === "session.background_tasks_changed") {
      hasHadTasks = true;
      if (prompt === undefined && commandsWake && awaitedCommands().length > 0) {
        commandEnd ??= Deferred.makeUnsafe();
      }
    }
    if (
      event.type === "tool.execution_start" &&
      unknownRecord(event.data.arguments)?.detach === true
    ) {
      hasHadTasks = true;
    }
    if (event.agentId !== undefined) return;
    if (event.type === "system.notification" && event.data.kind.type === "shell_completed") {
      if (prompt === undefined) {
        if (commandsWake) openReaction(makeReaction(source, event.data.kind));
      } else if (prompt.closing !== undefined) {
        prompt.successor = makeReaction(source, event.data.kind);
      } else if (prompt.sentOverCommands && !prompt.answering) {
        prompt.commandEndedFirst = true;
      }
    } else if (
      event.type === "assistant.idle" &&
      event.data.aborted !== true &&
      prompt !== undefined &&
      hasHadTasks
    ) {
      prompt.closing ??= Deferred.makeUnsafe();
      options.onSteerable?.(prompt.sessionId, false);
    } else if (
      prompt !== undefined &&
      (event.type === "tool.execution_start" ||
        (event.type === "assistant.message_delta" && event.data.deltaContent !== "") ||
        (event.type === "assistant.message" && event.data.content !== ""))
    ) {
      prompt.answering = true;
    }
  };

  const shownLater = () => {
    const asking = activePrompt;
    return (
      asking?.closing ?? (asking?.reaction?.state === "held" ? asking.reaction.shown : undefined)
    );
  };

  /** Copilot can ask while it is still open which turn would show the question. */
  const whenShown = <A>(
    requestId: string | undefined,
    answer: () => A | Promise<A>,
    refuse: (isSettled: boolean) => A,
  ): A | Promise<A> => {
    if (shownLater() === undefined) return answer();
    if (requestId !== undefined) heldRequests.add(requestId);
    return runPromise(
      Effect.gen(function* () {
        for (let held = shownLater(); held !== undefined; held = shownLater()) {
          yield* Deferred.await(held);
        }
      }),
    ).then(() => {
      // Copilot can settle a request itself in the meantime.
      const isOpen = requestId === undefined || heldRequests.delete(requestId);
      return isOpen && activePrompt !== undefined ? answer() : refuse(!isOpen);
    });
  };

  // The adapter holds an answer as unconfirmed until its transport reports the response sent.
  const answered = <A, E>(
    method: string,
    copilotRequestId: string | undefined,
    answer: (
      context: ReturnType<typeof nextRequestContext> & { readonly withdrawn: Effect.Effect<void> },
    ) => Effect.Effect<A, E>,
  ) => {
    const context = nextRequestContext(method);
    const request: OpenRequest = {
      copilotRequestId,
      prompt: activePrompt,
      isQuestion: method === "session/elicitation",
      withdrawn: Deferred.makeUnsafe(),
      closed: Deferred.makeUnsafe(),
    };
    openRequests.add(request);
    return (options.onIncomingRequest?.(context.requestId, method, undefined) ?? Effect.void).pipe(
      Effect.andThen(answer({ ...context, withdrawn: Deferred.await(request.withdrawn) })),
      Effect.tap(() => options.onOutgoingResponse?.(context.requestId) ?? Effect.void),
      Effect.ensuring(
        Effect.suspend(() => {
          openRequests.delete(request);
          return Deferred.succeed(request.closed, undefined);
        }),
      ),
    );
  };

  // Copilot drops a question whose MCP tool timed out without saying so, and nobody can answer it
  // once the turn is over.
  const withdrawQuestions = (prompt: ActivePrompt) =>
    Effect.suspend(() =>
      Effect.forEach(
        [...openRequests].filter((request) => request.isQuestion && request.prompt === prompt),
        (request) =>
          Deferred.succeed(request.withdrawn, undefined).pipe(
            Effect.andThen(Deferred.await(request.closed)),
          ),
        { concurrency: "unbounded", discard: true },
      ),
    ).pipe(Effect.timeoutOption("1 second"), Effect.asVoid);

  const onPermissionRequest: NonNullable<
    NonNullable<SessionOptionsBase["permissions"]>["onRequest"]
  > = (request, invocation) => {
    if (
      activePrompt?.userCancelled === true ||
      (request.toolCallId !== undefined && droppedTools.has(request.toolCallId))
    ) {
      return { kind: "reject" };
    }
    // Copilot says who may answer. Managed policy or a request to leave the sandbox takes the
    // answer from the host, and Assisted may still settle what its review approved. A CLI before
    // 1.0.129 reports only the host's part, so there the review's own verdict decides. Leaving
    // the sandbox takes a person whatever Copilot reports.
    const leavesSandbox =
      "requestSandboxBypass" in request && request.requestSandboxBypass === true;
    const hostMayApprove = invocation.hostAutoApprovalAllowed === true && !leavesSandbox;
    const assistedMayApprove =
      permissionMode === "assisted" &&
      invocation.canAcceptAssistedApproval === true &&
      !leavesSandbox;
    const assessment = invocation.assistedApprovalAssessment;
    const assistedApproval =
      assistedMayApprove ||
      (permissionMode === "assisted" &&
        hostMayApprove &&
        assessment?.status === "completed" &&
        assessment.recommendation === "approve");
    const requiresApproval = !hostMayApprove && !assistedMayApprove;
    // Copilot ran these unasked until CLI 1.0.119; now it asks so the host can keep doing so.
    // Policy-managed, sandbox-escaping or file-writing commands still need a person.
    if (
      request.kind === "shell" &&
      permissionMode === "manual" &&
      request.readOnly === true &&
      hostMayApprove &&
      request.hasWriteFileRedirection !== true
    ) {
      return { kind: "approve-once" };
    }
    const handler = permissionHandler;
    if (handler === undefined) return { kind: "reject" };
    const asking = activePrompt;
    // A CLI that refused Assisted would keep the answer for the whole session, not for the turn.
    const sessionApproval =
      hostMayApprove && cliPermissionMode === permissionMode
        ? copilotSessionApproval(request, invocation.promptRequest)
        : undefined;
    // Under Assisted review Copilot drops these answers when the turn ends.
    const approvalLifetime = permissionMode === "assisted" ? "this turn" : "this session";
    const presentation = copilotApprovalPresentation(request, invocation.promptRequest);
    return runPromise(
      answered("session/request_permission", invocation.requestId, (context) =>
        handler(
          {
            sessionId: invocation.sessionId,
            _meta: { [COPILOT_META_KEY]: { assistedApproval, requiresApproval, presentation } },
            toolCall: copilotPermissionToolCall(request),
            options: PERMISSION_OPTIONS.flatMap((option) =>
              option.kind !== "allow_always"
                ? [option]
                : sessionApproval === undefined
                  ? []
                  : [{ ...option, name: `${sessionApproval.label} ${approvalLifetime}` }],
            ),
          },
          context,
        ),
      ).pipe(
        // Copilot carries on after some refusals, such as one to leave the sandbox.
        Effect.tap((response) =>
          response.outcome.outcome === "cancelled" &&
          !wasWithdrawn(response) &&
          asking !== undefined &&
          asking === activePrompt &&
          !asking.userCancelled
            ? cancel.pipe(Effect.ignore)
            : Effect.void,
        ),
        Effect.map((response): PermissionRequestResult =>
          wasWithdrawn(response)
            ? { kind: "no-result" }
            : copilotPermissionDecision(response, sessionApproval?.decision),
        ),
        Effect.orElseSucceed((): PermissionRequestResult => ({ kind: "reject" })),
      ),
    );
  };

  const onUserInputRequest: NonNullable<
    NonNullable<SessionOptionsBase["interaction"]>["onUserInputRequest"]
  > = (request) => {
    const handler = elicitationHandler;
    if (handler === undefined) {
      return Promise.reject(new Error("T3 Code cannot answer Copilot's question."));
    }
    if (activePrompt?.userCancelled === true) {
      return Promise.reject(new Error("The question was declined."));
    }
    const choices = request.choices ?? [];
    return runPromise(
      answered("session/elicitation", request.requestId, (context) =>
        handler(
          {
            mode: "form",
            sessionId: session?.sessionId ?? "",
            message: request.question,
            ...(choices.length > 0 && request.allowFreeform !== false
              ? { _meta: { "cognition.ai/allowOther": true } }
              : {}),
            requestedSchema: {
              type: "object",
              properties: {
                answer: {
                  type: "string",
                  title: request.question,
                  ...(choices.length === 0 ? {} : { enum: [...choices] }),
                },
              },
              required: ["answer"],
            },
          } as AcpSchema.CreateElicitationRequest,
          context,
        ),
      ),
    ).then((response) => {
      const answer =
        response.action === "accept"
          ? stringField(unknownRecord(response.content), "answer")
          : undefined;
      if (answer === undefined) throw new Error("The question was declined.");
      return { answer, wasFreeform: !choices.includes(answer) };
    });
  };

  /** A form an MCP server asks the user to fill in. Copilot's own questions come in above. */
  const onElicitationRequest: NonNullable<
    NonNullable<SessionOptionsBase["interaction"]>["onElicitationRequest"]
  > = (request) => {
    const handler = elicitationHandler;
    const isLink = request.mode === "url";
    const requestedSchema = isLink ? openLinkForm(request) : request.requestedSchema;
    // Outside a turn nobody sees the question, and the server would wait on it for good.
    if (
      handler === undefined ||
      requestedSchema === undefined ||
      request.sessionId !== session?.sessionId ||
      activePrompt === undefined ||
      activePrompt.userCancelled
    ) {
      return { action: "decline" };
    }
    const source = request.elicitationSource;
    const named = (text: string) => (source === undefined ? text : `${source}: ${text}`);
    // A field's description is shown in place of the message, so the first one carries both.
    const properties = Object.fromEntries(
      Object.entries(requestedSchema.properties).map(([id, field], index) => [
        id,
        field.description === undefined
          ? field
          : {
              ...field,
              description: named(
                index === 0 && request.message !== ""
                  ? `${request.message}\n${field.description}`
                  : field.description,
              ),
            },
      ]),
    );
    return runPromise(
      answered("session/elicitation", request.requestId, (context) =>
        handler(
          {
            mode: "form",
            sessionId: request.sessionId,
            message: named(request.message),
            requestedSchema: { ...requestedSchema, properties },
          } as AcpSchema.CreateElicitationRequest,
          context,
        ),
      ),
    ).then((response) =>
      response.action === "accept"
        ? isLink
          ? { action: "accept" }
          : { action: "accept", content: (response.content ?? {}) as ElicitationContent }
        : { action: response.action === "cancel" ? "cancel" : "decline" },
    );
  };

  const errorHint = (error: { readonly message: string; readonly errorCode?: string }) => {
    if (error.errorCode === "request_too_large") {
      return "To continue, start a new thread, or go back to before large images or files were added.";
    }
    // Copilot can save an on-demand tool call without its namespace, and GPT models then refuse
    // every later request in the conversation (github/copilot-cli#5400).
    if (error.message.includes("Missing namespace for function_call")) {
      return "To continue, switch this thread to a Claude model, or start a new thread.";
    }
    // Copilot refuses a turn whose instructions and tool definitions alone exceed the window.
    if (
      error.errorCode !== "static_context_blocked" &&
      !error.message.includes("static system messages")
    ) {
      return undefined;
    }
    const longContext = copilotContextTiers(models.find((model) => model.id === modelId)).some(
      (tier) => tier.id === "long_context",
    );
    const remedies = [
      ...(options.deferMcpTools === true
        ? []
        : ['turn on "Load MCP tools on demand" in Settings > Providers > GitHub Copilot']),
      ...(longContext && contextTier !== "long_context"
        ? ["choose the Long context for this model"]
        : []),
      "remove MCP servers you do not use from Copilot's configuration",
    ];
    return `To fix this, ${remedies.join(", or ")}.`;
  };

  const sessionConfig = (
    activation: AcpSessionRuntime.AcpSessionActivationOptions | undefined,
    sandbox: CopilotSdkSavedSandbox,
    disabledServers: ReadonlyArray<string>,
  ) => {
    const httpServers = activation?.httpMcpServers ?? options.httpMcpServers ?? [];
    const selectedServers =
      httpServers.length > 0 ? httpServers : (activation?.mcpServers ?? options.mcpServers ?? []);
    return {
      clientName: "t3-code",
      workingDirectory: options.cwd,
      // Without this the runtime skips the user's own skills and the hooks in their Copilot home.
      enableConfigDiscovery: true,
      // Discovery would also start every Copilot extension, which T3 Code cannot show or approve.
      extensionSources: { user: false, project: false, plugins: false, session: false },
      // Copilot keeps no grant across a resume, so every open supplies it again.
      ...(options.extraRoots === undefined || options.extraRoots.length === 0
        ? {}
        : { filesystem: { additionalDirectories: options.extraRoots } }),
      ...(options.systemInstructions === undefined
        ? {}
        : { systemMessage: { mode: "append" as const, content: options.systemInstructions } }),
      events: {
        streaming: true,
        includeSubAgentStreamingEvents: true,
      },
      mcp: {
        enableApps: true,
        servers: copilotSdkMcpServers(selectedServers),
        ...(disabledServers.length === 0 ? {} : { disabledServers }),
      },
      // Preloading every tool of the user's own MCP servers can outgrow the default context
      // window.
      tools: { search: { enabled: options.deferMcpTools === true } },
      permissions: {
        mode: permissionMode,
        onRequest: (request, invocation) =>
          whenShown<Awaited<ReturnType<typeof onPermissionRequest>>>(
            invocation.requestId,
            () => onPermissionRequest(request, invocation),
            (isSettled) => ({ kind: isSettled ? "no-result" : "reject" }),
          ),
        ...(sandbox?.enabled === true ? { sandbox } : {}),
      },
      interaction: {
        onUserInputRequest: (request, invocation) =>
          whenShown(
            request.requestId,
            () => onUserInputRequest(request, invocation),
            () => {
              throw new Error("The question was declined.");
            },
          ),
        onElicitationRequest: (request) =>
          whenShown<ElicitationResult>(
            request.requestId,
            () => onElicitationRequest(request),
            () => ({ action: "decline" }),
          ),
        // T3 owns plan approval: the plan is shown as a proposal and a later turn implements it.
        onExitPlanModeRequest: () => ({ approved: false, feedback: PLAN_DECLINED_FEEDBACK }),
      },
    } satisfies CopilotSdkSessionConfig;
  };

  // Copilot leaves its saved sandbox setting to the host, and runs commands unconfined without it.
  const openSession = Effect.fnUntraced(function* (
    method: string,
    activation: AcpSessionRuntime.AcpSessionActivationOptions | undefined,
    open: (config: CopilotSdkSessionConfig) => Promise<CopilotSdkSession>,
    inheritFrom?: string,
  ) {
    const sandbox = yield* boundedRpc(method, () => client.savedSandbox());
    const disabledServers = yield* options.disabledMcpServers ?? Effect.succeed([]);
    const opened = yield* boundedRpc(method, () =>
      open(sessionConfig(activation, sandbox, disabledServers)),
    );
    const { sessionChoice } = yield* boundedRpc(method, () => opened.sandboxState());
    // Opening with a disabled policy fails where an organization requires the sandbox. Applied
    // afterwards it yields to that policy, and its rules still serve `/sandbox enable session`.
    if (sandbox?.enabled === false && !sessionChoice) {
      yield* boundedRpc(method, () => opened.applySandbox(sandbox));
    }
    const choice =
      sandboxChoices.get(memoryKey(inheritFrom ?? opened.sessionId)) ??
      (threadId === undefined ? undefined : sandboxChoices.get(memoryKey(threadId)));
    if (choice !== undefined && !sessionChoice) {
      yield* boundedRpc(method, () => opened.invokeCommand("sandbox", `${choice} session`));
      const { enabled } = yield* boundedRpc(method, () => opened.sandboxState());
      if (choice === "enable" && !enabled) {
        return yield* requestError(method, "Copilot could not turn this thread's sandbox back on.");
      }
      rememberSandbox(opened.sessionId, choice);
    }
    return opened;
  });

  const applyPermissionMode = Effect.fnUntraced(function* (
    active: CopilotSdkSession,
    mode: "manual" | "assisted",
  ) {
    const setMode = (next: "manual" | "assisted") =>
      boundedRpc("permissions/setMode", () => active.setPermissionMode(next));
    let result = yield* setMode(mode);
    // Managed policy can refuse Assisted, which leaves the CLI where a command put it. Manual
    // still routes the request to the user, and the thread's own mode is kept so it does not
    // gain Manual's read-only shortcut.
    if (mode === "assisted" && result.mode === "allow-all") result = yield* setMode("manual");
    if (result.mode !== "manual" && (!result.success || result.mode !== mode)) {
      return yield* requestError(
        "permissions/setMode",
        "Copilot could not restore the thread's permission mode.",
      );
    }
    permissionMode = mode;
    cliPermissionMode = result.mode;
  });

  const ensurePermissionMode = Effect.fnUntraced(function* (active: CopilotSdkSession) {
    if ((yield* boundedRpc("permissions/getMode", active.permissionMode)) !== cliPermissionMode) {
      yield* applyPermissionMode(active, permissionMode);
    }
  });

  const adopt = Effect.fnUntraced(function* (next: CopilotSdkSession) {
    const previous = session;
    const previousSessionId = previous?.sessionId;
    if (previous !== undefined && previousSessionId !== next.sessionId) {
      yield* silence(previous);
      unendedCommands.clear();
      yield* showCommands(previous, []);
      commandsWake = true;
      leftReplying = false;
    }
    dropReactions();
    settleCommandEnd();
    unsubscribe?.();
    session = next;
    commands = [];
    if (previousSessionId !== next.sessionId) {
      hasHadTasks = false;
      promptUsage = undefined;
      translate = makeCopilotSdkEventTranslator();
      autopilotSummary = makeCopilotAutopilotSummary();
      signInNotices.clear();
      unannouncedSignIns = [];
      shownTodos = undefined;
      todosChanged = false;
      todoScope = makeCopilotTodoScope();
    }
    const off = next.on((event) => observe(next, event));
    unsubscribe = () => {
      off();
      options.onCommands?.(next.sessionId, []);
    };
    if (previous !== undefined && previousSessionId !== next.sessionId) {
      // Its MCP servers run until then. Waited for, as it could close a later resume of this session.
      yield* sdk("session/close", () => previous.disconnect()).pipe(
        Effect.timeout(CLOSE_TIMEOUT),
        Effect.ignore,
      );
    }
    let currentMode =
      next.currentMode === undefined
        ? undefined
        : yield* boundedRpc("session/mode", () => next.currentMode!());
    // Copilot restores Plan with the session. T3 Code applies Plan itself while the thread is in it,
    // so a restored one would outlast the user leaving Plan mode.
    if (currentMode === "plan") {
      yield* boundedRpc("session/mode", () => next.setMode("interactive"));
      currentMode = yield* boundedRpc("session/mode", () => next.currentMode!());
      if (currentMode === "plan") {
        return yield* requestError("session/mode", "Copilot could not leave its saved Plan mode.");
      }
    }
    yield* ensurePermissionMode(next);
    modeId = currentMode !== undefined ? ACP_MODE_BY_SDK_MODE[currentMode] : DEFAULT_ACP_MODE_ID;
    updateModel(yield* boundedRpc("session/model", () => next.currentModel()), models[0]?.id ?? "");
    yield* publishConfig;
    yield* refreshCommands.pipe(Effect.ignore);
    const result = {
      sessionId: next.sessionId,
      initializeResult,
      sessionSetupResult: {
        sessionId: next.sessionId,
        modes: { currentModeId: modeId, availableModes: [...ACP_MODES] },
        configOptions: [...(yield* SubscriptionRef.get(configOptions))],
      },
      modelConfigId: "model",
    } satisfies AcpSessionRuntime.AcpSessionRuntimeStartResult;
    yield* Ref.set(started, result);
    return result;
  });

  const startClient = () => {
    if (startPromise !== undefined) return startPromise;
    const pending = (async () => {
      try {
        await client.start();
      } catch (cause) {
        const mismatch = copilotProtocolMismatchMessage(cause);
        throw mismatch === undefined ? cause : new Error(mismatch);
      }
    })();
    startPromise = pending;
    return pending.catch((error) => {
      if (startPromise === pending) startPromise = undefined;
      throw error;
    });
  };

  const connect = boundedRpc("initialize", async () => {
    await startClient();
    const catalog = await client.listModels();
    models = catalog.models;
    auto = catalog.auto;
  });

  const resetApprovals = Effect.fnUntraced(function* (active: CopilotSdkSession) {
    const method = "permissions/resetSessionApprovals";
    const { success } = yield* boundedRpc(method, () => active.resetSessionApprovals());
    if (!success) {
      return yield* requestError(method, "Copilot could not clear its session approvals.");
    }
  });

  const resume = Effect.fnUntraced(function* (
    sessionId: string,
    activation?: AcpSessionRuntime.AcpSessionActivationOptions,
    forkedFrom?: string,
  ) {
    const next = yield* openSession(
      "session/load",
      activation,
      (config) => client.resumeSession(sessionId, config),
      forkedFrom,
    );
    // Changing Permissions resumes the session. Copilot documents "Always allow" answers as lasting
    // through a resume, and those given under Auto must not go on approving in Supervised.
    if (permissionMode === "manual") yield* resetApprovals(next);
    const result = yield* adopt(next);
    const replay = makeCopilotSdkEventTranslator({ replay: true });
    const replayedSummary = makeCopilotAutopilotSummary();
    const history = yield* boundedRpc("session/load", () => next.history());
    yield* scopeTodosTo(history);
    for (const event of history) {
      // History leaves out Autopilot's stop, so its turn ends where the next message begins.
      if (
        event.type === "user.message" &&
        event.agentId === undefined &&
        event.data.source !== "autopilot"
      ) {
        for (const update of replayedSummary.take()) yield* emit(sessionId, update);
      }
      replayedSummary.observe(event);
      const message = copilotSdkHistoryMessage(event);
      if (message !== undefined) yield* emit(sessionId, message);
      for (const update of yield* readEvent(event, () => replay(event))) {
        yield* emit(sessionId, update);
      }
    }
    for (const update of replayedSummary.take()) yield* emit(sessionId, update);
    return result;
  });

  const start = Effect.fnUntraced(function* () {
    const current = yield* Ref.get(started);
    if (current !== undefined) return current;
    yield* connect;
    if (options.resumeSessionId !== undefined) return yield* resume(options.resumeSessionId);
    return yield* adopt(
      yield* openSession("session/new", undefined, (config) => client.createSession(config)),
    );
  });

  const requireSession = Effect.suspend(() =>
    session === undefined
      ? Effect.fail(
          new AcpErrors.AcpRequestError({
            code: -32603,
            errorMessage: "Copilot's session has not started.",
            method: "session/prompt",
            data: undefined,
          }),
        )
      : Effect.succeed(session),
  );

  // Stop also answers the open cards, each of which cancels. A second abort could reach Copilot
  // late and end the next turn.
  const abortOnce = (active: CopilotSdkSession) => {
    const prompt = activePrompt;
    if (prompt === undefined) return active.abort();
    prompt.aborting ??= active.abort().finally(() => {
      prompt.aborting = undefined;
    });
    return prompt.aborting;
  };

  const cancel = requireSession.pipe(
    Effect.tap(() =>
      Effect.sync(() => {
        cancelCount += 1;
        settleCommandEnd();
        if (activePrompt !== undefined) activePrompt.userCancelled = true;
      }),
    ),
    Effect.flatMap(
      Effect.fnUntraced(function* (active) {
        const aborted = yield* Deferred.make<void, AcpErrors.AcpError>();
        const [running] = yield* Effect.all(
          [
            // Asked for first: once the abort has ended the commands, Copilot no longer lists them.
            commandReports === undefined
              ? Effect.succeed([])
              : listShells(active).pipe(Effect.orElseSucceed(() => runningCommands)),
            sdk("session/cancel", () => abortOnce(active)).pipe(
              Deferred.into(aborted),
              Effect.forkIn(scope, { startImmediately: true }),
              // The commands have to end even when Copilot never answers this.
              Effect.andThen(Deferred.await(aborted).pipe(Effect.timeout(TASKS_TIMEOUT))),
              Effect.exit,
            ),
            sdk("session/cancel", () => active.abortCompaction()).pipe(
              Effect.timeout(TASKS_TIMEOUT),
              Effect.ignore,
            ),
          ],
          { concurrency: "unbounded" },
        );
        if (session === active && (running.length > 0 || runningCommands.length > 0)) {
          yield* stopCommands(active, running);
        }
        yield* Deferred.await(aborted);
      }),
    ),
  );

  const switchModel = Effect.fnUntraced(function* (
    active: CopilotSdkSession,
    input: Parameters<CopilotSdkSession["switchModel"]>[0],
  ) {
    const method = "session/set_config_option";
    const result = yield* sdk(method, () => active.switchModel(input));
    if (result.deferred || result.status === "confirmation_required") {
      return yield* requestError(
        method,
        result.message ??
          (result.deferred
            ? "Copilot queued the model change. Retry after the current turn finishes."
            : "Copilot needs confirmation to compact this conversation. Use /compact before retrying or keep the current model."),
      );
    }
    const current = result.modelState ?? (yield* sdk(method, () => active.currentModel()));
    updateModel(current);
    if (
      result.persistenceError ||
      current.modelId !== input.modelId ||
      (input.contextTier !== undefined && (contextTier ?? "default") !== input.contextTier)
    ) {
      yield* publishConfig;
      return yield* requestError(
        method,
        result.persistenceError ??
          result.message ??
          "Copilot did not apply the requested model or context window.",
      );
    }
  });

  const setConfigOption = Effect.fn("CopilotSdkRuntime.setConfigOption")(function* (
    configId: string,
    value: string | boolean,
    configOptionsInput?: { readonly allowUnlistedValue?: boolean },
  ) {
    const active = yield* requireSession;
    const method = "session/set_config_option";
    const text = String(value);
    switch (configId) {
      case "mode": {
        const mode = sdkModeForAcpMode(text);
        if (mode === undefined) return yield* unsupported(`mode ${text}`);
        yield* sdk(method, () => active.setMode(mode));
        yield* ensurePermissionMode(active);
        modeId = text;
        break;
      }
      case "model":
        if (
          configOptionsInput?.allowUnlistedValue !== true &&
          !models.some((model) => model.id === text) &&
          options.customModels?.includes(text) !== true
        ) {
          return yield* unsupported(`model ${text}`);
        }
        yield* switchModel(active, { modelId: text });
        break;
      case "reasoning_effort":
        yield* sdk(method, () => active.setReasoningEffort(text));
        reasoningEffort = text;
        break;
      case "auto_tier": {
        const tiers = visibleCopilotAutoTiers(auto);
        if (
          configOptionsInput?.allowUnlistedValue !== true &&
          !tiers.some((tier) => tier.id === text)
        ) {
          return yield* unsupported(`auto_tier ${text}`);
        }
        yield* sdk(method, () => active.setAutoTier(text));
        autoTier = text;
        break;
      }
      case "context_tier": {
        const tier = copilotContextTiers(models.find((model) => model.id === modelId)).find(
          (candidate) => candidate.id === text,
        );
        if (tier === undefined) return yield* unsupported(`context_tier ${text}`);
        // Selecting the tier already in use would switch the model for nothing.
        if ((contextTier ?? "default") !== tier.id) {
          yield* switchModel(active, {
            modelId,
            contextTier: tier.id,
            ...(reasoningEffort === undefined ? {} : { reasoningEffort }),
          });
        }
        break;
      }
      case "permission_mode":
        if (text !== "assisted" && text !== "manual") return yield* unsupported(method);
        yield* applyPermissionMode(active, text);
        break;
      default:
        return yield* unsupported(`config option ${configId}`);
    }
    yield* publishConfig;
    return { configOptions: [...(yield* SubscriptionRef.get(configOptions))] };
  });

  const forkSession = Effect.fn("CopilotSdkRuntime.forkSession")(function* (
    sessionId: string,
    activation?: AcpSessionRuntime.AcpSessionActivationOptions,
    meta?: unknown,
  ) {
    const turnEventId = stringField(unknownRecord(meta), FORK_EVENT_META_KEY);
    // A runtime that replaced a dead one has no session yet; forking needs only the client.
    const active = session;
    if (active === undefined) yield* connect;
    let boundary: string | undefined;
    if (turnEventId !== undefined) {
      // After an earlier fork the active session is that fork, not the one being forked.
      const history = yield* sdk("session/fork", () =>
        active?.sessionId === sessionId ? active.history() : client.sessionHistory(sessionId),
      );
      if (!history.some((event) => event.id === turnEventId)) {
        return yield* new AcpErrors.AcpRequestError({
          code: -32603,
          errorMessage: `Copilot session ${sessionId} has no turn ${turnEventId}.`,
          method: "session/fork",
        });
      }
      boundary = copilotSdkForkBoundary(history, turnEventId);
    }
    const forked = yield* sdk("session/fork", () => client.fork(sessionId, boundary));
    return yield* resume(forked, activation, sessionId);
  });

  /**
   * Copilot keeps no record of a command's turn, so rewinding to it means the prompt before it, or
   * the session's start. A new session in its place would lose what the command set.
   */
  const recordRewindPoint = Effect.fnUntraced(function* (active: CopilotSdkSession) {
    const history = yield* boundedRpc("session/prompt", () => active.history()).pipe(
      Effect.orElseSucceed(() => []),
    );
    const previous =
      history.findLast(
        ({ type, agentId }) =>
          agentId === undefined &&
          (type === "user.message" ||
            // A reaction to one of these can follow, and must not count as this turn's.
            (awaitedCommands().length > 0 && type === "assistant.turn_end")),
      ) ?? history[0];
    if (previous !== undefined) {
      yield* emit(active.sessionId, {
        sessionUpdate: "session_info_update",
        _meta: { [COPILOT_META_KEY]: { eventId: previous.id } },
      }).pipe(Effect.ignore);
    }
  });

  const controls: CopilotSdkControls = {
    steer: Effect.fnUntraced(function* (input) {
      const active = yield* requireSession;
      const attachments = (input.images ?? []).map((image) => ({
        type: "blob" as const,
        data: image.data,
        mimeType: image.mimeType,
      }));
      const target = activePrompt;
      const cancelsAtStart = cancelCount;
      // Copilot starts a turn of its own for a steer that gets there before the prompt.
      if (target === undefined || (yield* Deferred.await(target.messageId)) === undefined) {
        return yield* requestError("copilot/steer", "There is no running turn to steer.");
      }
      const messageId = yield* permissionLock.withPermits(1)(
        Effect.gen(function* () {
          yield* ensurePermissionMode(active);
          // Stop, or the turn ending, can overtake a steer that waited on the check above.
          if (
            cancelCount !== cancelsAtStart ||
            activePrompt !== target ||
            target.closing !== undefined ||
            session !== active
          ) {
            return yield* requestError(
              "copilot/steer",
              "The turn ended before the steer was sent.",
            );
          }
          // Terminal events for the steer can arrive before its id is known.
          const sent = yield* Deferred.make<void>();
          target.steerSent = sent;
          // Copilot reads it before its next model request in this turn; nothing running stops.
          return yield* sdk("copilot/steer", () =>
            active.send({
              prompt: input.text,
              clientTurnId: COPILOT_STEER_TURN_ID,
              mode: "immediate",
              ...(attachments.length === 0 ? {} : { attachments }),
            }),
          ).pipe(
            Effect.tap((id) => Effect.sync(() => target.steerIds.add(id))),
            Effect.ensuring(Deferred.succeed(sent, undefined)),
          );
        }),
      );
      return messageId;
    }),
    disconnected: () => !client.connected(),
    compact: Effect.gen(function* () {
      const active = yield* requireSession;
      if (yield* showReactions({ count: 0, usage: undefined })) {
        return yield* requestError("copilot/compact", "Compaction Cancelled");
      }
      yield* recordRewindPoint(active);
      const result = yield* sdk("copilot/compact", () => active.compact()).pipe(
        Effect.catchIf(isNothingToCompact, () => Effect.succeed("nothing-to-compact" as const)),
      );
      if (result === "nothing-to-compact") {
        yield* emit(active.sessionId, NOTHING_TO_COMPACT_MESSAGE);
        return result;
      }
      if (!result.success) {
        return yield* requestError(
          "copilot/compact",
          "Copilot could not compact the conversation.",
        );
      }
    }),
    quiet: Effect.gen(function* () {
      if (session !== undefined && !(yield* silence(session))) {
        return yield* requestError("copilot/rollback", "Copilot could not stop what still runs.");
      }
    }),
    rollback: Effect.fnUntraced(function* (turnEventId) {
      const active = yield* requireSession;
      const history = yield* sdk("copilot/rollback", () => active.history());
      if (!history.some((event) => event.id === turnEventId)) {
        return yield* new AcpErrors.AcpRequestError({
          code: -32603,
          errorMessage: `Copilot session ${active.sessionId} has no turn ${turnEventId}.`,
          method: "copilot/rollback",
        });
      }
      const boundary = copilotSdkForkBoundary(history, turnEventId);
      // No later user message means the session already ends at this turn.
      if (boundary !== undefined) {
        yield* sdk("copilot/rollback", () => active.truncate(boundary));
        const cut = history.findIndex((event) => event.id === boundary);
        yield* scopeTodosTo(history.slice(0, cut));
      }
    }),
    stopTask: Effect.fnUntraced(function* (taskId) {
      const active = yield* requireSession;
      const cancelled = yield* sdk("copilot/stop-task", () => active.cancelTask(taskId));
      if (!cancelled) {
        return yield* requestError(
          "copilot/stop-task",
          `Copilot has no running task for ${taskId}.`,
        );
      }
    }),
    reportCommands: (to) =>
      Effect.sync(() => {
        commandReports = to;
      }),
    followReaction: Effect.suspend(() => {
      const reaction = activePrompt;
      return reaction?.reaction?.state === "held"
        ? inShownTurn(showReaction(reaction))
        : Effect.succeed({ stopReason: "end_turn" as const });
    }),
    mcpApps: {
      listTools: (server) =>
        requireSession.pipe(
          Effect.flatMap((active) => sdk("copilot/mcp-app", () => active.mcpAppTools(server))),
        ),
      callTool: (input) =>
        requireSession.pipe(
          Effect.flatMap((active) => sdk("copilot/mcp-app", () => active.callMcpAppTool(input))),
        ),
      readResource: ({ server, uri }) =>
        requireSession.pipe(
          Effect.flatMap((active) =>
            sdk("copilot/mcp-app", () => active.readMcpAppResource(server, uri)),
          ),
        ),
    },
    mcpServers: {
      sessionId: () => session?.sessionId,
      status: (server) =>
        requireSession.pipe(
          Effect.flatMap((active) =>
            boundedRpc("copilot/mcp-server", () => active.mcpServerStatus(server)),
          ),
        ),
      signIn: (server) =>
        requireSession.pipe(
          Effect.flatMap((active) =>
            boundedRpc("copilot/mcp-server", () => active.signInToMcpServer(server)),
          ),
        ),
    },
  };

  const watchConnection = (prompt: ActivePrompt) =>
    Effect.sleep(CONNECTION_WATCHDOG_INTERVAL).pipe(
      Effect.andThen(ping),
      Effect.forever,
      Effect.catch((error) =>
        // Settling ends the prompt, and with it this fiber: termination has to finish first.
        Effect.uninterruptible(
          (options.onTermination?.(error) ?? Effect.void).pipe(
            Effect.andThen(
              Effect.suspend(() =>
                activePrompt === prompt ? settlePrompt(Effect.fail(error)) : Effect.void,
              ),
            ),
          ),
        ),
      ),
    );

  const releasePrompt = (prompt: ActivePrompt, watchdog: Fiber.Fiber<unknown>) =>
    Fiber.interrupt(watchdog).pipe(
      Effect.andThen(
        Effect.sync(() => {
          if (activePrompt !== prompt) return;
          activePrompt = undefined;
          leftReplying = true;
          drop(prompt.successor);
          prompt.successor = undefined;
          promptUsage = undefined;
          options.onSteerable?.(prompt.sessionId, false);
        }),
      ),
      Effect.andThen(withdrawQuestions(prompt)),
    );

  const showReaction = Effect.fnUntraced(function* (reaction: ActivePrompt) {
    const watchdog = yield* watchConnection(reaction).pipe(Effect.forkChild);
    if (reaction.reaction !== undefined) {
      reaction.reaction.state = "shown";
      yield* Deferred.succeed(reaction.reaction.shown, undefined);
    }
    return yield* Deferred.await(reaction.done).pipe(
      Effect.ensuring(releasePrompt(reaction, watchdog)),
    );
  });

  const reactionPending = () =>
    commandEnd !== undefined || activePrompt?.reaction?.state === "held";

  /**
   * Copilot must not get a message while it reacts to a finished command, or is about to: it can
   * read both at once and answer only the command. So the reaction runs first, in the same turn.
   * Returns whether Stop ended the wait.
   */
  const showReactions = Effect.fnUntraced(
    function* (into: ShownReactions) {
      promptsWaiting += 1;
      const cancelsAtStart = cancelCount;
      while (cancelCount === cancelsAtStart) {
        const reaction = activePrompt;
        if (reaction?.reaction?.state === "held") {
          into.count += 1;
          const response = yield* showReaction(reaction).pipe(
            // Copilot reported these failures itself, so the session is still there.
            Effect.catchIf(
              (error) =>
                error._tag === "AcpRequestError" && unknownRecord(error.data) !== undefined,
              (error) =>
                emit(reaction.sessionId, {
                  sessionUpdate: "notice",
                  severity: "warning",
                  title: "Copilot could not respond to a finished command",
                  description:
                    error._tag === "AcpRequestError" ? error.errorMessage : error.message,
                }).pipe(Effect.ignore, Effect.as(undefined)),
            ),
          );
          into.usage = addUsage(into.usage, response?.usage);
        } else if (commandEnd !== undefined) {
          yield* Deferred.await(commandEnd).pipe(Effect.timeoutOption(REACTION_WAIT));
          if (activePrompt === undefined) settleCommandEnd();
        } else break;
      }
      return cancelCount !== cancelsAtStart;
    },
    Effect.ensuring(
      Effect.sync(() => {
        promptsWaiting -= 1;
      }),
    ),
  );

  const inShownTurn = <A, E>(run: Effect.Effect<A, E>) =>
    Effect.suspend(() => {
      inTurn = true;
      return announceUntrusted.pipe(Effect.andThen(announceSignIns), Effect.andThen(run));
    }).pipe(
      Effect.ensuring(
        Effect.sync(() => {
          inTurn = false;
        }),
      ),
    );

  const reloadSkills = Effect.fnUntraced(function* (active: CopilotSdkSession) {
    const { errors, warnings } = yield* boundedRpc("skills/reload", () => active.reloadSkills());
    yield* refreshCommands;
    const diagnostics = [
      ...errors.map((error) => `Error: ${error}`),
      ...warnings.map((warning) => `Warning: ${warning}`),
    ];
    return { kind: "text" as const, text: diagnostics.join("\n") || "Reloaded skills." };
  });

  /**
   * Copilot saves `/sandbox enable` without changing the open session, yet reports it as on. Says
   * what the sandbox really is, as managed policy or another thread's change can decide otherwise.
   */
  const applySavedSandbox = Effect.fnUntraced(
    function* (active: CopilotSdkSession) {
      const saved = yield* boundedRpc("sandbox", () => client.savedSandbox());
      const { enabled } = yield* boundedRpc("sandbox", () =>
        active.applySandbox(saved ?? { enabled: false }),
      );
      return `Copilot's sandbox is ${enabled ? "on" : "off"} in this thread.`;
    },
    Effect.mapError((error) =>
      requestError(
        "sandbox",
        `Copilot saved the sandbox setting but could not apply it to this thread. ${error.message}`,
      ),
    ),
  );

  /** `/autopilot` changes the mode behind T3 Code, which goes back to the mode it knows after Plan. */
  const followMode = Effect.fnUntraced(function* (active: CopilotSdkSession) {
    const mode =
      reportedMode ??
      (active.currentMode === undefined
        ? undefined
        : yield* boundedRpc("session/mode", () => active.currentMode!()).pipe(
            Effect.orElseSucceed(() => undefined),
          ));
    if (mode !== undefined && session === active) {
      modeId = ACP_MODE_BY_SDK_MODE[mode];
      yield* publishConfig;
    }
    return mode;
  });

  const permissionsLabel = () => {
    if (permissionMode === "assisted") return "Auto";
    return options.runtimePolicy?.runtimeMode === "full-access" ? "Full access" : "Supervised";
  };

  const answerSchedule = Effect.fnUntraced(function* (active: CopilotSdkSession, input: string) {
    const stop = /^(?:stop|cancel)\s+#?(\d+)$/i.exec(input);
    if (stop !== null) {
      const stopped = yield* boundedRpc("schedule/stop", () =>
        active.stopSchedule(Number(stop[1])),
      );
      return stopped ? `Stopped schedule ${stop[1]}.` : `There is no schedule ${stop[1]}.`;
    }
    if (input !== "" && !/^(?:list|stop|cancel)\b/i.test(input)) {
      return "T3 Code cannot follow work Copilot starts on a schedule, so it did not schedule this. Use a scheduled task in T3 Code instead. `/every list` and `/every stop <id>` manage schedules this session already has.";
    }
    const schedules = yield* boundedRpc("schedule/list", () => active.schedules());
    return schedules.length === 0
      ? "This session has no schedules."
      : schedules
          .map(({ id, prompt, nextRunAt }) => `- ${id}: ${prompt} (next run ${nextRunAt})`)
          .join("\n");
  });

  const answerOwnedCommand = Effect.fnUntraced(function* (
    active: CopilotSdkSession,
    owned: NonNullable<ReturnType<typeof t3OwnedCopilotCommand>>,
    input = "",
  ) {
    switch (owned) {
      case "permissions":
        return `T3 Code decides what Copilot may do, and this thread is set to ${permissionsLabel()}. Nothing was changed. Use the thread's Permissions menu to change it.`;
      case "reset-approvals":
        yield* resetApprovals(active);
        return "Cleared this session's Always allow answers.";
      case "plan":
        return "T3 Code did not run this. Use Plan mode in the composer and send your request without `/plan`.";
      case "fleet":
        return "T3 Code cannot follow the agents /fleet starts, so it did not run this. Ask Copilot to use background agents instead.";
      case "schedule":
        return yield* answerSchedule(active, input);
    }
  });

  const prompt = Effect.fn("CopilotSdkRuntime.prompt")(function* (
    payload: Omit<AcpSchema.PromptRequest, "sessionId">,
    promptOptions: { readonly dispatched?: Deferred.Deferred<void> } | undefined,
    reactions: ShownReactions,
  ) {
    const active = yield* requireSession;
    const cancelsAtStart = cancelCount;
    // Stop can arrive while a check below is pending, before there is a prompt to mark.
    const stopped = Effect.gen(function* () {
      if (promptOptions?.dispatched !== undefined) {
        yield* Deferred.succeed(promptOptions.dispatched, undefined);
      }
      return { stopReason: "cancelled" } satisfies AcpSchema.PromptResponse;
    });
    const answer = Effect.fnUntraced(function* (text: string | undefined) {
      if (text !== undefined) {
        yield* emit(active.sessionId, {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text },
        }).pipe(Effect.ignore);
      }
      yield* recordRewindPoint(active);
      if (promptOptions?.dispatched !== undefined) {
        yield* Deferred.succeed(promptOptions.dispatched, undefined);
      }
      return { stopReason: "end_turn" } satisfies AcpSchema.PromptResponse;
    });
    const message = copilotSdkPrompt(payload.prompt);
    const slash = copilotSlashCommand(message.prompt);
    const owned = slash && t3OwnedCopilotCommand(slash.name);
    if (owned !== undefined) {
      const text = yield* answerOwnedCommand(active, owned, slash?.input);
      return yield* cancelCount === cancelsAtStart ? answer(text) : stopped;
    }
    // A previous command may have changed permissions even if it or the restore failed.
    yield* ensurePermissionMode(active);
    let outgoing: Parameters<CopilotSdkSession["send"]>[0] = message;
    // `send` drops a slash command silently, so a known command goes through `invoke`.
    const command = slash && commands.find((entry) => entry.name === slash.name);
    const reload =
      command?.kind !== "skill" &&
      ((slash?.name === "skills" && slash.input?.toLowerCase() === "reload") ||
        (slash?.name === "reload-skills" && slash.input === undefined));
    if (slash !== undefined && (reload || command !== undefined)) {
      reportedMode = undefined;
      // A native command can switch the CLI to allow-all independently of the thread.
      const result = yield* permissionLock.withPermits(1)(
        Effect.gen(function* () {
          if (cancelCount !== cancelsAtStart) return undefined;
          const result = yield* reload
            ? reloadSkills(active)
            : sdk("session/prompt", () => active.invokeCommand(slash.name, slash.input)).pipe(
                Effect.catchIf(isNothingToCompact, () =>
                  Effect.succeed({ kind: "text" as const, text: NOTHING_TO_COMPACT }),
                ),
                // Stopping a compaction makes the command fail.
                Effect.catchIf(
                  () => cancelCount !== cancelsAtStart,
                  () => Effect.undefined,
                ),
              );
          yield* ensurePermissionMode(active);
          return result;
        }),
      );
      if (result === undefined) return yield* stopped;
      const autopilotNotice =
        slash.name === "autopilot" && (yield* followMode(active)) === "autopilot"
          ? "It stays on in this thread until you send `/autopilot` again."
          : undefined;
      if (result.kind !== "agent-prompt") {
        if (result.kind === "set-model") yield* setConfigOption("model", result.model);
        const sandboxNotice =
          slash.name === "sandbox" &&
          "runtimeSettingsChanged" in result &&
          result.runtimeSettingsChanged === true
            ? yield* applySavedSandbox(active)
            : undefined;
        return yield* answer(
          [copilotCommandResultText(result), sandboxNotice, autopilotNotice]
            .filter(Boolean)
            .join("\n\n") || undefined,
        );
      }
      if (autopilotNotice !== undefined) {
        yield* emit(active.sessionId, {
          sessionUpdate: "notice",
          severity: "info",
          title: "Autopilot is on",
          description: autopilotNotice,
        });
      }
      // Copilot's own `displayPrompt` puts the arguments on the command's line.
      const { before, userText, after } = splitT3PromptEnvelope(message.prompt);
      const displayPrompt = userText.trim();
      outgoing = { ...message, prompt: `${before}${result.prompt}${after}`, displayPrompt };
    }
    const messageId = yield* Deferred.make<string | undefined>();
    // A command can end during the checks above. Nothing may run between this and taking the turn.
    while (reactionPending()) {
      if (yield* showReactions(reactions)) return yield* stopped;
    }
    if (cancelCount !== cancelsAtStart) return yield* stopped;
    const current = makePrompt(active.sessionId, {
      messageId,
      sentOverCommands: awaitedCommands().length > 0,
      followsReaction: reactions.count > 0,
    });
    activePrompt = current;
    leftReplying = false;
    promptUsage = undefined;
    lastTurnEndId = undefined;
    const watchdog = yield* watchConnection(current).pipe(Effect.forkChild);
    return yield* Effect.gen(function* () {
      const id = yield* boundedRpc("session/prompt", () => active.send(outgoing));
      yield* Deferred.succeed(messageId, id);
      options.onSteerable?.(active.sessionId, true);
      if (promptOptions?.dispatched !== undefined) {
        yield* Deferred.succeed(promptOptions.dispatched, undefined);
      }
      return yield* Deferred.await(current.done);
    }).pipe(
      Effect.ensuring(
        Deferred.succeed(messageId, undefined).pipe(
          Effect.andThen(releasePrompt(current, watchdog)),
        ),
      ),
    );
  });

  yield* Effect.addFinalizer(() =>
    Effect.gen(function* () {
      unsubscribe?.();
      // Closing only suspends the session's work, which can leave a command running.
      const closing = commandReports === undefined ? undefined : session;
      let running: ReadonlyArray<RunningCommand> = [];
      if (closing !== undefined) {
        running = runningCommands;
        if (client.connected()) {
          [running] = yield* Effect.all(
            [
              listShells(closing).pipe(Effect.orElseSucceed(() => runningCommands)),
              // A reply that goes on could start another command.
              abortReply(closing),
            ],
            { concurrency: "unbounded" },
          );
        }
        // Copilot starts a command detached so that it outlives the session.
        running = running.filter(({ isDetached }) => !isDetached);
        if (running.length > 0) yield* stopCommands(closing, running);
      }
      yield* sdk("session/close", () => client.stop()).pipe(
        // Stop between turns ends here too, and the server's 15 seconds cover all of it.
        Effect.timeout(running.length > 0 ? TASKS_TIMEOUT : STOP_TIMEOUT),
        Effect.catch(() => sdk("session/close", () => client.forceStop()).pipe(Effect.ignore)),
      );
    }),
  );

  const runtime: CopilotSdkSessionRuntime = {
    ...UNUSED_ACP_CLIENT_HANDLERS,
    copilotSdk: controls,
    handleRequestPermission: (handler) =>
      Effect.sync(() => {
        permissionHandler = handler;
      }),
    handleElicitation: (handler) =>
      Effect.sync(() => {
        elicitationHandler = handler;
      }),
    handleSessionUpdate: (handler) =>
      Effect.sync(() => {
        sessionUpdateHandler = handler;
      }),
    handleExtNotification: (method, payload, handler) =>
      Effect.sync(() => {
        const decode = Schema.decodeUnknownEffect(payload);
        extNotificationHandlers.set(method, (params) =>
          decode(params).pipe(
            Effect.option,
            Effect.flatMap((decoded) =>
              decoded._tag === "Some" ? handler(decoded.value) : Effect.void,
            ),
          ),
        );
      }),
    initialize: () => Effect.succeed(initializeResult),
    start,
    getEvents: () => Stream.empty,
    drainEvents: Effect.void,
    getModeState: Effect.sync(() => ({
      currentModeId: modeId,
      availableModes: ACP_MODES.map((mode) => ({ ...mode })),
    })),
    getConfigOptions: SubscriptionRef.get(configOptions),
    configOptionChanges: SubscriptionRef.changes(configOptions),
    newSession: (activation) =>
      connect.pipe(
        Effect.andThen(
          openSession("session/new", activation, (config) => client.createSession(config)),
        ),
        Effect.flatMap(adopt),
      ),
    loadSession: (sessionId, activation) =>
      connect.pipe(Effect.andThen(resume(sessionId, activation))),
    resumeSession: (sessionId, activation) =>
      connect.pipe(Effect.andThen(resume(sessionId, activation))),
    forkSession,
    listSessions: () => unsupported("session/list"),
    closeSession: () =>
      requireSession.pipe(
        Effect.tap(silence),
        Effect.flatMap((active) => sdk("session/close", () => active.disconnect())),
        Effect.tap(() =>
          Effect.sync(() => {
            unsubscribe?.();
            unsubscribe = undefined;
            dropReactions();
            unendedCommands.clear();
            session = undefined;
            promptUsage = undefined;
          }).pipe(Effect.andThen(Ref.set(started, undefined))),
        ),
        Effect.as({}),
      ),
    deleteSession: () => unsupported("session/delete"),
    listProviders: unsupported("providers/list"),
    setProvider: () => unsupported("providers/set"),
    disableProvider: () => unsupported("providers/disable"),
    logout: unsupported("logout"),
    prompt: (payload, promptOptions) =>
      inShownTurn(
        Effect.gen(function* () {
          const reactions: ShownReactions = { count: 0, usage: undefined };
          if (yield* showReactions(reactions)) {
            if (promptOptions?.dispatched !== undefined) {
              yield* Deferred.succeed(promptOptions.dispatched, undefined);
            }
            return {
              stopReason: "cancelled",
              ...(reactions.usage == null ? {} : { usage: reactions.usage }),
            } satisfies AcpSchema.PromptResponse;
          }
          const response: AcpSchema.PromptResponse = yield* prompt(
            payload,
            promptOptions,
            reactions,
          );
          const usage = addUsage(reactions.usage, response.usage);
          return usage === undefined ? response : { ...response, usage };
        }),
      ),
    cancel,
    setMode: (nextModeId) => setConfigOption("mode", nextModeId).pipe(Effect.as({})),
    setSessionModel: (nextModelId) => setConfigOption("model", nextModelId).pipe(Effect.as({})),
    setConfigOption,
    setModel: (nextModelId) => setConfigOption("model", nextModelId).pipe(Effect.asVoid),
    request: (method) => unsupported(method),
    notify: (method) => unsupported(method),
  };
  controlsByRuntime.set(runtime, controls);
  return runtime;
});
