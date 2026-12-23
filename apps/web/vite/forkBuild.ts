// oxlint-disable effecttsgo/node-builtin-import -- Vite reads this before an Effect runtime exists.
// Fork-only (see FORK.md): the commit a production build was made from.
import * as NodeChildProcess from "node:child_process";

export function readForkCommit() {
  try {
    // As long as the one in the desktop app's About panel.
    return NodeChildProcess.execFileSync("git", ["rev-parse", "--short=12", "HEAD"], {
      cwd: import.meta.dirname,
      encoding: "utf8",
      stdio: "pipe",
    }).trim();
  } catch {
    return "";
  }
}
