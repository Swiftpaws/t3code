# This fork: T3 Code with a first-party GitHub Copilot provider

`Swiftpaws/t3code` is a public, personal fork of `pingdotgg/t3code`. Its goal: the latest upstream
**stable release**, plus a GitHub Copilot provider that works as well as the built-in providers,
built as a Windows desktop app. The provider was started by `sensslen` (`sensslen/t3code`) and is
maintained here.

What the fork carries and why, the SDK policy, sources reviewed and known gaps are in
[docs/fork/changes.md](docs/fork/changes.md). Notes for one machine, if any, are in
`FORK.local.md`, which git ignores.

## Decisions

These override `AGENTS.md` where they differ.

- **The working branch only moves forward.** New releases are merged in. Never rebase, rebuild or
  force-push it: rebuilding replayed every commit, so the same conflicts came back each release.
- **The fork maintains its own provider.** sensslen's branch and other Copilot integrations are
  sources to learn from and port fixes from, never merged in. sensslen's follows upstream `main`,
  which runs ahead of stable releases.
- **Web and desktop only.** No mobile work for the Copilot provider.
- **Use the installed Copilot CLI.** Never ship Copilot's runtime in the app.
- **Everything runs when the owner asks.** The workflows below are started by hand. No pull
  request to any repository unless asked; work lands on the working branch. No CI on the fork.
- **Live verification spends Copilot requests.** Ask before `fork-verify-free` and
  `fork-verify-paid`.
- Keep explanations brief.

## Workflows

| The owner says                                       | Skill                 |
| ---------------------------------------------------- | --------------------- |
| "update to the newest release"                       | `fork-update-release` |
| "update to the newest SDK"                           | `fork-update-sdk`     |
| "research other Copilot integrations"                | `fork-research`       |
| "verify dry"                                         | `fork-verify-dry`     |
| "verify free"                                        | `fork-verify-free`    |
| "verify paid", final acceptance, build the installer | `fork-verify-paid`    |

`node scripts/fork-check.ts status` says whether a release, the SDK or sensslen's branch is newer.
Order when several are: release, then SDK, then verification.

## Branches

| Branch                                | What it is                                          |
| ------------------------------------- | --------------------------------------------------- |
| `feat/github-copilot-provider-stable` | Working branch and GitHub's default branch.         |
| `feat/github-copilot-provider`        | Reference copy of sensslen's branch. Never edit it. |
| `main`                                | Copy of upstream `main`. Not used for work.         |

The base is the newest release merged in (`fork-check.ts status`). `git diff <base> HEAD` is
everything the fork adds; `git log --first-parent` is its history.

## Fork-only files

Never include these in a pull request to another repository: `FORK.md`, `docs/fork/`, the fork
lines in `AGENTS.md`, `CLAUDE.md` and `.gitignore`, `.agents/skills/fork-*`,
`scripts/fork-check.ts`, `scripts/fork-mcp-fixture.mjs`, `scripts/fork-copilot-gaps.txt`,
`packages/provider-copilot/src/server/forkLive.ts`, and their entries in `knip.jsonc`.
