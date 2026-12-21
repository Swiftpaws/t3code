import * as NodeOS from "node:os";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- SDK config paths are resolved outside an Effect runtime.
import * as NodePath from "node:path";

import type { CopilotSdkSessionConfig } from "./copilotSdkClient.ts";

export function resolveCopilotEnvHome(
  env: NodeJS.ProcessEnv | undefined,
  platform: NodeJS.Platform,
): string | undefined {
  return (
    (platform === "win32" ? env?.USERPROFILE : undefined)?.trim() || env?.HOME?.trim() || undefined
  );
}

function resolveHostHome(fallbackHomeDir: () => string): string | undefined {
  try {
    return fallbackHomeDir().trim() || undefined;
  } catch {
    return undefined;
  }
}

export function resolveCopilotHomeDir(
  env: NodeJS.ProcessEnv | undefined = process.env,
  {
    // oxlint-disable-next-line t3code/no-global-process-runtime -- SDK config is resolved synchronously outside Effect.
    platform = process.platform,
    cwd = process.cwd(),
    fallbackHomeDir = NodeOS.homedir,
    path = NodePath,
  }: {
    readonly platform?: NodeJS.Platform;
    readonly cwd?: string;
    readonly fallbackHomeDir?: () => string;
    readonly path?: Pick<typeof NodePath, "join" | "resolve">;
  } = {},
): string | undefined {
  const override = env?.COPILOT_HOME;
  // Copilot takes COPILOT_HOME literally, without expanding `~`.
  if (override) return path.resolve(cwd, override);

  const home = resolveCopilotEnvHome(env, platform) ?? resolveHostHome(fallbackHomeDir);
  return home === undefined ? undefined : path.resolve(cwd, path.join(home, ".copilot"));
}

export function copilotTrustSessionConfig(
  trusted: boolean,
  copilotHome: string | undefined,
): Pick<
  CopilotSdkSessionConfig,
  "enableConfigDiscovery" | "hooks" | "instructions" | "skills" | "agents"
> {
  if (trusted) {
    return {
      enableConfigDiscovery: true,
      hooks: { enableRepositoryHooks: true, directories: [] },
      instructions: { skipCustomInstructions: false },
      skills: { enabled: true, directories: [] },
      agents: { directories: [] },
    };
  }
  const personalDir = (sub: string) =>
    copilotHome === undefined ? [] : [NodePath.join(copilotHome, sub)];
  return {
    enableConfigDiscovery: false,
    hooks: { enableRepositoryHooks: false, directories: personalDir("hooks") },
    instructions: { skipCustomInstructions: true },
    skills: { enabled: true, directories: personalDir("skills") },
    agents: { directories: personalDir("agents") },
  };
}

export function filterDiscoveredSkillsForTrust<S extends { readonly source: string }>(
  skills: ReadonlyArray<S>,
  trusted: boolean,
  copilotHome: string | undefined,
): ReadonlyArray<S> {
  return trusted
    ? skills
    : skills.filter(
        ({ source }) =>
          source === "builtin" || (source === "personal-copilot" && copilotHome !== undefined),
      );
}
