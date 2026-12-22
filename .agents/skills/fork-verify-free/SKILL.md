---
name: fork-verify-free
description: Live checks of the fork's Copilot provider against the installed Copilot CLI that any Copilot sign-in can run, including Copilot Free (model auto only). Spends Copilot requests, so ask the owner first. Use when the owner asks to "verify free" or approves live checks after an update. Fork-only; see FORK.md.
---

# Verify free

Ask the owner before running anything here. Say which checks and roughly how many requests.

Pick the checks by what changed:

| Changed behaviour                                                       | Check                                                                                     | Requests               |
| ----------------------------------------------------------------------- | ----------------------------------------------------------------------------------------- | ---------------------- |
| Auto approval, or a basic turn after an SDK bump                        | `node scripts/fork-check.ts live --auto-only`                                             | 1 prompt               |
| Mid-turn follow-up and rewind                                           | `node scripts/fork-check.ts live --steer-only`                                            | 1 prompt, 1 follow-up  |
| Stop, `/allow-all` restore, Autopilot follow-ups                        | `node scripts/fork-check.ts live --edges-only`                                            | 1 prompt, 2 follow-ups |
| Full access, declined writes, Stop, `/allow-all`, on-demand MCP, titles | `node scripts/fork-check.ts live`                                                         | Up to 8 prompts        |
| Commands that keep running                                              | In the app, as described below.                                                           | About 5 turns          |
| Skill discovery or invocation                                           | Send a skill from the `$` menu as a thread's first message; Copilot follows it.           | 1 turn                 |
| What loads into the first request                                       | Compare the context meter before and after, with the same prompt, model, repo and config. | 2 turns                |

Commands that keep running: ask Copilot to start a dev server and nothing else. The turn ends and the
thread lists the server. Ending the server brings a follow-up. Start it again for each of Stop, going
back a message and settling the thread: each frees its port.

One prompt can make several model calls. If `copilot` on `PATH` is not the real CLI, pass
`--binary <path>`. Report PASS, FAIL and SKIP briefly; a SKIP that needs model choice belongs to
`fork-verify-paid`.
