import type { SessionEvent } from "@microsoft/copilot-sdk";
import {
  type MessageId,
  type ModelSelection,
  type NodeId,
  type OrchestrationV2ExecutionNode,
  type OrchestrationV2PendingBackgroundTask,
  type OrchestrationV2PlanArtifact,
  type OrchestrationV2ProviderFailure,
  type OrchestrationV2ProviderSession,
  type OrchestrationV2ProviderThread,
  type OrchestrationV2ProviderTurn,
  type OrchestrationV2RuntimeRequest,
  type OrchestrationV2Subagent,
  type OrchestrationV2TurnItem,
  type PlanId,
  type ProviderInstanceId,
  type ProviderInteractionMode,
  type ProviderThreadId,
  type ProviderTurnId,
  type RunId,
  type RuntimeRequestId,
  type ThreadId,
  mcpServerVariableRecord,
  RUN_STOPPED_BY_USER_REASON,
} from "@t3tools/contracts";
import {
  type ProviderAdapterDriver,
  ProviderAdapterDriverCreateError,
  type ProviderAdapterDriverCreateInput,
} from "@t3tools/provider-core/server/adapterDriver";
import {
  isProviderNativeImageAttachment,
  providerMessageTextWithAttachmentPaths,
} from "@t3tools/provider-core/server/attachmentPrompt";
import { makeProviderFailure } from "@t3tools/provider-core/server/failure";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import { mergeProviderInstanceEnvironment } from "@t3tools/provider-core/server/instanceEnvironment";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import {
  MCP_TOOL_EXPOSURE_HEADER,
  withAgentDeviceEnvironment,
} from "@t3tools/provider-core/server/mcpSession";
import {
  type BackgroundWorkReport,
  backgroundWorkNotification,
} from "@t3tools/provider-core/server/notification";
import {
  T3_CODE_BROWSER_TOOL_INSTRUCTIONS,
  T3_CODE_DEVICE_TOOL_INSTRUCTIONS,
  T3_CODE_ORCHESTRATION_INSTRUCTIONS,
  t3AcpPromptWithInstructions,
} from "@t3tools/provider-core/server/orchestrationInstructions";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as ProviderContinuationRequests from "@t3tools/provider-core/server/ProviderContinuationRequests";
import * as ProviderHost from "@t3tools/provider-core/server/ProviderHost";
import {
  buildRuntimeInstructions,
  PULL_REQUEST_LINKING_INSTRUCTIONS,
} from "@t3tools/provider-core/server/runtimeInstructions";
import { turnScopedSelectionTransition } from "@t3tools/provider-core/server/selectionTransition";
import {
  makeSubagentChildThread,
  makeSubagentConversationArtifacts,
  subagentThreadTitle,
} from "@t3tools/provider-core/server/subagentProjection";
import { AgentScopeThreadId } from "@t3tools/shared/AgentScope";
import { isAgentMcpServerOff } from "@t3tools/shared/agentTools";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { HTML_RENDER_TOOL_NAME } from "@t3tools/shared/htmlRender";
import { imageMimeTypeFromBytes } from "@t3tools/shared/image";
import { MCP_APP_OUTPUT_KEY } from "@t3tools/shared/mcpApp";
import { getModelSelectionStringOptionValue, readCustomModelEntries } from "@t3tools/shared/model";
import { looksLikeInterimNarration } from "@t3tools/shared/orchestrationV2Timeline";
import { resolveCommandPath } from "@t3tools/shared/shell";
import { resolveT3McpToolId } from "@t3tools/shared/t3McpToolPresentation";
import {
  compactDynamicToolOutput,
  compactT3McpToolOutput,
  htmlRenderFromToolItem,
  omitToolOutputImageData,
  toolOutputImages,
} from "@t3tools/shared/toolOutput";
import type * as SecureRandom from "effect/crypto/SecureRandom";
import * as Cause from "effect/Cause";
import type * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import type * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Latch from "effect/Latch";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Predicate from "effect/Predicate";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";

import type { GitHubCopilotSettings } from "../settings.ts";
import { type ApprovalCard, decideApproval, REFUSED } from "./approvals.ts";
import { GITHUB_COPILOT_PROVIDER, GitHubCopilotProviderCapabilities } from "./capabilities.ts";
import { skillCommandText, skillNames, slashCommand, t3OwnedCommand } from "./commands.ts";
import {
  agentOf,
  historyMessages,
  makeAutopilotSummary,
  makeReplyTracker,
  makeTodoScope,
  proposedPlan,
  type ReplyTracker,
  todoSteps,
} from "./conversation.ts";
import {
  type CopilotSdkClient,
  copilotLaunchCommand,
  endCopilotShells,
  makeCopilotSdkClient,
  type SdkMode,
} from "./copilotSdkClient.ts";
import { makeCopilotMcpSignIn } from "./nativeMcpSignIn.ts";
import { elicitationQuestions, type QuestionForm, userInputQuestion } from "./questions.ts";
import {
  type CopilotCommand,
  type CopilotConnection,
  type CopilotInbound,
  type CopilotMessage,
  type CopilotPermissionMode,
  type CopilotSession,
  CopilotSessionError,
  type CopilotSessionOptions,
  type CopilotSettings,
  type CopilotTasks,
  isUsageLimit,
  makeCopilotConnection,
} from "./session.ts";
import {
  type CopilotToolCall,
  copilotToolName,
  copilotToolTurnItem,
  endedToolCall,
  interruptedToolCall,
  mcpAppDocument,
  searchedPath,
  startedToolCall,
  withLiveOutput,
} from "./toolItems.ts";

const driver = GITHUB_COPILOT_PROVIDER;

/** How long Copilot gets to speak up about a command that ended, or to read a late steer. */
const REACTION_WAIT = "3 seconds";
/** Copilot sends no `session.idle` when a stop leaves only background agents to end. */
const STOPPED_IDLE_WAIT = "250 millis";
const STOP_TIMEOUT_MS = 10_000;
/** For what is on its way to Copilot as the user stops. Its process is replaced after that. */
const STOP_DELIVERY_WAIT = "2 seconds";
const STEER_READ_WAIT = "2 seconds";
const PING_INTERVAL = "10 seconds";
const TEXT_INTERVAL = "50 millis";
const SUBAGENT_TEXT_INTERVAL = "400 millis";
const SUBAGENT_PROMPT_ORDINAL = 100;
const MAX_RECOVERED_IMAGE_CHARACTERS = 32 * 1024 * 1024;

type AdapterEvent = ProviderAdapter.ProviderAdapterEvent;
type RuntimePolicy = ProviderAdapter.ProviderAdapterRuntimePolicy;
type TurnInput = ProviderAdapter.ProviderAdapterTurnInput;
type EventOf<Type extends SessionEvent["type"]> = Extract<SessionEvent, { readonly type: Type }>;
type InboundOf<Type extends CopilotInbound["type"]> = Extract<
  CopilotInbound,
  { readonly type: Type }
>;

export interface GitHubCopilotAdapterOptions {
  readonly instanceId: ProviderInstanceId;
  readonly settings: GitHubCopilotSettings;
  readonly environment: NodeJS.ProcessEnv;
  readonly continuationRequests?: Pick<
    Context.Service.Shape<typeof ProviderContinuationRequests.ProviderContinuationRequests>,
    "offer"
  >;
  readonly makeClient?: (environment: NodeJS.ProcessEnv) => CopilotSdkClient;
}

/** Whose rows these are: the turn's, or those of a subagent's own thread. */
interface Place {
  readonly threadId: ThreadId;
  readonly runId: RunId | null;
  readonly rootNodeId: NodeId;
  readonly providerThreadId: ProviderThreadId;
  readonly providerTurnId: ProviderTurnId | null;
}

interface TextRow {
  readonly nativeId: string;
  readonly kind: "assistant" | "reasoning";
  readonly ordinal: number;
  readonly startedAt: DateTime.Utc;
  text: string;
  /** What the row shows; undefined while it has none. */
  shown: string | undefined;
  status: "running" | "completed" | "cancelled";
  isAnswer: boolean;
}

interface ToolRow {
  call: CopilotToolCall;
  readonly ordinal: number;
  readonly startedAt: DateTime.Utc;
  output?: unknown;
  isFileSearched?: boolean;
}

interface Transcript {
  readonly place: Place;
  readonly isSubagent: boolean;
  readonly textId: (kind: TextRow["kind"], segment: string) => string;
  readonly toolId: (toolCallId: string) => string;
  readonly reply: ReplyTracker;
  readonly texts: Map<string, TextRow>;
  readonly tools: Map<string, ToolRow>;
  /** The replies since the last row of another kind. */
  answers: Array<TextRow>;
  nextOrdinal: number;
  isFlushScheduled: boolean;
}

interface Subagent {
  readonly taskId: string;
  readonly ordinal: number;
  readonly parent: Place;
  readonly transcript: Transcript;
  readonly thread: OrchestrationV2ProviderThread;
  record: OrchestrationV2Subagent;
  /** The main agent does not wait for it, so it can outlive the turn. */
  isBackground: boolean;
}

interface Card {
  readonly copilotRequestId: string | undefined;
  readonly request: OrchestrationV2RuntimeRequest;
  readonly node: OrchestrationV2ExecutionNode;
  readonly item: OrchestrationV2TurnItem;
  readonly refuse: () => void;
  /** Copilot no longer needs the answer. */
  readonly withdraw: () => void;
  /** Returns whether Copilot got an answer. */
  readonly respond: (input: ProviderAdapter.ProviderAdapterRuntimeRequestResponseInput) => boolean;
}

interface Steer {
  readonly messageId: MessageId;
  readonly notes: ReadonlyMap<string, string>;
  readonly read: Deferred.Deferred<boolean>;
  isRead: boolean;
  /** The user was told that Copilot has not read it yet. */
  isPending: boolean;
}

type TurnPhase =
  /** Nothing of this turn is with Copilot yet, except a slash command. */
  | "preparing"
  /** Copilot speaks up about earlier work first; the message goes out after that. */
  | "reacting"
  /** Copilot has the message, but T3 Code does not know its id yet. */
  | "sending"
  /** Copilot replies. Only now can a message steer. */
  | "running";

interface Turn {
  readonly input: TurnInput;
  readonly id: ProviderTurnId;
  readonly nativeId: string;
  readonly transcript: Transcript;
  readonly done: Deferred.Deferred<void>;
  /** Nothing of the turn is on its way to Copilot any more. */
  readonly delivered: Deferred.Deferred<void>;
  /** Copilot has said its last word to a stopped turn. */
  readonly silenced: Deferred.Deferred<void>;
  readonly steers: Map<string, Steer>;
  readonly summary: ReturnType<typeof makeAutopilotSummary>;
  record: OrchestrationV2ProviderTurn;
  phase: TurnPhase;
  /** Copilot spoke up by itself, so no message id tells which events are the turn's. */
  isReaction: boolean;
  /** Renewed whenever Copilot starts or stops replying, which ends every wait begun before. */
  activity: object;
  /** Copilot has stopped replying, though what it left running can make it go on. */
  isSilent: boolean;
  /** Copilot is silent and the turn is about to end, so a steer would come too late. */
  isClosing: boolean;
  readonly isCompaction: boolean;
  readonly images: CopilotMessage["images"];
  /** Copilot was given the message or command, whatever became of it. */
  isDispatched: boolean;
  /** Holds back what Copilot says while the message is on its way. */
  sendPause: object | undefined;
  /** Records what the prompt told the model. */
  remember: () => void;
  messageId: string | undefined;
  /** Copilot has taken up the message. What it says before that belongs to earlier work. */
  hasStarted: boolean;
  hasAnswered: boolean;
  /** Commands ran as the message went out, so one of them can get its answer first. */
  sentOverCommands: boolean;
  startedBackgroundAgent: boolean;
  hasSubagents: boolean;
  isInterrupted: boolean;
  stopReason: string | undefined;
  /** Copilot was told to stop. */
  isAborted: boolean;
  usage: { inputTokens: number; outputTokens: number; cachedInputTokens: number } | undefined;
  plan: { readonly planId: PlanId; readonly ordinal: number } | undefined;
  todos: { readonly planId: PlanId; readonly ordinal: number; startedAt: DateTime.Utc } | undefined;
  noticeCount: number;
  questionCount: number;
  recoveredImageCharacters: number;
  /** The event a rewind or fork finds the turn by. */
  anchor: string | undefined;
}

type TurnEnd =
  | { readonly status: "completed" | "cancelled" }
  | { readonly status: "interrupted"; readonly reason?: string | undefined }
  | { readonly status: "failed"; readonly failure: OrchestrationV2ProviderFailure };

/** What the model has been told in this session and still remembers. */
interface Memory {
  readonly notes: Map<string, string>;
  interactionMode: ProviderInteractionMode | undefined;
  runtimeInfo: string | undefined;
}

interface AppliedSettings {
  readonly model: string;
  readonly reasoningEffort: string | undefined;
  readonly autoTier: string | undefined;
  readonly contextTier: string | undefined;
  readonly permissionMode: CopilotPermissionMode;
  readonly isPlanning: boolean;
}

/** What Copilot said, and what was put off until all it said before is handled. */
type Heard = CopilotInbound | { readonly type: "due"; readonly decide: Effect.Effect<void> };

interface OpenThread {
  /** In Copilot's order. The first stays until it is handled. */
  readonly inbox: Array<Heard>;
  readonly connection: CopilotConnection;
  readonly session: CopilotSession;
  readonly subagents: Map<string, Subagent>;
  /** Subagents by the id Copilot puts on their events. */
  readonly subagentIds: Map<string, Subagent>;
  /** Tools of finished turns, whose late events change nothing any more. */
  readonly endedTools: Set<string>;
  readonly toldSignIns: Set<string>;
  readonly pendingSignIns: Set<string>;
  /** Unset until T3 Code gives the session to a thread. */
  row: OrchestrationV2ProviderThread | undefined;
  skills: ReadonlySet<string>;
  applied: AppliedSettings | undefined;
  modeBeforePlan: SdkMode;
  memory: Memory;
  commands: ReadonlyArray<CopilotCommand>;
  /** Without it, one read of the tasks at the end of each turn is saved. */
  hasHadTasks: boolean;
  /** After Autopilot, Copilot keeps a command's result for the next message instead of reacting. */
  commandsWake: boolean;
  /** Stopped by the user, so nothing of the work before may speak up. */
  isStopped: boolean;
  /** The run of the last turn still listens, for the work that turn left. */
  isRunListening: boolean;
  /** Set while a command seems to have ended and Copilot has not reacted. */
  suspicion: object | undefined;
  /** Copilot took longer than that, so its reaction can still come. */
  isReactionLate: boolean;
  hasTodoChange: boolean;
  /** `scope` is unset while the history it needs has not been read. */
  todos: { scope: ReturnType<typeof makeTodoScope> | undefined; readonly since: number };
  lastTurnEnd: string | undefined;
  /** What ended between turns, for the next turn Copilot starts. */
  reports: Array<BackgroundWorkReport>;
}

/** What Copilot says by itself between turns, waiting for a turn that shows it. */
interface HeldReply {
  readonly messageId: MessageId;
}

const strongRef = (nativeId: string) => ({ driver, nativeId, strength: "strong" as const });
const weakRef = (nativeId: string) => ({ driver, nativeId, strength: "weak" as const });

const emptyMemory = (): Memory => ({
  notes: new Map(),
  interactionMode: undefined,
  runtimeInfo: undefined,
});

const permissionModeFor = ({ runtimeMode }: RuntimePolicy): CopilotPermissionMode =>
  runtimeMode === "auto" ? "assisted" : "manual";

const wantedSettings = (selection: ModelSelection, policy: RuntimePolicy): AppliedSettings => ({
  model: selection.model,
  reasoningEffort: getModelSelectionStringOptionValue(selection, "reasoning_effort"),
  autoTier: getModelSelectionStringOptionValue(selection, "auto_tier"),
  contextTier: getModelSelectionStringOptionValue(selection, "context_tier"),
  permissionMode: permissionModeFor(policy),
  isPlanning: policy.interactionMode === "plan",
});

/** Copilot has no call that clears one option, so going back to "Default" sets the model again. */
const changedSettings = (
  applied: AppliedSettings | undefined,
  wanted: AppliedSettings,
): CopilotSettings => {
  const options = ["reasoningEffort", "autoTier", "contextTier"] as const;
  const isModelNew =
    applied === undefined ||
    applied.model !== wanted.model ||
    options.some((option) => applied[option] !== undefined && wanted[option] === undefined);
  return {
    ...(isModelNew ? { model: wanted.model } : {}),
    ...Object.fromEntries(
      options.flatMap((option) =>
        wanted[option] !== undefined && (isModelNew || applied[option] !== wanted[option])
          ? [[option, wanted[option]]]
          : [],
      ),
    ),
    ...(applied?.permissionMode === wanted.permissionMode
      ? {}
      : { permissionMode: wanted.permissionMode }),
  };
};

const appNote = ({ key, text, updatedAt }: NonNullable<TurnInput["appContext"]>[number]) =>
  updatedAt === undefined
    ? `<external_${key}>${text}</external_${key}>`
    : `<external_${key} updated_at="${updatedAt}">${text}</external_${key}>`;

const RUNTIME_MODE_LABELS: Readonly<Record<RuntimePolicy["runtimeMode"], string>> = {
  auto: "Auto",
  "approval-required": "Supervised",
  "auto-accept-edits": "Auto-accept edits",
  "full-access": "Full access",
};

const isCompactCommand = ({ text, attachments }: TurnInput["message"]) =>
  text.trim() === "/compact" && attachments.length === 0;

const isSubagentOpen = ({ record }: Subagent) =>
  record.status === "running" || record.status === "pending";

const isSubagentCall = (call: CopilotToolCall) => call.name === "task" && call.mcp === undefined;

const nonBlank = (value: unknown) =>
  Predicate.isString(value) && value.trim() !== "" ? value.trim() : undefined;

const isCopilotSessionError = Schema.is(CopilotSessionError);
const isProtocolError = Schema.is(ProviderAdapter.ProviderAdapterProtocolError);

export const makeGitHubCopilotAdapter = Effect.fn("makeGitHubCopilotAdapter")(function* (
  options: GitHubCopilotAdapterOptions,
) {
  const idAllocator = yield* IdAllocator.IdAllocatorV2;
  const host = yield* ProviderHost.ProviderHost;
  const mcpSessions = yield* McpProviderSessions.McpProviderSessions;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const { instanceId, settings } = options;
  const customModels = readCustomModelEntries(settings.customModels).map(({ slug }) => slug);
  yield* mcpSessions.recoversToolResultImages(instanceId);

  // Two Copilot accounts can hold a session, a call or a message of the same id.
  const scoped = (nativeId: string) =>
    `provider-instance:${encodeURIComponent(instanceId)}:${nativeId}`;
  const nodeIdOf = (nativeId: string) =>
    idAllocator.derive.nodeFromProviderItem({ driver, nativeItemId: scoped(nativeId) });
  const messageIdOf = (nativeId: string) =>
    idAllocator.derive.messageFromProviderItem({ driver, nativeItemId: scoped(nativeId) });
  const itemIdOf = (nativeId: string) =>
    idAllocator.derive.turnItemFromProviderItem({ driver, nativeItemId: scoped(nativeId) });

  const protocolError = (
    detail: string,
    more: Partial<Pick<ProviderAdapter.ProviderAdapterProtocolError, "reason" | "cause">> = {},
  ) => new ProviderAdapter.ProviderAdapterProtocolError({ driver, detail, ...more });

  const findCommand = (command: string, environment: NodeJS.ProcessEnv) =>
    resolveCommandPath(command, { env: environment }).pipe(
      Effect.provideService(FileSystem.FileSystem, fileSystem),
      Effect.provideService(Path.Path, path),
    );

  const makeClient = Effect.fnUntraced(function* (environment: NodeJS.ProcessEnv) {
    if (options.makeClient !== undefined) return options.makeClient(environment);
    const binary = settings.binaryPath || "copilot";
    // The SDK only checks that the file exists, so it never searches PATH itself.
    const command = yield* findCommand(binary, environment);
    if (command === null) {
      return yield* protocolError(`Could not find the GitHub Copilot CLI \`${binary}\`.`);
    }
    return makeCopilotSdkClient({
      command: yield* copilotLaunchCommand(command),
      args: [],
      env: environment,
    });
  });

  const openSession = Effect.fn("GitHubCopilotAdapter.openSession")(function* (
    input: ProviderAdapter.ProviderAdapterOpenSessionInput,
  ) {
    const scope = yield* Effect.scope;
    const openedAt = yield* DateTime.now;
    const events = yield* Queue.unbounded<AdapterEvent>();
    /** One at a time: what opens, changes or replaces the session. Stop never waits for it. */
    const startPermit = yield* Semaphore.make(1);

    let providerSession: OrchestrationV2ProviderSession = {
      id: input.providerSessionId,
      driver,
      providerInstanceId: instanceId,
      status: "ready",
      cwd: input.runtimePolicy.cwd ?? host.paths.cwd,
      model: input.modelSelection.model,
      capabilities: GitHubCopilotProviderCapabilities,
      createdAt: openedAt,
      updatedAt: openedAt,
      lastError: null,
    };
    let copilot:
      | {
          readonly connection: CopilotConnection;
          readonly scope: Scope.Closeable;
          /** Until then it is not connected because nothing has started it. */
          isUsed: boolean;
          isBroken: boolean;
        }
      | undefined;
    let open: OpenThread | undefined;
    let turn: Turn | undefined;
    let held: HeldReply | undefined;
    /** While there are any, nothing in the inbox is handled. */
    const pauses = new Set<object>();
    const cards = new Map<RuntimeRequestId, Card>();

    /** Open while there is something to handle. */
    const canRead = yield* Latch.make();
    /** Open while Copilot has nothing more to say about earlier work, and once a turn is stopped. */
    const canSend = yield* Latch.make();
    const isQuiet = () =>
      pauses.size === 0 &&
      (open === undefined || (open.inbox.length === 0 && open.suspicion === undefined)) &&
      (turn === undefined || turn.phase === "preparing");
    const refresh = () => {
      if (open !== undefined && open.inbox.length > 0 && pauses.size === 0) canRead.openUnsafe();
      else canRead.closeUnsafe();
      if (turn?.isInterrupted === true || isQuiet()) canSend.openUnsafe();
      else canSend.closeUnsafe();
    };
    const exclusive = yield* Semaphore.make(1);
    /**
     * Guards everything above. Nobody waits for Copilot or a person while holding it; what they
     * say comes back through the inbox or in a fiber of its own.
     */
    const locked = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
      exclusive.withPermits(1)(Effect.ensuring(effect, Effect.sync(refresh)));

    const emit = (event: AdapterEvent) => Queue.offer(events, event).pipe(Effect.asVoid);
    const fork = <A, E>(effect: Effect.Effect<A, E>) =>
      effect.pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("Could not finish GitHub Copilot work.", cause),
        ),
        Effect.forkIn(scope),
        Effect.asVoid,
      );

    const updateSession = Effect.fnUntraced(function* (
      change: Partial<Pick<OrchestrationV2ProviderSession, "status" | "model" | "lastError">>,
    ) {
      providerSession = { ...providerSession, ...change, updatedAt: yield* DateTime.now };
      yield* emit({ type: "provider_session.updated", driver, providerSession });
    });

    /** What the user waits for before a turn can start. */
    const showStartup = Effect.fnUntraced(function* (startupPhase?: string) {
      const { startupPhase: _shown, ...rest } = providerSession;
      providerSession = {
        ...rest,
        ...(startupPhase === undefined ? {} : { startupPhase }),
        updatedAt: yield* DateTime.now,
      };
      yield* emit({ type: "provider_session.updated", driver, providerSession });
    });

    const hasPendingWork = () =>
      held !== undefined ||
      cards.size > 0 ||
      open?.suspicion !== undefined ||
      (open !== undefined &&
        (open.commands.length > 0 || [...open.subagents.values()].some(isSubagentOpen)));

    const updateRow = Effect.fnUntraced(function* (
      thread: OpenThread,
      change: Partial<OrchestrationV2ProviderThread> = {},
    ) {
      if (thread.row === undefined) return;
      const now = yield* DateTime.now;
      // The server keeps the newer of two records, and skips one of the same time.
      const next = DateTime.addDuration(thread.row.updatedAt, "1 millis");
      const row = {
        ...thread.row,
        ...change,
        updatedAt: DateTime.isGreaterThan(next, now) ? next : now,
      };
      thread.row = row;
      yield* emit({
        type: "provider_thread.updated",
        driver,
        providerThread: row,
        // Sent past a run that listens, it could be overwritten by what that run has yet to store.
        ...(turn === undefined && !thread.isRunListening
          ? { sessionScoped: true, pendingBackgroundWork: hasPendingWork() }
          : {}),
      });
      // The run stops listening once it hears that nothing is left.
      if (turn === undefined && (row.pendingBackgroundTasks ?? []).length === 0) {
        thread.isRunListening = false;
      }
    });

    const backgroundTasks = (
      thread: OpenThread,
    ): ReadonlyArray<OrchestrationV2PendingBackgroundTask> => [
      ...thread.commands.map(({ id, command }) => {
        const description = nonBlank(command);
        return {
          taskId: id,
          kind: "command" as const,
          ...(description === undefined ? {} : { description, command: description }),
        };
      }),
      ...[...thread.subagents.values()].filter(isSubagentOpen).map(({ taskId, record }) => {
        const description = nonBlank(record.title) ?? nonBlank(record.prompt);
        return {
          taskId,
          kind: "subagent" as const,
          ...(description === undefined ? {} : { description }),
          ...(record.runId === null ? {} : { runId: record.runId }),
          ...(record.childThreadId === null ? {} : { childThreadId: record.childThreadId }),
        };
      }),
    ];

    /** Between turns the thread shows at once what still runs; a turn does so as it ends. */
    const showBackgroundTasks = Effect.fnUntraced(function* (thread: OpenThread) {
      if (turn !== undefined || thread.row === undefined) return;
      const pendingBackgroundTasks = backgroundTasks(thread);
      const shown = thread.row.pendingBackgroundTasks ?? [];
      if (
        pendingBackgroundTasks.length === shown.length &&
        pendingBackgroundTasks.every(({ taskId }, index) => shown[index]?.taskId === taskId)
      ) {
        return;
      }
      yield* updateRow(thread, { pendingBackgroundTasks });
    });

    // Rows

    const emitNode = (
      place: Place,
      node: Pick<
        OrchestrationV2ExecutionNode,
        "id" | "kind" | "status" | "nativeItemRef" | "startedAt" | "completedAt"
      > &
        Partial<Pick<OrchestrationV2ExecutionNode, "countsForRun">>,
    ) =>
      emit({
        type: "node.updated",
        driver,
        node: {
          countsForRun: false,
          ...node,
          threadId: place.threadId,
          runId: place.runId,
          parentNodeId: place.rootNodeId,
          rootNodeId: place.rootNodeId,
          providerThreadId: place.providerThreadId,
          providerTurnId: place.providerTurnId,
          runtimeRequestId: null,
          checkpointScopeId: null,
        },
      });

    const itemBase = (
      { threadId, runId, providerThreadId, providerTurnId }: Place,
      item: Pick<
        OrchestrationV2TurnItem,
        "id" | "nodeId" | "nativeItemRef" | "ordinal" | "startedAt" | "completedAt" | "updatedAt"
      >,
    ) => ({ ...item, threadId, runId, providerThreadId, providerTurnId, parentItemId: null });

    const makeTranscript = (
      place: Place,
      firstOrdinal: number,
      ids: Pick<Transcript, "isSubagent" | "textId" | "toolId">,
    ): Transcript => ({
      ...ids,
      place,
      reply: makeReplyTracker(),
      texts: new Map(),
      tools: new Map(),
      answers: [],
      nextOrdinal: firstOrdinal,
      isFlushScheduled: false,
    });

    const writeText = Effect.fnUntraced(function* (transcript: Transcript, row: TextRow) {
      if (row.shown === undefined && row.text.trim() === "") return;
      const { place, isSubagent } = transcript;
      const now = yield* DateTime.now;
      row.shown = row.text;
      // A subagent's text may never be closed, so each write is a whole message.
      const isStreaming = row.status === "running" && !isSubagent;
      const status = isSubagent && row.status === "running" ? "completed" : row.status;
      const nativeItemRef = weakRef(row.nativeId);
      const nodeId = isSubagent ? place.rootNodeId : nodeIdOf(row.nativeId);
      const { startedAt, text } = row;
      const completedAt = isStreaming ? null : now;
      if (!isSubagent) {
        yield* emitNode(place, {
          id: nodeId,
          kind: row.kind === "assistant" ? "assistant_message" : "reasoning",
          status,
          nativeItemRef,
          startedAt,
          completedAt,
        });
      }
      const item = {
        ...itemBase(place, {
          id: itemIdOf(row.nativeId),
          nodeId,
          nativeItemRef,
          ordinal: row.ordinal,
          startedAt,
          completedAt,
          updatedAt: now,
        }),
        status,
        title: null,
        text,
        streaming: isStreaming,
      };
      if (row.kind === "reasoning") {
        return yield* emit({
          type: "turn_item.updated",
          driver,
          turnItem: { ...item, type: "reasoning" },
        });
      }
      const messageId = messageIdOf(row.nativeId);
      yield* emit({
        type: "message.updated",
        driver,
        message: {
          id: messageId,
          threadId: place.threadId,
          runId: place.runId,
          nodeId,
          role: "assistant",
          text,
          attachments: [],
          streaming: isStreaming,
          createdBy: "agent",
          creationSource: "provider",
          createdAt: startedAt,
          updatedAt: now,
        },
      });
      yield* emit({
        type: "turn_item.updated",
        driver,
        turnItem: {
          ...item,
          type: "assistant_message",
          messageId,
          ...(row.isAnswer ? { phase: "final_answer" as const } : {}),
        },
      });
    });

    const flushTexts = (transcript: Transcript) =>
      Effect.forEach(
        [...transcript.texts.values()].filter(
          ({ status, shown, text }) => status === "running" && shown !== text,
        ),
        (row) => writeText(transcript, row),
        { discard: true },
      );

    const closeTexts = Effect.fnUntraced(function* (transcript: Transcript) {
      for (const row of transcript.texts.values()) {
        if (row.status !== "running") continue;
        row.status = "completed";
        if (!transcript.isSubagent || row.shown !== row.text) yield* writeText(transcript, row);
      }
    });

    /** Text that comes after this row starts a new one below it. */
    const startRow = Effect.fnUntraced(function* (transcript: Transcript) {
      yield* closeTexts(transcript);
      transcript.reply.split();
      transcript.answers = [];
      return transcript.nextOrdinal++;
    });

    const addText = Effect.fnUntraced(function* (
      transcript: Transcript,
      kind: TextRow["kind"],
      segment: string,
      delta: string,
    ) {
      let row = transcript.texts.get(segment);
      if (row === undefined) {
        row = {
          nativeId: transcript.textId(kind, segment),
          kind,
          ordinal: transcript.nextOrdinal++,
          startedAt: yield* DateTime.now,
          text: "",
          shown: undefined,
          status: "running",
          isAnswer: false,
        };
        transcript.texts.set(segment, row);
        if (kind === "assistant") transcript.answers.push(row);
      }
      row.text += delta;
      if (row.shown === undefined) return yield* writeText(transcript, row);
      if (transcript.isFlushScheduled) return;
      transcript.isFlushScheduled = true;
      yield* fork(
        Effect.sleep(transcript.isSubagent ? SUBAGENT_TEXT_INTERVAL : TEXT_INTERVAL).pipe(
          Effect.andThen(
            locked(
              Effect.suspend(() => {
                transcript.isFlushScheduled = false;
                return flushTexts(transcript);
              }),
            ),
          ),
        ),
      );
    });

    const showReply = Effect.fnUntraced(function* (transcript: Transcript, event: SessionEvent) {
      for (const change of transcript.reply.observe(event)) {
        switch (change.type) {
          case "text":
            if (!transcript.isSubagent || change.kind === "assistant") {
              yield* addText(transcript, change.kind, change.segment, change.delta);
            }
            break;
          case "withdraw":
            for (const segment of change.segments) {
              const row = transcript.texts.get(segment);
              if (row === undefined) continue;
              row.status = "cancelled";
              row.text = "";
              transcript.answers = transcript.answers.filter((answer) => answer !== row);
              yield* writeText(transcript, row);
            }
            break;
          case "close":
            yield* closeTexts(transcript);
        }
      }
    });

    /**
     * The last reply is the answer. Copilot can add to it without a tool call in between, as after
     * a hook, and then the ones before it are answers too, unless they only announce the next step.
     */
    const markAnswers = Effect.fnUntraced(function* (transcript: Transcript) {
      const answers = transcript.answers.filter(({ text }) => text.trim() !== "");
      const lastLength = answers.at(-1)?.text.trim().length ?? 0;
      for (const row of answers.slice(0, -1)) {
        const text = row.text.trim();
        const isNarration =
          text.length < 180 && lastLength > text.length * 2 && looksLikeInterimNarration(text);
        if (isNarration) continue;
        row.isAnswer = true;
        yield* writeText(transcript, row);
      }
    });

    const writeTool = Effect.fnUntraced(function* (transcript: Transcript, row: ToolRow) {
      const { place, isSubagent } = transcript;
      const { call, startedAt } = row;
      const now = yield* DateTime.now;
      const nativeId = transcript.toolId(call.toolCallId);
      const nodeId = isSubagent ? place.rootNodeId : nodeIdOf(nativeId);
      const nativeItemRef = strongRef(call.toolCallId);
      const completedAt = call.status === "running" ? null : now;
      if (!isSubagent) {
        yield* emitNode(place, {
          id: nodeId,
          kind: "tool_call",
          status: call.status,
          countsForRun: true,
          nativeItemRef,
          startedAt,
          completedAt,
        });
      }
      yield* emit({
        type: "turn_item.updated",
        driver,
        turnItem: copilotToolTurnItem(
          itemBase(place, {
            id: itemIdOf(nativeId),
            nodeId,
            nativeItemRef,
            ordinal: row.ordinal,
            startedAt,
            completedAt,
            updatedAt: now,
          }),
          call,
          {
            ...(row.output === undefined ? {} : { output: row.output }),
            ...(row.isFileSearched === undefined ? {} : { searchedFile: row.isFileSearched }),
          },
        ),
      });
    });

    /** T3's own tools keep their full result here, as Copilot can shorten or drop it. */
    const recoveredOutput = Effect.fnUntraced(function* (current: Turn, call: CopilotToolCall) {
      const { mcp, input: toolInput } = call;
      if (mcp === undefined) return undefined;
      const { threadId } = current.input;
      const app = mcpAppDocument(call);
      if (app !== undefined && host.snapshotMcpApp !== undefined) {
        const { resourceUri, contents, result } = app;
        const reference = yield* host.snapshotMcpApp({ threadId, ...mcp, resourceUri, contents });
        if (reference !== undefined) return { [MCP_APP_OUTPUT_KEY]: reference, result };
      }
      const toolName = copilotToolName(call);
      const tool = resolveT3McpToolId(toolName);
      if (tool === null) return undefined;
      const output = call.end?.result?.structuredContent ?? call.end?.result?.content;
      const isError =
        call.status !== "completed" || compactDynamicToolOutput(output)?.isError === true;
      if (tool === HTML_RENDER_TOOL_NAME) {
        const reported = htmlRenderFromToolItem({ toolName, output });
        const page = yield* mcpSessions.takeHtmlRender(threadId, toolInput, reported);
        return isError || reported !== undefined || page === undefined
          ? undefined
          : { htmlRender: page };
      }
      const reported = compactT3McpToolOutput(tool, output);
      if (isError && reported === undefined) return undefined;
      const kept = yield* mcpSessions.takeToolResult(threadId, tool, toolInput, reported);
      if (reported !== undefined || kept === undefined) return undefined;
      const characters = toolOutputImages(kept).reduce(
        (sum, { data }) => sum + (data?.length ?? 0),
        0,
      );
      const total = current.recoveredImageCharacters + characters;
      if (total > MAX_RECOVERED_IMAGE_CHARACTERS) return omitToolOutputImageData(kept);
      current.recoveredImageCharacters = total;
      return kept;
    });

    const isFile = (target: string) =>
      fileSystem.stat(path.resolve(providerSession.cwd, target)).pipe(
        Effect.map(({ type }) => type === "File"),
        Effect.orElseSucceed(() => false),
      );

    const startTool = Effect.fnUntraced(function* (transcript: Transcript, call: CopilotToolCall) {
      if (transcript.tools.has(call.toolCallId)) return;
      const row: ToolRow = {
        ordinal: yield* startRow(transcript),
        call,
        startedAt: yield* DateTime.now,
      };
      transcript.tools.set(call.toolCallId, row);
      yield* writeTool(transcript, row);
    });

    const endTool = Effect.fnUntraced(function* (
      thread: OpenThread,
      transcript: Transcript,
      { data }: EventOf<"tool.execution_complete">,
    ) {
      if (thread.endedTools.has(data.toolCallId)) return;
      const known = transcript.tools.get(data.toolCallId);
      if (known !== undefined && known.call.status !== "running") return;
      const row = known ?? {
        ordinal: yield* startRow(transcript),
        call: endedToolCall(undefined, data),
        startedAt: yield* DateTime.now,
      };
      transcript.tools.set(data.toolCallId, row);
      row.call = endedToolCall(known?.call, data);
      if (turn !== undefined) row.output = yield* recoveredOutput(turn, row.call);
      const target = searchedPath(row.call);
      if (target !== undefined) row.isFileSearched = yield* isFile(target);
      yield* writeTool(transcript, row);
    });

    const endOpenTools = Effect.fnUntraced(function* (
      thread: OpenThread,
      transcript: Transcript,
      status: "completed" | "failed" | "interrupted",
    ) {
      for (const [toolCallId, row] of transcript.tools) {
        thread.endedTools.add(toolCallId);
        if (row.call.status !== "running") continue;
        row.call = interruptedToolCall(row.call, status);
        yield* writeTool(transcript, row);
      }
    });

    const showNotice = Effect.fnUntraced(function* (
      current: Turn,
      notice: {
        readonly level: "info" | "warning";
        readonly title: string;
        readonly description?: string;
        readonly server?: string;
      },
    ) {
      const { transcript } = current;
      const { level, title, description, server } = notice;
      const now = yield* DateTime.now;
      const nativeId = `${current.nativeId}:notice:${++current.noticeCount}`;
      yield* emit({
        type: "turn_item.updated",
        driver,
        turnItem: {
          ...itemBase(transcript.place, {
            id: itemIdOf(nativeId),
            nodeId: transcript.place.rootNodeId,
            nativeItemRef: weakRef(nativeId),
            ordinal: transcript.nextOrdinal++,
            startedAt: now,
            completedAt: now,
            updatedAt: now,
          }),
          type: "system_notice",
          status: "completed",
          level,
          title,
          message: description === undefined ? title : `${title}\n\n${description}`,
          ...(server === undefined ? {} : { mcpSignIn: { server } }),
        },
      });
    });

    const showPlan = Effect.fnUntraced(function* (current: Turn, markdown: string) {
      const { transcript, input: turnInput } = current;
      yield* closeTexts(transcript);
      const now = yield* DateTime.now;
      const nativeItemId = `${current.nativeId}:proposed-plan`;
      const nativeItemRef = weakRef(nativeItemId);
      // Stored plans have ids without the instance in them.
      const nodeId = idAllocator.derive.nodeFromProviderItem({ driver, nativeItemId });
      // A later plan of the turn takes the place of the one before.
      current.plan ??= {
        planId: yield* idAllocator.allocate
          .plan({ threadId: turnInput.threadId, runId: turnInput.runId, driver })
          .pipe(Effect.orDie),
        ordinal: transcript.nextOrdinal++,
      };
      const { planId, ordinal } = current.plan;
      const times = { startedAt: now, completedAt: now };
      yield* emitNode(transcript.place, {
        id: nodeId,
        kind: "plan",
        status: "completed",
        nativeItemRef,
        ...times,
      });
      const plan: OrchestrationV2PlanArtifact = {
        id: planId,
        threadId: turnInput.threadId,
        runId: turnInput.runId,
        nodeId,
        status: "active",
        kind: "proposed_plan",
        markdown,
      };
      yield* emit({ type: "plan.updated", driver, plan });
      yield* emit({
        type: "turn_item.updated",
        driver,
        turnItem: {
          ...itemBase(transcript.place, {
            id: idAllocator.derive.turnItemFromProviderItem({ driver, nativeItemId }),
            nodeId,
            nativeItemRef,
            ordinal,
            ...times,
            updatedAt: now,
          }),
          type: "proposed_plan",
          status: "completed",
          title: null,
          planId,
          markdown,
          streaming: false,
        },
      });
    });

    const showTodos = Effect.fnUntraced(function* (
      current: Turn,
      steps: ReturnType<typeof todoSteps>,
    ) {
      const { transcript, input: turnInput } = current;
      const now = yield* DateTime.now;
      const nativeId = `${current.nativeId}:plan:legacy`;
      const nativeItemRef = weakRef(nativeId);
      const nodeId = nodeIdOf(nativeId);
      const { threadId, runId } = turnInput;
      if (current.todos === undefined) {
        if (steps.length === 0) return;
        current.todos = {
          ordinal: yield* startRow(transcript),
          planId: yield* idAllocator.allocate.plan({ threadId, runId, driver }).pipe(Effect.orDie),
          startedAt: now,
        };
      }
      const { planId, ordinal, startedAt } = current.todos;
      const isDone = steps.every(({ status }) => status === "completed");
      const status = isDone ? "completed" : "running";
      const completedAt = isDone ? now : null;
      yield* emitNode(transcript.place, {
        id: nodeId,
        kind: "todo_list",
        status,
        nativeItemRef,
        startedAt,
        completedAt,
      });
      yield* emit({
        type: "plan.updated",
        driver,
        plan: {
          id: planId,
          threadId,
          runId,
          nodeId,
          status: isDone ? "completed" : "active",
          kind: "todo_list",
          steps,
        },
      });
      yield* emit({
        type: "turn_item.updated",
        driver,
        turnItem: {
          ...itemBase(transcript.place, {
            id: itemIdOf(nativeId),
            nodeId,
            nativeItemRef,
            ordinal,
            startedAt,
            completedAt,
            updatedAt: now,
          }),
          type: "todo_list",
          status,
          title: null,
          planId,
          steps,
        },
      });
    });

    // Subagents, each of which has a thread of its own

    const writeSubagent = Effect.fnUntraced(function* (
      subagent: Subagent,
      change: Partial<OrchestrationV2Subagent> = {},
    ) {
      const now = yield* DateTime.now;
      // Its run listens until it hears of the end.
      const isLate = !isSubagentOpen(subagent) && turn?.id !== subagent.parent.providerTurnId;
      const { canStop: _canStop, ...rest } = { ...subagent.record, ...change, updatedAt: now };
      const isOpen = rest.status === "running" || rest.status === "pending";
      const record: OrchestrationV2Subagent = isOpen ? { ...rest, canStop: true } : rest;
      subagent.record = record;
      const { parent, transcript, ordinal } = subagent;
      const { status, startedAt, completedAt, childThreadId, result } = record;
      const nativeItemRef = strongRef(subagent.taskId);
      yield* emitNode(parent, {
        id: record.id,
        kind: "subagent",
        status,
        nativeItemRef,
        startedAt,
        completedAt,
      });
      yield* emit({
        type: "subagent.updated",
        driver,
        subagent: record,
        ...(isLate ? { sessionScoped: true } : {}),
      });
      yield* emit({
        type: "node.updated",
        driver,
        node: {
          id: transcript.place.rootNodeId,
          threadId: transcript.place.threadId,
          runId: null,
          parentNodeId: null,
          rootNodeId: transcript.place.rootNodeId,
          kind: "root_turn",
          status,
          countsForRun: false,
          providerThreadId: transcript.place.providerThreadId,
          providerTurnId: null,
          nativeItemRef,
          runtimeRequestId: null,
          checkpointScopeId: null,
          startedAt,
          completedAt,
        },
      });
      yield* emit({
        type: "turn_item.updated",
        driver,
        turnItem: {
          ...itemBase(parent, {
            id: itemIdOf(subagent.taskId),
            nodeId: record.id,
            nativeItemRef,
            ordinal,
            startedAt,
            completedAt,
            updatedAt: now,
          }),
          type: "subagent",
          status,
          title: record.title,
          subagentId: record.id,
          origin: "provider_native",
          driver,
          providerInstanceId: record.providerInstanceId,
          childThreadId,
          prompt: record.prompt,
          result,
        },
        ...(isLate ? { sessionScoped: true } : {}),
      });
    });

    const startSubagent = Effect.fnUntraced(function* (
      thread: OpenThread,
      current: Turn,
      task: {
        readonly taskId: string;
        readonly prompt: string;
        readonly title: string | undefined;
        readonly model: string | undefined;
        readonly isBackground: boolean;
      },
    ) {
      const { taskId, prompt, model, isBackground } = task;
      const { appThread, threadId, modelSelection } = current.input;
      const { sessionId } = thread.session;
      const now = yield* DateTime.now;
      const parent = current.transcript.place;
      const ordinal = yield* startRow(current.transcript);
      const nodeId = nodeIdOf(taskId);
      const childRootNodeId = nodeIdOf(`${taskId}:child-root`);
      const childThreadId = idAllocator.derive.subagentThread({
        driver,
        providerInstanceId: instanceId,
        nativeThreadId: `${sessionId}:task:${taskId}`,
      });
      const childSessionId = `copilot-task:${taskId}`;
      const childRow: OrchestrationV2ProviderThread = {
        ...newRow(childThreadId, childSessionId, now),
        ownerNodeId: nodeId,
        forkedFrom: { providerThreadId: parent.providerThreadId, providerTurnId: current.id },
      };
      const title = subagentThreadTitle({
        parentTitle: appThread.title,
        title: task.title ?? null,
        prompt,
        ordinal: thread.subagents.size + 1,
      });
      const subagent: Subagent = {
        taskId,
        ordinal,
        parent,
        isBackground,
        thread: childRow,
        transcript: makeTranscript(
          {
            threadId: childThreadId,
            runId: null,
            rootNodeId: childRootNodeId,
            providerThreadId: childRow.id,
            providerTurnId: null,
          },
          SUBAGENT_PROMPT_ORDINAL + 1,
          {
            isSubagent: true,
            textId: (_kind, segment) => `${taskId}:message:${segment}`,
            toolId: (toolCallId) => `${taskId}:tool:${toolCallId}`,
          },
        ),
        record: {
          id: nodeId,
          threadId,
          runId: parent.runId,
          parentNodeId: parent.rootNodeId,
          origin: "provider_native",
          createdBy: "agent",
          driver,
          providerInstanceId: instanceId,
          providerThreadId: childRow.id,
          childThreadId,
          nativeTaskRef: strongRef(taskId),
          prompt,
          title,
          model: model ?? null,
          status: "running",
          result: null,
          startedAt: now,
          completedAt: null,
          updatedAt: now,
        },
      };
      thread.subagents.set(taskId, subagent);
      current.hasSubagents = true;
      yield* emit({
        type: "app_thread.created",
        driver,
        appThread: makeSubagentChildThread({
          parentThread: appThread,
          childThreadId,
          parentNodeId: nodeId,
          activeProviderThreadId: null,
          providerInstanceId: instanceId,
          modelSelection: model === undefined ? modelSelection : { ...modelSelection, model },
          title,
          now,
          createdBy: "agent",
          creationSource: "provider",
        }),
      });
      if (prompt !== "") {
        const promptId = `${taskId}:prompt`;
        const { message, turnItem } = makeSubagentConversationArtifacts({
          messageId: messageIdOf(promptId),
          senderThreadId: threadId,
          turnItemId: itemIdOf(promptId),
          threadId: childThreadId,
          rootNodeId: childRootNodeId,
          providerThreadId: null,
          providerTurnId: null,
          nativeItemRef: weakRef(promptId),
          role: "user",
          text: prompt,
          ordinal: SUBAGENT_PROMPT_ORDINAL,
          now,
        });
        yield* emit({ type: "message.updated", driver, message });
        yield* emit({ type: "turn_item.updated", driver, turnItem });
      }
      yield* emit({ type: "provider_thread.updated", driver, providerThread: childRow });
      yield* writeSubagent(subagent);
      return subagent;
    });

    const lastReply = ({ transcript }: Subagent) =>
      [...transcript.texts.values()].findLast(({ text }) => text.trim() !== "")?.text;

    const endSubagent = Effect.fnUntraced(function* (
      thread: OpenThread,
      subagent: Subagent,
      status: "completed" | "failed" | "interrupted" | "cancelled",
      reported?: string,
    ) {
      const { transcript, taskId } = subagent;
      const isLate = turn === undefined;
      if (!isSubagentOpen(subagent)) {
        // The result comes with the call, which can follow the end.
        if (reported === undefined || subagent.record.result !== null) return;
        yield* writeSubagent(subagent, { result: reported });
        return;
      }
      yield* endOpenTools(thread, transcript, status === "cancelled" ? "interrupted" : status);
      yield* closeTexts(transcript);
      const result = reported ?? lastReply(subagent) ?? null;
      if (status === "completed" && result !== null && lastReply(subagent) === undefined) {
        yield* addText(transcript, "assistant", "result", result);
        yield* closeTexts(transcript);
      }
      yield* writeSubagent(subagent, {
        status,
        result,
        completedAt: yield* DateTime.now,
      });
      if (!isLate) return;
      const { title, childThreadId } = subagent.record;
      if (status !== "interrupted") {
        thread.reports.push({
          kind: "subagent",
          label: title ?? taskId,
          outcome: status,
          ...(childThreadId === null ? {} : { childThreadId }),
        });
      }
      yield* showBackgroundTasks(thread);
    });

    /**
     * Whose event it is: `undefined` for the main agent. A subagent's own subagents are shown as a
     * tool of the one that started them, so what they do is nobody's here.
     */
    const agentFor = (
      thread: OpenThread,
      event: SessionEvent,
    ): Subagent | "unknown" | undefined => {
      const agent = agentOf(event);
      if (agent === undefined) return undefined;
      const { agentId, parentToolCallId } = agent;
      const found =
        agentId === undefined
          ? undefined
          : (thread.subagentIds.get(agentId) ?? thread.subagents.get(agentId));
      if (agentId !== undefined) return found ?? "unknown";
      return (
        (parentToolCallId === undefined ? undefined : thread.subagents.get(parentToolCallId)) ??
        "unknown"
      );
    };

    // Questions and approvals

    const showCard = Effect.fnUntraced(function* (
      current: Turn,
      card: Pick<Card, "copilotRequestId" | "refuse" | "withdraw" | "respond"> & {
        readonly nativeRequestId: string | undefined;
      } & (
          | { readonly type: "approval"; readonly approval: ApprovalCard }
          | {
              readonly type: "question";
              readonly questions: QuestionForm<unknown>["questions"];
            }
        ),
    ) {
      const { transcript } = current;
      const { place } = transcript;
      const now = yield* DateTime.now;
      const nativeId =
        card.type === "question"
          ? `${current.nativeId}:elicitation:${++current.questionCount}`
          : (card.nativeRequestId ?? `${current.nativeId}:approval:${transcript.nextOrdinal}`);
      const requestId = yield* idAllocator.allocate
        .runtimeRequest({ driver, providerTurnId: current.id, nativeRequestId: nativeId })
        .pipe(Effect.orDie);
      const nodeId = idAllocator.derive.approvalNode({ requestId });
      const nativeItemRef = weakRef(nativeId);
      const ordinal = yield* startRow(transcript);
      const base = {
        ...itemBase(place, {
          id: idAllocator.derive.approvalTurnItem({ requestId }),
          nodeId,
          nativeItemRef,
          ordinal,
          startedAt: now,
          completedAt: null,
          updatedAt: now,
        }),
        status: "waiting" as const,
        title: null,
        requestId,
      };
      const shown: Card = {
        copilotRequestId: card.copilotRequestId,
        refuse: card.refuse,
        withdraw: card.withdraw,
        respond: card.respond,
        request: {
          id: requestId,
          nodeId,
          providerTurnId: current.id,
          nativeRequestRef: nativeItemRef,
          kind: card.type === "approval" ? card.approval.requestKind : "user_input",
          status: "pending",
          responseCapability: {
            type: "live",
            providerSessionId: input.providerSessionId,
            ...(card.type === "approval" ? { supportsFeedback: true } : {}),
          },
          createdAt: now,
          resolvedAt: null,
        },
        node: {
          id: nodeId,
          threadId: place.threadId,
          runId: place.runId,
          parentNodeId: place.rootNodeId,
          rootNodeId: place.rootNodeId,
          kind: card.type === "approval" ? "approval_request" : "user_input_request",
          status: "waiting",
          countsForRun: false,
          providerThreadId: place.providerThreadId,
          providerTurnId: place.providerTurnId,
          nativeItemRef,
          runtimeRequestId: requestId,
          checkpointScopeId: null,
          startedAt: now,
          completedAt: null,
        },
        item:
          card.type === "approval"
            ? { ...base, type: "approval_request", ...card.approval }
            : { ...base, type: "user_input_request", questions: card.questions },
      };
      cards.set(requestId, shown);
      yield* emit({ type: "node.updated", driver, node: shown.node });
      yield* emit({
        type: "runtime_request.updated",
        driver,
        threadId: place.threadId,
        runtimeRequest: shown.request,
      });
      yield* emit({ type: "turn_item.updated", driver, turnItem: shown.item });
    });

    /** Takes a card down that nobody answered. The server closes those the user did answer. */
    const withdrawCard = Effect.fnUntraced(function* (card: Card) {
      cards.delete(card.request.id);
      const now = yield* DateTime.now;
      yield* emit({
        type: "runtime_request.updated",
        driver,
        threadId: card.node.threadId,
        runtimeRequest: {
          ...card.request,
          status: "cancelled",
          responseCapability: { type: "not_resumable", reason: "Copilot no longer waits for it." },
          resolvedAt: now,
        },
      });
      yield* emit({
        type: "node.updated",
        driver,
        node: { ...card.node, status: "cancelled", completedAt: now },
      });
      yield* emit({
        type: "turn_item.updated",
        driver,
        turnItem: { ...card.item, status: "cancelled", completedAt: now, updatedAt: now },
      });
    });

    const withdraw = Effect.fnUntraced(function* (copilotRequestId: string) {
      for (const card of cards.values()) {
        if (card.copilotRequestId !== copilotRequestId) continue;
        card.withdraw();
        yield* withdrawCard(card);
      }
    });

    const refuseCards = Effect.suspend(() => {
      const refused = [...cards.values()];
      for (const { refuse } of refused) refuse();
      return Effect.forEach(refused, withdrawCard, { discard: true });
    });

    const refuse = (heard: Heard) => {
      if (heard.type === "approval") heard.answer(REFUSED);
      else if (heard.type === "question") heard.answer(undefined);
      else if (heard.type === "form") heard.answer({ action: "decline" });
    };

    const refuseWaiting = (thread: OpenThread) => {
      for (const heard of thread.inbox.filter(({ type }) => type !== "event" && type !== "due")) {
        refuse(heard);
        thread.inbox.splice(thread.inbox.indexOf(heard), 1);
      }
    };

    const askingTurn = () => (turn?.isInterrupted === false ? turn : undefined);

    const askApproval = Effect.fnUntraced(function* (
      thread: OpenThread,
      { request, invocation, answer }: InboundOf<"approval">,
    ) {
      const current = askingTurn();
      if (current === undefined) return answer(REFUSED);
      const decision = decideApproval(
        request,
        invocation,
        current.input.runtimePolicy,
        thread.session.permissionMode(),
      );
      if (decision.type === "answer") return answer(decision.result);
      yield* showCard(current, {
        type: "approval",
        approval: decision.card,
        copilotRequestId: invocation.requestId,
        nativeRequestId: request.toolCallId,
        refuse: () => answer(REFUSED),
        withdraw: () => answer({ kind: "no-result" }),
        respond: ({ decision: chosen, feedback }) => {
          if (chosen === undefined) return false;
          answer(decision.result(chosen, feedback));
          return true;
        },
      });
    });

    const askQuestion = Effect.fnUntraced(function* ({ request, answer }: InboundOf<"question">) {
      const current = askingTurn();
      if (current === undefined) return answer(undefined);
      const form = userInputQuestion(request);
      yield* showCard(current, {
        type: "question",
        questions: form.questions,
        copilotRequestId: request.requestId,
        nativeRequestId: undefined,
        refuse: () => answer(undefined),
        withdraw: () => answer(undefined),
        respond: ({ answers }) => {
          answer(answers === undefined ? undefined : form.reply(answers));
          return true;
        },
      });
    });

    const askForm = Effect.fnUntraced(function* (
      thread: OpenThread,
      { request, answer }: InboundOf<"form">,
    ) {
      const current = askingTurn();
      const form =
        current === undefined || request.sessionId !== thread.session.sessionId
          ? undefined
          : elicitationQuestions(request);
      if (current === undefined || form === undefined) return answer({ action: "decline" });
      yield* showCard(current, {
        type: "question",
        questions: form.questions,
        copilotRequestId: request.requestId,
        nativeRequestId: undefined,
        refuse: () => answer({ action: "cancel" }),
        withdraw: () => answer({ action: "cancel" }),
        respond: ({ answers, decision }) => {
          answer(
            answers === undefined
              ? { action: decision === "decline" ? "decline" : "cancel" }
              : (form.reply(answers) ?? { action: "decline" }),
          );
          return true;
        },
      });
    });

    // The end of a turn

    const failureOf = (error: CopilotSessionError) =>
      makeProviderFailure({
        cause: error,
        message: error.detail,
        code: error.reported?.errorCode ?? error.reported?.errorType ?? null,
        class: isUsageLimit(error)
          ? "usage_limit"
          : error.sessionLost
            ? "transport_error"
            : "provider_error",
      });

    const failure = (message: string) => makeProviderFailure({ message, class: "provider_error" });

    const awaitedCommands = (thread: OpenThread) =>
      thread.commands.filter(({ isDetached }) => !isDetached);

    const finish = Effect.fnUntraced(function* (thread: OpenThread, current: Turn, end: TurnEnd) {
      if (turn !== current) return;
      const { input: turnInput, transcript } = current;
      const isStopped = end.status === "interrupted" || end.status === "cancelled";
      yield* refuseCards;
      const left =
        end.status === "completed" || end.status === "failed" ? end.status : "interrupted";
      yield* endOpenTools(thread, transcript, left);
      for (const subagent of thread.subagents.values()) {
        if (!isSubagentOpen(subagent)) continue;
        // The process and its background agents survive a failed reply, but not a stop.
        if (subagent.isBackground && !isStopped) {
          yield* flushTexts(subagent.transcript);
        } else {
          yield* endSubagent(thread, subagent, left);
        }
      }
      yield* mcpSessions.clearToolResults(turnInput.threadId);
      yield* closeTexts(transcript);
      yield* markAnswers(transcript);
      const now = yield* DateTime.now;
      // Copilot can still answer a command that runs on, which a rewind to this turn takes back.
      const isNamedByEnd =
        (current.isReaction && current.messageId === undefined) ||
        awaitedCommands(thread).length > 0;
      const anchor = (isNamedByEnd ? thread.lastTurnEnd : undefined) ?? current.anchor;
      // The server then tells Copilot of the message with the next one.
      const promptDropped =
        isStopped && !current.isDispatched ? { promptDropped: true as const } : {};
      current.record = {
        ...current.record,
        ...promptDropped,
        ...(anchor === undefined ? {} : { nativeTurnRef: strongRef(anchor) }),
        status: end.status,
        completedAt: now,
        turnTokenUsage: {
          usageScope: "main_agent",
          hasSubagents: current.hasSubagents,
          ...(current.usage === undefined
            ? { usageStatus: "unavailable" as const }
            : {
                usageStatus:
                  end.status === "completed" ? ("complete" as const) : ("partial" as const),
                ...current.usage,
              }),
        },
      };
      yield* emit({
        type: "provider_turn.updated",
        driver,
        threadId: turnInput.threadId,
        providerTurn: current.record,
      });
      yield* updateRow(thread, {
        status: "idle",
        pendingBackgroundTasks: backgroundTasks(thread),
      });
      yield* updateSession({ status: "ready" });
      const terminal = {
        type: "turn.terminal" as const,
        driver,
        providerThreadId: transcript.place.providerThreadId,
        providerTurnId: current.id,
        runOrdinal: turnInput.runOrdinal,
        threadDisposition: "reusable" as const,
        ...promptDropped,
      };
      for (const { read } of current.steers.values()) yield* Deferred.succeed(read, false);
      // Copilot has the message in its history, whatever became of the reply.
      if (end.status !== "failed" && current.hasStarted) current.remember();
      turn = undefined;
      thread.isRunListening = !isStopped && backgroundTasks(thread).length > 0;
      yield* emit(
        end.status === "failed"
          ? {
              ...terminal,
              status: "failed",
              failure: end.failure,
              failureItemOrdinal: transcript.nextOrdinal,
              ...([...thread.subagents.values()].some(isSubagentOpen)
                ? { childTurnsContinue: true as const }
                : {}),
            }
          : {
              ...terminal,
              status: end.status,
              failure: null,
              ...(end.status === "interrupted" && end.reason !== undefined
                ? { reason: end.reason }
                : {}),
            },
      );
      yield* Deferred.succeed(current.done, undefined);
    });

    const emitSteer = (
      { input: { threadId, runId } }: Turn,
      messageId: MessageId,
      status: "pending" | "completed",
    ) => emit({ type: "steer.updated", driver, threadId, runId, messageId, status });

    // The order in which Copilot is heard

    const hear = (inbox: OpenThread["inbox"], heard: Heard) => {
      inbox.push(heard);
      refresh();
    };

    /** Asks Copilot something, and handles nothing else it says before `decide` had the answer. */
    const decideAfter = <A>(
      read: Effect.Effect<A>,
      decide: (answer: A) => Effect.Effect<void> = () => Effect.void,
    ) =>
      Effect.suspend(() => {
        const pause = {};
        pauses.add(pause);
        return fork(
          read.pipe(
            Effect.flatMap((answer) =>
              locked(
                // Stop, or the end of the session, did not wait for the answer.
                Effect.suspend(() => (pauses.has(pause) ? decide(answer) : Effect.void)),
              ),
            ),
            Effect.ensuring(
              Effect.sync(() => {
                pauses.delete(pause);
                refresh();
              }),
            ),
          ),
        );
      });

    /** Decides after the wait, and after all Copilot said by then. Not if it went on meanwhile. */
    const soon = (
      thread: OpenThread,
      current: Turn,
      wait: Duration.Input,
      decide: Effect.Effect<void>,
    ) => {
      const { activity } = current;
      const isDue = () => turn === current && current.activity === activity;
      return fork(
        Effect.sleep(wait).pipe(
          Effect.andThen(
            Effect.sync(() =>
              hear(thread.inbox, {
                type: "due",
                decide: Effect.suspend(() => (isDue() ? decide : Effect.void)),
              }),
            ),
          ),
        ),
      );
    };

    /** Copilot settles some requests itself, as when "Always allow" on one covers another. */
    const settledRequest = (inbound: CopilotInbound) =>
      inbound.type === "event" &&
      (inbound.event.type === "permission.completed" ||
        inbound.event.type === "user_input.completed" ||
        inbound.event.type === "elicitation.completed")
        ? inbound.event.data.requestId
        : undefined;

    const requestIdOf = (heard: Heard) =>
      heard.type === "approval"
        ? heard.invocation.requestId
        : heard.type === "question" || heard.type === "form"
          ? heard.request.requestId
          : undefined;

    /** Copilot's callbacks and events. */
    const deliver = (inbox: OpenThread["inbox"], inbound: CopilotInbound) => {
      const settled = settledRequest(inbound);
      const waiting =
        settled === undefined ? undefined : inbox.find((heard) => requestIdOf(heard) === settled);
      if (waiting !== undefined) {
        inbox.splice(inbox.indexOf(waiting), 1);
        if (waiting.type === "approval") waiting.answer({ kind: "no-result" });
        else refuse(waiting);
      }
      hear(inbox, inbound);
    };

    /** Whatever Copilot would still say about earlier work is let go. */
    const forget = (thread: OpenThread) => {
      held = undefined;
      pauses.clear();
      for (const heard of thread.inbox.splice(0)) refuse(heard);
      thread.suspicion = undefined;
    };

    // Starting a turn

    const newRow = (
      threadId: ThreadId,
      nativeId: string,
      now: DateTime.Utc,
    ): OrchestrationV2ProviderThread => ({
      id: idAllocator.derive.providerThread({
        driver,
        providerInstanceId: instanceId,
        nativeThreadId: nativeId,
      }),
      driver,
      providerInstanceId: instanceId,
      providerSessionId: input.providerSessionId,
      appThreadId: threadId,
      ownerNodeId: null,
      nativeThreadRef: strongRef(nativeId),
      nativeConversationHeadRef: null,
      status: "idle",
      firstRunOrdinal: null,
      lastRunOrdinal: null,
      handoffIds: [],
      forkedFrom: null,
      pendingBackgroundTasks: [],
      nativeMetadata: { itemIdentityVersion: 2 },
      createdAt: now,
      updatedAt: now,
    });

    const systemInstructions = (capabilities: ReadonlySet<string> | undefined) =>
      [
        ...(capabilities === undefined ? [] : [T3_CODE_ORCHESTRATION_INSTRUCTIONS.trim()]),
        ...(capabilities?.has("preview") ? [T3_CODE_BROWSER_TOOL_INSTRUCTIONS.trim()] : []),
        ...(capabilities?.has("device") ? [T3_CODE_DEVICE_TOOL_INSTRUCTIONS.trim()] : []),
        PULL_REQUEST_LINKING_INSTRUCTIONS,
      ].join("\n\n");

    const makeSessionOptions = Effect.fnUntraced(function* (
      threadId: ThreadId,
      policy: RuntimePolicy,
      inbox: OpenThread["inbox"],
    ) {
      const mcpSession = yield* mcpSessions.read(threadId);
      const userServers = yield* Effect.forEach(
        mcpSession?.tools?.servers ?? [],
        Effect.fnUntraced(function* ({ name, transport }) {
          if (transport.type !== "stdio") {
            const headers = mcpServerVariableRecord(transport.headers);
            return [name, { type: "http" as const, url: transport.url, headers }] as const;
          }
          const env = mcpServerVariableRecord(transport.env);
          // Copilot starts it itself, and on Windows only finds a full path.
          const found = yield* findCommand(transport.command, { ...options.environment, ...env });
          const command = found ?? transport.command;
          return [name, { command, args: [...transport.args], env }] as const;
        }),
      );
      return {
        cwd: policy.cwd ?? host.paths.cwd,
        extraRoots: policy.workspace?.extraRoots ?? [],
        systemInstructions: systemInstructions(
          mcpSession === undefined ? undefined : (mcpSession.capabilities ?? new Set()),
        ),
        mcpServers: {
          ...(mcpSession === undefined
            ? {}
            : {
                "t3-code": {
                  type: "http" as const,
                  url: mcpSession.endpoint,
                  headers: {
                    Authorization: mcpSession.authorizationHeader,
                    ...(settings.deferMcpTools ? { [MCP_TOOL_EXPOSURE_HEADER]: "deferred" } : {}),
                  },
                },
              }),
          ...Object.fromEntries(userServers),
        },
        disabledMcpServers: mcpSession?.tools?.disabledAgentMcpServers ?? [],
        deferMcpTools: settings.deferMcpTools,
        permissionMode: permissionModeFor(policy),
        deliver: (inbound) => deliver(inbox, inbound),
      } satisfies CopilotSessionOptions;
    });

    const isAlive = ({ connection }: OpenThread) =>
      copilot?.connection === connection && !copilot.isBroken && connection.connected();

    /** Copilot's process, started anew when the last one is gone. */
    const connect = Effect.fnUntraced(function* (threadId: ThreadId, policy: RuntimePolicy) {
      if (copilot !== undefined) {
        const { connection, isUsed, isBroken, scope: old } = copilot;
        if (!isBroken && (!isUsed || connection.connected())) return connection;
        copilot = undefined;
        yield* Scope.close(old, Exit.void);
      }
      const environment = withAgentDeviceEnvironment(
        {
          ...options.environment,
          ...ProviderAdapter.runtimePolicyEnvironment(policy),
          T3CODE_THREAD_ID: threadId,
        },
        yield* mcpSessions.read(threadId),
      );
      const client = yield* makeClient(environment);
      // Closed by hand: the turn has to end before its process does.
      const processScope = yield* Scope.make();
      const connection = yield* makeCopilotConnection({
        instanceId,
        client,
        customModels,
        endShells: (shells) =>
          endCopilotShells(shells).pipe(
            Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
          ),
      }).pipe(Scope.provide(processScope), Effect.provideService(AgentScopeThreadId, threadId));
      copilot = { connection, scope: processScope, isUsed: false, isBroken: false };
      return connection;
    });

    /** Closes the thread's session, with everything that belongs to it. Copilot is not asked. */
    const drop = Effect.fnUntraced(function* (thread: OpenThread) {
      if (open !== thread) return;
      forget(thread);
      thread.commands = [];
      yield* refuseCards;
      for (const subagent of thread.subagents.values()) {
        if (isSubagentOpen(subagent)) yield* endSubagent(thread, subagent, "failed");
      }
      open = undefined;
    });

    /** Ends the commands. What Copilot does not list any more is taken from the last list. */
    const stopListed = (thread: OpenThread, listed: Option.Option<CopilotTasks>) => {
      const commands = Option.match(listed, {
        onNone: () => thread.commands,
        onSome: (tasks) => [...tasks.commands, ...tasks.foreground],
      });
      return commands.length === 0 ? Effect.succeed([]) : thread.session.stopCommands(commands);
    };

    /** Ends whatever still runs, so nothing speaks up in a session that is left or rewound. */
    const quieten = Effect.fnUntraced(function* (thread: OpenThread) {
      const wasHeld = held !== undefined;
      yield* locked(
        Effect.suspend(() => {
          forget(thread);
          thread.commandsWake = false;
          thread.isStopped = true;
          return refuseCards;
        }),
      );
      const running = [...thread.subagents.values()].filter(isSubagentOpen);
      const listed = yield* Effect.option(thread.session.tasks);
      const isAborted = yield* wasHeld
        ? Effect.isSuccess(thread.session.abort)
        : Effect.succeed(true);
      yield* Effect.forEach(
        running,
        ({ taskId }) => Effect.ignore(thread.session.stopAgent(taskId)),
        { concurrency: "unbounded", discard: true },
      );
      const left = yield* stopListed(thread, listed);
      yield* locked(
        Effect.gen(function* () {
          thread.commands = left;
          for (const subagent of running) yield* endSubagent(thread, subagent, "interrupted");
          thread.reports = [];
          yield* showBackgroundTasks(thread);
        }),
      );
      return isAborted && left.length === 0 && (Option.isSome(listed) || !thread.hasHadTasks);
    });

    const leave = Effect.gen(function* () {
      const thread = open;
      if (thread === undefined) return;
      if (isAlive(thread)) {
        yield* quieten(thread);
        yield* thread.session.disconnect;
      }
      yield* locked(drop(thread));
    });

    const isMissing = (error: unknown) => isCopilotSessionError(error) && error.isMissing;

    const openNative = Effect.fnUntraced(function* (
      threadId: ThreadId,
      policy: RuntimePolicy,
      nativeId: string | undefined,
    ) {
      yield* leave;
      const connection = yield* connect(threadId, policy);
      const inbox: OpenThread["inbox"] = [];
      const sessionOptions = yield* makeSessionOptions(threadId, policy, inbox);
      const session = yield* nativeId === undefined
        ? connection.open(sessionOptions)
        : connection.resume(nativeId, sessionOptions);
      if (copilot !== undefined) copilot.isUsed = true;
      const thread: OpenThread = {
        inbox,
        connection,
        session,
        subagents: new Map(),
        subagentIds: new Map(),
        endedTools: new Set(),
        toldSignIns: new Set(),
        pendingSignIns: new Set(),
        row: undefined,
        skills: new Set(),
        applied: undefined,
        modeBeforePlan: "interactive",
        memory: emptyMemory(),
        commands: [],
        hasHadTasks: false,
        commandsWake: true,
        isStopped: false,
        isRunListening: false,
        suspicion: undefined,
        isReactionLate: false,
        hasTodoChange: false,
        todos: {
          scope: nativeId === undefined ? makeTodoScope() : undefined,
          since: DateTime.toEpochMillis(yield* DateTime.now),
        },
        lastTurnEnd: undefined,
        reports: [],
      };
      yield* locked(
        Effect.sync(() => {
          open = thread;
        }),
      );
      yield* readSkills(thread);
      return thread;
    });

    const readSkills = Effect.fnUntraced(function* (thread: OpenThread) {
      const commands = yield* Effect.option(thread.session.commands);
      if (Option.isSome(commands)) thread.skills = skillNames(commands.value);
    });

    /** The session of a stored thread, opened again when its process or another thread took over. */
    const load = Effect.fnUntraced(function* (
      threadId: ThreadId,
      row: OrchestrationV2ProviderThread,
      policy: RuntimePolicy,
    ) {
      const nativeId = row.nativeThreadRef?.nativeId;
      if (nativeId == null) {
        return yield* protocolError("This thread has no Copilot session to continue.");
      }
      const thread =
        open !== undefined && open.session.sessionId === nativeId && isAlive(open)
          ? open
          : yield* showStartup("resume").pipe(
              Effect.andThen(openNative(threadId, policy, nativeId)),
              Effect.ensuring(showStartup()),
            );
      thread.row = {
        ...row,
        providerSessionId: input.providerSessionId,
        pendingBackgroundTasks: backgroundTasks(thread),
        // The server has heard of usage since the row was read.
        ...(thread.row?.contextUsage == null ? {} : { contextUsage: thread.row.contextUsage }),
      };
      return thread;
    });

    const applySettings = Effect.fnUntraced(function* (
      thread: OpenThread,
      { modelSelection, runtimePolicy }: Pick<TurnInput, "modelSelection" | "runtimePolicy">,
    ) {
      const wanted = wantedSettings(modelSelection, runtimePolicy);
      const { applied } = thread;
      const wasPlanning = applied?.isPlanning === true;
      const changes = changedSettings(applied, wanted);
      if (Object.keys(changes).length === 0 && wasPlanning === wanted.isPlanning) return;
      let mode: SdkMode | undefined;
      if (wanted.isPlanning && !wasPlanning) {
        // `/autopilot` changes the mode behind T3 Code, and leaving Plan goes back to it.
        const current = yield* thread.session.mode;
        thread.modeBeforePlan = current === "plan" ? "interactive" : current;
        mode = "plan";
      } else if (wasPlanning && !wanted.isPlanning) {
        mode = thread.modeBeforePlan;
      }
      // After a failure nobody knows which of them took, so the next turn sends them all.
      thread.applied = undefined;
      yield* thread.session.configure({ ...changes, ...(mode === undefined ? {} : { mode }) });
      thread.applied = wanted;
    });

    const readImages = Effect.fnUntraced(function* (
      attachments: TurnInput["message"]["attachments"],
    ) {
      return yield* Effect.forEach(
        attachments.filter(isProviderNativeImageAttachment),
        Effect.fnUntraced(function* (attachment) {
          const file = host.resolveAttachmentPath(attachment);
          const unreadable = (cause?: unknown) =>
            protocolError(`Could not read the attached image "${attachment.name}".`, {
              reason: "attachment_unreadable",
              ...(cause === undefined ? {} : { cause }),
            });
          if (file === null) return yield* unreadable();
          const bytes = yield* fileSystem.readFile(file).pipe(Effect.mapError(unreadable));
          return {
            data: Buffer.from(bytes).toString("base64"),
            mimeType: imageMimeTypeFromBytes(bytes) ?? attachment.mimeType,
          };
        }),
      );
    });

    const withAttachmentPaths = (text: string, { attachments }: TurnInput["message"]) =>
      providerMessageTextWithAttachmentPaths({
        text,
        attachments,
        resolveAttachmentPath: host.resolveAttachmentPath,
        resolveExtractedTextPath: host.resolveExtractedTextPath,
      });

    /** The user's words, with a skill they named put the way Copilot runs it. */
    const ownText = (thread: OpenThread, { message, inlineContextLength }: TurnInput) =>
      skillCommandText(message.text, (name) => thread.skills.has(name), inlineContextLength);

    const unsentNotes = (memory: Memory, notes: TurnInput["appContext"] = []) =>
      notes.filter(({ key, text }) => memory.notes.get(key) !== text);

    /** The message, and around it what the model has not been told or has forgotten. */
    const compose = Effect.fnUntraced(function* (
      thread: OpenThread,
      { input: turnInput, images }: Turn,
    ) {
      const text = yield* withAttachmentPaths(ownText(thread, turnInput), turnInput.message);
      // Copilot reads a command only at the very start.
      if (text.trimStart().startsWith("/")) {
        return { message: { prompt: text, images }, remember: () => undefined };
      }
      const { runtimePolicy, modelSelection, agentFeedback } = turnInput;
      const { interactionMode } = runtimePolicy;
      const hasT3Tools = (yield* mcpSessions.read(turnInput.threadId)) !== undefined;
      const { memory } = thread;
      const notes = unsentNotes(memory, turnInput.appContext);
      const promptState = (mode: ProviderInteractionMode) => ({
        interactionMode: mode,
        hasT3Mcp: false,
        hasDeviceTools: false,
        hasBrowserTools: false,
      });
      const request = t3AcpPromptWithInstructions({
        prompt: text,
        state: promptState(interactionMode),
        ...(memory.interactionMode === undefined
          ? {}
          : { previousState: promptState(memory.interactionMode) }),
      });
      const runtimeInfo = buildRuntimeInstructions({
        harness: "GitHub Copilot",
        agentFeedback: hasT3Tools ? (agentFeedback ?? "off") : "off",
        model: modelSelection.model,
        // The session's system prompt has it.
        pullRequestLinking: false,
        runtimePolicy,
      });
      const prompt = [
        ...(notes.length === 0 ? [] : [notes.map(appNote).join("\n")]),
        request,
        ...(memory.runtimeInfo === runtimeInfo ? [] : [runtimeInfo]),
      ].join("\n\n");
      return {
        message: { prompt, images },
        remember: () => {
          for (const note of notes) memory.notes.set(note.key, note.text);
          memory.interactionMode = interactionMode;
          memory.runtimeInfo = runtimeInfo;
        },
      };
    });

    const beginTurn = Effect.fnUntraced(function* (
      thread: OpenThread,
      turnInput: TurnInput,
      message: Pick<Turn, "images" | "isCompaction" | "phase" | "isDispatched">,
    ) {
      const { threadId, runId, rootNodeId, attemptId, providerTurnOrdinal, runOrdinal } = turnInput;
      const { sessionId } = thread.session;
      const nativeId = `${sessionId}:turn:${providerTurnOrdinal}`;
      const id = idAllocator.derive.providerTurn({ driver, nativeTurnId: scoped(nativeId) });
      const now = yield* DateTime.now;
      const row = thread.row ?? turnInput.providerThread;
      const current: Turn = {
        ...message,
        input: turnInput,
        id,
        nativeId,
        transcript: makeTranscript(
          { threadId, runId, rootNodeId, providerThreadId: row.id, providerTurnId: id },
          providerTurnOrdinal * 100 + 1,
          {
            isSubagent: false,
            textId: (kind, segment) => `${nativeId}:${kind}:${segment}`,
            toolId: (toolCallId) => `${sessionId}:tool:${toolCallId}`,
          },
        ),
        done: yield* Deferred.make<void>(),
        delivered: yield* Deferred.make<void>(),
        silenced: yield* Deferred.make<void>(),
        steers: new Map(),
        summary: makeAutopilotSummary(),
        record: {
          id,
          providerThreadId: row.id,
          nodeId: rootNodeId,
          runAttemptId: attemptId,
          nativeTurnRef: weakRef(nativeId),
          ordinal: providerTurnOrdinal,
          status: "running",
          startedAt: now,
          completedAt: null,
        },
        isReaction: false,
        activity: {},
        isSilent: false,
        isClosing: false,
        sendPause: undefined,
        remember: () => undefined,
        messageId: undefined,
        hasStarted: false,
        hasAnswered: false,
        sentOverCommands: false,
        startedBackgroundAgent: false,
        hasSubagents: false,
        isInterrupted: false,
        stopReason: undefined,
        isAborted: false,
        usage: undefined,
        plan: undefined,
        todos: undefined,
        noticeCount: 0,
        questionCount: 0,
        recoveredImageCharacters: 0,
        anchor: undefined,
      };
      turn = current;
      thread.reports = [];
      yield* emit({
        type: "provider_turn.updated",
        driver,
        threadId,
        providerTurn: current.record,
      });
      yield* updateRow(thread, {
        status: "active",
        firstRunOrdinal: row.firstRunOrdinal ?? runOrdinal,
        lastRunOrdinal: runOrdinal,
      });
      yield* updateSession({ status: "running", model: turnInput.modelSelection.model });
      if (thread.session.takeUntrustedNotice()) {
        yield* showNotice(current, {
          level: "warning",
          title: "Copilot does not trust this folder",
          description:
            "This project's hooks, skills, agents and MCP servers are off, and so are language servers and your plugins. To turn them on, run `copilot` on the server in the main folder of each project this thread uses, choose to remember it, then start a new thread.",
        });
      }
      yield* showSignIns(thread);
      return current;
    });

    /**
     * Runs it once Copilot has nothing more to say about earlier work. That can change until the
     * last moment, so it only goes ahead if `isNow` still says so, and is tried again if not.
     */
    const whenQuiet = Effect.fnUntraced(function* <A, E>(
      thread: OpenThread,
      current: Turn,
      run: (isNow: () => boolean) => Effect.Effect<A | undefined, E>,
    ): Effect.fn.Return<A | undefined, E> {
      while (true) {
        yield* canSend.await;
        if (current.isInterrupted) return undefined;
        let isUnderWay = false;
        const result = yield* run(() => {
          if (turn !== current || current.isInterrupted) return false;
          if (!isUnderWay && isQuiet()) {
            isUnderWay = true;
            current.isDispatched = true;
            thread.isStopped = false;
          }
          return isUnderWay;
        });
        if (isUnderWay || result !== undefined) return result;
      }
    });

    /** Gives Copilot what the turn is for. Runs once for each turn, so nothing is done twice. */
    const dispatch = Effect.fn("GitHubCopilotAdapter.dispatch")(function* (
      thread: OpenThread,
      current: Turn,
    ) {
      yield* canSend.await;
      if (current.isInterrupted) return;
      yield* applySettings(thread, current.input);
      if (current.isCompaction) return yield* compact(thread, current);
      const composed = yield* compose(thread, current);
      current.remember = composed.remember;
      const command = slashCommand(composed.message.prompt);
      const message =
        command === undefined
          ? composed.message
          : yield* runCommand(thread, current, command, composed.message);
      if (message === undefined) return;
      const pause = {};
      const messageId = yield* whenQuiet(thread, current, (isNow) =>
        thread.session
          .send(message, () => {
            if (!isNow()) return false;
            // What Copilot says from here on is only understood once the message has an id.
            pauses.add(pause);
            current.sendPause = pause;
            current.phase = "sending";
            current.isReaction = false;
            current.isSilent = false;
            current.sentOverCommands = thread.isReactionLate || awaitedCommands(thread).length > 0;
            return true;
          })
          .pipe(
            Effect.onExit((exit) =>
              locked(
                Effect.sync(() => {
                  if (!pauses.delete(pause)) return;
                  current.messageId = Exit.isSuccess(exit) ? exit.value : undefined;
                  current.phase = "running";
                }),
              ),
            ),
          ),
      );
      if (messageId === undefined && !current.isInterrupted) {
        return yield* protocolError("Copilot did not take the message.");
      }
    });

    const startDispatch = (thread: OpenThread, current: Turn) =>
      fork(
        dispatch(thread, current).pipe(
          Effect.catchCause(
            Effect.fnUntraced(function* (cause) {
              const anchor = yield* readAnchor(thread);
              yield* locked(
                Effect.suspend(() => {
                  if (turn !== current || current.isInterrupted) return Effect.void;
                  current.anchor ??= anchor;
                  return fail(thread, current, Cause.squash(cause));
                }),
              );
            }),
          ),
          Effect.raceFirst(Deferred.await(current.done)),
          Effect.ensuring(Deferred.succeed(current.delivered, undefined)),
        ),
      );

    const addReply = Effect.fnUntraced(function* (current: Turn, segment: string, text: string) {
      yield* addText(current.transcript, "assistant", segment, text);
      yield* closeTexts(current.transcript);
    });

    /** For a turn Copilot keeps no record of, so that a rewind to it finds the prompt before. */
    const readAnchor = Effect.fnUntraced(function* (thread: OpenThread) {
      const history = yield* Effect.orElseSucceed(thread.session.history, () => []);
      const hasCommands = awaitedCommands(thread).length > 0;
      const previous = history.findLast(
        (event) =>
          agentOf(event) === undefined &&
          (event.type === "user.message" || (hasCommands && event.type === "assistant.turn_end")),
      );
      return (previous ?? history[0])?.id;
    });

    /** Ends a turn Copilot does not reply to, though it can still speak up about earlier work. */
    const finishWithoutReply = (thread: OpenThread, current: Turn, show: Effect.Effect<void>) =>
      whenQuiet(thread, current, (isNow) =>
        Effect.flatMap(readAnchor(thread), (anchor) =>
          locked(
            Effect.gen(function* () {
              if (!isNow()) return;
              current.anchor = anchor;
              yield* show;
              yield* finish(thread, current, { status: "completed" });
            }),
          ),
        ),
      );

    /** Returns what the command leaves to send, if anything. */
    const runCommand = Effect.fnUntraced(function* (
      thread: OpenThread,
      current: Turn,
      { name, input: argument }: NonNullable<ReturnType<typeof slashCommand>>,
      composed: CopilotMessage,
    ) {
      const { message, inlineContextLength = 0, runtimePolicy } = current.input;
      const outcome = yield* whenQuiet(thread, current, (isNow) =>
        thread.session.runCommand(name, argument, isNow),
      );
      yield* canSend.await;
      // One that ended as the user stopped must not change the turn after.
      if (outcome === undefined || current.isInterrupted) return undefined;
      if (outcome.type === "unknown") return composed;
      if (outcome.type === "prompt") {
        const { notice, prompt } = outcome;
        if (notice !== undefined) {
          yield* locked(
            showNotice(current, {
              level: "info",
              title: name === "autopilot" ? "Autopilot is on" : `/${name}`,
              description: notice,
            }),
          );
        }
        // Another provider's part of the conversation comes with the message, not in the session.
        const context = message.text.slice(0, inlineContextLength).trim();
        return {
          prompt: context === "" ? prompt : `${context}\n\n${prompt}`,
          displayPrompt: message.text.slice(inlineContextLength).trim(),
          images: composed.images,
        };
      }
      if (outcome.type === "model") {
        yield* thread.session.configure({ model: outcome.model });
        thread.applied = undefined;
      }
      const text =
        t3OwnedCommand(name) === "permissions"
          ? `T3 Code decides what Copilot may do, and this thread is set to ${RUNTIME_MODE_LABELS[runtimePolicy.runtimeMode]}. Nothing was changed. Use the thread's Permissions menu to change it.`
          : outcome.text;
      yield* finishWithoutReply(
        thread,
        current,
        text === undefined ? Effect.void : addReply(current, "command", text),
      );
      return undefined;
    });

    const compact = Effect.fnUntraced(function* (thread: OpenThread, current: Turn) {
      const outcome = yield* whenQuiet(thread, current, (isNow) =>
        Effect.suspend(() => (isNow() ? thread.session.compact : Effect.undefined)),
      );
      if (outcome === undefined) return;
      yield* finishWithoutReply(
        thread,
        current,
        outcome === "nothing-to-compact"
          ? addReply(current, "command", "Nothing to compact.")
          : showCompaction(thread, current),
      );
    });

    const showCompaction = Effect.fnUntraced(function* (thread: OpenThread, current: Turn) {
      const { transcript, nativeId } = current;
      thread.memory = emptyMemory();
      if (thread.row !== undefined) thread.row = { ...thread.row, contextUsage: null };
      const now = yield* DateTime.now;
      const nativeItemId = `${nativeId}:compaction`;
      yield* emit({
        type: "turn_item.updated",
        driver,
        turnItem: {
          ...itemBase(transcript.place, {
            // Stored compactions have ids without the instance in them.
            id: idAllocator.derive.turnItemFromProviderItem({ driver, nativeItemId }),
            nodeId: transcript.place.rootNodeId,
            nativeItemRef: weakRef(nativeItemId),
            ordinal: transcript.nextOrdinal++,
            startedAt: current.record.startedAt,
            completedAt: now,
            updatedAt: now,
          }),
          type: "compaction",
          driver,
          status: "completed",
          title: "Context compacted",
        },
      });
    });

    const fail = (thread: OpenThread, current: Turn, cause: unknown): Effect.Effect<void> => {
      if (isCopilotSessionError(cause) && cause.sessionLost) return lose(thread, cause);
      thread.applied = undefined;
      return finish(thread, current, {
        status: "failed",
        failure: isCopilotSessionError(cause)
          ? failureOf(cause)
          : makeProviderFailure({
              cause,
              message: isProtocolError(cause)
                ? cause.detail
                : "T3 Code could not give GitHub Copilot the message.",
              class: "provider_error",
            }),
      });
    };

    // Stop

    const stop = (thread: OpenThread, current: Turn, reason?: string) =>
      Effect.suspend(() => {
        if (current.isInterrupted) return Effect.void;
        // Before anything else, so a message on its way out is held back.
        current.isInterrupted = true;
        current.stopReason = reason;
        return fork(Effect.raceFirst(stopWork(thread, current), Deferred.await(current.done)));
      });

    /** Ends the turn once Copilot is silent and nothing it started is left. */
    const stopWork = Effect.fn("GitHubCopilotAdapter.stopWork")(function* (
      thread: OpenThread,
      current: Turn,
    ) {
      const isDelivered = Deferred.await(current.delivered).pipe(
        Effect.as(true),
        Effect.timeoutOrElse({
          duration: STOP_DELIVERY_WAIT,
          orElse: () => Effect.succeed(false),
        }),
      );
      yield* locked(
        Effect.suspend(() => {
          current.activity = {};
          thread.suspicion = undefined;
          for (const pause of pauses) if (pause !== current.sendPause) pauses.delete(pause);
          return refuseCards;
        }),
      );
      // Copilot cannot be stopped at a message it does not have yet.
      if (current.phase === "sending") yield* isDelivered;
      const isReplying =
        current.phase === "reacting" ||
        (current.phase === "running" && (current.isReaction || current.messageId !== undefined));
      current.isAborted = true;
      const [listed] = yield* Effect.all(
        [
          // First, as Copilot no longer lists the commands an abort has ended.
          Effect.option(thread.session.tasks),
          Effect.ignore(thread.session.abort),
          thread.session.abortCompaction,
        ],
        { concurrency: "unbounded" },
      );
      if (!isReplying) yield* Deferred.succeed(current.silenced, undefined);
      else if (current.isSilent) yield* silenceSoon(thread, current);
      const [left, isOver] = yield* Effect.all([stopListed(thread, listed), isDelivered], {
        concurrency: "unbounded",
      });
      // What Copilot has not answered could still take effect in the next turn.
      if (!isOver) return yield* locked(lose(thread));
      yield* locked(
        Effect.sync(() => {
          thread.commands = left;
          thread.commandsWake = false;
          thread.isStopped = true;
        }),
      );
      yield* Deferred.await(current.silenced);
      yield* locked(finish(thread, current, { status: "interrupted", reason: current.stopReason }));
    });

    const silenceSoon = (thread: OpenThread, current: Turn) =>
      soon(
        thread,
        current,
        STOPPED_IDLE_WAIT,
        Effect.asVoid(Deferred.succeed(current.silenced, undefined)),
      );

    // Commands that outlive the turn

    const readCommands = (thread: OpenThread) =>
      thread.session.tasks.pipe(
        Effect.map(({ commands }) => commands),
        Effect.orElseSucceed(() => thread.commands),
      );

    /** Ends the turn, first reading which commands it leaves running. */
    const finishWithCommands = (
      thread: OpenThread,
      current: Turn,
      end: TurnEnd,
      keep: (command: CopilotCommand) => boolean = () => true,
    ) => {
      if (!thread.hasHadTasks) return finish(thread, current, end);
      current.isClosing = true;
      return decideAfter(readCommands(thread), (commands) => {
        thread.commands = commands.filter(keep);
        return finish(thread, current, end);
      });
    };

    /**
     * Copilot fell silent. It stays open for a command that still runs, but the turn does not wait
     * for that. A steer Copilot has not read can still get a reply, so it gets some time.
     */
    const endIfOnlyCommandsRun = (
      thread: OpenThread,
      current: Turn,
      isSteerAwaited = true,
    ): Effect.Effect<void> => {
      current.isClosing = true;
      const { tasks, mode } = thread.session;
      return decideAfter(
        Effect.option(Effect.all({ tasks, mode }, { concurrency: "unbounded" })),
        Effect.fnUntraced(function* (left) {
          const isOver =
            Option.isSome(left) &&
            left.value.tasks.commands.some(({ isDetached }) => !isDetached) &&
            left.value.mode !== "autopilot" &&
            !left.value.tasks.agentRunning &&
            !current.startedBackgroundAgent;
          if (!isOver) {
            current.isClosing = false;
            return;
          }
          if (isSteerAwaited && hasUnreadSteer(current)) {
            const decide = Effect.suspend(() => endIfOnlyCommandsRun(thread, current, false));
            return yield* soon(thread, current, REACTION_WAIT, decide);
          }
          thread.commandsWake = true;
          thread.commands = left.value.tasks.commands;
          yield* endReply(thread, current, { status: "completed" });
        }),
      );
    };

    const refreshCommands = (thread: OpenThread) =>
      decideAfter(
        readCommands(thread),
        Effect.fnUntraced(function* (commands) {
          if (turn !== undefined) return;
          thread.commands = commands;
          yield* showBackgroundTasks(thread);
        }),
      );

    /**
     * The list of tasks changed between turns. If a command is missing from it, Copilot is about to
     * speak up, and a message sent now would be answered together with that.
     */
    const checkCommands = Effect.fnUntraced(function* (thread: OpenThread) {
      if (turn !== undefined && turn.phase !== "preparing") return;
      if (thread.commands.length === 0) return;
      const awaited = awaitedCommands(thread);
      if (!thread.commandsWake || awaited.length === 0) return yield* refreshCommands(thread);
      const suspicion = {};
      thread.suspicion = suspicion;
      const settle = Effect.fnUntraced(function* (commands: ReadonlyArray<CopilotCommand>) {
        if (open !== thread || thread.suspicion !== suspicion) return;
        thread.suspicion = undefined;
        thread.commands = commands;
        yield* showBackgroundTasks(thread);
      });
      yield* fork(
        Effect.gen(function* () {
          const commands = yield* readCommands(thread);
          const isAllThere = awaited.every(({ id }) => commands.some((left) => left.id === id));
          if (isAllThere) return yield* locked(settle(commands));
          yield* Effect.sleep(REACTION_WAIT);
          const left = yield* readCommands(thread);
          yield* locked(
            Effect.suspend(() => {
              thread.isReactionLate ||= thread.suspicion === suspicion;
              return settle(left);
            }),
          );
        }),
      );
    });

    /** Copilot speaks up between turns, so a turn is asked for to show it. */
    const holdReply = Effect.fnUntraced(function* (thread: OpenThread) {
      const { row } = thread;
      if (row?.appThreadId == null) return;
      const threadId = row.appThreadId;
      const messageId = yield* idAllocator.allocate
        .message({ threadId, ordinal: (row.lastRunOrdinal ?? 0) + 1 })
        .pipe(Effect.orDie);
      const reply: HeldReply = { messageId };
      held = reply;
      pauses.add(reply);
      const notification = backgroundWorkNotification(thread.reports);
      thread.reports = [];
      const release = locked(
        Effect.suspend(() => (held === reply ? abandonReply(thread, reply) : Effect.void)),
      );
      yield* showBackgroundTasks(thread);
      yield* (
        options.continuationRequests?.offer({
          threadId,
          providerThreadId: row.id,
          driver,
          detail: null,
          messageId,
          ...(notification === null ? {} : { notification }),
          dispatchIfCurrent: (effect) =>
            Effect.suspend(() => (held === reply ? Effect.asSome(effect) : Effect.succeedNone)),
          clearIfCurrent: () => release,
          onRunEndedWithoutStarting: () => release,
        }) ?? Effect.void
      );
    });

    /** Nobody will show the reply, so Copilot is stopped at it as if the user had done that. */
    const abandonReply = (thread: OpenThread, reply: HeldReply) => {
      held = undefined;
      pauses.delete(reply);
      thread.isStopped = true;
      refuseWaiting(thread);
      return decideAfter(Effect.ignore(thread.session.abort));
    };

    // What Copilot's events mean

    const hasUnreadSteer = ({ steers }: Turn) => [...steers.values()].some(({ isRead }) => !isRead);

    const showSignIns = Effect.fnUntraced(function* (thread: OpenThread) {
      if (turn === undefined || thread.pendingSignIns.size === 0) return;
      const servers = [...thread.pendingSignIns];
      thread.pendingSignIns.clear();
      const current = yield* Effect.option(host.settings.get);
      for (const server of servers) {
        const isUnwanted =
          Option.isSome(current) &&
          (current.value.dismissedMcpSignIns.includes(server) ||
            isAgentMcpServerOff(current.value, server));
        if (isUnwanted) continue;
        thread.toldSignIns.add(server);
        yield* showNotice(turn, {
          level: "warning",
          title: `MCP server "${server}" needs you to sign in`,
          description: "Its tools are unavailable in this thread until you do.",
          server,
        });
      }
    });

    /** The todo table is read once for all that changed it, and only for a turn that shows it. */
    const readTodos = (thread: OpenThread, current: Turn) => {
      thread.hasTodoChange = false;
      const { todos, history } = thread.session;
      const { scope: known } = thread.todos;
      return decideAfter(
        Effect.option(
          Effect.all(
            { todos, history: known === undefined ? history : Effect.succeed([]) },
            { concurrency: "unbounded" },
          ),
        ),
        Effect.fnUntraced(function* (read) {
          if (turn !== current || Option.isNone(read)) return;
          const inConversation = (thread.todos.scope ??= makeTodoScope(
            read.value.history,
            thread.todos.since,
          ));
          const own = read.value.todos.filter((todo) => inConversation.includes(todo));
          yield* showTodos(current, todoSteps(own));
        }),
      );
    };

    const showContextUsage = Effect.fnUntraced(function* (
      thread: OpenThread,
      { data: { currentTokens, tokenLimit } }: EventOf<"session.usage_info">,
    ) {
      const contextUsage = {
        usedTokens: Math.max(0, Math.round(currentTokens)),
        ...(tokenLimit > 0 ? { maxTokens: Math.round(tokenLimit) } : {}),
      };
      const shown = thread.row?.contextUsage;
      if (
        shown?.usedTokens === contextUsage.usedTokens &&
        shown.maxTokens === contextUsage.maxTokens
      ) {
        return;
      }
      yield* updateRow(thread, { contextUsage });
    });

    const isOurs = ({ isReaction, messageId, steers }: Turn, id: string | undefined) =>
      isReaction || (id !== undefined && (id === messageId || steers.has(id)));

    /** Events about the session as a whole. They count whoever caused them, turn or no turn. */
    const handleSessionEvent = Effect.fnUntraced(function* (
      thread: OpenThread,
      event: SessionEvent,
    ) {
      thread.todos.scope?.observe(event);
      switch (event.type) {
        case "commands.changed":
          return yield* fork(readSkills(thread));
        case "session.background_tasks_changed":
          thread.hasHadTasks = true;
          return yield* checkCommands(thread);
        case "session.todos_changed":
          thread.hasTodoChange = true;
          return;
        case "tool.execution_start":
          if (Predicate.isObject(event.data.arguments) && event.data.arguments.detach === true) {
            thread.hasHadTasks = true;
          }
          return;
        case "session.mcp_server_status_changed":
          if (event.data.status === "connected") {
            thread.pendingSignIns.delete(event.data.serverName);
            thread.toldSignIns.delete(event.data.serverName);
          }
          return;
      }
      if (agentOf(event) !== undefined) return;
      switch (event.type) {
        case "session.usage_info":
          return yield* showContextUsage(thread, event);
        case "session.compaction_complete":
          if (event.data.success) thread.memory = emptyMemory();
          return;
        case "session.model_change":
          if (event.data.newModel !== thread.applied?.model) thread.applied = undefined;
          return;
        case "session.mcp_servers_loaded":
          for (const { name, status } of event.data.servers) {
            if (status === "needs-auth" && !thread.toldSignIns.has(name)) {
              thread.pendingSignIns.add(name);
            }
          }
          return yield* showSignIns(thread);
        case "assistant.turn_end":
          thread.lastTurnEnd = event.id;
      }
    });

    const handleSubagentEvent = Effect.fnUntraced(function* (
      thread: OpenThread,
      subagent: Subagent,
      event: SessionEvent,
    ) {
      if (!isSubagentOpen(subagent)) return;
      const { transcript } = subagent;
      switch (event.type) {
        case "tool.execution_start":
          if (!thread.endedTools.has(event.data.toolCallId)) {
            yield* startTool(transcript, startedToolCall(event.data));
          }
          return;
        case "tool.shell_output": {
          const row = transcript.tools.get(event.data.toolCallId);
          if (row !== undefined) row.call = withLiveOutput(row.call, event.data.text);
          return;
        }
        case "tool.execution_complete":
          return yield* endTool(thread, transcript, event);
        default:
          return yield* showReply(transcript, event);
      }
    });

    const startTask = Effect.fnUntraced(function* (
      thread: OpenThread,
      current: Turn,
      call: CopilotToolCall,
    ) {
      if (thread.subagents.has(call.toolCallId)) return;
      const { prompt, name, model, mode } = call.input;
      yield* startSubagent(thread, current, {
        taskId: call.toolCallId,
        prompt: nonBlank(prompt) ?? "",
        title: call.label ?? nonBlank(name),
        model: nonBlank(model),
        isBackground: mode === "background",
      });
    });

    const handleSubagentStart = Effect.fnUntraced(function* (
      thread: OpenThread,
      current: Turn | undefined,
      event: EventOf<"subagent.started">,
    ) {
      const { toolCallId, executionMode, model } = event.data;
      // Copilot has the result of any other agent before it answers.
      if (executionMode !== "sync" && current !== undefined) current.startedBackgroundAgent = true;
      // An agent that another agent started is a tool row in that agent's thread.
      const subagent = thread.subagents.get(toolCallId);
      if (subagent === undefined) return;
      if (event.agentId !== undefined) thread.subagentIds.set(event.agentId, subagent);
      if (executionMode === "background") subagent.isBackground = true;
      const usedModel = nonBlank(model);
      if (usedModel !== undefined && subagent.record.model !== usedModel) {
        yield* writeSubagent(subagent, { model: usedModel });
      }
    });

    const endTask = Effect.fnUntraced(function* (
      thread: OpenThread,
      subagent: Subagent,
      { data }: EventOf<"tool.execution_complete">,
    ) {
      // For a background agent the call only says that it was started.
      if (subagent.isBackground && data.success) return;
      const text = data.success
        ? (data.result?.detailedContent ?? data.result?.content)
        : data.error?.message;
      const isStopped = turn?.isInterrupted === true;
      yield* endSubagent(
        thread,
        subagent,
        data.success ? "completed" : isStopped ? "interrupted" : "failed",
        nonBlank(text),
      );
    });

    const readMessage = Effect.fnUntraced(function* (
      thread: OpenThread,
      current: Turn,
      event: EventOf<"user.message">,
    ) {
      const { messageId } = event.data;
      if (messageId !== undefined && messageId === current.messageId) {
        current.hasStarted = true;
        current.anchor = event.id;
        thread.lastTurnEnd = undefined;
      }
      const steer = messageId === undefined ? undefined : current.steers.get(messageId);
      if (steer !== undefined && !steer.isRead) {
        steer.isRead = true;
        for (const [key, text] of steer.notes) thread.memory.notes.set(key, text);
        yield* Deferred.succeed(steer.read, true);
        if (steer.isPending) yield* emitSteer(current, steer.messageId, "completed");
      }
    });

    const addUsage = (current: Turn, { data }: EventOf<"assistant.usage">) => {
      const count = (value: number | undefined) => Math.max(0, Math.round(value ?? 0));
      const { inputTokens = 0, outputTokens = 0, cachedInputTokens = 0 } = current.usage ?? {};
      current.usage = {
        inputTokens: inputTokens + count(data.inputTokens),
        outputTokens: outputTokens + count(data.outputTokens),
        cachedInputTokens: cachedInputTokens + count(data.cacheReadTokens),
      };
    };

    /** Keeps track of whether Copilot replies, as far as that is about this turn. */
    const noteActivity = (current: Turn, event: SessionEvent) => {
      const isStart = event.type === "assistant.turn_start" || event.type === "user.message";
      const isEnd =
        event.type === "assistant.idle" ||
        (event.type === "session.idle" && event.data.mode !== "autopilot");
      if (!isStart && !isEnd) return;
      current.activity = {};
      if (isStart) current.isClosing = false;
      // Before the message is taken up, an end is that of earlier work.
      current.isSilent = isEnd && (current.hasStarted || current.isAborted);
    };

    const handleIdle = Effect.fnUntraced(function* (
      thread: OpenThread,
      current: Turn,
      { data }: EventOf<"session.idle">,
    ) {
      if (data.mode === "autopilot" || !current.isSilent) return;
      if (current.isInterrupted) return yield* Deferred.succeed(current.silenced, undefined);
      const isDetached = (command: CopilotCommand) => command.isDetached;
      if (data.aborted === true) {
        current.isClosing = true;
        // Copilot also stops like this when its process ends, which shows a moment later.
        return yield* soon(
          thread,
          current,
          REACTION_WAIT,
          Effect.suspend(() =>
            thread.connection.connected()
              ? finishWithCommands(thread, current, { status: "cancelled" }, isDetached)
              : lose(thread),
          ),
        );
      }
      const finishIdle = Effect.suspend(() => {
        thread.commandsWake = true;
        return endReply(thread, current, { status: "completed" }, isDetached);
      });
      if (!hasUnreadSteer(current)) return yield* finishIdle;
      // Copilot got it while going idle, and answers it in a run of its own.
      current.isClosing = true;
      yield* soon(thread, current, REACTION_WAIT, finishIdle);
    });

    const handleAutopilotStop = Effect.fnUntraced(function* (
      thread: OpenThread,
      current: Turn,
      { data }: EventOf<"session.autopilot_stopped">,
    ) {
      if (!isOurs(current, data.requestId)) return;
      if (current.isInterrupted) return yield* Deferred.succeed(current.silenced, undefined);
      thread.commandsWake = false;
      const summary = current.summary.take();
      if (data.reason === "task_complete" && summary !== undefined) {
        yield* addReply(current, "summary", summary);
      }
      yield* endReply(
        thread,
        current,
        data.reason === "error"
          ? { status: "failed", failure: failure("Autopilot request failed") }
          : data.reason === "cap_reached"
            ? {
                status: "failed",
                failure: failure(
                  "The agent stopped because it reached its request limit for this turn.",
                ),
              }
            : { status: data.reason === "aborted" ? "cancelled" : "completed" },
      );
    });

    const handleError = Effect.fnUntraced(function* (
      thread: OpenThread,
      current: Turn,
      { data, ephemeral }: EventOf<"session.error">,
    ) {
      if (data.originatingMessageId && !isOurs(current, data.originatingMessageId)) return;
      // Copilot could not save the session yet. It tries again and goes on replying.
      if (data.errorType === "persistence" && ephemeral === true) return;
      if (data.errorType === "hook") {
        // Copilot carries on after a hook it could not run.
        return yield* showNotice(current, {
          level: "warning",
          title: "A Copilot hook failed",
          description: data.message,
        });
      }
      if (current.isInterrupted) return yield* Deferred.succeed(current.silenced, undefined);
      const error = thread.session.explain(data);
      if (error.sessionLost) return yield* lose(thread, error);
      thread.commandsWake = true;
      yield* endReply(thread, current, { status: "failed", failure: failureOf(error) });
    });

    /** Ends the turn, or the reply to a finished command that the turn's message waits for. */
    const endReply = Effect.fnUntraced(function* (
      thread: OpenThread,
      current: Turn,
      end: TurnEnd,
      keep?: (command: CopilotCommand) => boolean,
    ) {
      if (current.phase !== "reacting" || end.status === "cancelled") {
        return yield* finishWithCommands(thread, current, end, keep);
      }
      const { transcript } = current;
      yield* closeTexts(transcript);
      if (end.status === "failed") {
        yield* showNotice(current, {
          level: "warning",
          title: "Copilot could not respond to a finished command",
          description: end.failure.message,
        });
      }
      current.hasStarted = false;
      current.isClosing = false;
      current.phase = "preparing";
    });

    const handleTurnEvent = Effect.fnUntraced(function* (
      thread: OpenThread,
      current: Turn,
      event: SessionEvent,
    ) {
      const { transcript } = current;
      current.summary.observe(event);
      switch (event.type) {
        case "user.message":
          yield* readMessage(thread, current, event);
          break;
        case "assistant.message":
          if (current.messageId !== undefined) {
            current.hasStarted ||= event.data.originatingMessageId === current.messageId;
          }
          break;
        case "session.idle":
          return yield* handleIdle(thread, current, event);
        case "assistant.idle":
          if (!current.isSilent) return;
          if (current.isInterrupted) return yield* silenceSoon(thread, current);
          if (event.data.aborted !== true && thread.hasHadTasks) {
            yield* endIfOnlyCommandsRun(thread, current);
          }
          return;
        case "session.autopilot_stopped":
          return yield* handleAutopilotStop(thread, current, event);
        case "session.error":
          return yield* handleError(thread, current, event);
        case "session.warning":
          // A prompt a hook or policy blocked never runs: Copilot only warns and goes idle.
          if (
            event.data.warningType !== "policy_blocked" ||
            event.data.originatingMessageId === undefined ||
            !isOurs(current, event.data.originatingMessageId)
          ) {
            return;
          }
          if (current.isInterrupted) return yield* Deferred.succeed(current.silenced, undefined);
          return yield* endReply(thread, current, {
            status: "failed",
            failure: failure(event.data.message),
          });
        case "system.notification":
          if (
            event.data.kind.type === "shell_completed" &&
            current.sentOverCommands &&
            !current.hasAnswered
          ) {
            current.sentOverCommands = false;
            yield* showNotice(current, {
              level: "info",
              title: "A command finished as you sent this",
              description:
                "Copilot may answer the command instead. If it does, send your message again.",
            });
          }
          return;
      }
      if (thread.hasTodoChange) yield* readTodos(thread, current);
      if (!current.hasStarted) return;
      switch (event.type) {
        case "tool.execution_start": {
          current.hasAnswered = true;
          const call = startedToolCall(event.data);
          if (thread.endedTools.has(call.toolCallId)) return;
          return yield* isSubagentCall(call)
            ? startTask(thread, current, call)
            : startTool(transcript, call);
        }
        case "tool.shell_output": {
          const row = transcript.tools.get(event.data.toolCallId);
          if (row === undefined || row.call.status !== "running") return;
          // Stored once, when the command ends: a row for each chunk would grow quadratically.
          row.call = withLiveOutput(row.call, event.data.text);
          return yield* emit({
            type: "command_output.delta",
            driver,
            threadId: transcript.place.threadId,
            itemId: itemIdOf(transcript.toolId(event.data.toolCallId)),
            chunk: event.data.text,
          });
        }
        case "assistant.usage":
          return addUsage(current, event);
        case "exit_plan_mode.requested": {
          const plan = proposedPlan(event);
          if (plan !== undefined) yield* showPlan(current, plan);
          return;
        }
        default:
          if (event.type === "assistant.message_delta" || event.type === "assistant.message") {
            current.hasAnswered = true;
          }
          return yield* showReply(transcript, event);
      }
    });

    const handleEvent = Effect.fnUntraced(function* (thread: OpenThread, event: SessionEvent) {
      const agent = agentFor(thread, event);
      yield* handleSessionEvent(thread, event);
      if (agent === undefined && turn !== undefined) noteActivity(turn, event);
      switch (event.type) {
        case "permission.completed":
        case "user_input.completed":
        case "elicitation.completed":
          return yield* withdraw(event.data.requestId);
        case "subagent.started":
          return yield* handleSubagentStart(thread, turn, event);
        case "subagent.completed":
        case "subagent.failed": {
          const subagent = thread.subagents.get(event.data.toolCallId);
          if (subagent === undefined) return;
          return yield* event.type === "subagent.failed"
            ? endSubagent(
                thread,
                subagent,
                turn?.isInterrupted === true ? "interrupted" : "failed",
                nonBlank(event.data.error),
              )
            : endSubagent(
                thread,
                subagent,
                event.data.cancelled === true ? "cancelled" : "completed",
              );
        }
        case "tool.execution_complete": {
          const subagent = thread.subagents.get(event.data.toolCallId);
          if (subagent !== undefined) return yield* endTask(thread, subagent, event);
          break;
        }
        case "assistant.turn_start":
          if (agent === undefined && (yield* speakUp(thread))) return;
          break;
        case "system.notification":
          if (agent === undefined && (yield* handleCommandEnd(thread, event.data.kind))) return;
          break;
      }
      if (agent === "unknown") return;
      if (agent !== undefined) return yield* handleSubagentEvent(thread, agent, event);
      if (turn === undefined) return;
      if (event.type === "tool.execution_complete") {
        if (turn.hasStarted) yield* endTool(thread, turn.transcript, event);
        return;
      }
      yield* handleTurnEvent(thread, turn, event);
    });

    /**
     * Copilot answers a command that ended, in a reply of its own if nothing else is asked of it.
     * Returns whether that reply is taken care of.
     */
    const handleCommandEnd = Effect.fnUntraced(function* (
      thread: OpenThread,
      kind: EventOf<"system.notification">["data"]["kind"],
    ) {
      if (kind.type !== "shell_completed" && kind.type !== "shell_detached_completed") return false;
      if (turn === undefined) {
        const exitCode = kind.type === "shell_completed" ? kind.exitCode : undefined;
        thread.reports.unshift({
          kind: "command",
          label: kind.description,
          exitCode,
          outcome: exitCode === undefined || exitCode === 0 ? "completed" : "failed",
        });
      }
      if (kind.type === "shell_detached_completed") {
        yield* checkCommands(thread);
        return false;
      }
      thread.suspicion = undefined;
      thread.isReactionLate = false;
      thread.commands = thread.commands.filter(({ shellId }) => shellId !== kind.shellId);
      const isStopped = thread.isStopped || turn?.isInterrupted === true;
      if (thread.commandsWake || isStopped) return yield* speakUp(thread);
      yield* showBackgroundTasks(thread);
      return false;
    });

    /**
     * Copilot starts a reply that no message asked for, or is about to. Returns whether that reply
     * is taken care of.
     */
    const speakUp = Effect.fnUntraced(function* (thread: OpenThread) {
      const isAsked = turn?.phase === "running" || turn?.phase === "sending";
      if (turn?.isInterrupted === true || (thread.isStopped && !isAsked)) {
        // The user stopped this work. Nothing goes out before Copilot is silent again. An abort
        // before Stop's own would keep Stop from finding the commands.
        if (turn?.isInterrupted !== true || turn.isAborted) {
          yield* decideAfter(Effect.ignore(thread.session.abort));
        }
        return true;
      }
      if (turn === undefined) yield* holdReply(thread);
      else if (turn.phase === "preparing") react(turn);
      else return false;
      return true;
    });

    const react = (current: Turn) => {
      current.isReaction = true;
      current.hasStarted = true;
      current.isSilent = false;
      if (current.phase === "preparing") current.phase = "reacting";
    };

    const handle = (thread: OpenThread, heard: Heard) =>
      Effect.suspend(() => {
        switch (heard.type) {
          case "event":
            return handleEvent(thread, heard.event);
          case "approval":
            return askApproval(thread, heard);
          case "question":
            return askQuestion(heard);
          case "form":
            return askForm(thread, heard);
          case "due":
            return heard.decide;
        }
      }).pipe(
        // What comes after it still counts, and Copilot would wait for an answer for good.
        Effect.catchCause((cause) => {
          refuse(heard);
          return Effect.logWarning("Could not handle what GitHub Copilot said.", cause);
        }),
      );

    // Copilot's process

    /** Copilot is gone, with everything it ran. The next use starts it again. */
    const lose = Effect.fnUntraced(function* (thread: OpenThread, reported?: CopilotSessionError) {
      if (open !== thread) return;
      const current = turn;
      if (copilot?.connection === thread.connection) {
        copilot.isBroken = true;
        // If it still runs, so does what it was doing.
        yield* fork(copilot.connection.close);
      }
      yield* drop(thread);
      if (current === undefined) return yield* showBackgroundTasks(thread);
      if (current.isInterrupted) {
        return yield* finish(thread, current, {
          status: "interrupted",
          reason: current.stopReason,
        });
      }
      yield* finish(thread, current, {
        status: "failed",
        failure: makeProviderFailure({
          ...(reported === undefined ? {} : { cause: reported }),
          message:
            reported?.detail ?? "GitHub Copilot stopped unexpectedly. Send a message to continue.",
          class: "transport_error",
        }),
      });
    });

    const watch = Effect.gen(function* () {
      const thread = open;
      if (thread === undefined || (turn === undefined && !hasPendingWork())) return;
      const alive = yield* Effect.exit(thread.connection.ping);
      if (Exit.isFailure(alive) || !thread.connection.connected()) {
        return yield* locked(lose(thread));
      }
      // Copilot does not always say when a detached command ends.
      yield* locked(
        Effect.suspend(() =>
          open === thread &&
          turn === undefined &&
          held === undefined &&
          thread.suspicion === undefined &&
          thread.commands.some(({ isDetached }) => isDetached)
            ? refreshCommands(thread)
            : Effect.void,
        ),
      );
    });

    // What the server asks for

    const sessionOf = (row: OrchestrationV2ProviderThread) =>
      open !== undefined &&
      isAlive(open) &&
      open.session.sessionId === row.nativeThreadRef?.nativeId
        ? open
        : undefined;

    const startTurn = Effect.fnUntraced(function* (turnInput: TurnInput, isCompaction: boolean) {
      const { providerThread, threadId, runId, message, runtimePolicy } = turnInput;
      if (turn !== undefined) {
        return yield* protocolError(`Turn ${turn.id} is still running in this thread.`, {
          reason: "previous_turn_active",
        });
      }
      const refuse = (
        cause: unknown,
        more: { readonly refusedBeforePrompt?: true; readonly nativeSessionLost?: true } = {},
      ) =>
        new ProviderAdapter.ProviderAdapterTurnStartError({
          driver,
          threadId,
          providerThreadId: providerThread.id,
          runId,
          cause,
          ...more,
        });
      const thread = yield* load(threadId, providerThread, runtimePolicy).pipe(
        Effect.mapError((cause) =>
          refuse(cause, isMissing(cause) ? { nativeSessionLost: true } : {}),
        ),
      );
      // The server started this one, for a reply Copilot gave by itself.
      const isReport = message.createdBy === "agent" && message.creationSource === "provider";
      const images = yield* readImages(message.attachments);
      if (!isReport && held === undefined) {
        yield* applySettings(thread, turnInput).pipe(
          Effect.tapError((cause) =>
            cause.sessionLost ? locked(lose(thread, cause)) : Effect.void,
          ),
          Effect.mapError((cause) =>
            refuse(cause, cause.sessionLost ? {} : { refusedBeforePrompt: true }),
          ),
        );
      }
      yield* locked(
        Effect.gen(function* () {
          // An old follow-up can come late, when its reply was shown or dropped.
          const reply = isReport && held?.messageId !== message.messageId ? undefined : held;
          const current = yield* beginTurn(thread, turnInput, {
            images,
            isCompaction,
            phase: isReport ? "running" : "preparing",
            isDispatched: isReport,
          });
          if (reply !== undefined) {
            react(current);
            held = undefined;
            pauses.delete(reply);
          }
          if (!isReport) return yield* startDispatch(thread, current);
          yield* Deferred.succeed(current.delivered, undefined);
          if (reply === undefined) yield* finish(thread, current, { status: "completed" });
        }),
      );
    });

    const steerTurn = Effect.fnUntraced(function* (
      steerInput: ProviderAdapter.ProviderAdapterSteerInput,
    ) {
      const { message, providerTurnId, appContext } = steerInput;
      const thread = open;
      const current = turn;
      if (thread === undefined || current?.id !== providerTurnId) {
        return yield* protocolError(`Turn ${providerTurnId} is not running.`);
      }
      const about = { driver, providerThreadId: steerInput.providerThread.id, providerTurnId };
      const declined = new ProviderAdapter.ProviderAdapterSteerDeclinedError(about);
      const failed = (cause?: unknown) =>
        new ProviderAdapter.ProviderAdapterSteerRunError({ ...about, cause });
      const canSteer = () =>
        turn === current &&
        current.phase === "running" &&
        !current.isClosing &&
        !current.isInterrupted;
      const ownWords = skillCommandText(message.text, (name) => thread.skills.has(name));
      const command = slashCommand(ownWords);
      // Copilot runs a skill only between turns, and ignores one sent while it works.
      const needsOwnTurn =
        command !== undefined &&
        (thread.skills.has(command.name) || t3OwnedCommand(command.name) !== undefined);
      if (needsOwnTurn || !canSteer()) return yield* declined;
      const images = yield* readImages(message.attachments);
      const text = yield* withAttachmentPaths(ownWords, message);
      const notes = text.trimStart().startsWith("/") ? [] : unsentNotes(thread.memory, appContext);
      const prompt = [...(notes.length === 0 ? [] : [notes.map(appNote).join("\n")]), text].join(
        "\n\n",
      );
      const steer: Steer = {
        messageId: message.messageId,
        notes: new Map(notes.map((note) => [note.key, note.text])),
        read: yield* Deferred.make<boolean>(),
        isRead: false,
        isPending: false,
      };
      const pause = {};
      let isOut = false;
      const sent = yield* thread.session
        .steer({ prompt, images }, () => {
          if (!canSteer()) return false;
          isOut = true;
          pauses.add(pause);
          return true;
        })
        .pipe(
          Effect.onExit((exit) =>
            locked(
              Effect.sync(() => {
                if (Exit.isSuccess(exit) && exit.value !== undefined) {
                  current.steers.set(exit.value, steer);
                }
                pauses.delete(pause);
              }),
            ),
          ),
          // Copilot reads it all the same if the caller goes away.
          Effect.uninterruptible,
          Effect.mapError(failed),
        );
      if (sent === undefined) return yield* isOut ? failed() : declined;
      const read = yield* Deferred.await(steer.read).pipe(Effect.timeoutOption(STEER_READ_WAIT));
      if (Option.isSome(read)) return yield* read.value ? Effect.void : failed();
      yield* locked(
        Effect.suspend(() => {
          if (steer.isRead) return Effect.void;
          if (turn !== current) return Effect.fail(failed());
          steer.isPending = true;
          return emitSteer(current, steer.messageId, "pending");
        }),
      );
    });

    const interruptTurn = Effect.fnUntraced(function* ({
      providerThread,
      providerTurnId,
      requestRuntimeRestart,
    }: ProviderAdapter.ProviderAdapterInterruptInput) {
      const thread = open;
      const current = turn;
      if (thread === undefined) return;
      if (current?.id === providerTurnId) {
        yield* stop(thread, current);
        return yield* Deferred.await(current.done).pipe(
          Effect.timeoutOrElse({
            duration: STOP_TIMEOUT_MS,
            orElse: () =>
              Effect.fail(
                new ProviderAdapter.ProviderAdapterInterruptTimeoutError({
                  driver,
                  providerThreadId: providerThread.id,
                  providerTurnId,
                  timeoutMs: STOP_TIMEOUT_MS,
                }),
              ),
          }),
        );
      }
      if (current !== undefined || requestRuntimeRestart !== true) return;
      // Stop between turns is for what the last one left running.
      yield* startPermit.withPermits(1)(
        Effect.suspend(() =>
          turn === undefined && open === thread ? quieten(thread) : Effect.void,
        ),
      );
    });

    const respond = Effect.fnUntraced(function* (
      response: ProviderAdapter.ProviderAdapterRuntimeRequestResponseInput,
    ) {
      const card = cards.get(response.requestId);
      const unknown = new ProviderAdapter.ProviderAdapterRuntimeRequestResponseError({
        driver,
        requestId: response.requestId,
      });
      if (card === undefined) return yield* unknown;
      if (response.decision === "cancel" && card.request.kind !== "user_input") {
        card.refuse();
        cards.delete(card.request.id);
        if (open !== undefined && turn !== undefined) {
          yield* stop(open, turn, RUN_STOPPED_BY_USER_REASON);
        }
        return;
      }
      if (!card.respond(response)) return yield* unknown;
      cards.delete(card.request.id);
    });

    const snapshot = Effect.fnUntraced(function* (row: OrchestrationV2ProviderThread) {
      const nativeId = row.nativeThreadRef?.nativeId;
      const threadId = row.appThreadId ?? input.threadId;
      const connection = yield* connect(threadId, input.runtimePolicy);
      const history = nativeId == null ? [] : yield* connection.history(nativeId);
      const now = yield* DateTime.now;
      const messages = historyMessages(history).map(({ id, role, text, isReasoning }) => ({
        isReasoning,
        message: {
          id: messageIdOf(`${nativeId}:history:${id}`),
          threadId,
          runId: null,
          nodeId: null,
          role,
          text,
          attachments: [],
          streaming: false,
          createdBy: role === "user" ? ("user" as const) : ("agent" as const),
          creationSource: "provider" as const,
          createdAt: now,
          updatedAt: now,
        },
      }));
      return {
        providerThread: {
          ...row,
          providerSessionId: input.providerSessionId,
          status: "idle" as const,
          updatedAt: now,
        },
        messages: messages.map(({ message }) => message),
        reasoningMessageIds: messages.flatMap(({ isReasoning, message }) =>
          isReasoning ? [message.id] : [],
        ),
        runtimeRequests: [],
      };
    });

    const rollback = Effect.fnUntraced(function* ({
      providerThread,
      target,
    }: ProviderAdapter.ProviderAdapterRollbackThreadInput) {
      if (turn !== undefined) {
        return yield* protocolError("Stop the running turn before going back to an earlier one.");
      }
      const threadId = providerThread.appThreadId ?? input.threadId;
      const rollbackError = (cause: unknown, workStillRunning = false) =>
        new ProviderAdapter.ProviderAdapterRollbackThreadError({
          driver,
          providerThreadId: providerThread.id,
          checkpointId: target.checkpointId,
          ...(workStillRunning ? { workStillRunning: true as const } : {}),
          cause,
        });
      const stored = yield* load(threadId, providerThread, input.runtimePolicy).pipe(
        Effect.asSome,
        Effect.catchIf(isMissing, () => Effect.succeedNone),
        Effect.mapError((cause) => rollbackError(cause)),
      );
      // It would go on changing the files that were just put back.
      if (Option.isSome(stored) && !(yield* quieten(stored.value))) {
        return yield* rollbackError("Copilot's work in this thread could not be stopped.", true);
      }
      yield* canSend.await;
      const nativeTurn = target.type === "provider_turn" ? target.providerTurn.nativeTurnRef : null;
      const rewound =
        Option.isSome(stored) && nativeTurn?.strength === "strong" && nativeTurn.nativeId !== null
          ? yield* stored.value.session.rewindTo(nativeTurn.nativeId).pipe(
              Effect.as(stored.value),
              // As when an earlier rewind replaced the session. The server sends the conversation
              // along with the next message to a new one.
              Effect.catch((cause) =>
                Effect.as(
                  Effect.logWarning("GitHub Copilot could not rewind its session.", cause),
                  undefined,
                ),
              ),
            )
          : undefined;
      if (rewound !== undefined) {
        const now = DateTime.toEpochMillis(yield* DateTime.now);
        rewound.memory = emptyMemory();
        rewound.todos = { scope: undefined, since: now };
        rewound.lastTurnEnd = undefined;
        rewound.row = { ...providerThread, ...rewound.row, pendingBackgroundTasks: [] };
        return yield* snapshot(rewound.row).pipe(Effect.mapError((cause) => rollbackError(cause)));
      }
      const fresh = yield* openNative(threadId, input.runtimePolicy, undefined).pipe(
        Effect.retry({ times: 1 }),
        Effect.mapError((cause) => rollbackError(cause)),
      );
      // The thread keeps its record, which its stored turns name.
      fresh.row = {
        ...providerThread,
        nativeThreadRef: strongRef(fresh.session.sessionId),
        pendingBackgroundTasks: [],
        contextUsage: null,
      };
      return yield* snapshot(fresh.row).pipe(Effect.mapError((cause) => rollbackError(cause)));
    });

    const copyThread = Effect.fnUntraced(function* (
      forkInput: ProviderAdapter.ProviderAdapterForkThreadInput,
    ) {
      const { sourceProviderThread: source, sourceProviderTurns = [], providerTurnId } = forkInput;
      const { targetThreadId, ownerNodeId, runtimePolicy } = forkInput;
      const forkError = (cause: unknown) =>
        new ProviderAdapter.ProviderAdapterForkThreadError({
          driver,
          providerThreadId: source.id,
          cause,
        });
      const nativeId = source.nativeThreadRef?.nativeId;
      if (nativeId == null) return yield* forkError("The thread has no Copilot session yet.");
      const turns = sourceProviderTurns.filter(
        ({ providerThreadId }) => providerThreadId === source.id,
      );
      const from = turns.find(({ id }) => id === providerTurnId);
      const isLast =
        providerTurnId === undefined ||
        (from !== undefined && !turns.some(({ ordinal }) => ordinal > from.ordinal));
      const anchor =
        from?.nativeTurnRef?.strength === "strong" ? from.nativeTurnRef.nativeId : null;
      if (!isLast && anchor == null) {
        return yield* forkError("Copilot has no record of where that turn ended.");
      }
      const connection = yield* connect(
        source.appThreadId ?? input.threadId,
        runtimePolicy ?? input.runtimePolicy,
      ).pipe(Effect.mapError(forkError));
      // Copilot can have spoken up by itself since the last turn ended.
      const forked = yield* connection.fork(nativeId, anchor ?? undefined).pipe(
        Effect.catchTags({
          CopilotTurnMissing: (missing) =>
            isLast ? connection.fork(nativeId) : Effect.fail(missing),
        }),
        Effect.mapError(forkError),
      );
      return {
        ...newRow(targetThreadId, forked, yield* DateTime.now),
        ownerNodeId: ownerNodeId ?? null,
        forkedFrom: {
          providerThreadId: source.id,
          ...(providerTurnId === undefined ? {} : { providerTurnId }),
        },
      };
    });

    const withMcp = <A>(
      server: string,
      row: OrchestrationV2ProviderThread,
      call: (mcp: CopilotSession["mcp"]) => Effect.Effect<A, CopilotSessionError>,
    ) =>
      Effect.suspend(() => {
        const thread = sessionOf(row);
        return thread === undefined
          ? Effect.fail(protocolError(`Send a message in this thread to use ${server} again.`))
          : call(thread.session.mcp).pipe(
              Effect.mapError((cause) => protocolError(cause.detail, { cause })),
            );
      });

    const close = Effect.gen(function* () {
      const thread = open;
      if (thread !== undefined) {
        yield* locked(
          Effect.gen(function* () {
            const current = turn;
            if (current !== undefined) {
              current.isInterrupted = true;
              yield* finish(thread, current, { status: "interrupted" });
            }
            yield* drop(thread);
          }),
        );
      }
      if (copilot !== undefined) yield* Scope.close(copilot.scope, Exit.void);
      copilot = undefined;
      yield* Queue.shutdown(events);
    });
    yield* Effect.addFinalizer(() => close);

    const readInbox = Effect.suspend(() => {
      const thread = open;
      const heard = thread?.inbox[0];
      if (thread === undefined || heard === undefined || pauses.size > 0) return Effect.void;
      return handle(thread, heard).pipe(
        Effect.ensuring(
          Effect.sync(() => {
            if (thread.inbox[0] === heard) thread.inbox.shift();
          }),
        ),
      );
    });
    yield* canRead.await.pipe(
      Effect.andThen(locked(readInbox)),
      Effect.forever,
      Effect.forkIn(scope),
    );
    yield* watch.pipe(
      Effect.catchCause((cause) => Effect.logWarning("Could not check on GitHub Copilot.", cause)),
      Effect.delay(PING_INTERVAL),
      Effect.forever,
      Effect.forkIn(scope),
    );

    const openingError = (cause: unknown) =>
      new ProviderAdapter.ProviderAdapterOpenSessionError({
        driver,
        providerSessionId: input.providerSessionId,
        cause,
      });
    // Opened ahead, so that a problem with Copilot shows at once.
    yield* openNative(input.threadId, input.runtimePolicy, input.initialNativeThreadId).pipe(
      Effect.catchIf(
        // Only the thread that wanted this session can say what to do without it.
        (error) => input.initialNativeThreadId !== undefined && isMissing(error),
        () => Effect.void,
      ),
      Effect.mapError(openingError),
    );
    yield* emit({ type: "provider_session.updated", driver, providerSession });

    const runtime: ProviderAdapter.ProviderAdapterSessionRuntime = {
      instanceId,
      driver,
      providerSessionId: input.providerSessionId,
      get providerSession() {
        return providerSession;
      },
      events: Stream.fromQueue(events),
      hasPendingBackgroundWork: Effect.sync(hasPendingWork),
      backgroundTasksEndWithProcess: true,
      canResumeAfterRestart: true,
      ensureThread: Effect.fn("GitHubCopilotAdapter.ensureThread")(function* (ensureInput) {
        const { threadId, runtimePolicy, existingProviderThread: existing } = ensureInput;
        return yield* startPermit
          .withPermits(1)(
            Effect.gen(function* () {
              if (
                existing?.nativeThreadRef?.nativeId != null &&
                !ensureInput.forceNewNativeThread
              ) {
                const row = { ...existing, status: "idle" as const };
                return (yield* load(threadId, row, runtimePolicy)).row ?? row;
              }
              const unused =
                !ensureInput.forceNewNativeThread &&
                open !== undefined &&
                open.row === undefined &&
                isAlive(open)
                  ? open
                  : undefined;
              const thread = unused ?? (yield* openNative(threadId, runtimePolicy, undefined));
              const fresh = newRow(threadId, thread.session.sessionId, yield* DateTime.now);
              const { nativeThreadRef, nativeMetadata, providerSessionId, updatedAt } = fresh;
              // The server stores the row it gets back, and its turns name the one it passed.
              thread.row =
                existing === undefined
                  ? fresh
                  : {
                      ...existing,
                      nativeThreadRef,
                      nativeMetadata,
                      providerSessionId,
                      updatedAt,
                      status: "idle",
                      pendingBackgroundTasks: [],
                      contextUsage: null,
                    };
              return thread.row;
            }),
          )
          .pipe(
            Effect.mapError(
              (cause) =>
                new ProviderAdapter.ProviderAdapterEnsureThreadError({ driver, threadId, cause }),
            ),
          );
      }),
      resumeThread: Effect.fn("GitHubCopilotAdapter.resumeThread")(function* (resumeInput) {
        const { providerThread, runtimePolicy = input.runtimePolicy } = resumeInput;
        const threadId = resumeInput.threadId ?? providerThread.appThreadId ?? input.threadId;
        const thread = yield* startPermit
          .withPermits(1)(load(threadId, { ...providerThread, status: "idle" }, runtimePolicy))
          .pipe(
            Effect.mapError(
              (cause) =>
                new ProviderAdapter.ProviderAdapterResumeThreadError({
                  driver,
                  providerSessionId: input.providerSessionId,
                  providerThreadId: providerThread.id,
                  cause,
                }),
            ),
          );
        return thread.row ?? providerThread;
      }),
      startTurn: Effect.fn("GitHubCopilotAdapter.startTurn")((turnInput) =>
        startPermit.withPermits(1)(startTurn(turnInput, isCompactCommand(turnInput.message))),
      ),
      compactThread: Effect.fn("GitHubCopilotAdapter.compactThread")((turnInput) =>
        startPermit.withPermits(1)(startTurn(turnInput, true)),
      ),
      steerTurn: Effect.fn("GitHubCopilotAdapter.steerTurn")((steerInput) => steerTurn(steerInput)),
      interruptTurn: Effect.fn("GitHubCopilotAdapter.interruptTurn")((interruptInput) =>
        interruptTurn(interruptInput),
      ),
      stopSubagent: Effect.fn("GitHubCopilotAdapter.stopSubagent")(function* ({
        providerThread,
        nativeTaskId,
      }) {
        const thread = sessionOf(providerThread);
        if (thread === undefined) return yield* protocolError("This subagent no longer runs.");
        yield* thread.session
          .stopAgent(nativeTaskId)
          .pipe(Effect.mapError((cause) => protocolError(cause.detail, { cause })));
      }),
      respondToRuntimeRequest: Effect.fn("GitHubCopilotAdapter.respondToRuntimeRequest")(
        (response) => locked(respond(response)),
      ),
      readThreadSnapshot: Effect.fn("GitHubCopilotAdapter.readThreadSnapshot")(
        ({ providerThread }) =>
          snapshot(providerThread).pipe(
            Effect.mapError(
              (cause) =>
                new ProviderAdapter.ProviderAdapterReadThreadSnapshotError({
                  driver,
                  providerThreadId: providerThread.id,
                  cause,
                }),
            ),
          ),
      ),
      rollbackThread: Effect.fn("GitHubCopilotAdapter.rollbackThread")((rollbackInput) =>
        startPermit.withPermits(1)(rollback(rollbackInput)),
      ),
      forkThread: Effect.fn("GitHubCopilotAdapter.forkThread")((forkInput) =>
        startPermit.withPermits(1)(copyThread(forkInput)),
      ),
      mcpApps: {
        listTools: ({ providerThread, server }) =>
          withMcp(server, providerThread, (mcp) => mcp.listTools(server)),
        callTool: ({ providerThread, server, tool, arguments: toolInput }) =>
          withMcp(server, providerThread, (mcp) =>
            mcp.callTool({ server, tool, arguments: toolInput }),
          ),
        readResource: ({ providerThread, server, uri }) =>
          withMcp(server, providerThread, (mcp) => mcp.readResource({ server, uri })),
      },
      mcpSignIn: makeCopilotMcpSignIn(() =>
        open !== undefined && isAlive(open) ? open.session : undefined,
      ),
    };
    return runtime;
  });

  return ProviderAdapter.ProviderAdapter.of({
    instanceId,
    driver,
    getCapabilities: Effect.fn("GitHubCopilotAdapter.getCapabilities")(() =>
      Effect.succeed(GitHubCopilotProviderCapabilities),
    ),
    planSelectionTransition: Effect.fn("GitHubCopilotAdapter.planSelectionTransition")(() =>
      Effect.succeed(turnScopedSelectionTransition()),
    ),
    openSession,
  });
});

export type GitHubCopilotAdapterDriverEnv =
  | ChildProcessSpawner.ChildProcessSpawner
  | SecureRandom.SecureRandom
  | FileSystem.FileSystem
  | IdAllocator.IdAllocatorV2
  | Path.Path
  | McpProviderSessions.McpProviderSessions
  | ProviderHost.ProviderHost;

export const GitHubCopilotAdapterDriver: ProviderAdapterDriver<
  GitHubCopilotSettings,
  GitHubCopilotAdapterDriverEnv
> = {
  create: Effect.fn("GitHubCopilotAdapterDriver.create")(
    function* (input: ProviderAdapterDriverCreateInput<GitHubCopilotSettings>) {
      return yield* makeGitHubCopilotAdapter({
        instanceId: input.instanceId,
        settings: { ...input.config, enabled: input.enabled },
        environment: yield* mergeProviderInstanceEnvironment(
          input.environment,
          yield* HostProcess.Environment,
        ),
        continuationRequests: yield* ProviderContinuationRequests.ProviderContinuationRequests,
      });
    },
    (effect, input) =>
      effect.pipe(
        Effect.mapError(
          (cause) =>
            new ProviderAdapterDriverCreateError({
              driver,
              instanceId: input.instanceId,
              detail: "Failed to create the GitHub Copilot adapter.",
              cause,
            }),
        ),
      ),
  ),
};
