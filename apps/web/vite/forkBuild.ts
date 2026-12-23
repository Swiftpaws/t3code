// oxlint-disable effecttsgo/node-builtin-import -- Vite reads this before an Effect runtime exists.
// Fork-only (see FORK.md): the exact commit a production build was made from.
import * as NodeChildProcess from "node:child_process";

function git(...args: ReadonlyArray<string>) {
  return NodeChildProcess.execFileSync("git", args, {
    cwd: import.meta.dirname,
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
    stdio: "pipe",
  }).trim();
}

export function readForkBuild() {
  try {
    return {
      // As long as the one in the desktop app's About panel.
      commit: git("rev-parse", "--short=12", "HEAD"),
      modified: git("status", "--porcelain", "--untracked-files=normal") !== "",
    };
  } catch {
    return null;
  }
}
