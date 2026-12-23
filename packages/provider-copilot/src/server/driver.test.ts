import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it, vi } from "@effect/vitest";
import { CopilotClient } from "@microsoft/copilot-sdk";
import { DEFAULT_SERVER_SETTINGS, ProviderInstanceId } from "@t3tools/contracts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as ProviderEventLoggers from "@t3tools/provider-core/server/ProviderEventLoggers";
import * as ProviderLatestVersions from "@t3tools/provider-core/server/ProviderLatestVersions";
import * as TestProviderHost from "@t3tools/provider-testing/TestProviderHost";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Stream from "effect/Stream";
import * as HttpClient from "effect/http/HttpClient";
import * as TestClock from "effect/testing/TestClock";

import { GitHubCopilotDriver } from "./driver.ts";

const layer = Layer.mergeAll(
  TestProviderHost.layer({
    settings: { ...DEFAULT_SERVER_SETTINGS, enableProviderUpdateChecks: false },
  }),
  IdAllocator.layer,
  McpProviderSessions.layer,
  ProviderLatestVersions.layer,
  Layer.succeed(
    ProviderEventLoggers.ProviderEventLoggers,
    ProviderEventLoggers.NoOpProviderEventLoggers,
  ),
  Layer.succeed(
    HttpClient.HttpClient,
    HttpClient.make(() => Effect.die("Unexpected HTTP request")),
  ),
).pipe(Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)));

it.effect("soon tries a failed account read again, and lists no project's skills before", () =>
  Effect.gen(function* () {
    const path = yield* Path.Path;
    using start = vi
      .spyOn(CopilotClient.prototype, "start")
      .mockRejectedValue(new Error("offline"));
    using _auth = vi
      .spyOn(CopilotClient.prototype, "getAuthStatus")
      .mockResolvedValue({ isAuthenticated: true });
    using _trust = vi
      .spyOn(CopilotClient.prototype, "createSession")
      .mockRejectedValue(new Error("unavailable"));
    using _rpc = vi.spyOn(CopilotClient.prototype, "rpc", "get").mockReturnValue({
      models: { list: async () => ({ models: [] }) },
      commands: { list: async () => ({ commands: [] }) },
      account: {
        getQuota: async () => ({ quotaSnapshots: {} }),
        getCurrentAuth: async () => ({}),
      },
      skills: {
        discover: async () => ({
          skills: [{ name: "review", description: "", source: "personal-copilot", path: "/skill" }],
        }),
      },
    } as unknown as CopilotClient["rpc"]);
    const instance = yield* GitHubCopilotDriver.create({
      instanceId: ProviderInstanceId.make("copilot-test"),
      displayName: undefined,
      environment: [],
      enabled: true,
      usageAccess: Effect.succeed(true),
      // Any program that answers `--version` stands in for the CLI.
      config: {
        ...GitHubCopilotDriver.defaultConfig(),
        binaryPath: `~/${path.basename(process.execPath)}`,
      },
    }).pipe(Effect.provideService(HostProcess.HomeDirectory, path.dirname(process.execPath)));
    const readProject = instance.snapshotForCwd!("/repo");
    const nextStatus = Stream.take(instance.snapshot.streamChanges, 1).pipe(
      Stream.runDrain,
      Effect.andThen(instance.snapshot.getSnapshot),
      Effect.map(({ status, auth }) => [status, auth.status]),
    );

    assert.deepEqual(yield* nextStatus, ["warning", "unknown"]);
    // An empty list here would be kept for minutes.
    assert.strictEqual((yield* Effect.flip(readProject))._tag, "ProviderDriverError");

    start.mockResolvedValue(undefined);
    yield* TestClock.adjust("30 seconds");
    assert.deepEqual(yield* nextStatus, ["ready", "authenticated"]);
    assert.deepEqual(
      (yield* readProject).skills.map(({ name }) => name),
      ["review"],
    );
  }).pipe(Effect.scoped, Effect.provide(layer)),
);
