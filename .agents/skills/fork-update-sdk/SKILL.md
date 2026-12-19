---
name: fork-update-sdk
description: Check what is new in newer GitHub Copilot SDK releases, plan what the fork's Copilot provider must fix, integrate, add, change or adopt, and bump the SDK pin once the owner approves the plan. Use when the owner asks to "update to the newest SDK", "check the Copilot SDK" or similar. Not for T3 Code releases (fork-update-release). Fork-only; see FORK.md.
---

# Update to the newest SDK

Read `FORK.md` and `docs/fork/changes.md` first; "The SDK pin" there says why the pin matters. If a
T3 Code release is also pending, say so and ask whether to merge it first.

## 1. Find what changed

For each stable version after the pin, up to the newest
(`npm view @microsoft/copilot-sdk versions --json`; skip versions with a `-`):

- Release notes: `gh release view v<version> -R github/copilot-sdk`.
- Typings and CLI version:
  `npm diff --diff=@microsoft/copilot-sdk@<previous> --diff=@microsoft/copilot-sdk@<version> -- package.json dist/types.d.ts dist/generated/rpc.d.ts dist/generated/session-events.d.ts`.
  `git grep` changed or removed names in `packages/provider-copilot/src`.
- Behaviour the typings do not settle: the SDK's source and docs. If `FORK.local.md` names a local
  clone, pull it and read it at the version's tag.

## 2. Plan, then ask

In chat, one line per change, each sorted into:

- **fix:** breaks or changes something the provider uses.
- **integrate / adopt:** a new capability T3 Code already has a place for, such as an event the UI
  can show, an option Settings or the composer can carry, or a new approval kind.
- **add / change:** needs new UI or changes what users see. The owner decides.
- **decline:** no place for it in T3 Code, or not worth it. Give the reason.
- **n/a:** for other hosts, cloud tasks or telemetry.

Check "Declined" in `docs/fork/changes.md` first, so nothing is decided twice. Wait for the
owner's approval.

## 3. Implement and bump

1. The approved fixes and adoptions, with tests.
2. Set the new version in `packages/provider-copilot/package.json` and in the
   `@microsoft/copilot-sdk` entry of `third-party-licenses.config.json`; they must match.
3. Install. pnpm adds a young release to `minimumReleaseAgeExclude` in `pnpm-workspace.yaml`;
   keep that line and drop the previous version's. Commit the lockfile with the bump.
4. If the oldest CLI the SDK accepts changed, update the Copilot entry in
   `apps/server/src/provider/model-manifest.json`.
5. Record adopted behaviour as entries in `docs/fork/changes.md` and declined items under
   "Declined". The commit message lists what was fixed, adopted and declined.

## 4. Verify

Run `fork-verify-dry`, then offer `fork-verify-free` for the behaviour that changed.
