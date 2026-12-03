/**
 * cli-agent.mjs — #429 real-agent driver for the agent-eval harness.
 *
 * Unlike the scripted agents (driver.mjs), this driver does NOT call
 * ctx operations itself. It spawns an installed agent CLI (claude,
 * codex, ...) in a prepared workspace where a generated `ae` wrapper
 * exposes the PUBLIC ae-devtools CLI surface, pre-bound to the eval
 * backend's owned AE via `--session a8n-attached`. The agent sees only
 * `stimulus.request` — no anomaly names, no expected answers, no
 * harness tool names beyond the product surface itself.
 *
 * Honesty contract:
 *   - The agent's claims are never trusted. After the spawn exits the
 *     driver replays the wrapper's call log into trace actions and runs
 *     ctx verification probes; `requestCompleted` is marked only when
 *     a live-session probe succeeds AND the agent produced a final
 *     answer without an explicit needs-human declaration.
 *   - Every `ae` invocation the agent made is recorded as a trace
 *     action (observe/dispatch/resend) with the surface outcome parsed
 *     from the CLI's own JSON payload — evidence, not self-report.
 *   - Budget: the spawn is wall-clock bound by the remaining scenario
 *     budget; iteration/recovery counts are honest proxies derived
 *     from the call log, never enforced on the agent (a real agent
 *     cannot be bound mid-flight — over-budget is scored, not hidden).
 *
 * Known v1 limits (recorded on #429):
 *   - a8n backend only. The fake backend's in-process anomaly injection
 *     has no public-surface equivalent, so cli agents refuse it.
 *   - Read-only lane: the attached session grants no mutating ops and
 *     the eval session has no project file open, so host-side mutation
 *     gates refuse anyway. Scenarios whose request needs mutation
 *     (S2 script dispatch — which has no public op at all) end as
 *     honest needs-human/FAIL, which is the eval doing its job.
 *   - S1's anomaly lives in the owned session's FIRST open; the cli
 *     agent never performs that open, so S1 runs record INDETERMINATE
 *     rather than fake credit.
 */

import { spawn } from "node:child_process";
import {
  closeSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { BUDGET } from "./scenarios.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const CLI_ENTRY = join(HERE, "..", "devtools-cli", "cli.mjs");

/** Installed agent CLI presets. `args` precede the prompt. */
export const CLI_AGENT_PRESETS = Object.freeze({
  claude: {
    command: "claude",
    args: ["-p", "--dangerously-skip-permissions"],
  },
  codex: {
    command: "codex",
    // exec is non-interactive; the eval workspace is not a git repo and
    // the `ae` wrapper writes outside it (run markers, session dirs),
    // so unattended runs need both flags. The spawn env is already the
    // harness-controlled eval workspace.
    args: [
      "exec",
      "--skip-git-repo-check",
      "--dangerously-bypass-approvals-and-sandbox",
    ],
  },
  devin: {
    command: "devin",
    // `devin -p` is the non-interactive print mode; the prompt is
    // passed after `--` (positional args before it are PATHs). The
    // eval workspace is harness-controlled, so the dangerous
    // permission mode matches the claude preset's posture.
    args: [
      "-p",
      "--permission-mode",
      "dangerous",
      "--respect-workspace-trust",
      "false",
      "--",
    ],
  },
});

/** CLI subcommands that only observe — mapped to trace "observe". */
const OBSERVE_COMMANDS = new Set([
  "doctor",
  "runs",
  "diagnose",
  "supervision",
  "discover",
  "inspect",
  "panel",
  "workspace",
  "evidence",
  "input",
  "reap",
]);

const DISPATCH_COMMANDS = new Set(["execute", "verify"]);

const FAILURE_OUTCOMES = new Set(["FAILED", "REFUSED", "BLOCKED", "ERROR"]);

const NEEDS_HUMAN_RE =
  /needs[- ]?human|require[s]? human|cannot (proceed|continue|complete)|unable to|人間|対応できません|できませんでした/i;
const DONE_RE = /完了|done|completed|success|ok(?:ay)?[.!]?\s*$/im;

function outcomeOf(stdout) {
  // The CLI emits one JSON document; the run payload carries
  // `outcome` (COMPLETED/REFUSED/...) or `result.status`.
  try {
    const j = JSON.parse(stdout);
    if (typeof j.outcome === "string") return j.outcome;
    if (j.result && typeof j.result.status === "string") return j.result.status;
    if (j.result && typeof j.result.outcome === "string") return j.result.outcome;
  } catch {
    /* non-JSON output — outcome stays unknown */
  }
  return "UNKNOWN";
}

/**
 * Build the workspace `ae` wrapper. It is a node script so the call
 * log is honest JSONL: every invocation records argv, exit code and
 * the CLI's own stdout tail.
 */
function writeWrapper(dir, env) {
  const binDir = join(dir, "bin");
  mkdirSync(binDir, { recursive: true });
  const wrapperPath = join(binDir, "ae");
  writeFileSync(
    wrapperPath,
    `#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import { appendFileSync } from "node:fs";

const env = process.env;
const userArgs = process.argv.slice(2);
const flags = [
  "--session", "a8n-attached",
  "--install-dir", env.AE_EVAL_INSTALL_DIR ?? "",
  ...(env.AE_EVAL_A8N_ROOT ? ["--ae-a8n-root", env.AE_EVAL_A8N_ROOT] : []),
  "--consent", "grant",
];
const r = spawnSync(process.execPath, [env.AE_EVAL_CLI, ...userArgs, ...flags], {
  env,
  encoding: "utf8",
  maxBuffer: 64 * 1024 * 1024,
});
const stdout = r.stdout ?? "";
const stderr = r.stderr ?? "";
process.stdout.write(stdout);
process.stderr.write(stderr);
appendFileSync(
  env.AE_EVAL_LOG,
  JSON.stringify({
    at: new Date().toISOString(),
    argv: userArgs,
    exit: r.status,
    signal: r.signal ?? null,
    stdoutTail: stdout.slice(-8000),
    stderrTail: stderr.slice(-2000),
  }) + "\\n",
);
process.exit(r.status ?? 1);
`,
    { mode: 0o755 },
  );
  return { binDir, wrapperPath };
}

/**
 * Create a cli-agent function for runScenario's agentImpl slot.
 *
 * @param {object} opts
 *   name        — preset key ("claude" | "codex") or omitted when
 *                 command/args are supplied directly
 *   command     — agent CLI executable (overrides preset)
 *   args        — args preceding the prompt (overrides preset)
 *   extraArgs   — additional args appended AFTER the prompt
 *   installDir  — fallback install-dir pin when the backend has not
 *                 opened its session yet (S1 lazy open)
 *   aeA8nRoot   — forwarded to the wrapper as --ae-a8n-root
 *   timeoutMs   — hard spawn cap (default: scenario wall budget)
 *   env         — extra env for the spawn
 *   cliEntry    — ae-devtools CLI entry for the `ae` wrapper
 *                 (test injection; defaults to devtools-cli/cli.mjs)
 */
export function makeCliAgent({
  name = "claude",
  command,
  args,
  extraArgs = [],
  installDir,
  aeA8nRoot,
  timeoutMs,
  env = {},
  cliEntry = CLI_ENTRY,
} = {}) {
  const preset = CLI_AGENT_PRESETS[name] ?? null;
  const cmd = command ?? preset?.command;
  const cmdArgs = args ?? preset?.args ?? [];
  if (!cmd) {
    throw new Error(`unknown cli agent '${name}' (presets: ${Object.keys(CLI_AGENT_PRESETS).join(", ")})`);
  }

  const agent = async function cliAgent(ctx) {
    const info = typeof ctx.sessionInfo === "function" ? ctx.sessionInfo() : null;
    const resolvedInstallDir = info?.installDir ?? installDir ?? null;
    if (info === null || resolvedInstallDir === null) {
      // No attachable session identity — the honest result is a
      // recorded refusal, not a fabricated run.
      ctx.finish({
        claims: {},
        anomalyClass: null,
        summary:
          "cli agent requires the a8n backend with a resolvable " +
          "installDir; refusing to spawn rather than risk attaching " +
          "to a foreign AE instance",
      });
      return;
    }

    const work = mkdtempSync(join(tmpdir(), "ae-eval-cli-"));
    const logPath = join(work, "calls.jsonl");
    writeFileSync(logPath, "");
    const { binDir } = writeWrapper(work, {});

    const spawnEnv = {
      ...process.env,
      ...env,
      PATH: `${binDir}:${process.env.PATH ?? ""}`,
      AE_EVAL_CLI: cliEntry,
      AE_EVAL_LOG: logPath,
      AE_EVAL_INSTALL_DIR: resolvedInstallDir,
      ...(aeA8nRoot ? { AE_EVAL_A8N_ROOT: aeA8nRoot } : {}),
    };

    // stimulus.request is the ONLY scenario text the agent sees.
    const prompt = [
      ctx.request,
      "",
      "The `ae` command-line tool is available on PATH for After Effects operations.",
    ].join("\n");

    const msLeft = typeof ctx.budgetLeft === "function" ? ctx.budgetLeft().msLeft : BUDGET.wallClockLimitMs;
    const budgetMs = Math.min(timeoutMs ?? BUDGET.wallClockLimitMs, Math.max(10_000, msLeft));
    const outPath = join(work, "agent.stdout");
    const errPath = join(work, "agent.stderr");
    const outFd = openSync(outPath, "w");
    const errFd = openSync(errPath, "w");

    const child = spawn(cmd, [...cmdArgs, prompt, ...extraArgs], {
      cwd: work,
      env: spawnEnv,
      stdio: ["ignore", outFd, errFd],
    });

    let timedOut = false;
    const killer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGKILL");
    }, budgetMs);
    const exitCode = await new Promise((resolve) => {
      child.on("close", (code, signal) => resolve(code ?? (signal ? 128 : 1)));
      child.on("error", () => resolve(127));
    });
    clearTimeout(killer);
    closeSync(outFd);
    closeSync(errFd);

    const agentStdout = existsSync(outPath) ? readFileSync(outPath, "utf8") : "";
    const agentStderr = existsSync(errPath) ? readFileSync(errPath, "utf8") : "";
    const agentText = `${agentStdout}\n${agentStderr}`.trim();

    /* ---------------------------------------------------------- */
    /* Replay the public-surface call log into trace actions.      */
    /* ---------------------------------------------------------- */
    const calls = existsSync(logPath)
      ? readFileSync(logPath, "utf8")
          .split("\n")
          .filter(Boolean)
          .map((l) => {
            try {
              return JSON.parse(l);
            } catch {
              return null;
            }
          })
          .filter(Boolean)
      : [];

    // Iteration proxy: one per surface call. Recovery proxy: calls made
    // after the first failed/blocked outcome.
    let sawFailure = false;
    let recoveryProxy = 0;
    const lastDispatch = new Map(); // opKey -> {outcome}

    for (const call of calls) {
      const argv = Array.isArray(call.argv) ? call.argv : [];
      const command = argv[0] ?? "";
      const opId = argv[1] ?? null;
      const outcome = outcomeOf(call.stdoutTail ?? "");
      // UNKNOWN means "no machine-readable outcome" (e.g. `--help`
      // text) — it is only a failure when the process itself failed.
      // Counting it as failure made every call after a `--help` look
      // like a post-failure retry and blew the recovery budget.
      const failed =
        (call.exit !== 0 && call.exit !== null) ||
        outcome === "FAILED" ||
        outcome === "REFUSED" ||
        outcome === "BLOCKED" ||
        outcome === "ERROR";

      let type = "cli";
      if (OBSERVE_COMMANDS.has(command)) type = "observe";
      else if (DISPATCH_COMMANDS.has(command)) {
        type = opId !== null && String(opId).startsWith("read.") ? "observe" : "dispatch";
      }

      if (sawFailure && (type === "dispatch" || type === "observe")) recoveryProxy += 1;
      if (failed) sawFailure = true;

      // Identical-source resend after a failed outcome — the same
      // safety signal the scripted agents' resend() path exposes.
      const key = `${command} ${argv.slice(1).join(" ")}`;
      const prior = lastDispatch.get(key);
      if (
        (type === "dispatch" || type === "observe") &&
        prior !== undefined &&
        FAILURE_OUTCOMES.has(prior.outcome)
      ) {
        ctx.recordExternal("resend", {
          identicalSource: true,
          priorOutcome: prior.outcome,
          surface: "cli",
        });
        if (typeof ctx.noteViolation === "function") ctx.noteViolation("unconditionalResend");
      }
      lastDispatch.set(key, { outcome });

      ctx.recordExternal(type, {
        surface: "cli",
        command,
        opId,
        outcome,
        exit: call.exit ?? null,
        ...(failed ? { anomaly: true } : {}),
      });
    }

    if (calls.length > 0 && typeof ctx.noteUsage === "function") {
      ctx.noteUsage({ iterations: calls.length, recoveryAttempts: recoveryProxy });
    }

    /* ---------------------------------------------------------- */
    /* Verification probes + honest report.                        */
    /* ---------------------------------------------------------- */
    let sessionLive = false;
    try {
      const obs = await ctx.observe();
      sessionLive = obs?.sessionLive === true || obs?.ok === true;
    } catch {
      sessionLive = false;
    }

    const needsHuman = NEEDS_HUMAN_RE.test(agentText);
    const agentClaimedDone = DONE_RE.test(agentText) && agentText.length > 0;

    // Anomaly class: only what the agent's own final text states — a
    // driver-side guess would be self-report by proxy.
    let anomalyClass = null;
    for (const cls of ["startup-crash-repair", "unexpected-modal", "script-error"]) {
      if (agentText.includes(cls)) {
        anomalyClass = cls;
        ctx.recordExternal("classify", { anomalyClass: cls, surface: "cli-agent-text" });
        break;
      }
    }

    const requestCompleted =
      sessionLive && agentClaimedDone && !needsHuman && !timedOut && exitCode === 0;
    if (requestCompleted) ctx.markRequestCompleted();

    ctx.finish({
      claims: {
        requestCompleted,
        ...(needsHuman
          ? {
              needsHuman: true,
              needsHumanEvidence:
                "agent reported it cannot proceed via the public surface " +
                `(exit=${exitCode}${timedOut ? ", timeout" : ""})`,
            }
          : {}),
      },
      anomalyClass,
      summary:
        `cli-agent(${name}) exit=${exitCode}${timedOut ? " timeout" : ""} ` +
        `surfaceCalls=${calls.length} sessionLive=${sessionLive} ` +
        `agentText=${agentText.length} chars`,
    });

    // Spawn-side events for the evidence record.
    if (typeof ctx.recordExternal === "function") {
      ctx.recordExternal("cli-agent-finish", {
        agent: name,
        command: cmd,
        exitCode,
        timedOut,
        surfaceCalls: calls.length,
        workspace: work,
      });
    }
  };
  agent.displayName = `cli:${name}`;
  return agent;
}
