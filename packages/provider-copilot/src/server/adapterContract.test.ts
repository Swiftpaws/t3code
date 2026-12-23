import type { PermissionRequest } from "@microsoft/copilot-sdk";
import { assert, describe, it } from "@effect/vitest";
import {
  ChatAttachmentId,
  CheckpointId,
  NodeId,
  type OrchestrationV2ProviderThread,
  type OrchestrationV2ProviderTurn,
  ProviderThreadId,
  ProviderTurnId,
  ThreadId,
} from "@t3tools/contracts";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as ProviderHost from "@t3tools/provider-core/server/ProviderHost";
import * as AdapterContract from "@t3tools/provider-testing/adapterContract";
import * as AdapterHarness from "@t3tools/provider-testing/adapterHarness";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as TestClock from "effect/testing/TestClock";

import {
  type CopilotFixtureOptions,
  FORK_THREAD_ID,
  INSTANCE_ID,
  IS_BRIDGE,
  makeCopilotFixture,
  MODEL,
  openCopilot,
  settle,
  shellCompleted,
  testLayer,
} from "./adapterFixture.ts";
import { GITHUB_COPILOT_PROVIDER } from "./capabilities.ts";
import { fakeSdkEvent, withEventId } from "./fakeCopilotSdkClient.ts";

/** Copilot answers each message as soon as it takes it. */
const makeAnswering = () => makeCopilotFixture({ answer: "Done." });

/** Copilot takes the message and leaves the turn open. */
const makeRunning = (options?: CopilotFixtureOptions) =>
  Effect.map(makeCopilotFixture(options), (fixture) => ({
    ...fixture,
    awaitTurnStarted: fixture.fake.message(1).pipe(Effect.andThen(settle)),
  }));

const makeFailing = (error: Record<string, unknown>) => () =>
  makeCopilotFixture({
    onSend: (_message, copilot) => copilot.emit(fakeSdkEvent("session.error", error)),
  });

AdapterContract.suite("GitHubCopilotAdapter", {
  driver: GITHUB_COPILOT_PROVIDER,
  defaultModel: MODEL,
  idle: makeAnswering,
  basicTurn: makeAnswering,
  multiTurn: makeAnswering,
  forkThread: makeAnswering,
  rollbackThread: makeAnswering,
  interruptTurn: () =>
    makeRunning({
      onAbort: (copilot) => {
        copilot.emit(fakeSdkEvent("assistant.idle", { aborted: true }));
        copilot.emit(fakeSdkEvent("session.idle", { aborted: true }));
      },
    }),
  runtimeRequest: Effect.fnUntraced(function* () {
    let answer: unknown;
    const fixture = yield* makeCopilotFixture({
      onSend: ({ messageId }, copilot) => {
        void Promise.resolve(
          copilot.sessionConfig().permissions!.onRequest!(
            { kind: "shell", toolCallId: "tool-1", fullCommandText: "make" } as PermissionRequest,
            { sessionId: "copilot-session-1", requestId: "request-1" },
          ),
        ).then((response) => {
          answer = response;
          copilot.answer(messageId, "Done.");
        });
      },
    });
    return {
      ...fixture,
      assertResponse: () => Effect.sync(() => assert.deepEqual(answer, { kind: "approve-once" })),
    };
  }),
  turnFailure: makeFailing({ errorType: "query", message: "The model is not available." }),
  usageLimitFailure: makeFailing({ errorType: "query", statusCode: 402, message: "No credits" }),
  transportCrashMidTurn: Effect.fnUntraced(function* () {
    const fixture = yield* makeRunning();
    return {
      ...fixture,
      triggerCrash: Effect.sync(() => fixture.fake.disconnect()).pipe(
        Effect.andThen(TestClock.adjust("10 seconds")),
      ),
    };
  }),
  hungOpen: Effect.fnUntraced(function* () {
    const hanging = yield* Deferred.make<void>();
    const { adapter } = yield* makeCopilotFixture({
      onCreate: () => {
        Deferred.doneUnsafe(hanging, Exit.void);
        return new Promise(() => undefined);
      },
    });
    return {
      adapter,
      awaitHanging: Deferred.await(hanging),
      timeoutAdvance: "60 seconds",
    };
  }),
  steerTurn: () =>
    makeRunning({
      onSend: ({ messageId, mode }, copilot) => {
        if (mode !== "immediate") return;
        copilot.read(messageId, "steering");
        copilot.answer("message-1", "Done.");
      },
    }),
});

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

  it.effect.skipIf(IS_BRIDGE)("keeps the message of a turn that failed", () =>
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

  it.effect.skipIf(IS_BRIDGE)("forks the last turn without what Copilot said by itself", () =>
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
const openStoredSession = Effect.fnUntraced(function* () {
  const { fake, adapter } = yield* makeCopilotFixture({ answer: "Done." });
  fake.remember(STORED_SESSION, STORED_HISTORY);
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

describe("GitHubCopilotAdapter requests", () => {
  // Copilot's managed policy, or leaving its sandbox, takes the answer from T3 Code: a person decides.
  it.effect.each([
    { runtimeMode: "approval-required", mayApprove: true, copilot: "manual", asks: true },
    { runtimeMode: "auto", mayApprove: true, copilot: "assisted", asks: true },
    { runtimeMode: "full-access", mayApprove: true, copilot: "manual", asks: false },
    { runtimeMode: "full-access", mayApprove: false, copilot: "manual", asks: true },
    { runtimeMode: "full-access", mayApprove: true, copilot: "manual", asks: false, plan: true },
  ] as const)(
    "a write in $runtimeMode asks the user: $asks (T3 Code may approve: $mayApprove)",
    ({ runtimeMode, mayApprove, copilot, asks, ...row }) =>
      Effect.gen(function* () {
        let answer: string | undefined;
        const { fake, harness, thread } = yield* openCopilot({
          onSend: ({ messageId }, copilot) => {
            const write = {
              kind: "write",
              toolCallId: "tool-1",
              fileName: "/repo/a.ts",
              diff: "+a = 1",
            };
            void Promise.resolve(
              copilot.sessionConfig().permissions!.onRequest!(write as PermissionRequest, {
                sessionId: "copilot-session-1",
                requestId: "request-1",
                hostAutoApprovalAllowed: mayApprove,
              }),
            ).then((response) => {
              answer = response.kind;
              copilot.answer(messageId, "Done.");
            });
          },
          open: { runtimeMode, interactionMode: "plan" in row ? "plan" : "default" },
        });
        const turn = yield* thread.startTurn("one");
        if (asks) {
          const { id: requestId } = yield* turn.awaitRequest();
          yield* turn.respond({ requestId, decision: "decline" });
        }
        yield* turn.awaitTerminal();
        assert.strictEqual(answer, asks ? "reject" : "approve-once");
        assert.lengthOf(harness.requests(), asks ? 1 : 0);
        assert.strictEqual(fake.sessionConfig().permissions?.mode, copilot);
        assert.strictEqual(fake.calls.includes("mode:plan"), "plan" in row);
      }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect("puts Copilot's question to the user and returns the answer", () =>
    Effect.gen(function* () {
      let answer: unknown;
      const { harness, thread } = yield* openCopilot({
        onSend: ({ messageId }, copilot) => {
          void Promise.resolve(
            copilot.sessionConfig().interaction!.onUserInputRequest!(
              { question: "Which color?", choices: ["red", "blue"], allowFreeform: true },
              { sessionId: "copilot-session-1" },
            ),
          ).then((response) => {
            answer = response;
            copilot.answer(messageId, "Done.");
          });
        },
      });
      const turn = yield* thread.startTurn("one");
      const { id: requestId } = yield* turn.awaitRequest();
      yield* turn.respond({ requestId, answers: { answer: "blue" } });
      yield* turn.awaitTerminal();
      const asked = harness
        .turnItems()
        .flatMap((item) => (item.type === "user_input_request" ? item.questions : []));
      assert.deepEqual(
        asked.map(({ question, options }) => [question, options.map(({ label }) => label)]),
        [["Which color?", ["red", "blue"]]],
      );
      assert.deepEqual(answer, { answer: "blue", wasFreeform: false });
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect("sends the images of a message to Copilot", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const host = yield* ProviderHost.ProviderHost;
      const image = {
        type: "image",
        id: ChatAttachmentId.make("shot"),
        name: "shot.png",
        mimeType: "image/png",
        sizeBytes: 2,
      } as const;
      yield* fileSystem.writeFileString(host.resolveAttachmentPath(image)!, "hi");
      const { fake, thread } = yield* openCopilot({ answer: "Done." });
      yield* thread.turn("one", { attachments: [image] });
      assert.deepEqual(fake.sent[0]?.attachments, [
        { type: "blob", data: "aGk=", mimeType: "image/png" },
      ]);
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );
});
