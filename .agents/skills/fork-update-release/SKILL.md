---
name: fork-update-release
description: Merge the newest T3 Code stable release into this fork's working branch. Use when the owner asks to "update to the newest release", "pull in the new T3 Code release" or similar. Not for Copilot SDK updates (fork-update-sdk). Fork-only; see FORK.md.
---

# Update to the newest release

Read `FORK.md` and `docs/fork/changes.md` first. Work on `feat/github-copilot-provider-stable` with
a clean tree. Never rebase or force-push it.

1. Run `node scripts/fork-check.ts status`. If the `stable` line does not end in `<- newer`, say so
   and stop.
2. Merge the release tag:

   ```sh
   git fetch --no-tags https://github.com/pingdotgg/t3code +refs/tags/vX.Y.Z:refs/tags/vX.Y.Z
   git merge --no-ff vX.Y.Z -m "chore(fork): merge upstream vX.Y.Z"
   ```

3. Resolve what git could not:
   - Keep every behaviour `docs/fork/changes.md` lists, in the release's new shape.
   - Where upstream renamed or reshaped code sensslen's branch already adapted to (see "Sources
     reviewed"), use their adaptation as the guide.
   - Never hand-merge `pnpm-lock.yaml`: take the release's side, run
     `pnpm install --lockfile-only` and stage it.
   - `git merge --continue`, then review the resolutions with `git show --remerge-diff HEAD`.
4. Set the merged release in the manifests, as upstream does just after tagging, and commit it as
   `chore(release): prepare vX.Y.Z`: `node scripts/update-release-package-versions.ts X.Y.Z`.
   Without it, builds report the previous release.
5. Run `fork-verify-dry`. Offer `fork-verify-free` for behaviour the merge touched.
6. Summarize: the release, each conflict and how it was resolved, and the verification. Push once
   the owner agrees.
