---
name: fork-verify-paid
description: Final acceptance of the latest commit on a Copilot plan with model choice, covering only what fork-verify-free cannot, then the Windows installer build and install. Spends premium requests, so show the owner a plan first. Use when the owner asks to "verify paid", run final acceptance, or build the installer. Fork-only; see FORK.md.
---

# Verify paid

Runs on a machine whose Copilot sign-in offers model choice, on the latest commit of the working
branch with a clean tree and dependencies installed.

## 1. Plan, then ask

`node scripts/fork-check.ts live --list-models` lists the sign-in's quota and models, cheapest
first, and spends nothing. If it says only `auto` is offered, stop: this sign-in cannot run these
checks. Its `premium_interactions` line must stop some models, not every model, unless overage is
allowed (then none).

Pick the cheapest model for each check (`x0` costs no premium requests), and for Long context the
cheapest one marked `long`. Show the owner a short table of each check with its model and
requests, and the total, then wait for an OK.

## 2. Checks

Only what `fork-verify-free` cannot cover. In the app through the `test-t3-app` skill, on its
isolated dev state:

- **Models:** named models are listed; picking one in a thread uses it; switching mid-thread takes
  effect once Copilot accepts it.
- **Reasoning effort:** offered for a model that has it; a change applies to the next turn.
- **Long context:** Default and Long show their sizes; Long shows a cost note when it costs more;
  Long survives a reasoning-effort change.
- **Titles:** with Free thread titles on, a new thread gets a title from a utility model; an
  `auto`-only sign-in lists none.
- **Custom model names** from Settings can be picked in a running thread.
- **Model change while Copilot reacts to a finished command:** have Copilot leave a command running,
  let it end, and pick another model before the follow-up is over. The follow-up finishes and the
  next message uses the new model. Copilot can postpone such a change, which T3 Code reports as an
  error.
- **Copilot High and Max (Fusion):** the reply appears once, without the drafts Copilot throws away.

## 3. Acceptance, build and install

Report each check. If all pass:

1. Back up the T3 Code data folder (`~/.t3/userdata`) by copying it.
2. Run `vp run dist:desktop:win:x64`.
3. Install it with the installer's `/S`. It replaces the official app and uses its data folder; the
   owner allows that here, despite AGENTS.md's rule on the live install. If you run inside T3 Code,
   installing ends this session: report first, and leave step 4 to the owner.
4. In the installed app: Settings > About names the release and the commit just built, without
   "Uncommitted changes"; the Copilot provider's page shows the CLI version, the pinned SDK and the
   on-demand MCP switch, one Copilot reply streams, and the `/` menu has a single `/model`.
