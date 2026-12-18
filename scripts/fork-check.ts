// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-console -- Standalone git/pnpm wrapper with no Effect runtime.
// Fork-only tooling (see FORK.md and the fork-* skills). Never include in a pull request to another repository.
//
//   node scripts/fork-check.ts status               what is newer upstream, at sensslen, and on npm
//   node scripts/fork-check.ts sdk-diff [<version>] what a newer SDK adds or removes against the pin
//   node scripts/fork-check.ts verify               checks after merging a release or bumping the SDK
//   node scripts/fork-check.ts dry                  the SDK's runtime starts; needs no Copilot sign-in
//   node scripts/fork-check.ts live [--binary <path>] [--list-models]
//                                                   real turns, or the sign-in's models; needs a sign-in
//
// Output is one line per step plus the tail of any failure, so an agent can run it cheaply.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

const UPSTREAM = "https://github.com/pingdotgg/t3code";
const SENSSLEN = "https://github.com/sensslen/t3code";
const SDK = "@microsoft/copilot-sdk";
const STABLE = /^v\d+\.\d+\.\d+$/;
const GAPS_FILE = "scripts/fork-copilot-gaps.txt";
const CHANGES_FILE = "docs/fork/changes.md";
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

/** One SDK release's own package, unpacked once outside the checkout, without its runtime. */
function unpackSdk(version: string) {
  if (!STABLE_VERSION.test(version)) throw new Error(`not a stable version: ${version}`);
  const directory = NodePath.join(NodeOS.tmpdir(), "t3-fork-check", `sdk-${version}`);
  const unpacked = NodePath.join(directory, "package");
  const manifest = NodePath.join(unpacked, "package.json");
  if (
    NodeFS.existsSync(manifest) &&
    JSON.parse(NodeFS.readFileSync(manifest, "utf8")).version === version &&
    NodeFS.existsSync(NodePath.join(unpacked, "dist/generated/session-events.d.ts"))
  ) {
    return unpacked;
  }
  NodeFS.rmSync(directory, { recursive: true, force: true });
  NodeFS.mkdirSync(directory, { recursive: true });
  const packed = run(`npm pack ${SDK}@${version}`, directory);
  const tarball = NodeFS.readdirSync(directory).find((file) => file.endsWith(".tgz"));
  if (!packed.ok || tarball === undefined) throw new Error(tail(packed.out, 8));
  const extracted = run(`tar -xzf "${tarball}"`, directory);
  if (!extracted.ok) throw new Error(tail(extracted.out, 8));
  return unpacked;
}

function sdkSurface(unpacked: string) {
  const read = (file: string) => NodeFS.readFileSync(NodePath.join(unpacked, file), "utf8");
  const manifest = JSON.parse(read("package.json"));
  const min = /MIN_PROTOCOL_VERSION = (\d+)/.exec(read("dist/client.js"))?.[1];
  const max = /SDK_PROTOCOL_VERSION = (\d+)/.exec(read("dist/sdkProtocolVersion.js"))?.[1];
  const rpc = ["dist/generated/rpc.js", "dist/client.js", "dist/session.js"].flatMap((file) =>
    [...read(file).matchAll(/sendRequest\("([\w.]+)"/g)].flatMap((match) => match[1] ?? []),
  );
  // Only the members of the SessionEvent union; attachments and other shapes also have a `type`.
  const events = read("dist/generated/session-events.d.ts");
  const members = new Set(
    /export type SessionEvent = ([^;]+);/
      .exec(events)?.[1]
      ?.split("|")
      .map((name) => name.trim()),
  );
  const eventTypes = [
    ...events.matchAll(
      /export interface (\w+) \{(?:(?!\nexport )[\s\S])*?\n {4}type: "([\w.]+)";/g,
    ),
  ].flatMap(([, name, type]) => (name !== undefined && members.has(name) && type ? [type] : []));
  return {
    cli: manifest.copilotCliVersion as string,
    protocol: `${min}-${max}`,
    rpc: new Set(rpc),
    events: new Set(eventTypes),
    eventMembers: members.size,
  };
}

/**
 * What a newer SDK adds or removes against the pin: the CLI it is built for, its protocol range,
 * RPC methods and event types. A removed name lists the provider files that still use it.
 */
function sdkDiff(flags: ReadonlyArray<string>) {
  const pinned = sdkPin();
  const next = flags[0] ?? latestSdk();
  const [old, now] = [unpackSdk(pinned), unpackSdk(next)];
  const [before, after] = [sdkSurface(old), sdkSurface(now)];
  console.log(`sdk       ${pinned} -> ${next}`);
  console.log(`cli       ${before.cli} -> ${after.cli}`);
  console.log(`protocol  ${before.protocol} -> ${after.protocol}`);
  for (const [version, surface] of [
    [pinned, before],
    [next, after],
  ] as const) {
    if (surface.events.size !== surface.eventMembers) {
      console.log(
        `WARN      ${version}: read ${surface.events.size} event types for ${surface.eventMembers} union members; fix sdkSurface`,
      );
    }
  }
  for (const kind of ["rpc", "events"] as const) {
    const added = [...after[kind]].filter((name) => !before[kind].has(name)).sort();
    const removed = [...before[kind]].filter((name) => !after[kind].has(name)).sort();
    console.log(`${kind.padEnd(9)} +${added.length} -${removed.length}`);
    for (const name of added) console.log(`      + ${name}`);
    for (const name of removed) {
      const needle = kind === "rpc" ? name.replace(/^session\./, "") : `"${name}"`;
      const users = run(
        `git grep -l -F "${needle.replaceAll('"', '\\"')}" -- packages/provider-copilot/src`,
      )
        .out.trim()
        .split("\n")
        .filter(Boolean);
      console.log(`      - ${name}${users.length === 0 ? "" : `  (used in ${users.join(", ")})`}`);
    }
  }
  console.log(`types     git diff --no-index --stat "${old}/dist" "${now}/dist"`);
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

/** Runs the checks that need the provider's own code, which only resolves inside its package. */
function runtimeChecks(mode: "dry" | "live", flags: ReadonlyArray<string>) {
  const pin = sdkPin();
  const provider = NodePath.join(root, "packages/provider-copilot");
  const sdk = JSON.parse(
    NodeFS.readFileSync(NodePath.join(provider, "node_modules", SDK, "package.json"), "utf8"),
  );
  if (sdk.version !== pin) {
    console.log(`FAIL  installed SDK is ${sdk.version}, the pin is ${pin}; install first`);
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

  const worker = NodeChildProcess.spawnSync(
    process.execPath,
    [NodePath.join(provider, "src/server/forkLive.ts"), mode, ...flags],
    {
      cwd: provider,
      stdio: "inherit",
      env: {
        ...process.env,
        ...(runtime?.binary === undefined ? {} : { FORK_BINARY: runtime.binary }),
        FORK_EXPECT_CLI: sdk.copilotCliVersion,
        FORK_MCP_FIXTURE: NodePath.join(root, "scripts/fork-mcp-fixture.mjs"),
      },
    },
  );
  process.exitCode = worker.status === 0 ? 0 : 1;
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
else if (command === "sdk-diff") sdkDiff(rest);
else if (command === "dry" || command === "live") runtimeChecks(command, rest);
else {
  console.log(
    "usage: node scripts/fork-check.ts status | sdk-diff [<version>] | verify | dry | live [--binary <path>] [--list-models]",
  );
  process.exitCode = 2;
}
