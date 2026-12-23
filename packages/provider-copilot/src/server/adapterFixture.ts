import type { PermissionRequest } from "@microsoft/copilot-sdk";
import { ProviderInstanceId, ThreadId } from "@t3tools/contracts";
import type * as ProviderContinuationRequests from "@t3tools/provider-core/server/ProviderContinuationRequests";
import * as AdapterHarness from "@t3tools/provider-testing/adapterHarness";
import { resolveSelfInvocation } from "@t3tools/shared/nodeRuntime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import { GitHubCopilotSettings } from "../settings.ts";
import { makeGitHubCopilotAdapter as makeBridgeAdapter } from "./adapter.ts";
import { makeCopilotSdkRuntime } from "./copilotSdkRuntime.ts";
import {
  type FakeCopilotVoice,
  fakeSdkEvent,
  type FakeSdkClientOptions,
  makeFakeSdkClient,
  withEventId,
} from "./fakeCopilotSdkClient.ts";
import { makeGitHubCopilotAdapter } from "./nativeAdapter.ts";

export const MODEL = "model-a";
export const INSTANCE_ID = ProviderInstanceId.make("copilot-test");
/** The ACP bridge. Skips the tests of what only the native adapter gets right; goes with it. */
export const IS_BRIDGE = process.env.T3_COPILOT_ADAPTER !== "native";
const SETTINGS = Schema.decodeSync(GitHubCopilotSettings)({});

export interface CopilotFixtureOptions extends FakeSdkClientOptions {
  /** Copilot answers every message with this text as soon as it takes it. */
  readonly answer?: string;
  readonly open?: AdapterHarness.OpenHarnessOptions;
}

/**
 * Ends once the adapter is done with what Copilot said so far, unless it waits for something. Each
 * hop from one fiber to the next takes a macrotask; no path through the adapter has this many.
 */
export const settle = Effect.promise(async () => {
  for (let hop = 0; hop < 20; hop += 1) {
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
});

/** The adapter over a Copilot in memory. */
export const makeCopilotFixture = Effect.fnUntraced(function* (
  options: CopilotFixtureOptions = {},
) {
  const { answer } = options;
  const fake = makeFakeSdkClient({
    ...(answer === undefined
      ? {}
      : { onSend: ({ messageId }, copilot) => copilot.answer(messageId, answer) }),
    ...options,
  });
  const offers: Array<ProviderContinuationRequests.ProviderContinuationRequest> = [];
  const environments: Array<NodeJS.ProcessEnv> = [];
  const common = {
    instanceId: INSTANCE_ID,
    settings: SETTINGS,
    environment: {},
    continuationRequests: {
      offer: (request: ProviderContinuationRequests.ProviderContinuationRequest) =>
        Effect.sync(() => void offers.push(request)),
    },
  };
  const adapter = yield* IS_BRIDGE
    ? makeBridgeAdapter({
        ...common,
        fileSystem: yield* FileSystem.FileSystem,
        path: yield* Path.Path,
        selfInvocation: yield* resolveSelfInvocation(),
        makeRuntime: (input) => makeCopilotSdkRuntime({ ...input, client: fake.client }),
      })
    : makeGitHubCopilotAdapter({
        ...common,
        makeClient: (environment) => {
          environments.push(environment);
          return fake.client;
        },
      });
  return { fake, adapter, offers, environments };
});

/** An open thread, with what most tests do to Copilot and to a turn. */
export const openCopilot = Effect.fnUntraced(function* (options: CopilotFixtureOptions = {}) {
  const { fake, adapter, offers, environments } = yield* makeCopilotFixture(options);
  const harness = yield* AdapterHarness.open(adapter, {
    cwd: "/repo",
    model: MODEL,
    ...options.open,
  });
  yield* Effect.addFinalizer(() => Effect.orDie(harness.assertCanonicalInvariants()));
  const thread = yield* harness.ensureThread();

  /** Starts a turn and waits until Copilot has read its message. */
  const begin = Effect.fnUntraced(function* (
    text: string,
    turnOptions?: AdapterHarness.StartTurnOptions,
  ) {
    const number = fake.sent.length + 1;
    const turn = yield* thread.startTurn(text, turnOptions);
    const { messageId } = yield* fake.message(number);
    fake.read(messageId);
    yield* settle;
    return { ...turn, copilotMessageId: messageId };
  });

  /** A reply with an end a rewind can name. It leaves the session busy while commands run. */
  const say = (text: string, { idle = false } = {}) => {
    const messageId = `reply:${text}`;
    fake.emit(fakeSdkEvent("assistant.message_delta", { messageId, deltaContent: text }));
    fake.emit(fakeSdkEvent("assistant.message", { messageId, content: text }));
    fake.emit(withEventId(`end:${text}`, fakeSdkEvent("assistant.turn_end")));
    fake.emit(fakeSdkEvent("assistant.idle"));
    if (idle) fake.emit(fakeSdkEvent("session.idle"));
  };

  /** What Copilot asks before it acts; resolves to the answer it gets. */
  const ask = (
    request: { readonly kind: string; readonly toolCallId: string } & Record<string, unknown>,
    invocation: Record<string, unknown> = {},
  ) =>
    Promise.resolve(
      fake.sessionConfig().permissions!.onRequest!(request as unknown as PermissionRequest, {
        sessionId: thread.currentProviderThread().nativeThreadRef?.nativeId ?? "",
        requestId: `request:${request.toolCallId}`,
        hostAutoApprovalAllowed: true,
        ...invocation,
      }),
    );

  /** The approval card with this prompt, once the user can see and answer it. */
  const card = Effect.fnUntraced(function* (prompt: string) {
    const { turnItem } = yield* harness.awaitEventOf(
      "turn_item.updated",
      ({ turnItem: item }) => item.type === "approval_request" && item.prompt === prompt,
      `the card "${prompt}"`,
    );
    if (turnItem.type !== "approval_request") return yield* Effect.die("not an approval card");
    yield* harness.awaitRequest(({ id }) => id === turnItem.requestId);
    return turnItem;
  });

  /** Ends once the adapter has got past what Copilot sent so far: only then it lists commands. */
  const caughtUp = Effect.suspend(() => {
    const listing = fake.hold("commands");
    fake.emit(fakeSdkEvent("commands.changed"));
    listing.release();
    return Effect.promise(() => listing.entered).pipe(Effect.andThen(settle));
  });

  return {
    fake,
    adapter,
    offers,
    environments,
    harness,
    thread,
    begin,
    say,
    ask,
    card,
    caughtUp,
  };
});

/** `onAbort` of a Copilot that stops at once. */
export const stopsAtOnce = (copilot: FakeCopilotVoice) => {
  copilot.emit(fakeSdkEvent("assistant.idle", { aborted: true }));
  copilot.emit(fakeSdkEvent("session.idle", { aborted: true }));
};

/** A command that ended after the reply that started it, which has Copilot speak up again. */
export const shellCompleted = (shellId: string, description = "Build", exitCode = 0) =>
  fakeSdkEvent("system.notification", {
    content: "",
    kind: { type: "shell_completed", shellId, exitCode, description },
  });

export const FORK_THREAD_ID = ThreadId.make("thread:fork");

export const testLayer = AdapterHarness.testLayer();
