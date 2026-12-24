# What the fork carries, and why

Each entry is behaviour chosen on purpose. Read its reason before changing it, before resolving a
merge conflict in its files, and before porting something that touches it. Paths are in
`packages/provider-copilot/src/server/` unless given in full. User-facing descriptions are in
`docs/user/providers-copilot.md`.

## Carried changes

- **The provider has an adapter of its own** (`adapter.ts` on `session.ts`), like OpenCode, Muse, Pi
  and Cursor. It used to pose as an ACP agent, which took 563 more lines in the adapter every ACP
  provider shares; those files are upstream's again. Upstream's own Copilot entry in the ACP
  registry is a separate way to run Copilot and is left alone.
- **MCP tools load on demand** (a setting, on by default; `settings.ts`, `session.ts`).
  Preloading every tool definition from every MCP server can overflow the default context window;
  Copilot's own tool search defers them. T3 Code's `t3-code` server lists its own tools on demand,
  as upstream does for Copilot over ACP, so Copilot never defers that server. When Copilot still
  refuses a turn for its tool size, the error names the remedies.
- **Threads load the user's Copilot config** (`enableConfigDiscovery` in `session.ts`):
  personal and project skills, Copilot-home hooks and custom agents. The SDK leaves discovery off
  unless asked, so threads saw only built-in skills. The cost is a larger first request, growing
  with what the user has installed. Copilot extensions stay off: T3 Code can neither show nor
  approve them, and each one started delays the first token. Needs CLI 1.0.118 or later; Settings
  warns below it. sensslen's `f93836f4a5` uses explicit skill folders and inline expansion
  instead; keep ours, because explicit folders skip personal hooks and agents, and inline
  expansion changes how ordinary messages are sent.
- **A project runs nothing until Copilot trusts its folder** (`trusts` and `openSession` in
  `copilotSdkClient.ts`, the notice in `adapter.ts`). Copilot leaves this check to the
  app: a project's hooks ran on the first message and could approve tool calls in Supervised mode.
  Cut down from pull request 9 by io41, after how Pi does it. Turning off only the hooks is not
  enough: a project's agents start MCP servers, and the `lsp` tool starts whatever
  `.github/lsp.json` names. So discovery goes off, which also costs the user's plugins and
  `settings.json` hooks there. Trusted folders keep the normal settings. The check asks about the
  repository's main folder, because hooks load from there even when only a subfolder is trusted.
  Left out on purpose: a separate message when the check fails, and a check on `/add-dir` and
  `/cwd`, which only the user can send. A new SDK or CLI can add another way for a project to run
  code, so try a hostile project again after an update.
- **An instruction file is sent once** (`importedInstructionSourceIds` in `copilotSdkClient.ts`).
  Copilot loads a folder's `AGENTS.md` and also the `CLAUDE.md` beside it with its `@AGENTS.md`
  import expanded, so threads in such a repository paid for it twice. A source whose whole text
  another source already imports is turned off for the session. No folder layout avoids this:
  Copilot reads `.claude/CLAUDE.md` and `.github/instructions/` too, and resolves imports from
  the importing file's folder.
- **Skills in the composer's `$` menu, run as Copilot's own `/name`** (`checkGitHubCopilotSkills`
  in `status.ts`, `skillNames` and `skillCommandText` in `commands.ts`). Only a skill the thread's own Copilot session lists becomes a command, and never
  one sharing a name or alias with a Copilot command in any case, because Copilot would run the
  command. A failed skill read fails the scan, so the previous list stays instead of an empty one
  cached for five minutes.
- **Background requests are bare** (`generateCopilotText` in `copilotSdkClient.ts`). Titles,
  commit messages, branch names and pull request text start no hooks, skills, MCP servers or
  memory, and a title skips instruction files. They call no tools; hooks ran twice per new thread,
  and a slow MCP server held up the title.
- **A cost note on the Long context option** (`longContextCost` in `models.ts`) when
  Copilot's price past the default window is higher, so choosing Long is not a guess.
- **Copilot's sandbox applies in threads** (`session.ts`). Copilot leaves its saved
  sandbox setting to the host, so threads ran unconfined. A thread's own `/sandbox … session`
  choice is kept per thread as well as per session, because rewinds, forks, `/clear` and failed
  loads start new sessions. It holds for one provider instance, not for the thread under another.
- **Approvals** (`approvals.ts`). Cards show the exact command,
  address or MCP call, not the model's description. Auto runs Copilot's Assisted review and
  accepts only what it approved; it used to answer every request with yes, like Full access.
  Whether a person must answer is Copilot's call (`hostAutoApprovalAllowed`,
  `canAcceptAssistedApproval`), so managed policy holds in every mode; a CLI before 1.0.129
  reports only the first, and there the review's own verdict decides. When policy refuses Assisted,
  "Always allow … this turn" is not offered: Copilot would keep that answer for the whole session.
  Decline lets the turn go on; Cancel stops the whole turn and closes every card. T3 Code answers
  `/allow-all`, `/permissions`, `/model`, `/plan`, `/fleet` and the schedule commands itself, because
  they change what the thread is set to or start work T3 Code cannot follow.
- **Copilot's events translated for the shared UI** (`adapter.ts`, `transcript.ts`, `toolItems.ts`,
  `conversation.ts`): live command output
  (streamed to open rows and stored once at the end; storing on every line flooded the database),
  file diffs including renames and diffs Copilot cuts near 20 KB, MCP questions and links,
  compaction, rewind and fork cut-off points, usage and credit limits, todos per turn, Autopilot's
  summary, and a reply Copilot streams again after a lost connection.
- **MCP servers sign in from the thread** (`mcpSignIn.ts`,
  `apps/web/src/components/chat/McpSignInAction.tsx`), and a server turned off in T3 Code does not
  start. The sign-in refuses a second redirect address and never goes through a proxy.
- **A steer joins the running turn** (`adapter.ts`): Copilot's immediate mode, as in
  VS Code. It used to interrupt the turn, which killed the running tool. A follow-up sent before
  Copilot has the first message waits in the queue; sent as a steer, Copilot ran it first. One that
  arrives as Copilot goes idle is answered in a run of its own, so the turn stays open for it; ending
  the turn made T3 Code send it a second time.
- **A turn ends while its commands run** (`endIfOnlyCommandsRun` and `speakUp` in
  `adapter.ts`). `session.idle` waits for every command, so a dev server kept a thread
  running for good; `assistant.idle` marks the end of the answer. Copilot replies once more when a
  command ends. That reply is held until a turn shows it: a follow-up run, or the user's own turn
  when a message is already waiting. Copilot reads a message and a finished command together and
  can answer only the command, so a message waits for the reaction, up to three seconds when none
  has started, and T3 Code never resends it. Turns with background subagents, an unread steer or
  Autopilot end as before. A turn a reaction can follow is named by its last event, because a
  reaction has no user message to rewind to; one that showed a reaction first is named by its own
  message. Any rewind first ends what still runs, and is refused when that fails, because it
  restores files.
- **Stop, rewind and leaving a session end every command, and check that they did** (`stopCommands` in
  `session.ts`, `endCopilotShells` in `copilotSdkClient.ts`). On Windows Copilot ends only
  the command's shell, foreground or background, so a dev server kept its port after Stop. Windows
  reuses process numbers, so start times decide which processes belong to that shell. Copilot's
  "cancelled" is not taken as proof: a command stays listed until it and what it started are gone,
  and a rewind is refused until then. Other systems have only Copilot's word. Commands Copilot
  starts detached count too, though it neither waits for them nor reports their end. Closing a
  thread leaves those running, because outliving the session is what they are for.
- **A change Copilot leaves unanswered costs its process** (`change` in `session.ts`, `lose` in
  `adapter.ts`). After a timeout or a cancelled call nobody knows whether Copilot made the change, so
  the next turn could run with the wrong model, mode or permissions. The same goes for an agent it
  will not stop. The next message opens the session in a new process.
- **`/autopilot` stays on until it is sent again**, as in Copilot. It is the only way into Autopilot
  from T3 Code, so it is not blocked like `/plan`; the reply says that it stays on.
- **Fusion drafts are not shown** (`isProvisional` in `conversation.ts`). A Fusion
  phase streams text Copilot may throw away; only what it commits to appears, as in VS Code. The
  tools of such a phase do appear, because they really run.
- **Copilot's usage is shown in AI credits, with dollars beside them** (`usage.ts`, and in the web
  app `apps/web/src/components/usage/copilotCredits.ts`). The amount is what Copilot recorded for
  each call, at GitHub's price of $0.01 per credit. Totals across providers stay in dollars, and so
  does any Copilot amount that is partly T3 Code's estimate or priced by the user.
- **A message never joins a turn with looser permissions than chosen**
  (`apps/web/src/components/chat/steerPermissions.ts`). It waits in the composer or queue until the
  turn stops. An automatic restart was tried and dropped: Copilot refused it, and other providers
  could lose the running turn.
- **Shared code we change.** These conflict with upstream releases most: `usageScanCache.ts` in
  `apps/server` (sessions scanned before charges were read are read again),
  `ProviderTurnStartService` and `Orchestrator` in `apps/server` (a session the provider rewound
  itself keeps its history instead of starting empty), `CheckpointRollbackService` (says when a
  rewind was refused because a command still runs), `nativeSessionLost` on the turn start error in
  `packages/provider-core` (the server then goes on in a new session), `snapshotMcpApp` in its
  `ProviderHost` (stores the page of an MCP app with the thread), `costReported` in
  `packages/shared` (tells the amounts Copilot recorded from estimates), `canStopNativeSubagent` in
  `packages/contracts` (a provider says for each subagent whether Stop reaches it), and in the web
  app, emptied task lists and the **Turn on** button beside a turned-off MCP server.
- **Permissions belong to the thread in the web app**, for every provider. A steer does not save the
  thread's settings (`persistNextTurnSettings`), because changing them can detach the session. A
  choice made while a queued message is edited goes to the thread (`threadDraftTarget`).
- **The Windows installer's file limit leaves out `server-compile-cache`**
  (`scripts/build-desktop-artifact.ts`). It came with the first provider commit. Try upstream's
  version at the next installer build, and drop ours if that passes.
- **Settings names the exact build.** About shows the commit after the version
  (`apps/web/vite/forkBuild.ts`): the T3 Code version alone is the same for every build of the fork
  between two releases. The Copilot provider's page shows the bundled SDK beside the installed CLI
  (`sdkVersion` in the provider snapshot), so a remote server reports its own.
- **The release manifests name the merged release.** Upstream bumps them just after tagging, so a
  merged tag still names the release before it, and so would a build of the fork.
- **`README.md` is the fork's own.** Upstream's read as the official app and its downloads, which
  lack this provider. When a release changes upstream's README, keep ours.

## The SDK pin

T3 Code starts the Copilot CLI the user has installed (`copilot` on `PATH`, or Binary path).
Shipping Copilot's runtime in the app was tried and dropped: it added about 90 MB and a second
Copilot writing to the same Copilot home.

Each SDK release is built for one Copilot CLI release (`copilotCliVersion` in the SDK package) and
accepts a fixed protocol range. The installed CLI updates itself; T3 Code does not. When the CLI's
protocol moves past the pinned SDK, the provider stops and says which side to update. The CLI
compatibility ranges are in `apps/server/src/provider/model-manifest.json`.

## Declined

Checked by `fork-update-sdk` and `fork-research` before proposing anything again.

- Review guides by Copilot: they need a shell limited to reading. Rules for that were written for
  bash and never switched on, because they cannot hold for Copilot's PowerShell on Windows. T3 Code
  gives review guides to another provider.
- A trust prompt or button in T3 Code: trust is given in the Copilot CLI, as Pi's is in Pi.
- VS Code's other behaviours: always deferring MCP tools, a built-in tool allow-list, defaulting
  to the long context. No problem seen that they would fix.
- Keeping one Copilot CLI running for skill reads: a read takes under a second.
- Checked 2026-12-22 and left out: a warning for an organization's budget, T3 Code's own time
  limits on Copilot calls, offering Auto when a model is rate limited, password prompts from
  commands, and session totals for CLIs that recorded no usage per call.
- From SDK 2.0.16:
  - `acceptAssistedApproval()`: it labels an answer as Assisted's; without it Copilot records the
    answer as the user's.
  - Instruction files from a thread's extra folders (`includeAdditionalDirectories`): off in
    Copilot by default, and every request would carry them.
  - Escalate & Fix, Fusion feedback and parking a blocked Autopilot approval: experimental, and
    each needs UI or a suspend and resume T3 Code does not have.
- Fixes for other ACP agents that went with the shared ACP changes, in `0237f47951`: live command
  output, no empty row for a reply the agent takes back, and a stopped subagent shown as stopped.
  Copilot no longer needs them.

## Sources reviewed

- **sensslen/t3code** `feat/github-copilot-provider`: Reviewed through `b046fab1ef`.
  `fork-check.ts status` compares their head with this commit. `e821629d5d` is the last of their
  commits the provider commit holds. `b046fab1ef` only merges upstream `main`, adapting the
  provider to upstream's rename of the V2 ACP adapter and MCP types and to its new
  `ProviderAdapterDriver` shape. Release v0.1.17 brought those changes, and the merge follows it.
  sensslen plans to retire their branch in favour of this fork (pull request 7, 2026-12-17) and
  sent their last fixes there; they are ported as `28cd5e6e29`.
- **Other integrations, reviewed 2026-12-18:**
  - VS Code's agent host (`microsoft/vscode` at `53e22f8a`) and the archived `vscode-copilot-chat`;
  - the Copilot SDK through 2.0.16, and Copilot CLI release notes through 1.0.129;
  - Orca (`stablyai/orca` at `0fbbfbe`), plus Vibe Kanban, KiroCrew, OpenClaw and Emdash;
  - other T3 Code Copilot forks, and the automated review of upstream pull request 58691.

- **Reviewed 2026-12-22:** Orca at `f1c767f`, Pi (`earendil-works/pi`) at `d9f5a45`, and VS Code's
  handling of Fusion. For folder trust only: VS Code at `52ebeee`, Orca at `a672c1e` and Pi at
  `9df9d5d`. Pi is the closest model: it holds back what a project can run until the folder is
  trusted, still loads `AGENTS.md`, and T3 Code's Pi provider says so in the thread.
  OpenClaw at `31f3edc` and IM.codes at `92eeb96` had nothing to take for this.

## Known gaps

- A turn that started a background subagent shows as running until all agents and commands have
  ended, commands of earlier turns included.
- When a follow-up is already queued as the user's turn shows its reaction, it stays as a run
  without a reply.
- Forking a thread stops its running commands: both would share one Copilot process, and the
  original's reactions would go unseen.
- OpenAI models search the web inside the model's own reply, and the thread shows nothing of it.
- Copilot High and Max (Fusion) are covered by tests with recorded event shapes only; no live run.
- sensslen's provider changes some behaviour shared by all providers without tests (when a
  follow-up steers versus queues, and the status of ACP proposed plans) and turns on Copilot's MCP
  Apps feature with an environment variable.
- `fork-check.ts dry` has not run on Linux. `live` with a stored `copilot login` instead of
  `COPILOT_GITHUB_TOKEN` should skip its on-demand MCP measurement; untested.
