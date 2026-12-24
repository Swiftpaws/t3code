// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-console, effecttsgo/global-timers -- Standalone git/pnpm wrapper with no Effect runtime.
// Fork-only tooling (see FORK.md and the fork-* skills). Never include in a pull request to another repository.
//
//   node scripts/fork-check.ts status               what is newer upstream, at sensslen, and on npm
//   node scripts/fork-check.ts verify               checks after merging a release or bumping the SDK
//   node scripts/fork-check.ts dry                  the SDK's runtime starts; needs no Copilot sign-in
//   node scripts/fork-check.ts live [--binary <path>] [--auto-only | --steer-only | --edges-only]
//                                                   real turns; needs a sign-in
//   node scripts/fork-check.ts live --paid [--plan] [--only <check,...>]
//                                                   the checks that need model choice, ending in one
//                                                   block that says OK or what is wrong; or their cost
//
// Output is one line per step plus the tail of any failure, so an agent can run it cheaply.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import type { PaidMessage } from "../packages/provider-copilot/src/server/forkLive.ts";

const UPSTREAM = "https://github.com/pingdotgg/t3code";
const SENSSLEN = "https://github.com/sensslen/t3code";
const SDK = "@microsoft/copilot-sdk";
const STABLE = /^v\d+\.\d+\.\d+$/;
const GAPS_FILE = "scripts/fork-copilot-gaps.txt";
const CHANGES_FILE = "docs/fork/changes.md";
const PAID_TIMEOUT_MS = 8 * 60_000;
const OTHER_PROVIDERS = /\b(kiro|muse|antigravity|opencode|grok|cursor|codex)\b/g;

const root = NodePath.join(import.meta.dirname, "..");
const vp = NodePath.join(root, "node_modules", ".bin", "vp");

function run(command: string, cwd = root) {
  const result = NodeChildProcess.spawnSync(command, {
    cwd,
    shell: true,
    encoding: "utf8",
    maxBuffer: 256 * 1024 * 1024,
  });
  return { ok: result.status === 0, out: `${result.stdout ?? ""}${result.stderr ?? ""}` };
}

function tail(text: string, lines = 40) {
  return text.trimEnd().split("\n").slice(-lines).join("\n");
}

function upstreamTags() {
  const tags = new Map<string, string>();
  for (const line of run(`git ls-remote --tags ${UPSTREAM} "v*"`).out.split("\n")) {
    const [sha, ref] = line.split("\t");
    if (!sha || !ref) continue;
    tags.set(ref.replace("refs/tags/", "").replace("^{}", ""), sha);
  }
  return tags;
}

/** Releases are merged into the working branch, so its base is the newest one HEAD contains. */
function releases() {
  const stable = [...upstreamTags()]
    .filter(([name]) => STABLE.test(name))
    .sort(([a], [b]) => b.localeCompare(a, undefined, { numeric: true, sensitivity: "base" }));
  const base = stable.find(([, sha]) => run(`git merge-base --is-ancestor ${sha} HEAD`).ok);
  if (base === undefined) throw new Error("HEAD contains no upstream stable release.");
  return { base: { name: base[0], sha: base[1] }, latest: stable[0]?.[0] };
}

function sensslenReviewed() {
  const changes = NodeFS.readFileSync(NodePath.join(root, CHANGES_FILE), "utf8");
  const reviewed = /Reviewed through `([0-9a-f]{7,40})`/.exec(changes)?.[1];
  if (reviewed === undefined) throw new Error(`${CHANGES_FILE} names no reviewed sensslen commit.`);
  return reviewed;
}

function sdkPin() {
  const manifest = JSON.parse(
    NodeFS.readFileSync(NodePath.join(root, "packages/provider-copilot/package.json"), "utf8"),
  );
  return manifest.dependencies[SDK] as string;
}

function status() {
  const { base, latest } = releases();
  console.log(
    `stable    base ${base.name}, latest ${latest}${latest === base.name ? "" : "  <- newer"}`,
  );

  const reviewed = sensslenReviewed();
  const head = run(`git ls-remote ${SENSSLEN} refs/heads/feat/github-copilot-provider`)
    .out.split("\t")[0]
    ?.trim();
  const sameSensslen = head?.startsWith(reviewed) === true;
  console.log(
    `sensslen  reviewed ${reviewed}, head ${head?.slice(0, 10)}${sameSensslen ? "" : "  <- newer"}`,
  );

  const pinned = sdkPin();
  const stable = latestSdk();
  console.log(
    `sdk       pinned ${pinned}, latest stable ${stable}${stable === pinned ? "" : "  <- newer"}`,
  );
}

const STABLE_VERSION = /^\d+\.\d+\.\d+$/;

function latestSdk() {
  const looked = run(`npm view ${SDK} version`);
  const version = looked.out.trim().split("\n")[0] ?? "";
  if (!looked.ok || !STABLE_VERSION.test(version)) {
    throw new Error(`npm did not name the latest ${SDK}:\n${tail(looked.out, 8)}`);
  }
  return version;
}

// oxlint-disable-next-line t3code/no-global-process-runtime -- Standalone Node tooling has no Effect runtime; the runtime package is the host's.
const HOST = `${process.platform}-${process.arch}`;

/** The SDK's own Copilot runtime for this machine, installed once per pin outside the checkout. */
function fetchRuntime() {
  const name = `${SDK}-${HOST}`;
  const prefix = NodePath.join(NodeOS.tmpdir(), "t3-fork-check", `${sdkPin()}-${HOST}`);
  const prebuilds = NodePath.join(prefix, "node_modules", name, "prebuilds");
  const find = () =>
    NodeFS.existsSync(prebuilds)
      ? NodeFS.readdirSync(prebuilds, { recursive: true, encoding: "utf8" })
          .filter((file) => /copilot-runtime(.exe)?$/.test(file))
          .map((file) => NodePath.join(prebuilds, file))[0]
      : undefined;
  const cached = find();
  if (cached !== undefined) return { binary: cached };
  NodeFS.mkdirSync(prefix, { recursive: true });
  const result = run(
    `npm install --prefix "${prefix}" --no-save --no-audit --no-fund ${name}@${sdkPin()}`,
  );
  return { binary: find(), detail: tail(result.out, 8) };
}

const provider = NodePath.join(root, "packages/provider-copilot");
const worker = NodePath.join(provider, "src/server/forkLive.ts");

function installedSdk(): { version: string; copilotCliVersion: string } {
  const pin = sdkPin();
  const manifest = NodePath.join(provider, "node_modules", SDK, "package.json");
  if (!NodeFS.existsSync(manifest)) throw new Error("the Copilot SDK is not installed");
  const sdk = JSON.parse(NodeFS.readFileSync(manifest, "utf8"));
  if (sdk.version !== pin) {
    throw new Error(`installed SDK is ${sdk.version}, the pin is ${pin}; install first`);
  }
  return sdk;
}

const workerEnvironment = (sdk: { copilotCliVersion: string }) => ({
  ...process.env,
  FORK_EXPECT_CLI: sdk.copilotCliVersion,
  FORK_MCP_FIXTURE: NodePath.join(root, "scripts/fork-mcp-fixture.mjs"),
});

/** Runs the checks that need the provider's own code, which only resolves inside its package. */
function runtimeChecks(mode: "dry" | "live", flags: ReadonlyArray<string>) {
  let sdk: ReturnType<typeof installedSdk>;
  try {
    sdk = installedSdk();
  } catch (error) {
    console.log(`FAIL  ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
    return;
  }

  // `dry` runs where no Copilot CLI is installed, so it starts the runtime the SDK pin is built for.
  const runtime = mode === "dry" ? fetchRuntime() : undefined;
  if (runtime !== undefined && runtime.binary === undefined) {
    console.log(`FAIL  fetch the SDK's runtime for ${HOST}`);
    console.log(indent(runtime.detail ?? ""));
    process.exitCode = 1;
    return;
  }

  const { status } = NodeChildProcess.spawnSync(process.execPath, [worker, mode, ...flags], {
    cwd: provider,
    stdio: "inherit",
    env: {
      ...workerEnvironment(sdk),
      ...(runtime?.binary === undefined ? {} : { FORK_BINARY: runtime.binary }),
    },
  });
  process.exitCode = status === 0 ? 0 : 1;
}

/** What the owner passes on by hand, so nothing in it may identify them or their machine. */
function shareable(text: string, login: string | undefined) {
  // A folder name can hold spaces, so a path runs on to its last separator.
  const segments = String.raw`(?:[^\\/:*?"'<>|]*[\\/])*[^\s\\/:*?"'<>|,;)]*`;
  let shared = text
    .replaceAll(/\s+/g, " ")
    // Its last folder is often a full name, which the pattern for paths would cut at the space.
    .replaceAll(new RegExp(`${RegExp.escape(NodeOS.homedir())}(?![\\w-])`, "gi"), "C:/home")
    .replaceAll(/\b[a-z][a-z+.-]*:\/\/\S+/gi, "<link>")
    .replaceAll(/\S+@\S+\.\w+/g, "<email>")
    .replaceAll(/\b(?:gh[a-z]|github_pat)_\w+|\beyJ[\w.-]+|(?<=\bbearer )\S+/gi, "<token>")
    .replaceAll(new RegExp(String.raw`\b[a-z]:[\\/]${segments}`, "gi"), "<path>")
    .replaceAll(new RegExp(String.raw`\\\\${segments}`, "g"), "<path>")
    .replaceAll(new RegExp(String.raw`(?<![\w<>.)])[/~](?=[^\s/]+/)${segments}`, "g"), "<path>")
    .replaceAll(
      /\b(?=[\w:-]*\d)(?:[0-9a-f]{4,}[:-]){2,}[0-9a-f]+\b|\b(?=\w*\d)[0-9a-f]{16,}\b/gi,
      "<id>",
    )
    .replaceAll(/(?<![\w.-])\d{6,}(?![\w-])/g, "<id>");
  for (const name of [NodeOS.userInfo().username, NodeOS.hostname(), login]) {
    if (!name) continue;
    // Whole words only, or a user called "max" would hide the name of a check.
    const whole = new RegExp(`(?<![\\w-])${RegExp.escape(name)}(?![\\w-])`, "gi");
    shared = shared.replaceAll(whole, "<private>");
  }
  return shared.length > 300 ? `${shared.slice(0, 299)}…` : shared;
}

const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error));

/** Read before the run, which someone may follow up with a pull. Unreadable is not a reason to stop. */
function testedVersions() {
  const read = (value: () => string) => {
    try {
      return value();
    } catch {
      return "unknown";
    }
  };
  const release = read(
    () =>
      JSON.parse(NodeFS.readFileSync(NodePath.join(root, "apps/desktop/package.json"), "utf8"))
        .version,
  );
  const head = run("git rev-parse --short=10 HEAD");
  const commit = head.ok ? head.out.trim() : "unknown";
  const changed = run("git status --porcelain").out.trim() !== "";
  return {
    source: `T3 Code ${release}, commit ${commit}${changed ? " with uncommitted changes" : ""}`,
    sdk: read(() => installedSdk().version),
  };
}

const ENDING_GRACE_MS = 10_000;

/** Ends the worker with the Copilot processes it started, which would go on spending. */
function endWorker(child: NodeChildProcess.ChildProcess) {
  if (HOST.startsWith("win32") && run(`taskkill /PID ${child.pid} /T /F`).ok) return;
  try {
    // Outside Windows the worker leads a process group of its own.
    if (!HOST.startsWith("win32") && child.pid !== undefined) process.kill(-child.pid, "SIGKILL");
  } catch {
    // The group is already gone.
  }
  child.kill("SIGKILL");
}

/** Runs the worker to its end or the time limit. Returns what was wrong with the run itself. */
async function runPaidWorker(
  flags: ReadonlyArray<string>,
  log: string,
  listen: (message: PaidMessage) => void,
) {
  const sdk = installedSdk();
  const output = NodeFS.openSync(log, "a");
  const timers: Array<ReturnType<typeof setTimeout>> = [];
  try {
    const child = NodeChildProcess.spawn(process.execPath, [worker, "live", ...flags], {
      cwd: provider,
      stdio: ["ignore", output, output, "ipc"],
      env: workerEnvironment(sdk),
      detached: !HOST.startsWith("win32"),
    });
    let done = false;
    let failed = false;
    let stopping = false;
    child.on("message", (message: PaidMessage) => {
      if (message.type === "done") done = true;
      else listen(message);
      if (message.type === "result" && message.outcome === "FAIL") failed = true;
    });
    // The last messages can arrive after the exit.
    const heard = new Promise((resolve) => child.once("disconnect", resolve));
    const ended = new Promise<string | undefined>((resolve, reject) => {
      child.once("error", reject);
      child.once("exit", async (code) => {
        await heard;
        const expected = done && code === (failed ? 1 : 0);
        resolve(expected ? undefined : `ended unexpectedly with code ${code}`);
      });
    });
    const stopped = new Promise<string>((resolve) => {
      timers.push(
        setTimeout(() => {
          stopping = true;
          const reason = `stopped at the limit of ${PAID_TIMEOUT_MS / 60_000} minutes`;
          endWorker(child);
          child.once("exit", () => resolve(reason));
          timers.push(
            setTimeout(() => {
              child.unref();
              if (child.connected) child.disconnect();
              resolve(`${reason}, but its processes may still run`);
            }, ENDING_GRACE_MS),
          );
        }, PAID_TIMEOUT_MS),
      );
    });
    // On a stop, `ended` settles as well, a moment later than `stopped`.
    return await Promise.race([ended.then((ending) => (stopping ? stopped : ending)), stopped]);
  } finally {
    for (const timer of timers) clearTimeout(timer);
    NodeFS.closeSync(output);
  }
}

/**
 * The paid checks run where nobody can look, and what comes back is what the owner passes on. So
 * this always ends in one block that says OK or what is wrong, also when the worker dies.
 */
async function runPaid(flags: ReadonlyArray<string>) {
  const { source, sdk } = testedVersions();
  const results = new Map<string, Extract<PaidMessage, { type: "result" }>>();
  let checks: Extract<PaidMessage, { type: "checks" }>["checks"] = [];
  let copilot = "unknown";
  let login: string | undefined;
  let log = "none";
  let ending: string | undefined;
  try {
    const folder = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "fork-verify-paid-"));
    log = NodePath.join(folder, "log.txt");
    ending = await runPaidWorker(flags, log, (message) => {
      if (message.type === "line") console.log(message.text);
      else if (message.type === "copilot") copilot = message.version;
      else if (message.type === "login") login = message.login;
      else if (message.type === "checks") checks = message.checks;
      else if (message.type === "result") results.set(message.key, message);
    });
  } catch (error) {
    ending = messageOf(error);
  }

  const start = results.get("start");
  const unfinished = checks.filter(({ key }) => !results.has(key));
  const partial = flags.some((flag) => flag.startsWith("--only"));
  const problems = [
    ...(start?.problems ?? []).map((problem) => `start: ${problem}`),
    ...(ending === undefined || start !== undefined ? [] : [`run: ${ending}`]),
    ...checks.flatMap(({ key, models }) =>
      (results.get(key)?.problems ?? []).map(
        (problem) => `${key}${models === undefined ? "" : ` (${models})`}: ${problem}`,
      ),
    ),
    ...unfinished.map(
      ({ key, models }) =>
        `${key}${models === undefined ? "" : ` (${models})`}: ${start === undefined ? "did not finish" : "not checked"}`,
    ),
    ...(checks.length === 0 && start === undefined ? ["run: no check was started"] : []),
    ...(partial ? [] : ["app: not checked"]),
  ];
  if (problems.length === 0 && results.size === 0) problems.push("run: nothing was checked");
  process.exitCode = problems.length === 0 ? 0 : 1;

  const only = checks.map(({ key }) => key).join(", ") || "part of the checks";
  console.log(`\nlog: ${log}\n`);
  console.log(
    `${problems.length === 0 ? "OK" : "NOT OK"}${partial ? ` (only ${only})` : ""}: ${source}, Copilot ${copilot}, SDK ${sdk}`,
  );
  for (const problem of problems) console.log(shareable(problem, login));
}

type Step = { name: string; check: () => { ok: boolean; detail?: string } };

function verify() {
  const base = releases().base.sha;
  const steps: Step[] = [
    {
      name: "conflict markers",
      check: () => {
        const added = run(`git diff ${base} HEAD`).out.split("\n");
        const hits = added.filter((line) => /^\+(<<<<<<<|>>>>>>>|=======$)/.test(line));
        return { ok: hits.length === 0, detail: hits.join("\n") };
      },
    },
    {
      name: "sdk pin consistency",
      check: () => {
        const pin = sdkPin();
        const licenses = NodeFS.readFileSync(
          NodePath.join(root, "third-party-licenses.config.json"),
          "utf8",
        );
        const workspace = NodeFS.readFileSync(NodePath.join(root, "pnpm-workspace.yaml"), "utf8");
        const problems = [
          new RegExp(`"name": "${SDK}",\\s*"version": "${pin}"`).test(licenses)
            ? undefined
            : `third-party-licenses.config.json does not pin ${pin}`,
          ...[...workspace.matchAll(/"@microsoft\/copilot-sdk@([^"]+)"/g)]
            .filter((match) => match[1] !== pin)
            .map((match) => `pnpm-workspace.yaml still excludes ${match[1]}`),
        ].filter((problem) => problem !== undefined);
        return { ok: problems.length === 0, detail: problems.join("\n") };
      },
    },
    {
      name: "frozen install",
      check: () => {
        const manager = JSON.parse(
          NodeFS.readFileSync(NodePath.join(root, "package.json"), "utf8"),
        ).packageManager;
        const result = run(`npx -y ${manager} install --frozen-lockfile`);
        return { ok: result.ok, detail: tail(result.out) };
      },
    },
    {
      name: "provider lists without copilot",
      check: () => {
        const known = new Set(
          NodeFS.readFileSync(NodePath.join(root, GAPS_FILE), "utf8")
            .split("\n")
            .map((line) => line.replace(/#.*/, "").trim())
            .filter(Boolean),
        );
        const files = run(
          `git grep -lE "\\b(kiro|muse|antigravity|opencode|grok)\\b" -- "apps/*/src/**" "packages/*/src/**" ":!*.test.*" ":!**/i18n/**" ":!**/testkit/**" ":!*.ndjson"`,
        )
          .out.split("\n")
          .filter(Boolean);
        const gaps = files.filter((file) => {
          const text = NodeFS.readFileSync(NodePath.join(root, file), "utf8");
          return new Set(text.match(OTHER_PROVIDERS)).size >= 4 && !/copilot/i.test(text);
        });
        const fresh = gaps.filter((file) => !known.has(file));
        const gone = [...known].filter((file) => !gaps.includes(file));
        return {
          ok: fresh.length === 0,
          detail: [
            ...fresh.map((file) => `new: ${file}  (add Copilot, or list it in ${GAPS_FILE})`),
            ...gone.map((file) => `stale entry in ${GAPS_FILE}: ${file}`),
          ].join("\n"),
        };
      },
    },
    {
      name: "check:changed (format, lint, knip, i18n, typecheck, affected tests)",
      check: () => {
        const result = run(`"${vp}" run check:changed ${base}`);
        const lines = result.out.split("\n");
        const summary = lines.slice(
          lines.findIndex((line) => line.startsWith("check:changed summary")),
        );
        const failures = lines.filter((line) =>
          /\berror\b|^\s*FAIL\s+\||Executable doesn't exist/.test(line),
        );
        return {
          ok: result.ok,
          detail: [
            ...summary.filter((line) => /^\s+(FAIL|TIMEOUT)\s/.test(line)),
            ...[...new Set(failures)].slice(0, 30),
            `full output: vp run check:changed ${base}`,
          ].join("\n"),
        };
      },
    },
  ];

  let failed = 0;
  for (const step of steps) {
    const { ok, detail } = step.check();
    console.log(`${ok ? "PASS" : "FAIL"}  ${step.name}`);
    if (detail && (!ok || detail.startsWith("stale"))) console.log(indent(detail));
    if (!ok) failed++;
  }

  process.exitCode = failed === 0 ? 0 : 1;
}

function indent(text: string) {
  return text
    .split("\n")
    .map((line) => `      ${line}`)
    .join("\n");
}

const [command, ...rest] = process.argv.slice(2);
if (command === "status") status();
else if (command === "verify") verify();
else if (command === "live" && rest.includes("--paid") && !rest.includes("--plan"))
  await runPaid(rest);
else if (command === "dry" || command === "live") runtimeChecks(command, rest);
else {
  console.log(
    "usage: node scripts/fork-check.ts status | verify | dry | live [--binary <path>] [--auto-only | --steer-only | --edges-only | --paid [--plan] [--only <check,...>]]",
  );
  process.exitCode = 2;
}
