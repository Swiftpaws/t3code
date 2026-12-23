import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as TestClock from "effect/testing/TestClock";

import { openCopilot, settle, testLayer } from "./adapterFixture.ts";
import { fakeSdkEvent as event } from "./fakeCopilotSdkClient.ts";

const shell = (toolCallId: string) => ({ kind: "shell", toolCallId, fullCommandText: toolCallId });

describe("GitHubCopilotAdapter approvals", () => {
  // The verdict of Copilot's own review, and whether managed policy keeps T3 Code out of it.
  it.effect.each([
    { review: "none", managed: false, asks: true },
    { review: "requireApproval", managed: false, asks: true },
    { review: "failed", managed: false, asks: true },
    { review: "approve", managed: true, asks: true },
    { review: "approve", managed: false, asks: false },
    { review: "accepted", managed: true, asks: false },
  ] as const)("in Assisted, a review of $review (managed: $managed) asks: $asks", (row) =>
    Effect.gen(function* () {
      const { begin, ask, card, say } = yield* openCopilot({ open: { runtimeMode: "auto" } });
      const turn = yield* begin("go");
      const answer = ask(shell("rm x"), {
        hostAutoApprovalAllowed: !row.managed,
        canAcceptAssistedApproval: row.review === "accepted",
        ...(row.review === "failed"
          ? { assistedApprovalAssessment: { status: "failed", reason: "timeout" } }
          : row.review === "none" || row.review === "accepted"
            ? {}
            : { assistedApprovalAssessment: { status: "completed", recommendation: row.review } }),
      });
      if (row.asks) {
        const { requestId, options } = yield* card("rm x");
        assert.deepEqual(
          options?.map(({ decision }) => decision),
          ["cancel", "decline", "accept"],
        );
        yield* turn.respond({ requestId, decision: "decline", feedback: "use pnpm instead" });
      }
      assert.deepEqual(
        yield* Effect.promise(() => answer),
        row.asks ? { kind: "reject", feedback: "use pnpm instead" } : { kind: "approve-once" },
      );
      say("Done.", { idle: true });
      yield* turn.awaitTerminal();
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect("closes only the card Copilot settled itself", () =>
    Effect.gen(function* () {
      const { fake, harness, begin, ask, card, say } = yield* openCopilot();
      const turn = yield* begin("go");
      const kept = ask(shell("kept"));
      const settled = ask(shell("settled"));
      const { requestId: keptId } = yield* card("kept");
      const { requestId: settledId } = yield* card("settled");
      fake.emit(event("permission.completed", { requestId: "request:settled" }));
      assert.deepEqual(yield* Effect.promise(() => settled), { kind: "no-result" });
      yield* harness.awaitEventOf(
        "runtime_request.updated",
        ({ runtimeRequest }) =>
          runtimeRequest.id === settledId && runtimeRequest.status === "cancelled",
      );
      yield* turn.respond({ requestId: settledId, decision: "decline" }).pipe(Effect.flip);
      yield* turn.respond({ requestId: keptId, decision: "accept" });
      assert.deepEqual(yield* Effect.promise(() => kept), { kind: "approve-once" });
      assert.notInclude(fake.calls, "abort");
      say("Done.", { idle: true });
      assert.strictEqual((yield* turn.awaitTerminal()).status, "completed");
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect("ends the turn, its other cards and later messages on Cancel", () =>
    Effect.gen(function* () {
      const { fake, harness, begin, ask, card } = yield* openCopilot();
      const turn = yield* begin("go");
      const answers = [ask(shell("first")), ask(shell("second"))];
      const { requestId } = yield* card("first");
      yield* card("second");
      yield* turn.respond({ requestId, decision: "cancel" });
      for (const answer of answers) yield* Effect.promise(() => answer);
      const late = yield* turn.steer("wait").pipe(Effect.flip);
      assert.strictEqual(late._tag, "ProviderAdapterSteerDeclinedError");
      yield* settle;
      // With only background agents left, this is the last event Copilot sends.
      fake.emit(event("assistant.idle", { aborted: true }));
      yield* settle;
      yield* TestClock.adjust("5 seconds");
      const terminal = yield* turn.awaitTerminal();
      assert.strictEqual(
        terminal.status === "interrupted" ? terminal.reason : terminal.status,
        "Stopped by user",
      );
      const open = harness
        .requests()
        .filter(({ id, status }) => id !== requestId && status === "pending");
      assert.deepEqual(open, []);
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );
});
