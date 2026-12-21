<p align="center">
  <img src="./assets/prod/t3-black-web-icon-192x192.png" width="80" height="80" alt="T3 Code" />
  <img src="./docs/fork/plus.svg" width="40" height="80" alt="+" />
  <img src="./docs/fork/copilot.svg" width="80" height="80" alt="GitHub Copilot" />
</p>

<h1 align="center">T3 Code + GitHub Copilot</h1>

<p align="center">
  First class GitHub Copilot integration for T3 Code.<br>
  Unofficial fork · Checked on Windows · Phone app untested
</p>

## Why this exists

Official T3 Code runs Copilot through a generic connection (ACP). That means:

- You can't redirect Copilot mid-task. Your message waits until it finishes.
- You can't switch models mid-chat.
- Rewinding a chat doesn't make Copilot forget.
- Long chats lose T3 Code's instructions.
- You can't see your remaining quota.

**This fork connects to Copilot directly, through its SDK. That fixes all five, and a lot more.**
Everything else is the latest official T3 Code release.

[Why ACP can't do this](https://github.com/pingdotgg/t3code/discussions/34902) ·
[All changes](./docs/fork/changes.md)

## Side by side

| Copilot in T3 Code                            | Official | This fork |
| :-------------------------------------------- | :------: | :-------: |
| **Redirect Copilot mid-task**                 |    —     |    ✅     |
| **Switch models mid-chat**                    |    —     |    ✅     |
| **Rewind makes Copilot forget**               |    —     |    ✅     |
| **T3 Code's instructions survive long chats** |    —     |    ✅     |
| **Remaining quota and reset date**            |    —     |    ✅     |
| Plan mode with an Implement button            |    —     |    ✅     |
| Copilot's own safety review in Auto mode      |    —     |    ✅     |
| Stop one background agent, not the whole turn |    —     |    ✅     |
| Forks keep the full conversation              |    —     |    ✅     |
| Sign in to MCP servers from the thread        |    —     |    ✅     |
| Copilot in the Usage dashboard                |    —     |    ✅     |
| Free thread titles                            |    —     |    ✅     |
| Choose the tier Auto picks models from        |    —     |    ✅     |
| Your Copilot skills in the `$` menu           |    —     |    ✅     |
| Live command output                           |    —     |    ✅     |
| MCP tools show their own interface            |    —     |    ✅     |
| Project instructions aren't duplicated        |    —     |    ✅     |

## How it works

Both versions use the Copilot CLI on your computer, with your login and settings. If you already
use the Copilot CLI, there's nothing new to install. What differs is how T3 Code talks to it:

|               | Talks to Copilot through              | Gets                       |
| :------------ | :------------------------------------ | :------------------------- |
| **Official**  | ACP, a shared language for all agents | The basics                 |
| **This fork** | Copilot's own SDK, made by GitHub     | Copilot's full feature set |

> [!NOTE]
> A project's hooks, skills, custom agents, instructions, and `.mcp.json` only load when Copilot
> CLI already trusts every workspace folder. To trust a project, open it once in `copilot`.

## Get it

Ask your coding agent to build it. It replaces the official app and keeps your threads.

---

Provider started by [sensslen](https://github.com/sensslen/t3code). Not affiliated with or
endorsed by T3 Tools, Inc. · [Copilot guide](./docs/user/providers-copilot.md) ·
[Trademarks](./TRADEMARK.md) · [MIT License](./LICENSE)
