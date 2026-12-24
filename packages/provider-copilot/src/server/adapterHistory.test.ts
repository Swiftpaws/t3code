import { assert, describe, it } from "@effect/vitest";
import {
  CheckpointId,
  NodeId,
  type OrchestrationV2ProviderThread,
  type OrchestrationV2ProviderTurn,
  ProviderThreadId,
  ProviderTurnId,
  ThreadId,
} from "@t3tools/contracts";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as AdapterHarness from "@t3tools/provider-testing/adapterHarness";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as TestClock from "effect/testing/TestClock";

import {
  type CopilotFixtureOptions,
  FORK_THREAD_ID,
  INSTANCE_ID,
  makeCopilotFixture,
  MODEL,
  openCopilot,
  settle,
  shellCompleted,
  testLayer,
} from "./adapterFixture.ts";
import { GITHUB_COPILOT_PROVIDER } from "./capabilities.ts";
import { fakeSdkEvent, withEventId } from "./fakeCopilotSdkClient.ts";

/** An open thread, answered at once unless told otherwise, with what a rewind needs. */
const openThread = Effect.fnUntraced(function* (
  options: CopilotFixtureOptions = { answer: "Done." },
) {
  const opened = yield* openCopilot(options);
  const { fake, harness, thread } = opened;
  const turnOf = (runOrdinal: number) =>
    harness.providerTurns().find((turn) => turn.ordinal === runOrdinal)!;
  const rewindTo = (providerTurn: OrchestrationV2ProviderTurn) =>
    thread.rollback({
      type: "provider_turn",
      checkpointId: CheckpointId.make(`checkpoint:${providerTurn.id}`),
      appRunOrdinal: providerTurn.ordinal,
      providerTurn,
    });
  const since = <A>(run: Effect.Effect<A, ProviderAdapter.ProviderAdapterError>) =>
    Effect.suspend(() => {
      const start = fake.calls.length;
      return Effect.map(run, () =>
        fake.calls.slice(start).filter((call) => !call.startsWith("model:")),
      );
    });
  return { ...opened, turnOf, rewindTo, since };
});

const isPrompt = ({ type }: { readonly type: string }) => type === "user.message";

const lastSent = (calls: ReadonlyArray<string>) =>
  calls.findLast((call) => call.startsWith("send:")) ?? "";

describe("GitHubCopilotAdapter rewind and fork", () => {
  it.effect("rewinds within the same Copilot session and tells it its circumstances again", () =>
    Effect.gen(function* () {
      const { fake, thread, turnOf, rewindTo, since } = yield* openThread();
      yield* thread.turn("one");
      assert.include(lastSent(fake.calls), "<runtime_info>");
      yield* thread.turn("two");
      assert.notInclude(lastSent(fake.calls), "<runtime_info>");
      const sessionId = "copilot-session-1";
      const second = fake.historyOf(sessionId).findLast(({ type }) => type === "user.message")!;

      const rewound = yield* since(rewindTo(turnOf(1)));
      assert.deepEqual(rewound, [`truncate:${second.id}`]);
      assert.strictEqual(thread.currentProviderThread().nativeThreadRef?.nativeId, sessionId);
      assert.notInclude(fake.historyOf(sessionId), second);
      const { messages } = yield* thread.readSnapshot();
      assert.deepEqual(
        messages.map(({ role }) => role),
        ["user", "assistant"],
      );

      const { terminal } = yield* thread.turn("again");
      assert.strictEqual(terminal.status, "completed");
      assert.include(lastSent(fake.calls), "<runtime_info>");
      // Rewound to where it already ends, nothing is cut.
      assert.deepEqual(yield* since(rewindTo(turnOf(3))), []);

      yield* thread.rollback();
      assert.strictEqual(
        thread.currentProviderThread().nativeThreadRef?.nativeId,
        "copilot-session-2",
      );
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect("refuses to rewind while a command it cannot stop still runs", () =>
    Effect.gen(function* () {
      const { fake, thread, turnOf, rewindTo } = yield* openThread();
      yield* thread.turn("one");
      yield* thread.turn("two");
      fake.runShells("dev-server");
      fake.override.cancelTaskById = async () => false;
      const before = [...fake.historyOf("copilot-session-1")];
      for (const rollback of [rewindTo(turnOf(1)), thread.rollback()]) {
        const refused = yield* Effect.flip(rollback).pipe(Effect.forkChild);
        // Copilot gets a moment to end what it was asked to.
        yield* TestClock.adjust("1 second").pipe(Effect.repeat({ times: 13 }));
        const error = yield* Fiber.join(refused);
        assert.isTrue(
          error._tag === "ProviderAdapterRollbackThreadError" && error.workStillRunning,
        );
      }
      assert.deepEqual(fake.historyOf("copilot-session-1"), before);
      assert.isFalse(fake.calls.some((call) => /^(create:.*2|truncate)/.test(call)));

      delete fake.override.cancelTaskById;
      yield* rewindTo(turnOf(1));
      assert.include(fake.calls, "cancel-task:dev-server");
      assert.isTrue(fake.calls.some((call) => call.startsWith("truncate:")));
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect("rewinds the same session after Copilot has exited", () =>
    Effect.gen(function* () {
      const { fake, thread, turnOf, rewindTo } = yield* openThread();
      yield* thread.turn("one");
      yield* thread.turn("two");
      fake.disconnect();
      yield* rewindTo(turnOf(1));
      assert.include(fake.calls, "resume:copilot-session-1");
      assert.isTrue(fake.calls.at(-1)?.startsWith("truncate:"));
      assert.strictEqual(
        thread.currentProviderThread().nativeThreadRef?.nativeId,
        "copilot-session-1",
      );
      assert.strictEqual((yield* thread.turn("again")).terminal.status, "completed");
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect("finishes a rewind its caller has given up before the next message goes out", () =>
    Effect.gen(function* () {
      const { fake, thread, turnOf, rewindTo } = yield* openThread();
      yield* thread.turn("one");
      yield* thread.turn("two");
      const cutting = fake.hold("truncate");
      const rewinding = yield* rewindTo(turnOf(1)).pipe(Effect.forkChild);
      yield* Effect.promise(() => cutting.entered);
      yield* Fiber.interrupt(rewinding);
      const next = yield* thread.turn("three").pipe(Effect.forkChild);
      yield* settle;
      cutting.release();
      assert.strictEqual((yield* Fiber.join(next)).terminal.status, "completed");
      // The rewind took "two", and not the message after it.
      assert.lengthOf(fake.historyOf("copilot-session-1").filter(isPrompt), 2);
      assert.include(lastSent(fake.calls), "<runtime_info>");
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect("ends Copilot's process when it does not answer a rewind", () =>
    Effect.gen(function* () {
      const { fake, thread, turnOf, rewindTo } = yield* openThread();
      yield* thread.turn("one");
      yield* thread.turn("two");
      const cutting = fake.hold("truncate");
      const rewinding = yield* rewindTo(turnOf(1)).pipe(Effect.forkChild);
      yield* Effect.promise(() => cutting.entered);
      yield* TestClock.adjust("1 second").pipe(
        Effect.andThen(settle),
        Effect.repeat({ times: 90 }),
      );
      yield* Fiber.join(rewinding);
      // The cut could still come, and would take what is said from here on.
      assert.strictEqual(fake.stops(), 1);
      assert.strictEqual((yield* thread.turn("three")).terminal.status, "completed");
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect("does not rewind beside an agent Copilot does not stop", () =>
    Effect.gen(function* () {
      const { fake, begin, say, turnOf, rewindTo } = yield* openThread({});
      const first = yield* begin("one");
      say("One.", { idle: true });
      yield* first.awaitTerminal();
      const second = yield* begin("two");
      const agent = { toolCallId: "agent", agentName: "explore", agentDisplayName: "Explore" };
      const input = { prompt: "Find", mode: "background" };
      fake.emit(
        fakeSdkEvent("tool.execution_start", { ...agent, toolName: "task", arguments: input }),
      );
      fake.emit(fakeSdkEvent("subagent.started", { ...agent, executionMode: "background" }));
      fake.runAgent("agent");
      fake.emit(fakeSdkEvent("session.error", { errorType: "query", message: "No model" }));
      yield* second.awaitTerminal();
      fake.override.cancelTask = async () => false;
      yield* rewindTo(turnOf(1));
      assert.strictEqual(fake.stops(), 1);
      assert.lengthOf(fake.historyOf("copilot-session-1").filter(isPrompt), 1);
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect("starts a new session where the old one no longer has the turn", () =>
    Effect.gen(function* () {
      const { fake, harness, thread, turnOf, rewindTo } = yield* openThread();
      yield* thread.turn("one");
      yield* thread.turn("two");
      const { nativeTurnRef } = turnOf(1);
      yield* rewindTo({
        ...turnOf(1),
        nativeTurnRef: { ...nativeTurnRef!, nativeId: "compacted-away" },
      });
      assert.strictEqual(
        thread.currentProviderThread().nativeThreadRef?.nativeId,
        "copilot-session-2",
      );
      // Only while this is false does the server hand the kept turns to the new session.
      assert.isFalse(
        harness.session.providerSession.capabilities.checkpointing.providerCanRollbackConversation,
      );
      yield* thread.turn("again");
      assert.include(lastSent(fake.calls), "<runtime_info>");
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect("starts a new session where Copilot no longer has the old one", () =>
    Effect.gen(function* () {
      const { fake, thread, turnOf, rewindTo } = yield* openThread();
      yield* thread.turn("one");
      yield* thread.turn("two");
      fake.disconnect();
      fake.forget("copilot-session-1");
      yield* rewindTo(turnOf(1));
      const { nativeThreadRef } = thread.currentProviderThread();
      assert.strictEqual(nativeThreadRef?.nativeId, "copilot-session-2");
      assert.strictEqual((yield* thread.turn("again")).terminal.status, "completed");
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect("keeps the message of a turn that failed", () =>
    Effect.gen(function* () {
      const { fake, thread, begin, say, turnOf, rewindTo } = yield* openThread({});
      const first = yield* begin("start the server");
      fake.runShells("server");
      say("Started.");
      yield* first.awaitTerminal();
      const failed = yield* begin("and now?");
      fake.emit(fakeSdkEvent("session.error", { errorType: "query", message: "No model" }));
      yield* failed.awaitTerminal();
      const compaction = fake.hold("compact");
      const compacted = yield* thread.compact();
      yield* Effect.promise(() => compaction.entered);
      fake.override.compact = async () => ({ success: false });
      compaction.release();
      yield* compacted.awaitTerminal();

      for (const ordinal of [3, 2]) {
        yield* rewindTo(turnOf(ordinal));
        const messages = fake.historyOf("copilot-session-1").filter(isPrompt);
        assert.lengthOf(messages, 2);
      }
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect("forks the last turn without what Copilot said by itself", () =>
    Effect.gen(function* () {
      const { fake, thread, begin, say, turnOf } = yield* openThread({});
      const turn = yield* begin("build it");
      fake.runShells("build");
      say("Started.");
      yield* turn.awaitTerminal();
      fake.runShells();
      fake.emit(withEventId("build-ended", shellCompleted("build")));
      say("Built.");
      yield* settle;
      yield* thread.fork({ targetThreadId: FORK_THREAD_ID, providerTurnId: turnOf(1).id });
      const copied = fake.historyOf("copilot-session-2").map(({ id }) => id);
      assert.include(copied, "end:Started.");
      assert.notInclude(copied, "end:Built.");
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect("rewinds to a turn that left a command running, without the reply to its end", () =>
    Effect.gen(function* () {
      const { fake, thread, offers, begin, say, turnOf, rewindTo, since } = yield* openThread({});
      const turn = yield* begin("start both");
      fake.runShells("build", "server");
      say("Started.");
      yield* turn.awaitTerminal();
      fake.runShells("server");
      fake.emit(withEventId("build-ended", shellCompleted("build")));
      yield* settle;
      const reply = yield* thread.startTurn("", {
        createdBy: "agent",
        creationSource: "provider",
        ...(offers[0]?.messageId === undefined ? {} : { messageId: offers[0].messageId }),
      });
      say("Built.");
      yield* reply.awaitTerminal();

      const rewound = yield* since(rewindTo(turnOf(1)));
      assert.deepEqual(rewound, ["cancel-task:server", "truncate:build-ended"]);
      assert.deepEqual(thread.currentProviderThread().pendingBackgroundTasks, []);
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect("forks at a turn, and rewinds either thread without touching the other", () =>
    Effect.gen(function* () {
      const { fake, harness, thread, turnOf, rewindTo } = yield* openThread();
      yield* thread.turn("one");
      yield* thread.turn("two");
      const forkedThread = yield* thread.fork({
        targetThreadId: FORK_THREAD_ID,
        providerTurnId: turnOf(1).id,
      });
      assert.strictEqual(forkedThread.nativeThreadRef?.nativeId, "copilot-session-2");
      const texts = (sessionId: string) =>
        fake.historyOf(sessionId).filter(({ type }) => type === "user.message").length;
      assert.strictEqual(texts("copilot-session-2"), 1);

      const forked = yield* harness.ensureThread({
        threadId: FORK_THREAD_ID,
        existingProviderThread: forkedThread,
      });
      assert.strictEqual((yield* forked.turn("in the fork")).terminal.status, "completed");
      // The fork is the session Copilot has open now, so the source is opened again first.
      yield* rewindTo(turnOf(1));
      assert.strictEqual(
        thread.currentProviderThread().nativeThreadRef?.nativeId,
        "copilot-session-1",
      );
      assert.strictEqual(texts("copilot-session-1"), 1);
      assert.strictEqual(texts("copilot-session-2"), 2);
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );
});

const STORED_SESSION = "stored-session";
const STORED_AT = DateTime.makeUnsafe("2026-01-01T00:00:00Z");

/** A thread as releases before the native adapter stored it. These values never change. */
const STORED_THREAD: OrchestrationV2ProviderThread = {
  id: ProviderThreadId.make(
    "provider-thread:provider:githubCopilot:provider-instance:copilot-test:native-thread:stored-session",
  ),
  driver: GITHUB_COPILOT_PROVIDER,
  providerInstanceId: INSTANCE_ID,
  providerSessionId: null,
  appThreadId: ThreadId.make("thread:stored"),
  ownerNodeId: null,
  nativeThreadRef: {
    driver: GITHUB_COPILOT_PROVIDER,
    nativeId: STORED_SESSION,
    strength: "strong",
  },
  nativeConversationHeadRef: null,
  status: "idle",
  firstRunOrdinal: 1,
  lastRunOrdinal: 4,
  handoffIds: [],
  forkedFrom: null,
  pendingBackgroundTasks: [],
  contextUsage: null,
  nativeMetadata: { itemIdentityVersion: 2 },
  createdAt: STORED_AT,
  updatedAt: STORED_AT,
};

const storedTurn = (
  ordinal: number,
  nativeId: string,
  strength: "strong" | "weak" = "strong",
): OrchestrationV2ProviderTurn => ({
  id: ProviderTurnId.make(`provider-turn:stored:${ordinal}`),
  providerThreadId: STORED_THREAD.id,
  nodeId: NodeId.make(`node:stored:${ordinal}`),
  runAttemptId: null,
  nativeTurnRef: { driver: GITHUB_COPILOT_PROVIDER, nativeId, strength },
  ordinal,
  status: "completed",
  startedAt: STORED_AT,
  completedAt: STORED_AT,
});

const prompt = (id: string, content: string, data: Record<string, unknown> = {}) =>
  withEventId(id, fakeSdkEvent("user.message", { messageId: id, content, ...data }));
const reply = (turn: number) => [
  withEventId(
    `reply-${turn}`,
    fakeSdkEvent("assistant.message", { messageId: `reply-${turn}`, content: `Answer ${turn}` }),
  ),
  withEventId(`end-${turn}`, fakeSdkEvent("assistant.turn_end")),
];

/** Four turns: a plain one, a steered one, a reply to a command's end, and one more message. */
const STORED_HISTORY = [
  withEventId("start", fakeSdkEvent("session.start")),
  prompt(
    "ask-1",
    "<t3_code_instructions>\nold\n</t3_code_instructions>\n<user_request>\none\n</user_request>" +
      "\n\n<runtime_info>\nold\n</runtime_info>",
  ),
  ...reply(1),
  prompt("ask-2", "two"),
  prompt("steer-2", "also this", { delivery: "steering" }),
  prompt("late-steer-2", "and this", { delivery: "idle", clientTurnId: "t3-code-steer" }),
  ...reply(2),
  withEventId("build-ended", shellCompleted("build")),
  ...reply(3),
  prompt("ask-4", "four"),
  ...reply(4),
];

/** The stored session as the server opens it, before it says for which thread. */
const openStoredSession = Effect.fnUntraced(function* ({ isKept = true } = {}) {
  const { fake, adapter } = yield* makeCopilotFixture({ answer: "Done." });
  if (isKept) fake.remember(STORED_SESSION, STORED_HISTORY);
  const harness = yield* AdapterHarness.open(adapter, {
    cwd: "/repo",
    model: MODEL,
    threadId: ThreadId.make("thread:stored"),
    initialNativeThreadId: STORED_SESSION,
    initialProviderItemIdentityVersion: 2,
  });
  /** What rewinding to a turn, or forking at it, has Copilot cut and copy. */
  const cuts = () => fake.calls.filter((call) => /^(create|fork|truncate):/.test(call));
  return { fake, harness, cuts };
});

/** The stored thread as the server opens it after an update. */
const openStored = Effect.fnUntraced(function* () {
  const { fake, harness, cuts } = yield* openStoredSession();
  const thread = yield* harness.ensureThread({ existingProviderThread: STORED_THREAD });
  yield* thread.resume();
  return { fake, thread, cuts };
});

const rewindToStored = (providerTurn: OrchestrationV2ProviderTurn) =>
  ({
    type: "provider_turn",
    checkpointId: CheckpointId.make("checkpoint:stored"),
    appRunOrdinal: providerTurn.ordinal,
    providerTurn,
  }) as const;

describe("GitHubCopilotAdapter threads stored by an earlier release", () => {
  it.effect("go on in the same Copilot session and the same row", () =>
    Effect.gen(function* () {
      const { fake, thread, cuts } = yield* openStored();
      const { messages } = yield* thread.readSnapshot();
      assert.deepEqual(
        messages.slice(0, 3).map(({ text }) => text),
        ["one", "Answer 1", "two"],
      );
      const { terminal } = yield* thread.turn("five", { runOrdinal: 5 });
      assert.strictEqual(terminal.status, "completed");
      const { id, nativeThreadRef, nativeMetadata } = thread.currentProviderThread();
      assert.deepEqual(
        { id, nativeThreadRef, itemIdentityVersion: nativeMetadata?.itemIdentityVersion },
        {
          id: STORED_THREAD.id,
          nativeThreadRef: STORED_THREAD.nativeThreadRef,
          itemIdentityVersion: 2,
        },
      );
      assert.deepEqual(cuts(), []);
      assert.include(
        fake.historyOf(STORED_SESSION).map(({ id }) => id),
        "stored-session:message-1:user",
      );
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect("get a new Copilot session in the same row when the server asks for one", () =>
    Effect.gen(function* () {
      const { harness, cuts } = yield* openStoredSession();
      const thread = yield* harness.ensureThread({
        existingProviderThread: { ...STORED_THREAD, nativeThreadRef: null },
        forceNewNativeThread: true,
      });
      const { id, nativeThreadRef } = thread.currentProviderThread();
      assert.deepEqual([id, nativeThreadRef?.nativeId], [STORED_THREAD.id, "copilot-session-1"]);
      assert.deepEqual(cuts(), ["create:copilot-session-1"]);
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect.each([
    { turn: "named by its message", ordinal: 1, ref: "ask-1", cut: "ask-2" },
    { turn: "that was steered", ordinal: 2, ref: "ask-2", cut: "ask-4" },
    { turn: "named by its end", ordinal: 2, ref: "end-2", cut: "build-ended" },
    { turn: "that answered a command's end", ordinal: 3, ref: "end-3", cut: "ask-4" },
    { turn: "that is the last one", ordinal: 4, ref: "ask-4", cut: undefined },
  ])("are forked and rewound at a turn $turn", ({ ordinal, ref, cut }) =>
    Effect.gen(function* () {
      const { fake, thread, cuts } = yield* openStored();
      const target = storedTurn(ordinal, ref);
      const last = storedTurn(4, "ask-4");
      const forked = yield* thread.fork({
        targetThreadId: FORK_THREAD_ID,
        providerTurnId: target.id,
        sourceProviderTurns: ordinal === 4 ? [target] : [target, last],
      });
      yield* thread.rollback(rewindToStored(target), [target, last]);
      assert.deepEqual(cuts(), [
        `fork:${STORED_SESSION}:${cut ?? ""}`,
        ...(cut === undefined ? [] : [`truncate:${cut}`]),
      ]);
      const kept = STORED_HISTORY.slice(
        0,
        cut === undefined ? undefined : STORED_HISTORY.findIndex(({ id }) => id === cut),
      );
      assert.deepEqual(fake.historyOf(STORED_SESSION), kept);
      assert.deepEqual(fake.historyOf(forked.nativeThreadRef?.nativeId ?? ""), kept);
      assert.strictEqual(thread.currentProviderThread().id, STORED_THREAD.id);
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect("are rewound also when Copilot no longer has the session", () =>
    Effect.gen(function* () {
      const { harness, cuts } = yield* openStoredSession({ isKept: false });
      const target = storedTurn(1, "ask-1");
      // The server rewinds without opening the thread first.
      yield* harness.session.rollbackThread({
        providerThread: STORED_THREAD,
        target: rewindToStored(target),
        providerThreadTurns: [target, storedTurn(4, "ask-4")],
      });
      assert.deepEqual(cuts(), ["create:copilot-session-1"]);
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect("are not forked at a turn Copilot never named, and rewound into a new session", () =>
    Effect.gen(function* () {
      const { thread, cuts } = yield* openStored();
      const unnamed = storedTurn(1, `${STORED_SESSION}:turn:1`, "weak");
      const turns = [unnamed, storedTurn(4, "ask-4")];
      const refused = yield* Effect.flip(
        thread.fork({
          targetThreadId: FORK_THREAD_ID,
          providerTurnId: unnamed.id,
          sourceProviderTurns: turns,
        }),
      );
      assert.strictEqual(refused._tag, "ProviderAdapterForkThreadError");
      yield* thread.rollback(rewindToStored(unnamed), turns);
      assert.deepEqual(cuts(), ["create:copilot-session-1"]);
      yield* thread.resume();
      const { id, nativeThreadRef } = thread.currentProviderThread();
      assert.deepEqual([id, nativeThreadRef?.nativeId], [STORED_THREAD.id, "copilot-session-1"]);
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );
});
