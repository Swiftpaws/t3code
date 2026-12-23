// oxlint-disable-next-line effecttsgo/node-builtin-import -- A loopback listener stands in for Copilot's own.
import * as NodeHttp from "node:http";
import type * as NodeNet from "node:net";

import { assert, it } from "@effect/vitest";
import type { OrchestrationV2ProviderThread } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Tracer from "effect/Tracer";
import * as TestClock from "effect/testing/TestClock";

import { makeCopilotMcpSignIn } from "./nativeMcpSignIn.ts";

const page = (redirect: string) =>
  `https://auth.test/authorize?state=s1&redirect_uri=${encodeURIComponent(redirect)}`;

const threadOf = (nativeId: string) =>
  ({ nativeThreadRef: { nativeId } }) as OrchestrationV2ProviderThread;

/** The server "tracker" in Copilot's session, and the listener Copilot waits for the browser on. */
const openTracker = Effect.gen(function* () {
  const copilot: { status: string | undefined; page: string | undefined } = {
    status: "needs-auth",
    page: undefined,
  };
  const requests: Array<string> = [];
  const listener = NodeHttp.createServer((request, response) => {
    requests.push(request.url ?? "");
    copilot.status = "connected";
    response.end();
  });
  yield* Effect.acquireRelease(
    Effect.callback<void>((resume) => {
      listener.listen(0, "127.0.0.1", () => resume(Effect.void));
    }),
    () => Effect.sync(() => listener.close()),
  );
  const redirect = `http://127.0.0.1:${(listener.address() as NodeNet.AddressInfo).port}/`;
  copilot.page = page(redirect);

  const openSession = () => ({
    sessionId: "session-1",
    mcp: {
      status: () => Effect.sync(() => copilot.status),
      signIn: () => Effect.sync(() => copilot.page),
    },
  });
  let session = openSession();
  const signIn = makeCopilotMcpSignIn(() => session);
  const target = { providerThread: threadOf("session-1"), server: "tracker" };
  return {
    copilot,
    requests,
    redirect,
    approved: `${redirect}?code=c1&state=s1`,
    start: signIn.start(target),
    /** What the user reads after pasting this address. */
    complete: (callbackUrl: string, nativeId = "session-1") =>
      signIn
        .complete({ ...target, providerThread: threadOf(nativeId), callbackUrl })
        .pipe(Effect.match({ onSuccess: () => "signed in", onFailure: ({ message }) => message })),
    reopen: () => {
      session = openSession();
    },
  };
});

it.effect("signs a server in through Copilot's own listener, once and untraced", () =>
  Effect.gen(function* () {
    const tracker = yield* openTracker;
    const traced: Array<string> = [];
    const tracer = Tracer.make({
      span: (options) => {
        traced.push(options.name);
        return new Tracer.NativeSpan(options);
      },
    });

    assert.deepEqual(yield* tracker.start, { authorizationUrl: page(tracker.redirect) });
    const [first, second] = yield* Effect.all(
      [tracker.complete(tracker.approved), tracker.complete(tracker.approved)],
      { concurrency: "unbounded" },
    ).pipe(Effect.withTracer(tracer));

    assert.strictEqual(first, "signed in");
    assert.include(second, "again");
    assert.deepEqual(tracker.requests, ["/?code=c1&state=s1"]);
    // The address holds the sign-in code, which a trace of the request would record.
    assert.deepEqual([...new Set(traced)], ["CopilotMcpSignIn.complete"]);
    assert.deepEqual(yield* tracker.start, { authorizationUrl: null });
  }).pipe(Effect.scoped),
);

it.effect("sends only this sign-in's address, while its session is open", () =>
  Effect.gen(function* () {
    const tracker = yield* openTracker;
    assert.include(yield* tracker.complete(tracker.approved), "again");

    yield* tracker.start;
    for (const other of [
      "http://127.0.0.1:1/?code=c1&state=s1",
      `${tracker.redirect}?code=c1&state=s2`,
      "http://elsewhere.test/?code=c1&state=s1",
    ]) {
      assert.include(yield* tracker.complete(other), "isn't from this sign-in");
    }
    assert.include(yield* tracker.complete(tracker.approved, "session-2"), "again");

    yield* tracker.start;
    yield* TestClock.adjust("11 minutes");
    assert.include(yield* tracker.complete(tracker.approved), "again");

    yield* tracker.start;
    tracker.reopen();
    assert.include(yield* tracker.complete(tracker.approved), "again");
    assert.isEmpty(tracker.requests);
  }).pipe(Effect.scoped),
);

it.effect("says why a server cannot be signed in", () =>
  Effect.gen(function* () {
    const tracker = yield* openTracker;
    const refusal = Effect.map(Effect.flip(tracker.start), ({ message }) => message);

    tracker.copilot.page = page("https://elsewhere.test/callback");
    assert.include(yield* refusal, "can't finish");
    // A server could add its own address beside Copilot's.
    tracker.copilot.page = `${page(tracker.redirect)}&redirect_uri=${encodeURIComponent("http://127.0.0.1:1/")}`;
    assert.include(yield* refusal, "can't finish");
    tracker.copilot.status = undefined;
    assert.include(yield* refusal, "does not load");

    tracker.copilot.status = "needs-auth";
    tracker.copilot.page = page(tracker.redirect);
    yield* tracker.start;
    // Connected by now with saved credentials, but the user said no.
    tracker.copilot.status = "connected";
    const denied = `${tracker.redirect}?error=access_denied&state=s1`;
    assert.include(yield* tracker.complete(denied), "didn't accept");
  }).pipe(Effect.scoped),
);
