import { GitHubCopilotSettings } from "../settings.ts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import { acpSelectionTransition } from "@t3tools/provider-core/server/selectionTransition";
import * as ProviderHost from "@t3tools/provider-core/server/ProviderHost";
import * as ProviderLatestVersions from "@t3tools/provider-core/server/ProviderLatestVersions";
import * as HttpClient from "effect/http/HttpClient";
import {
  defaultProviderContinuationIdentity,
  type ProviderDriver,
  type ProviderInstance,
} from "@t3tools/provider-core/server/driver";
import { ProviderDriverError } from "@t3tools/provider-core/server/errors";
import { mergeProviderInstanceEnvironment } from "@t3tools/provider-core/server/instanceEnvironment";
import { withInstanceIdentity } from "@t3tools/provider-core/server/instanceIdentity";
import {
  makeLazyProviderAdapter,
  makeLazyProviderTextGeneration,
} from "@t3tools/provider-core/server/lazyAdapter";
import {
  makeCachedProviderMaintenanceResolution,
  makePackageManagedProviderMaintenanceResolver,
  resolveProviderMaintenanceCapabilitiesEffect,
} from "@t3tools/provider-core/server/maintenanceResolver";
import { makeManagedServerProvider } from "@t3tools/provider-core/server/managedProvider";
import { expandHomePath } from "@t3tools/provider-core/server/pathExpansion";
import {
  haveProviderSnapshotSettingsChanged,
  makeProviderSnapshotSettingsSource,
  type ProviderSnapshotSettings,
} from "@t3tools/provider-core/server/snapshotSettings";
import type { GitHubCopilotAdapterDriverEnv } from "./adapter.ts";
import { GITHUB_COPILOT_PROVIDER, GitHubCopilotProviderCapabilities } from "./capabilities.ts";
import {
  buildInitialGitHubCopilotProviderSnapshot,
  checkGitHubCopilotProviderStatus,
  checkGitHubCopilotSkills,
  checkGitHubCopilotUsageLimits,
  enrichGitHubCopilotSnapshot,
} from "./status.ts";
import { gitHubCopilotUsageReader } from "./usage.ts";

const DRIVER_KIND = GITHUB_COPILOT_PROVIDER;
const decodeSettings = Schema.decodeSync(GitHubCopilotSettings);
// SDK sessions never update the CLI, and `copilot update` only updates the copy the interactive CLI
// downloads for itself, so the update goes through the package manager that installed Copilot.
const UPDATE = makePackageManagedProviderMaintenanceResolver({
  provider: DRIVER_KIND,
  npmPackageName: "@github/copilot",
  nativeUpdate: null,
});

export type GitHubCopilotDriverEnv =
  | GitHubCopilotAdapterDriverEnv
  | ChildProcessSpawner.ChildProcessSpawner
  | SecureRandom.SecureRandom
  | HttpClient.HttpClient
  | ProviderLatestVersions.ProviderLatestVersions
  | ProviderHost.ProviderHost;

export const GitHubCopilotDriver: ProviderDriver<
  GitHubCopilotSettings,
  GitHubCopilotDriverEnv,
  Path.Path
> = {
  driverKind: DRIVER_KIND,
  metadata: {
    displayName: "GitHub Copilot",
    supportsMultipleInstances: true,
  },
  configSchema: GitHubCopilotSettings,
  defaultConfig: (): GitHubCopilotSettings => decodeSettings({}),
  usage: gitHubCopilotUsageReader,
  create: Effect.fn("GitHubCopilotDriver.create")(function* ({
    instanceId,
    displayName,
    accentColor,
    environment,
    enabled,
    config,
  }) {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const processEnv = yield* mergeProviderInstanceEnvironment(
      environment,
      yield* HostProcess.Environment,
    );
    const continuationIdentity = defaultProviderContinuationIdentity({
      driverKind: DRIVER_KIND,
      instanceId,
    });
    const stampIdentity = withInstanceIdentity({
      instanceId,
      driverKind: DRIVER_KIND,
      displayName,
      accentColor,
      continuationGroupKey: continuationIdentity.continuationKey,
    });
    const effectiveConfig = {
      ...config,
      enabled,
      binaryPath: expandHomePath(config.binaryPath, yield* HostProcess.HomeDirectory),
    } satisfies GitHubCopilotSettings;
    const host = yield* ProviderHost.ProviderHost;
    const httpClient = yield* HttpClient.HttpClient;
    const latestVersions = yield* ProviderLatestVersions.ProviderLatestVersions;
    const resolveMaintenance = yield* makeCachedProviderMaintenanceResolution(
      resolveProviderMaintenanceCapabilitiesEffect(UPDATE, {
        binaryPath: effectiveConfig.binaryPath,
        env: processEnv,
        npmCacheDir: path.join(host.paths.providerStatusCacheDir, "npm"),
      }).pipe(
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
        Effect.provideService(FileSystem.FileSystem, fileSystem),
        Effect.provideService(Path.Path, path),
      ),
    );
    const snapshotSettings = yield* makeProviderSnapshotSettingsSource(effectiveConfig);
    const snapshot = yield* makeManagedServerProvider<
      ProviderSnapshotSettings<GitHubCopilotSettings>
    >({
      resolveMaintenance,
      getSettings: snapshotSettings.getSettings,
      streamSettings: snapshotSettings.streamSettings,
      haveSettingsChanged: haveProviderSnapshotSettingsChanged,
      initialSnapshot: (settings) =>
        buildInitialGitHubCopilotProviderSnapshot(settings.provider).pipe(
          Effect.map(stampIdentity),
        ),
      checkProvider: checkGitHubCopilotProviderStatus(
        effectiveConfig,
        processEnv,
        host.compatibility,
      ).pipe(
        Effect.map(stampIdentity),
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
        Effect.provideService(FileSystem.FileSystem, fileSystem),
        Effect.provideService(Path.Path, path),
      ),
      checkUsageLimits: checkGitHubCopilotUsageLimits(effectiveConfig, processEnv).pipe(
        Effect.provideService(FileSystem.FileSystem, fileSystem),
        Effect.provideService(Path.Path, path),
      ),
      // A read that failed or timed out says nothing about the account, so it is soon tried again.
      retryCheckSoon: (provider) =>
        provider.enabled && provider.status === "warning" && provider.auth.status === "unknown",
      recoverUsageOnInterval: true,
      awaitEnrichmentOnRefresh: true,
      enrichSnapshot: ({ settings, snapshot: currentSnapshot, publishSnapshot }) =>
        resolveMaintenance().pipe(
          Effect.flatMap((maintenanceCapabilities) =>
            enrichGitHubCopilotSnapshot({
              snapshot: currentSnapshot,
              maintenanceCapabilities,
              enableProviderUpdateChecks: settings.enableProviderUpdateChecks,
              publishSnapshot,
            }),
          ),
          Effect.provideService(HttpClient.HttpClient, httpClient),
          Effect.provideService(ProviderLatestVersions.ProviderLatestVersions, latestVersions),
        ),
    }).pipe(
      Effect.mapError(
        (cause) =>
          new ProviderDriverError({
            driver: DRIVER_KIND,
            instanceId,
            // The cause keeps the failure; the detail reaches the snapshot, so it stays fixed.
            detail: "Failed to build GitHub Copilot snapshot.",
            cause,
          }),
      ),
    );

    const orchestrationAdapter = yield* makeLazyProviderAdapter({
      instanceId,
      driver: DRIVER_KIND,
      getCapabilities: () => Effect.succeed(GitHubCopilotProviderCapabilities),
      planSelectionTransition: (transition) => Effect.succeed(acpSelectionTransition(transition)),
      loadModule: () => import("./adapter.ts"),
      create: ({ GitHubCopilotAdapterDriver }) =>
        GitHubCopilotAdapterDriver.create({
          instanceId,
          displayName,
          accentColor,
          environment,
          enabled,
          config: effectiveConfig,
        }),
    });
    const textGeneration = yield* makeLazyProviderTextGeneration({
      driver: DRIVER_KIND,
      load: Effect.promise(() => import("./textGeneration.ts")).pipe(
        Effect.map(({ makeGitHubCopilotTextGeneration }) =>
          makeGitHubCopilotTextGeneration({
            settings: effectiveConfig,
            environment: processEnv,
            fileSystem,
            path,
          }),
        ),
      ),
    });

    return {
      instanceId,
      driverKind: DRIVER_KIND,
      continuationIdentity,
      displayName,
      accentColor,
      enabled,
      snapshot,
      snapshotForCwd: (cwd) =>
        !effectiveConfig.enabled
          ? snapshot.getSnapshot
          : Effect.gen(function* () {
              const machineSnapshot = yield* snapshot.getSnapshot;
              if (machineSnapshot.status === "error") return machineSnapshot;
              // An empty list would be kept for minutes, so before a check succeeds there is none.
              if (machineSnapshot.auth.status !== "authenticated") {
                return yield* new ProviderDriverError({
                  driver: DRIVER_KIND,
                  instanceId,
                  detail: "GitHub Copilot has not been read yet.",
                });
              }
              const skills = yield* checkGitHubCopilotSkills(effectiveConfig, processEnv, cwd).pipe(
                Effect.provideService(FileSystem.FileSystem, fileSystem),
                Effect.provideService(Path.Path, path),
                Effect.mapError(
                  (cause) =>
                    new ProviderDriverError({
                      driver: DRIVER_KIND,
                      instanceId,
                      detail: `Failed to discover GitHub Copilot skills for '${cwd}'`,
                      cause,
                    }),
                ),
              );
              return { ...machineSnapshot, skills };
            }),
      orchestrationAdapter,
      textGeneration,
    } satisfies ProviderInstance;
  }),
};
