---
name: fork-verify-paid
description: Final acceptance of the latest commit on a Copilot plan with model choice, covering only what fork-verify-free cannot, then the Windows installer build. Manual and spends premium requests, so ask the owner first. Use when the owner asks to "verify paid", run final acceptance, or build the installer. Fork-only; see FORK.md.
---

# Verify paid

Runs on a machine whose Copilot sign-in offers model choice. Ask the owner first, with the list of
checks and the rough cost.

## 1. Prepare

- The latest commit of the working branch, a clean tree, dependencies installed.
- `node scripts/fork-check.ts live --list-models` lists the sign-in's models, cheapest first. If it
  says only `auto` is offered, stop: this sign-in cannot run these checks.
- Use the cheapest model for each check (`x0` costs no premium requests), and for Long context the
  cheapest model marked `long`.

## 2. Checks

Only what `fork-verify-free` cannot cover. In the app through the `test-t3-app` skill, on its
isolated dev state, never the installed app's data:

- **Models:** named models are listed; picking one in a thread uses it; switching mid-thread takes
  effect once Copilot accepts it.
- **Reasoning effort:** offered for a model that has it; a change applies to the next turn.
- **Long context:** Default and Long show their sizes; Long shows a cost note when it costs more;
  Long survives a reasoning-effort change.
- **Titles:** with Free thread titles on, a new thread gets a title from a utility model; an
  `auto`-only sign-in lists none.
- **Custom model names** from Settings can be picked in a running thread.
- **Read-only commands:** in Supervised, `git status` runs without a prompt. A known gap; record the
  result either way.

`node scripts/fork-check.ts live` also checks the Long context labels; it skips them on a sign-in
without model choice.

## 3. Acceptance and installer

Report each check. If all pass and the owner agrees:

1. Back up the T3 Code data folder (`~/.t3/userdata`) by copying it.
2. Set `T3CODE_DESKTOP_VERSION` to the release version, or the build reports the previous one.
3. Run `vp run dist:desktop:win:x64`.
4. The owner installs it: it replaces the official app and uses its data folder, so never install
   or start it yourself. Give the owner what to check there: Settings shows the Copilot CLI version
   and the on-demand MCP switch, one Copilot reply streams, and the `/` menu has a single `/model`.
