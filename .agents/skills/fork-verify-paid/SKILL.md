---
name: fork-verify-paid
description: Final acceptance of the latest commit on a Copilot plan with model choice, covering only what fork-verify-free cannot, in at most 15 minutes. Also builds and installs the Windows installer, as a separate step the owner asks for. Spends premium requests, so show the owner a plan first. Use when the owner asks to "verify paid", run final acceptance, or build the installer. Fork-only; see FORK.md.
---

# Verify paid

Runs on a machine whose Copilot sign-in offers model choice, on the latest commit of the working
branch with a clean tree and dependencies installed.

Whoever fixes a failure cannot see this machine, and nothing is posted anywhere. All the owner passes
on is your final message, so it is the result block and nothing else.

The checks take at most 15 minutes from the owner's OK: up to 8 for the script, the rest for the
app. Note the time of the OK. After 13 minutes, stop whatever still runs and write the block. Do not
investigate a failure or try it again within the run.

## 1. Plan, then ask

`node scripts/fork-check.ts live --paid --plan` spends nothing. It prints the quota, the models
cheapest first, and the models and price of each check with the total. If it fails because the
sign-in offers no two named models, stop: this sign-in cannot run these checks. A
`premium_interactions` line must stop some models, not every model, unless overage is allowed (then
none); if it does not, add `quota:` and what it says to the block.

Show the owner the plan lines and add one short turn on the first model listed for the app, then
wait for an OK.

## 2. Checks

Start both at the same time:

- `node scripts/fork-check.ts live --paid`, in the background. It runs every check at once:
  - `models`: a switch between two named models applies to the next turn;
  - `custom`: a model named only in Settings can be picked in a running thread;
  - `options`: a new reasoning effort applies, and Long context stays;
  - `title`: a free utility model writes the title;
  - `reaction`: a model picked while Copilot reacts to a finished command is used afterwards;
  - `fusion-high`, `fusion-max`: the reply appears once, without its drafts.
- The app, through the `test-t3-app` skill on its isolated dev state, for what only a person sees.
  In one thread, open the model picker: named models are listed, reasoning effort is offered, and
  Default and Long show their sizes, Long with a cost note when it costs more. Pick the first model
  of the plan and send one message; the reply streams. Nothing else belongs here.

## 3. Report

The script ends with the block: `OK` or `NOT OK` with what was tested, then a line for each problem
and each check that was skipped or did not finish. Until you fill it in, it says `NOT OK` and
`app: not checked`.

- The app was fine: remove the `app` line. If no other line is left, change `NOT OK` to `OK`.
- The app was not fine, or time ran out: write on that line the model, what you expected and what
  happened, or what is left unchecked. Leave out names, accounts, paths and links.
- Change no other line. A skipped check is not a pass.

The block is your whole final message. The log it names above stays on this machine; read it only
when the owner asks for more. Do not offer or start a build.

After a fix, `--only models,title` runs just those checks again and says so in its block. Ask first:
it spends requests.

## 4. Build and install, only when the owner asks

Only for a commit whose checks passed, unless the owner says otherwise.

1. Back up the T3 Code data folder (`~/.t3/userdata`) by copying it.
2. Run `vp run dist:desktop:win:x64`.
3. Install it with the installer's `/S`. It replaces the official app and uses its data folder; the
   owner allows that here, despite AGENTS.md's rule on the live install. If you run inside T3 Code,
   installing ends this session: report first, and leave step 4 to the owner.
4. In the installed app: Settings > About names the release and the commit just built; the
   Copilot provider's page shows the CLI version, the pinned SDK and the on-demand MCP switch, one
   Copilot reply streams, and the `/` menu has a single `/model`.
