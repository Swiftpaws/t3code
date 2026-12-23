import type { PermissionRequest } from "@microsoft/copilot-sdk";
import { assert } from "@effect/vitest";
import * as AdapterContract from "@t3tools/provider-testing/adapterContract";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as TestClock from "effect/testing/TestClock";

import { type CopilotFixtureOptions, makeCopilotFixture, MODEL, settle } from "./adapterFixture.ts";
import { GITHUB_COPILOT_PROVIDER } from "./capabilities.ts";
import { fakeSdkEvent } from "./fakeCopilotSdkClient.ts";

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
