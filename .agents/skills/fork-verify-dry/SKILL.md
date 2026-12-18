---
name: fork-verify-dry
description: Verify the fork without a Copilot sign-in and without spending requests - provider tests, repository checks, install and SDK pin checks, and a start of the SDK's own runtime. Use when the owner asks to "verify dry", and at the end of fork-update-release and fork-update-sdk. Fork-only; see FORK.md.
---

# Verify dry

Needs no sign-in and costs nothing, so it needs no approval.

1. After a release merge or an SDK bump, first `node scripts/fork-check.ts verify`. It runs a
   frozen install, checks the SDK pin is consistent, lists provider lists that lack Copilot, and
   runs `check:changed` against the base release. Close any T3 Code app started from this checkout
   first: the install replaces its dependencies.
2. Changed code: `vp run check <changed paths>` and `vp test run <relevant test files>`. For a
   change across the provider, run `vp test run` in `packages/provider-copilot`. Docs only:
   `vp fmt --check <files>`, then stop. Asked to "verify dry" with nothing changed: `vp test run`
   in `packages/provider-copilot`, then step 3.
3. After an SDK bump or a change to startup or protocol handling: `node scripts/fork-check.ts dry`.
   It starts the runtime the SDK pin is built for; no sign-in needed.
4. Report failures briefly. A failure that also happens on the untouched release: report it once
   and do not investigate.

- Outside Windows, `check:changed` needs `node_modules/.bin` on `PATH` for `vp`. Browser tests
  need Playwright's Chromium.
- `check:changed` defaults to `main`; pass the base release or the previous branch tip.
