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

- **Upstream could take the provider over at any time.** It is a surgical addition at upstream's
  quality, built like any other first-party provider.
- **Copilot comes first.** What Copilot needs or benefits from is reason enough to change shared
  code. Keep each such edit small, keep every other provider working, and give its reason in
  `docs/fork/changes.md`.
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

| The owner says                                         | Skill                 |
| ------------------------------------------------------ | --------------------- |
| "update to the newest release"                         | `fork-update-release` |
| "update to the newest SDK"                             | `fork-update-sdk`     |
| "research other Copilot integrations"                  | `fork-research`       |
| "verify dry"                                           | `fork-verify-dry`     |
| "verify free"                                          | `fork-verify-free`    |
| "verify paid", final acceptance; "build the installer" | `fork-verify-paid`    |

`node scripts/fork-check.ts status` says whether a release, the SDK or sensslen's branch is newer.
Order when several are: release, then SDK, then verification.

## Branches

| Branch                                | What it is                                          |
| ------------------------------------- | --------------------------------------------------- |
| `feat/github-copilot-provider-stable` | Working branch and GitHub's default branch.         |
| `feat/copilot-native-adapter`         | Rebuilds the provider on its own adapter, not ACP.  |
| `feat/github-copilot-provider`        | Reference copy of sensslen's branch. Never edit it. |
| `main`                                | Copy of upstream `main`. Not used for work.         |

The base is the newest release merged in (`fork-check.ts status`). `git diff <base> HEAD` is
everything the fork adds; `git log --first-parent` is its history.

## Fork-only files

Never in a pull request to another repository: anything named `fork*` in any case, `docs/fork/`,
`README.md`, the fork lines in `AGENTS.md`, `CLAUDE.md`, `.gitignore` and `knip.jsonc`, the build
commit in Settings (`branding.ts`, `AboutVersionTitle.tsx`, `settingsSearch.ts`, `vite.config.ts`
and `src/vite-env.d.ts` in `apps/web`), and the version bumps in the desktop, server, web and
contracts `package.json`.
