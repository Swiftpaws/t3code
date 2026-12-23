import type { Model, SessionEvent } from "@microsoft/copilot-sdk";
import * as Deferred from "effect/Deferred";
import * as Exit from "effect/Exit";

import type { CopilotSdkClient, CopilotSdkSession } from "./copilotSdkClient.ts";

type SessionConfig = Parameters<CopilotSdkClient["createSession"]>[0];
type SentMessage = Parameters<CopilotSdkSession["send"]>[0];

export const fakeSdkEvent = (type: string, data: unknown = {}, agentId?: string) =>
  ({ type, data, ...(agentId === undefined ? {} : { agentId }) }) as unknown as SessionEvent;

/** An event as the SDK types it, so an SDK update that changes its shape fails the type check. */
export const sdkEvent = <Type extends SessionEvent["type"]>(
  type: Type,
  data: Extract<SessionEvent, { readonly type: Type }>["data"],
  agentId?: string,
) => fakeSdkEvent(type, data, agentId);

export interface FakeSdkClientOptions {
  /** Runs as Copilot takes a message. Without it a turn stays open until the test emits. */
  readonly onSend?: (message: SentMessage & { readonly messageId: string }) => void;
  readonly onAbort?: () => void;
  readonly onCreate?: () => Promise<void>;
  /** The message the test waits for after it had Copilot exit. */
  readonly afterRestart?: string;
}

/** Copilot's SDK in memory. Each session keeps the events that carry an id as its history. */
export function makeFakeSdkClient(options: FakeSdkClientOptions = {}) {
  const calls: Array<string> = [];
  const firstSend = Deferred.makeUnsafe<void>();
  const sendAfterRestart = Deferred.makeUnsafe<void>();
  const steerSent = Deferred.makeUnsafe<void>();
  const histories = new Map<string, Array<SessionEvent>>();
  let current = "copilot-session-1";
  let nextSession = 1;
  let listener: (next: SessionEvent) => void = () => undefined;
  let sessionConfig: SessionConfig | undefined;
  let connected = true;
  let todos: Awaited<ReturnType<CopilotSdkSession["todos"]>> = [];
  let compaction = async () => ({ success: true });
  let abortCompaction = () => undefined;
  let tasks: Awaited<ReturnType<CopilotSdkSession["tasks"]>> = [];
  let canStopTasks = true;
  let commandsGate: { entered: () => void; released: Promise<void> } | undefined;

  const newSessionId = () => {
    const sessionId = `copilot-session-${nextSession++}`;
    histories.set(sessionId, [
      { ...fakeSdkEvent("session.start"), id: `${sessionId}:start` } as SessionEvent,
    ]);
    return sessionId;
  };
  const historyOf = (sessionId: string) => {
    const history = histories.get(sessionId);
    if (history === undefined) throw new Error(`Copilot has no session ${sessionId}.`);
    return history;
  };
  const emit = (next: SessionEvent) => {
    if (next.id !== undefined) histories.get(current)?.push(next);
    listener(next);
  };

  const openSession = (sessionId: string): CopilotSdkSession => ({
    sessionId,
    on: (handler) => {
      current = sessionId;
      listener = handler;
      return () => {
        if (listener === handler) listener = () => undefined;
      };
    },
    send: async (message) => {
      const { prompt, mode } = message;
      calls.push(`send:${prompt}`);
      if (mode === "immediate") Deferred.doneUnsafe(steerSent, Exit.void);
      const isAfterRestart =
        options.afterRestart !== undefined && prompt.includes(options.afterRestart);
      Deferred.doneUnsafe(isAfterRestart ? sendAfterRestart : firstSend, Exit.void);
      const messageId = `msg:${prompt}`;
      options.onSend?.({ ...message, messageId });
      return messageId;
    },
    abort: async () => {
      calls.push("abort");
      options.onAbort?.();
    },
    currentModel: async () => ({ modelId: "model-a" }),
    currentMode: async () => "interactive",
    switchModel: async ({ modelId }) => {
      calls.push(`model:${modelId}`);
      return { modelId };
    },
    setReasoningEffort: async () => undefined,
    setAutoTier: async () => undefined,
    setMode: async (mode) => {
      calls.push(`mode:${mode}`);
    },
    permissionMode: async () => sessionConfig?.permissions?.mode ?? "manual",
    setPermissionMode: async (mode) => {
      calls.push(`permissions:${mode}`);
      return { mode, success: true };
    },
    history: async () => [...historyOf(sessionId)],
    disconnect: async () => undefined,
    truncate: async (eventId) => {
      calls.push(`truncate:${eventId}`);
      const history = historyOf(sessionId);
      history.splice(history.findIndex((next) => next.id === eventId));
    },
    compact: () => {
      calls.push("compact");
      return compaction();
    },
    abortCompaction: async () => abortCompaction(),
    reloadSkills: async () => ({ errors: [], warnings: [] }),
    commands: async () => {
      commandsGate?.entered();
      await commandsGate?.released;
      return [{ name: "grilling", kind: "skill", description: "" }];
    },
    resetSessionApprovals: async () => {
      calls.push("reset-approvals");
      return { success: true };
    },
    sandboxState: async () => ({ enabled: false, sessionChoice: false }),
    applySandbox: async ({ enabled }) => ({ enabled, sessionChoice: false }),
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
    mcpAppTools: async (server) => [{ name: `${server}:weather`, inputSchema: { type: "object" } }],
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
      if (canStopTasks) tasks = tasks.filter((task) => task.id !== id);
      return canStopTasks;
    },
  });

  const client: CopilotSdkClient = {
    start: async () => {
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
    savedSandbox: async () => undefined,
    listModels: async () => ({ models: [{ id: "model-a", name: "Model A" } as Model] }),
    createSession: async (config) => {
      await options.onCreate?.();
      sessionConfig = config;
      const sessionId = newSessionId();
      calls.push(`create:${sessionId}`);
      return openSession(sessionId);
    },
    resumeSession: async (sessionId, config) => {
      sessionConfig = config;
      calls.push(`resume:${sessionId}`);
      historyOf(sessionId);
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
    stop: async () => undefined,
    forceStop: async () => undefined,
  };

  return {
    calls,
    client,
    firstSend,
    sendAfterRestart,
    steerSent,
    historyOf,
    disconnect: () => {
      connected = false;
    },
    setTodos: (next: typeof todos) => {
      todos = next;
    },
    holdCommands: () => {
      const entered = Promise.withResolvers<void>();
      const released = Promise.withResolvers<void>();
      commandsGate = { entered: entered.resolve, released: released.promise };
      return { entered: entered.promise, release: released.resolve };
    },
    refuseCompaction: () => {
      compaction = async () => {
        throw new Error("Request session.history.compact failed with message: Nothing to compact.");
      };
    },
    holdCompaction: () => {
      const entered = Promise.withResolvers<void>();
      const aborted = Promise.withResolvers<never>();
      compaction = () => {
        entered.resolve();
        return aborted.promise;
      };
      abortCompaction = () => {
        aborted.reject(
          new Error("Request session.history.compact failed with message: Compaction Cancelled"),
        );
        return undefined;
      };
      return entered.promise;
    },
    emit,
    /** Answers a message the way Copilot does, with ids a rewind or fork can find. */
    answer: (messageId: string, text: string, work: ReadonlyArray<SessionEvent> = []) => {
      const id = (name: string) => `${current}:${messageId}:${name}`;
      const part = (name: string, type: string, data: unknown = {}) =>
        emit({ ...fakeSdkEvent(type, data), id: id(name) } as SessionEvent);
      const answer = { messageId: `answer:${messageId}` };
      part("user", "user.message", { messageId, content: messageId, delivery: "idle" });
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
    refuseToStopTasks: (refuse: boolean) => {
      canStopTasks = !refuse;
    },
    runShells: (...ids: ReadonlyArray<string>) => {
      tasks = ids.map((id) => ({
        type: "shell",
        id,
        description: id,
        command: `run ${id}`,
        status: "running",
        attachmentMode: "attached",
        startedAt: "2026-01-01T00:00:00Z",
      }));
      listener(fakeSdkEvent("session.background_tasks_changed"));
    },
    sessionConfig: () => sessionConfig!,
  };
}
