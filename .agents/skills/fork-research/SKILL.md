---
name: fork-research
description: Research how other GitHub Copilot integrations behave (VS Code Copilot Chat, the Copilot CLI itself, OpenClaw, IM.codes, Orca, Pi, sensslen's T3 Code provider and others) and propose what this fork's Copilot provider should adopt or fix. Use when the owner asks to research or compare Copilot integrations, or to check sensslen's branch for fixes. Produces proposals and changes no code until the owner approves. Fork-only; see FORK.md.
---

# Research other Copilot integrations

Read `docs/fork/changes.md` first: what the fork carries, what it declined, and what was reviewed.

1. Pick the sources the owner names, or else those in "Sources reviewed" checked longest ago.
   - sensslen's branch: fetch it and list what is new since the reviewed commit. Never merge it;
     it follows upstream `main`.

     ```sh
     git fetch --no-tags https://github.com/sensslen/t3code +refs/heads/feat/github-copilot-provider:refs/fork-check/sensslen
     git log --first-parent --oneline <reviewed>..refs/fork-check/sensslen
     ```

   - Other integrations: their public docs, release notes and source. VS Code, OpenClaw's plugin
     (`openclaw/openclaw`, `extensions/copilot`) and IM.codes (`im4codes/imcodes`) use the same
     SDK as this fork, so compare those first.
2. For each behaviour worth comparing, note what they do, what the fork does (the code path), and
   a proposal: adopt, port a fix, or decline with a reason. Skip anything "Declined" covers unless
   its reason no longer holds.
3. Report the proposals in chat. Port only what the owner approves, as the fork's own commits
   (`git cherry-pick -x` for a fix from sensslen).
4. Update "Sources reviewed": the commit or date reviewed through, and anything a later release
   will need.
