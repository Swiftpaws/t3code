import type { PermissionRequest } from "@microsoft/copilot-sdk";
import { assert, describe, it } from "@effect/vitest";
import {
  CheckpointId,
  type OrchestrationV2ProviderTurn,
  ProviderInstanceId,
  ThreadId,
} from "@t3tools/contracts";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as AdapterContract from "@t3tools/provider-testing/adapterContract";
import * as AdapterHarness from "@t3tools/provider-testing/adapterHarness";
import { resolveSelfInvocation } from "@t3tools/shared/nodeRuntime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as TestClock from "effect/testing/TestClock";

import { GitHubCopilotSettings } from "../settings.ts";
import { makeGitHubCopilotAdapter } from "./adapter.ts";
import { GITHUB_COPILOT_PROVIDER } from "./capabilities.ts";
import { makeCopilotSdkRuntime } from "./copilotSdkRuntime.ts";
import {
  fakeSdkEvent,
  type FakeSdkClientOptions,
  makeFakeSdkClient,
} from "./fakeCopilotSdkClient.ts";

const MODEL = "model-a";
const SETTINGS = Schema.decodeSync(GitHubCopilotSettings)({});

const makeFixture = Effect.fnUntraced(function* (options: FakeSdkClientOptions = {}) {
  const fake = makeFakeSdkClient(options);
  /** Open once the turn runs and a steer can join it. */
  const steerable = Deferred.makeUnsafe<void>();
  const adapter = yield* makeGitHubCopilotAdapter({
    instanceId: ProviderInstanceId.make("copilot-contract"),
    settings: SETTINGS,
    environment: {},
    fileSystem: yield* FileSystem.FileSystem,
    path: yield* Path.Path,
    selfInvocation: yield* resolveSelfInvocation(),
    makeRuntime: (input) =>
      makeCopilotSdkRuntime({
        ...input,
        onSteerable: (sessionId, isSteerable) => {
          input.onSteerable?.(sessionId, isSteerable);
          if (isSteerable) Deferred.doneUnsafe(steerable, Exit.void);
        },
        client: fake.client,
      }),
  });
  return { fake, adapter, awaitTurnStarted: Deferred.await(steerable) };
});

type Fixture = Effect.Success<ReturnType<typeof makeFixture>>;

/** Copilot answers each message as soon as it takes it. */
const makeAnswering = Effect.fnUntraced(function* () {
  let fixture: Fixture | undefined;
  fixture = yield* makeFixture({
    onSend: ({ messageId }) => fixture!.fake.answer(messageId, "Done."),
  });
  return fixture;
});

const makeFailing = (error: Record<string, unknown>) => () =>
  Effect.gen(function* () {
    let fixture: Fixture | undefined;
    fixture = yield* makeFixture({
      onSend: () => fixture!.fake.emit(fakeSdkEvent("session.error", error)),
    });
    return fixture;
  });

AdapterContract.suite("GitHubCopilotAdapter", {
  driver: GITHUB_COPILOT_PROVIDER,
  defaultModel: MODEL,
  idle: makeAnswering,
  basicTurn: makeAnswering,
  multiTurn: makeAnswering,
  forkThread: makeAnswering,
  rollbackThread: makeAnswering,
  interruptTurn: Effect.fnUntraced(function* () {
    let fixture: Fixture | undefined;
    fixture = yield* makeFixture({
      onAbort: () => {
        fixture!.fake.emit(fakeSdkEvent("assistant.idle", { aborted: true }));
        fixture!.fake.emit(fakeSdkEvent("session.idle", { aborted: true }));
      },
    });
    return fixture;
  }),
  runtimeRequest: Effect.fnUntraced(function* () {
    let answer: unknown;
    let fixture: Fixture | undefined;
    fixture = yield* makeFixture({
      onSend: ({ messageId }) => {
        const { fake } = fixture!;
        void Promise.resolve(
          fake.sessionConfig().permissions!.onRequest!(
            { kind: "shell", toolCallId: "tool-1", fullCommandText: "make" } as PermissionRequest,
            { sessionId: "copilot-session-1", requestId: "request-1" },
          ),
        ).then((response) => {
          answer = response;
          fake.answer(messageId, "Done.");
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
    const fixture = yield* makeFixture();
    return {
      ...fixture,
      triggerCrash: Effect.sync(() => fixture.fake.disconnect()).pipe(
        Effect.andThen(TestClock.adjust("10 seconds")),
      ),
    };
  }),
  hungOpen: Effect.fnUntraced(function* () {
    const hanging = yield* Deferred.make<void>();
    const { adapter } = yield* makeFixture({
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
  steerTurn: Effect.fnUntraced(function* () {
    let first: string | undefined;
    let fixture: Fixture | undefined;
    fixture = yield* makeFixture({
      onSend: ({ messageId, mode }) => {
        if (mode !== "immediate") {
          first = messageId;
          return;
        }
        fixture!.fake.emit(fakeSdkEvent("user.message", { messageId, delivery: "steering" }));
        fixture!.fake.answer(first!, "Done.");
      },
    });
    return fixture;
  }),
});

/** An open thread whose turns are answered at once, with what a rewind needs to name one. */
const openThread = Effect.fnUntraced(function* () {
  const { fake, adapter } = yield* makeAnswering();
  const harness = yield* AdapterHarness.open(adapter, { cwd: "/repo", model: MODEL });
  const thread = yield* harness.ensureThread();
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
  return { fake, harness, thread, turnOf, rewindTo, since };
});

const layer = AdapterHarness.testLayer();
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
    }).pipe(Effect.scoped, Effect.provide(layer)),
  );

  it.effect("refuses to rewind while a command it cannot stop still runs", () =>
    Effect.gen(function* () {
      const { fake, thread, turnOf, rewindTo } = yield* openThread();
      yield* thread.turn("one");
      yield* thread.turn("two");
      fake.runShells("dev-server");
      fake.refuseToStopTasks(true);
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

      fake.refuseToStopTasks(false);
      yield* rewindTo(turnOf(1));
      assert.include(fake.calls, "cancel-task:dev-server");
      assert.isTrue(fake.calls.some((call) => call.startsWith("truncate:")));
    }).pipe(Effect.scoped, Effect.provide(layer)),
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
    }).pipe(Effect.scoped, Effect.provide(layer)),
  );

  it.effect("starts a new session where the old one no longer has the turn", () =>
    Effect.gen(function* () {
      const { fake, thread, turnOf, rewindTo } = yield* openThread();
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
      yield* thread.turn("again");
      assert.include(lastSent(fake.calls), "<runtime_info>");
    }).pipe(Effect.scoped, Effect.provide(layer)),
  );

  it.effect("forks at a turn, and rewinds either thread without touching the other", () =>
    Effect.gen(function* () {
      const { fake, harness, thread, turnOf, rewindTo } = yield* openThread();
      yield* thread.turn("one");
      yield* thread.turn("two");
      const targetThreadId = ThreadId.make("thread:fork");
      const forkedThread = yield* thread.fork({
        targetThreadId,
        providerTurnId: turnOf(1).id,
      });
      assert.strictEqual(forkedThread.nativeThreadRef?.nativeId, "copilot-session-2");
      const texts = (sessionId: string) =>
        fake.historyOf(sessionId).filter(({ type }) => type === "user.message").length;
      assert.strictEqual(texts("copilot-session-2"), 1);

      const forked = yield* harness.ensureThread({
        threadId: targetThreadId,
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
    }).pipe(Effect.scoped, Effect.provide(layer)),
  );
});
