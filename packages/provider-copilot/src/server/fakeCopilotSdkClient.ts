import type { Model, SessionEvent } from "@microsoft/copilot-sdk";
import * as Deferred from "effect/Deferred";
import * as Exit from "effect/Exit";

import type {
  CopilotSdkClient,
  CopilotSdkCommand,
  CopilotSdkModelCatalog,
  CopilotSdkSession,
  CopilotSdkTask,
  CopilotSdkTodo,
  SdkMode,
} from "./copilotSdkClient.ts";

type SessionConfig = Parameters<CopilotSdkClient["createSession"]>[0];

export type FakeSentMessage = Parameters<CopilotSdkSession["send"]>[0] & {
  readonly messageId: string;
};

export const fakeSdkEvent = (type: string, data: unknown = {}, agentId?: string) =>
  ({ type, data, ...(agentId === undefined ? {} : { agentId }) }) as unknown as SessionEvent;

/** An event as the SDK types it, so an SDK update that changes its shape fails the type check. */
export const sdkEvent = <Type extends SessionEvent["type"]>(
  type: Type,
  data: Extract<SessionEvent, { readonly type: Type }>["data"],
  agentId?: string,
) => fakeSdkEvent(type, data, agentId);

/** The same event under an id, which puts it in the session's history. */
export const withEventId = (id: string, event: SessionEvent) => ({ ...event, id }) as SessionEvent;

/** What a test has Copilot say. */
export interface FakeCopilotVoice {
  readonly emit: (next: SessionEvent, sessionId?: string) => void;
  /** Copilot reads a message, which is where its turn begins. */
  readonly read: (messageId: string, delivery?: "idle" | "steering") => void;
  /** Answers a message the way Copilot does, with ids a rewind or fork can find. */
  readonly answer: (messageId: string, text: string, work?: ReadonlyArray<SessionEvent>) => void;
  readonly sessionConfig: () => SessionConfig;
}

export interface FakeSdkClientOptions {
  /** Runs as Copilot takes a message. Without it a turn stays open until the test emits. */
  readonly onSend?: (message: FakeSentMessage, copilot: FakeCopilotVoice) => void;
  readonly onAbort?: (copilot: FakeCopilotVoice) => void;
  readonly onCreate?: () => Promise<void>;
  /** Runs once T3 Code listens to a session, while it is still being opened. */
  readonly onOpen?: (copilot: FakeCopilotVoice) => void;
  readonly onResume?: () => Promise<void>;
  /** Managed policy keeps Assisted off, so Copilot stays in Manual. */
  readonly refusesAssisted?: boolean;
  readonly models?: ReadonlyArray<Model>;
  readonly auto?: CopilotSdkModelCatalog["auto"];
  readonly commands?: ReadonlyArray<CopilotSdkCommand>;
  readonly savedSandbox?: Awaited<ReturnType<CopilotSdkClient["savedSandbox"]>>;
}

/**
 * Copilot's SDK in memory. Each session keeps the events that carry an id as its history, and
 * `calls` lists what was asked of Copilot. A test replaces a single call through `override`.
 */
export function makeFakeSdkClient(options: FakeSdkClientOptions = {}) {
  const calls: Array<string> = [];
  const sent: Array<FakeSentMessage> = [];
  const sentGates: Array<Deferred.Deferred<FakeSentMessage>> = [];
  const histories = new Map<string, Array<SessionEvent>>();
  const listeners = new Map<string, Set<(next: SessionEvent) => void>>();
  const override: { -readonly [Name in keyof CopilotSdkSession]?: CopilotSdkSession[Name] } = {};
  const holds = new Map<string, { entered: () => void; released: Promise<void> }>();
  let current = "copilot-session-1";
  let nextSession = 1;
  let sessionConfig: SessionConfig | undefined;
  let starts = 0;
  let stops = 0;
  let connected = true;
  let sandbox = { enabled: false, sessionChoice: false };
  let model: Awaited<ReturnType<CopilotSdkSession["currentModel"]>> = { modelId: "model-a" };
  let mode: SdkMode = "interactive";
  let todos: ReadonlyArray<CopilotSdkTodo> = [];
  let tasks: ReadonlyArray<CopilotSdkTask> = [];

  const newSessionId = () => {
    const sessionId = `copilot-session-${nextSession++}`;
    histories.set(sessionId, [withEventId(`${sessionId}:start`, fakeSdkEvent("session.start"))]);
    return sessionId;
  };
  const historyOf = (sessionId: string) => {
    const history = histories.get(sessionId);
    if (history === undefined) throw new Error(`Copilot has no session ${sessionId}.`);
    return history;
  };
  const emit: FakeCopilotVoice["emit"] = (next, sessionId = current) => {
    if (next.id !== undefined) histories.get(sessionId)?.push(next);
    listeners.get(sessionId)?.forEach((listener) => listener(next));
  };
  const voice: FakeCopilotVoice = {
    emit,
    read: (messageId, delivery = "idle") =>
      emit(
        withEventId(
          `${current}:${messageId}:user`,
          fakeSdkEvent("user.message", { messageId, content: messageId, delivery }),
        ),
      ),
    answer: (messageId, text, work = []) => {
      const part = (name: string, type: string, data: unknown = {}) =>
        emit(withEventId(`${current}:${messageId}:${name}`, fakeSdkEvent(type, data)));
      const answer = { messageId: `answer:${messageId}` };
      voice.read(messageId);
      part("start", "assistant.turn_start");
      for (const next of work) emit(next);
      emit(fakeSdkEvent("assistant.message_delta", { ...answer, deltaContent: text }));
      part("message", "assistant.message", {
        ...answer,
        content: text,
        originatingMessageId: messageId,
      });
      part("end", "assistant.turn_end");
      emit(fakeSdkEvent("assistant.idle"));
      emit(fakeSdkEvent("session.idle"));
    },
    sessionConfig: () => sessionConfig!,
  };
  const sentGate = (index: number) => (sentGates[index] ??= Deferred.makeUnsafe());

  const openSession = (sessionId: string): CopilotSdkSession => {
    const session: CopilotSdkSession = {
      sessionId,
      on: (handler) => {
        current = sessionId;
        const handlers = listeners.get(sessionId) ?? new Set();
        listeners.set(sessionId, handlers.add(handler));
        options.onOpen?.(voice);
        return () => void handlers.delete(handler);
      },
      send: async (options_) => {
        const message = { ...options_, messageId: `message-${sent.length + 1}` };
        calls.push(`${message.mode === "immediate" ? "steer" : "send"}:${message.prompt}`);
        sent.push(message);
        options.onSend?.(message, voice);
        Deferred.doneUnsafe(sentGate(sent.length - 1), Exit.succeed(message));
        // What the message sets off can reach T3 Code before the answer to this call.
        for (let hop = 0; hop < 5; hop += 1) {
          await new Promise<void>((resolve) => setImmediate(resolve));
        }
        return message.messageId;
      },
      abort: async () => {
        calls.push("abort");
        options.onAbort?.(voice);
      },
      currentModel: async () => model,
      currentMode: async () => mode,
      switchModel: async ({ modelId, contextTier, reasoningEffort }) => {
        calls.push([`model:${modelId}`, contextTier, reasoningEffort].filter(Boolean).join(":"));
        model = {
          modelId,
          ...(contextTier === undefined ? {} : { contextTier }),
          ...(reasoningEffort == null ? {} : { reasoningEffort }),
        };
        return { modelId };
      },
      setReasoningEffort: async (reasoningEffort) => {
        calls.push(`effort:${reasoningEffort}`);
        model = { ...model, reasoningEffort };
      },
      setAutoTier: async (autoTier) => {
        calls.push(`auto-tier:${autoTier}`);
        model = { ...model, autoTier };
      },
      setMode: async (next) => {
        calls.push(`mode:${next}`);
        mode = next;
      },
      permissionMode: async () =>
        options.refusesAssisted ? "manual" : (sessionConfig?.permissions?.mode ?? "manual"),
      setPermissionMode: async (next) => {
        calls.push(`permissions:${next}`);
        return next === "assisted" && options.refusesAssisted
          ? { mode: "manual", success: false }
          : { mode: next, success: true };
      },
      history: async () => [...historyOf(sessionId)],
      disconnect: async () => undefined,
      truncate: async (eventId) => {
        calls.push(`truncate:${eventId}`);
        const history = historyOf(sessionId);
        history.splice(history.findIndex((next) => next.id === eventId));
      },
      compact: async () => {
        calls.push("compact");
        return { success: true };
      },
      abortCompaction: async () => undefined,
      reloadSkills: async () => ({ errors: [], warnings: [] }),
      commands: async () =>
        options.commands ?? [{ name: "grilling", kind: "skill", description: "" }],
      resetSessionApprovals: async () => {
        calls.push("reset-approvals");
        return { success: true };
      },
      sandboxState: async () => sandbox,
      applySandbox: async ({ enabled }) => {
        calls.push(`sandbox:${enabled}`);
        sandbox = { enabled, sessionChoice: false };
        return sandbox;
      },
      schedules: async () => [{ id: 3, prompt: "say hi", nextRunAt: "2026-01-01T00:00:00Z" }],
      stopSchedule: async (id) => {
        calls.push(`stop-schedule:${id}`);
        return id === 3;
      },
      invokeCommand: async (name, input) => {
        calls.push(`invoke:${name}:${input ?? ""}`);
        return { kind: "agent-prompt", prompt: "skill prompt", displayPrompt: `/${name}` };
      },
      mcpServerStatus: async () => undefined,
      signInToMcpServer: async () => undefined,
      todos: async () => todos,
      mcpAppTools: async (server) => [
        { name: `${server}:weather`, inputSchema: { type: "object" } },
      ],
      callMcpAppTool: async ({ server, tool, arguments: toolArguments }) => ({
        content: [{ type: "text", text: `${server}:${tool}:${JSON.stringify(toolArguments)}` }],
      }),
      readMcpAppResource: async (server, uri) => ({
        contents: [{ uri, text: `resource:${server}` }],
      }),
      cancelTask: async (toolCallId) => {
        calls.push(`cancel:${toolCallId}`);
        return true;
      },
      tasks: async () => tasks,
      cancelTaskById: async (id) => {
        calls.push(`cancel-task:${id}`);
        tasks = tasks.filter((task) => task.id !== id);
        return true;
      },
    };
    return new Proxy(session, {
      get: (target, key: keyof CopilotSdkSession) => {
        const call = override[key] ?? target[key];
        const hold = holds.get(key);
        if (hold === undefined || typeof call !== "function") return call;
        return async (...args: ReadonlyArray<never>) => {
          holds.delete(key);
          hold.entered();
          await hold.released;
          return (call as (...args: ReadonlyArray<never>) => unknown)(...args);
        };
      },
    });
  };

  const client: CopilotSdkClient = {
    start: async () => {
      starts += 1;
      connected = true;
    },
    connected: () => connected,
    ping: async () => {
      if (!connected) throw new Error("Copilot exited.");
    },
    authStatus: async () => ({ isAuthenticated: true }),
    getQuota: async () => ({ quotaSnapshots: {} }),
    serverCommands: async () => [],
    discoverSkills: async () => [],
    savedSandbox: async () => options.savedSandbox,
    listModels: async () => ({
      models: [...(options.models ?? [{ id: "model-a", name: "Model A" } as Model])],
      ...(options.auto === undefined ? {} : { auto: options.auto }),
    }),
    createSession: async (config) => {
      await options.onCreate?.();
      sessionConfig = config;
      const sessionId = newSessionId();
      calls.push(`create:${sessionId}`);
      return openSession(sessionId);
    },
    resumeSession: async (sessionId, config) => {
      calls.push(`resume:${sessionId}`);
      await options.onResume?.();
      historyOf(sessionId);
      sessionConfig = config;
      return openSession(sessionId);
    },
    fork: async (sessionId, toEventId) => {
      const history = [...historyOf(sessionId)];
      const forked = newSessionId();
      calls.push(`fork:${sessionId}:${toEventId ?? ""}`);
      const end = history.findIndex((next) => next.id === toEventId);
      histories.set(forked, end === -1 ? history : history.slice(0, end));
      return forked;
    },
    sessionHistory: async (sessionId) => [...historyOf(sessionId)],
    generateText: async () => "",
    stop: async () => {
      connected = false;
      stops += 1;
    },
    forceStop: async () => undefined,
  };

  const task = (id: string) => ({
    id,
    description: id,
    status: "running" as const,
    startedAt: "2026-01-01T00:00:00Z",
  });
  const setTasks = (next: ReadonlyArray<CopilotSdkTask>) => {
    tasks = next;
    emit(fakeSdkEvent("session.background_tasks_changed"));
  };

  return {
    ...voice,
    calls,
    client,
    sent,
    override,
    historyOf,
    /** Waits for the message with this number, counting from 1. */
    message: (number: number) => Deferred.await(sentGate(number - 1)),
    /** How many Copilot processes were started. */
    starts: () => starts,
    /** How many of them were told to stop. */
    stops: () => stops,
    disconnect: () => {
      connected = false;
    },
    /** What the open session is set to. */
    settings: () => ({ ...model, mode }),
    /** A session Copilot has from an earlier time. */
    remember: (sessionId: string, history: ReadonlyArray<SessionEvent>) =>
      void histories.set(sessionId, [...history]),
    /** Copilot no longer knows this session. */
    forget: (sessionId: string) => void histories.delete(sessionId),
    /** The next call of this name waits until it is released. */
    hold: (name: keyof CopilotSdkSession) => {
      const entered = Promise.withResolvers<void>();
      const released = Promise.withResolvers<void>();
      holds.set(name, { entered: entered.resolve, released: released.promise });
      return { entered: entered.promise, release: released.resolve };
    },
    setMode: (next: SdkMode) => {
      mode = next;
    },
    setTodos: (next: typeof todos) => {
      todos = next;
    },
    runShells: (...ids: ReadonlyArray<string>) =>
      setTasks(
        ids.map((id) => ({
          ...task(id),
          type: "shell",
          command: `run ${id}`,
          attachmentMode: "attached",
        })),
      ),
    /** One Copilot waits for, as `bash` runs them unless told otherwise. */
    runForegroundShell: (id: string) =>
      setTasks([
        ...tasks,
        {
          ...task(id),
          type: "shell",
          command: `run ${id}`,
          attachmentMode: "attached",
          executionMode: "sync",
        },
      ]),
    runDetachedShell: (id: string) =>
      setTasks([
        ...tasks,
        { ...task(id), type: "shell", command: `run ${id}`, attachmentMode: "detached" },
      ]),
    runAgent: (toolCallId: string) =>
      setTasks([
        ...tasks,
        {
          ...task(`agent:${toolCallId}`),
          type: "agent",
          toolCallId,
          agentType: "explore",
          prompt: "Explore",
        },
      ]),
  };
}
