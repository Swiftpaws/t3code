import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import type { Model } from "@microsoft/copilot-sdk";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as TestClock from "effect/testing/TestClock";

import { GitHubCopilotSettings } from "../settings.ts";
import {
  CopilotCliIncompatibleError,
  resolveQuotaResetDate,
  type CopilotSdkClient,
} from "./copilotSdkClient.ts";
import {
  checkGitHubCopilotProviderStatus,
  gitHubCopilotAuth,
  gitHubCopilotModels,
  gitHubCopilotSlashCommands,
  gitHubCopilotUsageLimits,
  readGitHubCopilotAccount,
} from "./status.ts";

const decodeSettings = Schema.decodeEffect(GitHubCopilotSettings);

const model = (overrides: Partial<Model>) =>
  ({ id: "m", name: "M", capabilities: {}, ...overrides }) as Model;

it("lists only usable models, each with its own reasoning levels and advertised Auto tiers", () => {
  const models = gitHubCopilotModels({
    models: [
      model({
        id: "fast",
        name: "Fast",
        supportedReasoningEfforts: ["low", "high"],
        defaultReasoningEffort: "high",
      }),
      model({ id: "auto", name: "Auto" }),
      model({ id: "plain", name: "Plain" }),
      model({ id: "blocked", policy: { state: "disabled", terms: "" } }),
    ],
    auto: {
      defaultTier: "balance",
      tiers: [
        {
          id: "balance",
          displayName: "Standard",
          description: "Balanced routing",
          type: "fusion",
          status: { enabled: true, pickerVisible: true },
        },
        {
          id: "hydrafusion",
          displayName: "High",
          description: "Higher capability",
          type: "fusion",
          status: { enabled: true },
        },
        {
          id: "hidden",
          displayName: "Hidden",
          description: "Not shown in picker",
          type: "fusion",
          status: { enabled: true, pickerVisible: false },
        },
        {
          id: "disabled",
          displayName: "Disabled",
          description: "Unavailable",
          type: "fusion",
          status: { enabled: false, pickerVisible: true },
        },
      ],
    },
  });

  assert.deepEqual(
    models.map((entry) => entry.slug),
    ["fast", "auto", "plain"],
  );
  const [descriptor] = models[0]?.capabilities?.optionDescriptors ?? [];
  assert.strictEqual(descriptor?.id, "reasoning_effort");
  const [autoTierDescriptor] = models[1]?.capabilities?.optionDescriptors ?? [];
  assert.strictEqual(autoTierDescriptor?.id, "auto_tier");
  assert.deepEqual(
    autoTierDescriptor?.type === "select"
      ? autoTierDescriptor.options.map((option) => ({
          id: option.id,
          label: option.label,
          isDefault: option.isDefault ?? false,
        }))
      : [],
    [
      { id: "balance", label: "Standard", isDefault: true },
      { id: "hydrafusion", label: "High", isDefault: false },
    ],
  );
  assert.deepEqual(models[2]?.capabilities?.optionDescriptors, []);
});

it("maps finite Copilot quota snapshots and skips unlimited entitlements", () => {
  const limits = gitHubCopilotUsageLimits(
    {
      quotaSnapshots: {
        chat: {
          isUnlimitedEntitlement: true,
          entitlementRequests: -1,
          usedRequests: 0,
          usageAllowedWithExhaustedQuota: true,
          remainingPercentage: 100,
          overage: 0,
          overageAllowedWithExhaustedQuota: false,
        },
        premium_interactions: {
          isUnlimitedEntitlement: false,
          entitlementRequests: 1000,
          usedRequests: 250,
          usageAllowedWithExhaustedQuota: false,
          remainingPercentage: 75,
          overage: 0,
          overageAllowedWithExhaustedQuota: false,
          resetDate: "2026-12-01T00:00:00.000Z",
        },
      },
    },
    "2026-11-15T12:00:00.000Z",
  );

  assert.deepEqual(limits.windows, [
    {
      id: "premium_interactions",
      kind: "monthly",
      label: "Premium requests",
      usedPercent: 25,
      resetsAt: "2026-12-01T00:00:00.000Z",
      windowDurationMins: 30 * 24 * 60,
    },
  ]);
});

it("recovers account quota reset date when getQuota leaks snapshot timestamp_utc", () => {
  assert.strictEqual(
    resolveQuotaResetDate({
      entryResetDate: "2026-12-01T09:53:31.770Z",
      snapshotTimestamp: "2026-12-01T09:53:31.770Z",
      accountResetDate: "2027-01-01T00:00:00.000Z",
      nowMs: Date.parse("2026-12-01T09:57:00.000Z"),
    }),
    "2027-01-01T00:00:00.000Z",
  );
  assert.strictEqual(
    resolveQuotaResetDate({
      entryResetDate: "2026-12-08T00:00:00.000Z",
      snapshotTimestamp: "2026-12-01T09:53:31.770Z",
      accountResetDate: "2027-01-01T00:00:00.000Z",
      nowMs: Date.parse("2026-12-01T09:57:00.000Z"),
    }),
    "2026-12-08T00:00:00.000Z",
  );
});

it("keeps one /compact, since T3 runs compaction itself", () => {
  const commands = gitHubCopilotSlashCommands([
    { name: "compact", description: "Copilot's" },
    { name: "usage", description: "Show usage" },
  ]);

  assert.deepEqual(
    commands.map((command) => command.name),
    ["compact", "usage"],
  );
});

it("reports the signed-in account", () => {
  assert.deepEqual(gitHubCopilotAuth({ isAuthenticated: true, login: "octocat" }), {
    status: "authenticated",
    label: "octocat",
  });
  assert.deepEqual(gitHubCopilotAuth({ isAuthenticated: false }), { status: "unauthenticated" });
});

const probeClient = (overrides: Partial<CopilotSdkClient>) =>
  ({
    start: async () => undefined,
    authStatus: async () => ({ isAuthenticated: false }),
    stop: async () => undefined,
    forceStop: async () => undefined,
    ...overrides,
  }) as CopilotSdkClient;

it.effect("force stops a CLI that never finishes its handshake", () =>
  Effect.gen(function* () {
    let forced = false;
    const probe = yield* readGitHubCopilotAccount(
      probeClient({
        start: () => new Promise(() => undefined),
        forceStop: async () => {
          forced = true;
        },
      }),
    ).pipe(Effect.forkChild);

    yield* TestClock.adjust("30 seconds");

    assert.isTrue(Option.isNone(yield* Fiber.join(probe)));
    assert.isTrue(forced);
  }),
);

it.effect("force stops a CLI that will not shut down", () =>
  Effect.gen(function* () {
    let forced = false;
    const stopping = yield* Deferred.make<void>();
    const probe = yield* readGitHubCopilotAccount(
      probeClient({
        stop: () => {
          Deferred.doneUnsafe(stopping, Exit.void);
          return new Promise(() => undefined);
        },
        forceStop: async () => {
          forced = true;
        },
      }),
    ).pipe(Effect.forkChild);

    yield* Deferred.await(stopping);
    yield* TestClock.adjust("2 seconds");

    assert.isTrue(Option.isSome(yield* Fiber.join(probe)));
    assert.isTrue(forced);
  }),
);

// regression: an incompatible CLI showed a generic account error in Settings
it.effect("tells Settings which side to update when the CLI is incompatible", () =>
  Effect.gen(function* () {
    const incompatible = new CopilotCliIncompatibleError({ outdated: "t3code", cause: "mismatch" });
    // Any binary that answers `--version` gets the check as far as the SDK.
    const settings = yield* decodeSettings({
      enabled: true,
      binaryPath: process.execPath,
    });
    const status = yield* checkGitHubCopilotProviderStatus(settings, {}, () =>
      probeClient({
        start: async () => {
          throw incompatible;
        },
      }),
    );

    assert.strictEqual(status.status, "error");
    assert.strictEqual(status.message, incompatible.message);
  }).pipe(Effect.provide(NodeServices.layer)),
);
