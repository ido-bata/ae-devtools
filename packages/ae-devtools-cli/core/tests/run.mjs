/**
 * run.mjs — devtools-cli tests (Issue #54). Fake level only.
 */
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync, existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import {
  beginRun, markSession, endRun, listRuns, reapRun, noteSessionProcess, terminateOwnedHost,
  attachEvidence, pidAlive, pidLiveness, livenessValue, processStartStampSync, ATTESTATION_SOURCE,
} from "../session-guard.mjs";
import { failureOutcome, isFailureResult, normalizedOutcome, isUnknownOutcome } from "../../dev-loop/outcomes.mjs";
import { parseArgs, arg as argvArg, hasFlag } from "../argv.mjs";
import {
  aeProcessSnapshot,
  createEvalDispatch,
  gitHeadAndDirty,
  isCleanServerShutdown,
  isCleanTimeoutProbe,
  spawnMcpStdio,
  withTimeout,
} from "../real-kit.mjs";
import { consentScopeFor } from "../../trusted-execution/permissions.mjs";
import { supervisionSnapshotForDir } from "../../dev-loop/supervision.mjs";
import { callTool } from "../../mcp-server/tools.mjs";
import { createController } from "../../vscode-extension/controller.mjs";
import { openFakeSession } from "../fake-session.mjs";
import { supervisionReport as upstreamSupervisionReport } from "@ido-bata/ae-a8n";
import { t, at, finish } from "../../scripts/testkit.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const CLI = join(HERE, "..", "cli.mjs");
const RUNS_DIR = join(tmpdir(), "ae-devtools-cli-test-runs");
// diagnostics fixtures (committed sourcemap artifacts, Issue #37/#95):
// runtime-error.jsx line 3 maps back to runtime-error.ts line 3.
// Packaged diagnostics module (Issue #113): diagnostics/ ships in the
// tarball next to core/.
const DIAG_FIXTURE_JSX = join(HERE, "..", "..", "diagnostics", "tests", "fixtures", "single", "runtime-error.jsx");

function run(args, env = {}) {
  try {
    return { code: 0, body: JSON.parse(execFileSync("node", [CLI, ...args], {
      encoding: "utf8",
      timeout: 120_000,
      env: { ...process.env, AE_DEVTOOLS_CLI_RUNS_DIR: RUNS_DIR, ...env },
    })) };
  } catch (e) {
    // nonzero exit still prints the JSON result on stdout
    return { code: e.status ?? 1, body: JSON.parse(e.stdout?.toString() ?? "{}") };
  }
}
function freshRunsDir() {
  rmSync(RUNS_DIR, { recursive: true, force: true });
}

t("doctor reports environment without contacting AE", () => {
  const r = run(["doctor"]).body;
  assert.equal(r.schema, "ae-devtools.cli.doctor/v1");
  assert.ok(Array.isArray(r.aeInstalls));
  assert.equal(typeof r.a8nTransportPresent, "boolean");
});

t("discover lists registry ops, honest evidence", async () => {
  const r = run(["discover"]).body;
  const { OPERATIONS } = await import("../../scripting-adapters/registry.mjs");
  assert.equal(r.operationCount, OPERATIONS.length);
  assert.equal(r.evidence.realHostVerified, 0);
});

t("inspect returns metadata without executing", () => {
  const r = run(["inspect", "item.addComp"]).body;
  assert.equal(r.status, "ok");
  assert.equal(r.evidenceLevel, "metadata only — nothing executed");
  assert.equal(run(["inspect", "no.such"]).body.status, "unknown-operation");
});

t("consent audit records approved and refused decisions (Issue #277)", () => {
  const auditDir = mkdtempSync(join(tmpdir(), "ca-cli-"));
  const env = { AE_DEVTOOLS_CONSENT_AUDIT_DIR: auditDir };
  run(["execute", "read.projectSummary", "--session", "fake", "--consent", "grant"], env);
  run(["execute", "read.projectSummary", "--session", "fake", "--consent", "deny"], env);
  const file = join(auditDir, "consent-audit.jsonl");
  assert.ok(existsSync(file), "audit file must exist after dispatch commands");
  const records = readFileSync(file, "utf8").trim().split("\n").map((l) => JSON.parse(l));
  assert.equal(records.length, 2);
  assert.deepEqual(records.map((r) => r.decision), ["approved", "refused"]);
  for (const r of records) {
    assert.equal(r.schema, "ae-devtools.consent-audit/v1");
    assert.equal(r.opId, "read.projectSummary");
    assert.match(r.scopeHash, /^[0-9a-f]{64}$/);
    assert.match(r.dispatchKey, /^[0-9a-f]{64}$/);
    assert.ok(!("reason" in r) && !("source" in r) && !("args" in r), "audit must not carry reason/source/args");
  }
  // Read-only commands must not mint the audit directory.
  const emptyDir = mkdtempSync(join(tmpdir(), "ca-cli-empty-"));
  run(["doctor"], { AE_DEVTOOLS_CONSENT_AUDIT_DIR: join(emptyDir, "audit") });
  assert.ok(!existsSync(join(emptyDir, "audit")), "doctor must not create the audit dir");
});

t("execute on fake session completes and verify reads back", () => {
  const ex = run(["execute", "project.new", "--session", "fake", "--consent", "grant", "--confirm-destructive"]).body;
  assert.equal(ex.outcome, "COMPLETED");
  assert.equal(ex.session.kind, "fake");
  assert.equal(ex.session.evidenceLevel, "fake/mock only");
  const v = run(["verify", "--session", "fake", "--consent", "grant"]).body;
  assert.equal(v.outcome, "COMPLETED");
});

t("execute refuses without --consent grant (default deny)", () => {
  const r = run(["execute", "project.new", "--session", "fake", "--confirm-destructive"]).body;
  assert.equal(r.outcome, "REFUSED");
});

t("execute refuses destructive op without --confirm-destructive", () => {
  const r = run(["execute", "project.new", "--session", "fake", "--consent", "grant"]).body;
  assert.equal(r.outcome, "REFUSED");
  assert.match(JSON.stringify(r.result), /DESTRUCTIVE|refused/);
});

t("execute reports unknown op", () => {
  const r = run(["execute", "no.such.op", "--session", "fake", "--consent", "grant"]).body;
  assert.equal(r.outcome, "REFUSED");
  assert.equal(r.result.reason, "UNKNOWN_OPERATION");
});

t("verify refuses mutating read-op", () => {
  const r = run(["verify", "--session", "fake", "--consent", "grant", "--read-op", "item.addComp"]).body;
  assert.equal(r.result.reason, "VERIFY_REQUIRES_READ_OP");
});

// ---- cleanup contract (Issue #54 follow-up: process.exit used to bypass
// ---- session.close(); every path must now settle cleanup first) ----

t("successful execute leaves no run marker", () => {
  freshRunsDir();
  const r = run(["execute", "read.projectSummary", "--session", "fake", "--consent", "grant"]);
  assert.equal(r.body.outcome, "COMPLETED");
  assert.equal(r.body.cleanup.ok, true);
  const runs = run(["runs"]).body.runs;
  assert.equal(runs.length, 0, `expected no markers, got ${JSON.stringify(runs)}`);
});

t("close failure is reported, escalates exit code, keeps marker", () => {
  freshRunsDir();
  const r = run(["execute", "read.projectSummary", "--session", "fake", "--consent", "grant"],
    { AE_DEVTOOLS_CLI_FAKE_CLOSE: "throw" });
  assert.equal(r.code, 3);
  assert.equal(r.body.cleanup.ok, false);
  assert.match(r.body.cleanup.error, /injected fake close failure/);
  const runs = run(["runs"]).body.runs;
  assert.equal(runs.length, 1);
  assert.equal(runs[0].status, "close-failed");
  // fake sessions have no ownership evidence → never reapable
  assert.equal(runs[0].reapable, false);
  assert.equal(runs[0].reapBlockReason, "OWNERSHIP_NOT_OWNED");
  const reap = run(["reap", runs[0].runId, "--confirm"]);
  assert.equal(reap.body.verdict, "REFUSED");
  assert.equal(reap.body.reason, "OWNERSHIP_NOT_OWNED");
});

t("hung close hits --close-timeout-ms and keeps marker", () => {
  freshRunsDir();
  const started = Date.now();
  const r = run(["execute", "read.projectSummary", "--session", "fake", "--consent", "grant",
    "--close-timeout-ms", "300"],
    { AE_DEVTOOLS_CLI_FAKE_CLOSE: "hang" });
  assert.equal(r.code, 3);
  // generous bound: node startup + module load alone is multi-second on a
  // loaded machine; the point is the wait is bounded, not fast
  assert.ok(Date.now() - started < 60_000, "close timeout did not bound the wait");
  assert.match(r.body.cleanup.error, /timed out/);
  assert.equal(run(["runs"]).body.runs[0].status, "close-failed");
});

t("bare --close-timeout-ms does not collapse the close timeout (Issue #219)", () => {
  freshRunsDir();
  // A bare flag parses to boolean true; the buggy path turned that into
  // a 1ms timeout. With a 150ms fake close, only the default 20s bound
  // lets cleanup succeed.
  const r = run(["execute", "read.projectSummary", "--session", "fake", "--consent", "grant",
    "--close-timeout-ms"],
    { AE_DEVTOOLS_CLI_FAKE_CLOSE: "slow" });
  assert.equal(r.body.cleanup.ok, true, JSON.stringify(r.body.cleanup));
});

t("unknown --session is a usage error and leaves no run marker (Issue #219)", () => {
  freshRunsDir();
  const r = run(["execute", "read.projectSummary", "--session", "typo", "--consent", "grant"]);
  assert.equal(r.code, 2);
  assert.equal(r.body.code, "USAGE");
  assert.equal(run(["runs"]).body.runs.length, 0);
});

t("valueless --project-file / --ae-version refuse USAGE before session open (Issue #383)", () => {
  freshRunsDir();
  const cases = [
    // bare flag → true; `--flag=` → ""; both must not silently unpin
    ["execute", "read.projectSummary", "--session", "a8n-attached", "--project-file", "--consent", "grant"],
    ["execute", "read.projectSummary", "--session", "a8n-attached", "--project-file=", "--consent", "grant"],
    ["execute", "read.projectSummary", "--session", "a8n-attached", "--ae-version", "--consent", "grant"],
    ["execute", "read.projectSummary", "--session", "a8n-attached", "--ae-version="],
    ["verify", "--session", "a8n-attached", "--project-file"],
  ];
  for (const args of cases) {
    const r = run(args);
    assert.equal(r.code, 2, `expected exit 2 for ${JSON.stringify(args)}`);
    assert.equal(r.body.code, "USAGE", JSON.stringify(r.body));
    assert.match(r.body.message, /requires a nonempty value/);
  }
  assert.equal(run(["runs"]).body.runs.length, 0, "usage refusal must not leave a run marker");
});

t("a valued --project-file still reaches the session-kind check (Issue #383)", () => {
  const r = run(["execute", "read.projectSummary", "--session", "fake",
    "--project-file", "/tmp/pin.aep", "--consent", "grant"]);
  assert.equal(r.code, 2);
  assert.equal(r.body.code, "USAGE");
  assert.match(r.body.message, /only valid with --session a8n-attached/);
});

await at("SIGTERM during execute runs cleanup then exits 143", async () => {
  freshRunsDir();
  const child = spawn("node", [CLI, "execute", "read.projectSummary",
    "--session", "fake", "--consent", "grant",
    "--close-timeout-ms", "400"], {
    env: { ...process.env, AE_DEVTOOLS_CLI_RUNS_DIR: RUNS_DIR, AE_DEVTOOLS_CLI_FAKE_CLOSE: "hang" },
    stdio: ["ignore", "pipe", "pipe"],
  });
  // wait until the marker shows the session is open, then interrupt —
  // signalling earlier would race session assignment and prove nothing
  const deadline = Date.now() + 15_000;
  let open = false;
  while (Date.now() < deadline && !open) {
    try {
      const files = existsSync(RUNS_DIR) ? readdirSync(RUNS_DIR).filter((f) => f.endsWith(".json")) : [];
      open = files.some((f) => JSON.parse(readFileSync(join(RUNS_DIR, f), "utf8")).status === "open");
    } catch { /* marker mid-write */ }
    if (!open) await new Promise((r) => setTimeout(r, 50));
  }
  assert.ok(open, "session never reached open state");
  child.kill("SIGTERM");
  const code = await new Promise((resolve) => child.on("exit", resolve));
  assert.equal(code, 143);
  const runs = run(["runs"]).body.runs;
  assert.equal(runs.length, 1);
  assert.equal(runs[0].status, "close-failed");
});

// ---- session-guard unit tests (injected fakes, no real processes) ----

// Issue #434: reap delegates the quit to ae-a8n's AfterEffects.terminate,
// which needs the launch-provenance record markSession captures from the
// session's sessionRoot. Tests seed a fake sessionRoot + record; the
// terminate itself is stubbed via terminateFn (the delegate's own
// census/permit logic is ae-a8n's contract, covered upstream).
function seedSessionRoot(dir, { pid = 4242, phase = "ready", executable = "/x.app/Contents/MacOS/After Effects" } = {}) {
  const sessionRoot = join(dir, "a8n-session");
  mkdirSync(sessionRoot, { recursive: true });
  writeFileSync(join(sessionRoot, "launch-provenance.json"), `${JSON.stringify({
    schema: "a8n.launch-provenance/v1",
    recordedAt: "2026-01-01T00:00:00.000Z",
    a8nVersion: "0.7.0",
    transport: "test",
    phase,
    host: { pid, startedAt: 1700000000000, identity: null, executable, platform: "darwin" },
  }, null, 2)}\n`);
  return sessionRoot;
}

const terminatedReport = (over = {}) => ({
  outcome: "terminated", pid: 4242, method: "graceful",
  disappearanceProven: true, supervision: "not-proven", phase: null,
  evidence: [], ...over,
});

await at("guard: stale owned marker is reapable only with confirm + single candidate", async () => {
  const dir = mkdtempSync(join(tmpdir(), "guard-test-"));
  try {
    const sessionRoot = seedSessionRoot(dir);
    const { runId } = await beginRun({ dir, sessionKind: "a8n", argv: ["execute", "x"] });
    markSession(dir, runId, {
      kind: "a8n", evidenceLevel: "verified on real host (macOS)",
      meta: {}, ownership: { kind: "owned", evidence: "test" },
      installDir: "/Applications/Adobe After Effects 2027",
      appPath: "/Applications/Adobe After Effects 2027/Adobe After Effects 2027.app",
      sessionRoot,
      close: async () => {},
    });
    endRun(dir, runId, "close-failed"); // simulate runner died mid-cleanup
    // Attested process evidence: the quit target must BE the ae-a8n
    // attested pid, not merely "an AE under the install dir".
    noteSessionProcess(dir, runId, {
      aePid: 4242,
      aePidStartStamp: "stamp-ae",
      guiSession: { uid: 501, asid: 42 },
      attestation: {
        source: ATTESTATION_SOURCE,
        ownershipKind: "owned",
        ownershipEvidence: "probe answered in owned session",
      },
    });

    const dead = () => false;
    const psOut = "  4242 /Applications/Adobe After Effects 2027/Adobe After Effects 2027.app/Contents/MacOS/After Effects\n";
    const exec = async (cmd, args) => {
      if (cmd === "ps" && args[0] === "-axo") return { stdout: psOut };
      throw new Error(`unexpected exec ${cmd} ${args}`);
    };
    const stampFn = async (pid) => (pid === 4242 ? "stamp-ae" : null);
    let terminateArgs = null;
    const terminateFn = async (args) => { terminateArgs = args; return terminatedReport(); };

    // no --confirm → refused, names the candidate
    let v = await reapRun(runId, { dir, confirm: false, aliveFn: dead, stampFn, exec, terminateFn });
    assert.equal(v.verdict, "REFUSED");
    assert.equal(v.reason, "CONFIRM_REQUIRED");
    assert.equal(v.candidate.pid, 4242);
    assert.equal(terminateArgs, null, "terminate must not run without --confirm");

    // --confirm → delegated graceful quit, disappearance proven upstream
    v = await reapRun(runId, { dir, confirm: true, aliveFn: dead, stampFn, exec, terminateFn });
    assert.equal(v.verdict, "REAPED");
    assert.equal(v.terminate.outcome, "terminated");
    assert.equal(v.terminate.disappearanceProven, true);
    assert.equal(terminateArgs.provenance.host.pid, 4242);
    assert.equal(existsSync(join(dir, `${runId}.json`)), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

await at("guard: attached/unknown ownership is never reaped", async () => {
  const dir = mkdtempSync(join(tmpdir(), "guard-test-"));
  try {
    const { runId } = await beginRun({ dir, sessionKind: "a8n" });
    markSession(dir, runId, {
      kind: "a8n", ownership: { kind: "attached", evidence: "pre-existing" },
      installDir: "/Applications/Adobe After Effects 2027",
    });
    endRun(dir, runId, "close-failed");
    const v = await reapRun(runId, {
      dir, confirm: true, aliveFn: () => false,
      exec: async () => ({ stdout: "" }),
    });
    assert.equal(v.verdict, "REFUSED");
    assert.equal(v.reason, "OWNERSHIP_NOT_OWNED");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

await at("guard: live runner and PID reuse both refuse reap", async () => {
  const dir = mkdtempSync(join(tmpdir(), "guard-test-"));
  try {
    const { runId } = await beginRun({ dir, sessionKind: "a8n" });
    markSession(dir, runId, {
      kind: "a8n", ownership: { kind: "owned", evidence: "t" },
      installDir: "/x", appPath: "/x.app",
    });
    endRun(dir, runId, "close-failed");

    // runner alive → refuse even with ownership proof
    let v = await reapRun(runId, { dir, confirm: true, aliveFn: () => true, exec: async () => ({ stdout: "" }) });
    assert.equal(v.reason, "RUNNER_ALIVE");

    // pid alive but start stamp differs → reuse → treated as dead, proceeds to ownership checks
    const { runId: runId2 } = await beginRun({ dir, sessionKind: "a8n" });
    markSession(dir, runId2, {
      kind: "a8n", ownership: { kind: "owned", evidence: "t" },
      installDir: "/x", appPath: "/x.app",
    });
    endRun(dir, runId2, "close-failed");
    noteSessionProcess(dir, runId2, {
      aePid: 5555,
      guiSession: { uid: 501, asid: 42 },
      attestation: {
        source: ATTESTATION_SOURCE,
        ownershipKind: "owned",
        ownershipEvidence: "probe answered in owned session",
      },
    });
    // craft marker with a start stamp, then simulate reuse
    const { readFileSync, writeFileSync } = await import("node:fs");
    const mf = join(dir, `${runId2}.json`);
    const m = JSON.parse(readFileSync(mf, "utf8"));
    m.pidStartStamp = "Mon Jan  1 00:00:00 2024";
    writeFileSync(mf, JSON.stringify(m));
    const exec = async (cmd, args) => {
      if (cmd === "ps" && args[0] === "-axo") return { stdout: "" }; // no AE candidates
      return { stdout: "" };
    };
    // stampFn signature is (pid) → stamp string; simulate PID reuse
    const stampFn = async () => "Tue Feb  2 00:00:00 2026";
    // Runner pid (this test process) is alive but stamp-mismatched → dead;
    // the attested aePid 5555 is dead too → zero candidates → CLEAN.
    const aliveOnlyRunner = (pid) => pid === process.pid;
    v = await reapRun(runId2, { dir, confirm: true, aliveFn: aliveOnlyRunner, stampFn, exec });
    // stamp mismatch → runnerAlive=false → owned + attested + zero candidates → CLEAN
    assert.equal(v.verdict, "CLEAN");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

await at("guard: owned marker without ae-a8n attestation is never reaped", async () => {
  const dir = mkdtempSync(join(tmpdir(), "guard-test-"));
  try {
    const { runId } = await beginRun({ dir, sessionKind: "a8n" });
    markSession(dir, runId, {
      kind: "a8n", ownership: { kind: "owned", evidence: "self-declared" },
      installDir: "/x", appPath: "/x.app",
    });
    endRun(dir, runId, "close-failed");
    // No noteSessionProcess → no attestation → refuse before any process scan.
    let v = await reapRun(runId, {
      dir, confirm: true, aliveFn: () => false,
      exec: async () => ({ stdout: "" }),
    });
    assert.equal(v.verdict, "REFUSED");
    assert.equal(v.reason, "NO_A8N_ATTESTATION");

    // Attestation with wrong source is equally refused.
    const { runId: runId2 } = await beginRun({ dir, sessionKind: "a8n" });
    markSession(dir, runId2, {
      kind: "a8n", ownership: { kind: "owned", evidence: "t" },
      installDir: "/x", appPath: "/x.app",
    });
    endRun(dir, runId2, "close-failed");
    noteSessionProcess(dir, runId2, {
      aePid: 4242,
      attestation: { source: "self-declared", ownershipKind: "owned", ownershipEvidence: "fake" },
    });
    v = await reapRun(runId2, {
      dir, confirm: true, aliveFn: () => false,
      exec: async () => ({ stdout: "" }),
    });
    assert.equal(v.verdict, "REFUSED");
    assert.equal(v.reason, "NO_A8N_ATTESTATION");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

await at("guard: listRuns marks unattested owned markers not reapable (Issue #219)", async () => {
  const dir = mkdtempSync(join(tmpdir(), "guard-test-"));
  try {
    // Same shape the MCP/VSCode surface guards write: ownership claims
    // "owned" but session.process attestation is absent by design.
    const { runId } = await beginRun({ dir, sessionKind: "a8n", surface: "mcp" });
    markSession(dir, runId, {
      kind: "a8n", evidenceLevel: "verified on real host (macOS)",
      meta: { aeVersion: "26.5-fake", ownership: "owned" },
      ownership: { kind: "owned", evidence: null },
    });
    endRun(dir, runId, "close-failed");
    const runs = await listRuns({ dir, aliveFn: () => false });
    assert.equal(runs.length, 1);
    assert.equal(runs[0].reapable, false);
    assert.equal(runs[0].reapBlockReason, "NO_A8N_ATTESTATION");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

await at("guard: single AE candidate that is NOT the attested pid is never quit", async () => {
  const dir = mkdtempSync(join(tmpdir(), "guard-test-"));
  try {
    const { runId } = await beginRun({ dir, sessionKind: "a8n" });
    markSession(dir, runId, {
      kind: "a8n", ownership: { kind: "owned", evidence: "t" },
      installDir: "/Applications/Adobe After Effects 2027",
      appPath: "/Applications/Adobe After Effects 2027/Adobe After Effects 2027.app",
    });
    endRun(dir, runId, "close-failed");
    // The run's AE (pid 4242) is gone; a DIFFERENT AE (pid 9999 — e.g. the
    // user's own session) is alive under the same install.
    noteSessionProcess(dir, runId, {
      aePid: 4242,
      attestation: {
        source: ATTESTATION_SOURCE,
        ownershipKind: "owned",
        ownershipEvidence: "probe answered in owned session",
      },
    });
    const exec = async (cmd, args) => {
      if (cmd === "ps" && args[0] === "-axo") {
        return { stdout: "  9999 /Applications/Adobe After Effects 2027/Adobe After Effects 2027.app/Contents/MacOS/After Effects\n" };
      }
      return { stdout: "" };
    };
    const v = await reapRun(runId, {
      dir, confirm: true, aliveFn: () => false, exec,
    });
    assert.equal(v.verdict, "REFUSED");
    assert.equal(v.reason, "PID_NOT_ATTESTED");
    assert.equal(v.attestedPid, 4242);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ---- liveness tri-state contract (Issue #423) ----
// reap requires PROOF of runner death (ESRCH). "unknown" — unexpected
// errno, unreadable start stamp, invalid pid — must refuse BEFORE any
// process scan or osascript, and must leave the marker in place.

async function attestedResidueMarker(dir) {
  const { runId } = await beginRun({ dir, sessionKind: "a8n" });
  markSession(dir, runId, {
    kind: "a8n", ownership: { kind: "owned", evidence: "t" },
    installDir: "/Applications/Adobe After Effects 2027",
    appPath: "/Applications/Adobe After Effects 2027/Adobe After Effects 2027.app",
  });
  endRun(dir, runId, "close-failed");
  noteSessionProcess(dir, runId, {
    aePid: 4242,
    aePidStartStamp: "stamp-ae",
    guiSession: { uid: 501, asid: 42 },
    attestation: {
      source: ATTESTATION_SOURCE,
      ownershipKind: "owned",
      ownershipEvidence: "probe answered in owned session",
    },
  });
  // Pin the runner start stamp so stamp-probe behavior is deterministic
  // regardless of whether the test host's `ps` succeeds inside beginRun.
  const mf = join(dir, `${runId}.json`);
  const m = JSON.parse(readFileSync(mf, "utf8"));
  m.pidStartStamp = "stamp-runner";
  writeFileSync(mf, JSON.stringify(m));
  return runId;
}

t("guard: reap refuses RUNNER_LIVENESS_UNKNOWN on unexpected probe errno — no scan, no quit, marker kept", async () => {
  const dir = mkdtempSync(join(tmpdir(), "guard-test-"));
  try {
    const runId = await attestedResidueMarker(dir);
    const errno = (code) => (_pid) => { const e = new Error("x"); e.code = code; throw e; };
    let execCalls = 0;
    const exec = async () => { execCalls += 1; return { stdout: "" }; };
    for (const kill of [errno("EINVAL"), () => { throw new Error("no code"); }]) {
      const v = await reapRun(runId, { dir, confirm: true, aliveFn: kill, exec });
      assert.equal(v.verdict, "REFUSED");
      assert.equal(v.reason, "RUNNER_LIVENESS_UNKNOWN");
      assert.equal(v.pid, process.pid);
    }
    assert.equal(execCalls, 0, "reap must not scan or quit when runner liveness is unknown");
    assert.ok(existsSync(join(dir, `${runId}.json`)), "marker must be retained on refusal");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

t("guard: reap refuses when runner is alive but start stamp unreadable — unknown, not reuse", async () => {
  const dir = mkdtempSync(join(tmpdir(), "guard-test-"));
  try {
    const runId = await attestedResidueMarker(dir);
    // Runner pid alive; recorded stamp exists; ps cannot read it →
    // identity unproven → refuse (previously this stayed RUNNER_ALIVE;
    // now it is explicitly UNKNOWN and still refuses).
    const v = await reapRun(runId, {
      dir, confirm: true,
      aliveFn: () => "alive",
      stampFn: async () => null,
      exec: async () => { throw new Error("must not exec"); },
    });
    assert.equal(v.verdict, "REFUSED");
    assert.equal(v.reason, "RUNNER_LIVENESS_UNKNOWN");
    assert.ok(existsSync(join(dir, `${runId}.json`)));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

t("guard: reap refuses ATTESTED_PID_LIVENESS_UNKNOWN instead of declaring CLEAN", async () => {
  const dir = mkdtempSync(join(tmpdir(), "guard-test-"));
  try {
    const runId = await attestedResidueMarker(dir);
    // Runner proven dead (ESRCH); no AE candidates under the install;
    // the attested aePid's own liveness probe errors unexpectedly.
    const v = await reapRun(runId, {
      dir, confirm: true,
      aliveFn: (pid) => (pid === 4242
        ? (() => { const e = new Error("x"); e.code = "EINVAL"; throw e; })()
        : "dead"),
      exec: async (cmd, args) => {
        if (cmd === "ps" && args[0] === "-axo") return { stdout: "" };
        return { stdout: "" };
      },
    });
    assert.equal(v.verdict, "REFUSED");
    assert.equal(v.reason, "ATTESTED_PID_LIVENESS_UNKNOWN");
    assert.equal(v.attestedPid, 4242);
    assert.ok(existsSync(join(dir, `${runId}.json`)), "marker must NOT be closed on unknown");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

t("guard: reap refuses PID_IDENTITY_UNKNOWN when attested stamp is unreadable", async () => {
  const dir = mkdtempSync(join(tmpdir(), "guard-test-"));
  try {
    const runId = await attestedResidueMarker(dir);
    const exec = async (cmd, args) => {
      if (cmd === "ps" && args[0] === "-axo") {
        return { stdout: "  4242 /Applications/Adobe After Effects 2027/Adobe After Effects 2027.app/Contents/MacOS/After Effects\n" };
      }
      return { stdout: "" };
    };
    const v = await reapRun(runId, {
      dir, confirm: true,
      aliveFn: () => "dead",
      stampFn: async () => null, // ps cannot read the live candidate's stamp
      exec,
    });
    assert.equal(v.verdict, "REFUSED");
    assert.equal(v.reason, "PID_IDENTITY_UNKNOWN");
    assert.ok(existsSync(join(dir, `${runId}.json`)));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

t("guard: listRuns reports RUNNER_LIVENESS_UNKNOWN and not reapable", async () => {
  const dir = mkdtempSync(join(tmpdir(), "guard-test-"));
  try {
    await attestedResidueMarker(dir);
    const errno = (_pid) => { const e = new Error("x"); e.code = "EINVAL"; throw e; };
    const runs = await listRuns({ dir, aliveFn: errno, stampFn: async () => null });
    assert.equal(runs.length, 1);
    assert.equal(runs[0].runnerLiveness, "unknown");
    assert.equal(runs[0].runnerAlive, false);
    assert.equal(runs[0].reapable, false);
    assert.equal(runs[0].reapBlockReason, "RUNNER_LIVENESS_UNKNOWN");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ---- failure diagnostics + diagnose (Issue #103, fake level only) ----

t("completed execute carries no diagnostics block (additive contract)", () => {
  const r = run(["execute", "read.projectSummary", "--session", "fake", "--consent", "grant"]).body;
  assert.equal(r.outcome, "COMPLETED");
  assert.equal(r.diagnostics, undefined);
});

t("host failure evidence carries diagnostics record + mapped sourcemap resolution", () => {
  freshRunsDir();
  const outDir = mkdtempSync(join(tmpdir(), "diag-out-"));
  try {
    const out = join(outDir, "evidence.json");
    const hostError = JSON.stringify({
      name: "ReferenceError",
      message: "injected host failure",
      line: 3,
      file: DIAG_FIXTURE_JSX,
    });
    const r = run(["execute", "read.projectSummary", "--session", "fake", "--consent", "grant",
      "--out", out], { AE_DEVTOOLS_CLI_FAKE_HOST_ERROR: hostError });
    assert.equal(r.body.diagnostics?.schema, "ae-devtools.cli.diagnostics/v1");
    assert.equal(r.body.diagnostics.status, "ok");
    const rec = r.body.diagnostics.records[0];
    assert.equal(rec.recordVersion, "ae-devtools.diagnostics/v1");
    assert.equal(rec.kind, "script-exception");
    assert.equal(rec.severity, "error");
    assert.equal(rec.source.assetKind, "jsx-script");
    assert.equal(rec.source.line, 3);
    assert.equal(rec.source.hostReported, true);
    assert.equal(rec.evidence, "fake");
    const res = r.body.diagnostics.resolutions[0];
    assert.equal(res.status, "mapped");
    assert.equal(res.original.file, "runtime-error.ts");
    assert.equal(res.original.line, 3);
    // The --out file holds the same evidence for `diagnose`.
    const saved = JSON.parse(readFileSync(out, "utf8"));
    assert.equal(saved.diagnostics.records.length, 1);
  } finally {
    rmSync(outDir, { recursive: true, force: true });
  }
});

t("host failure without a resolvable position records honest no-map/no-position", () => {
  const hostError = JSON.stringify({ name: "Error", message: "positionless failure" });
  const r = run(["execute", "read.projectSummary", "--session", "fake", "--consent", "grant"],
    { AE_DEVTOOLS_CLI_FAKE_HOST_ERROR: hostError });
  const res = r.body.diagnostics?.resolutions?.[0];
  assert.ok(res, "diagnostics.resolutions missing");
  // No line on the record → the resolver refuses to invent a position.
  assert.equal(res.status, "no-position");
});

t("wire FAILED outcome exits non-zero (Issue #105)", () => {
  const hostError = JSON.stringify({ name: "Error", message: "wire-level failure" });
  const r = run(["execute", "read.projectSummary", "--session", "fake", "--consent", "grant"],
    { AE_DEVTOOLS_CLI_FAKE_HOST_ERROR: hostError });
  assert.equal(r.body.outcome, "FAILED");
  assert.equal(r.code, 1);
});

t("adapter-level refusal produces a transport-outcome diagnostics record", () => {
  const r = run(["execute", "project.new", "--session", "fake", "--consent", "grant"]).body;
  assert.equal(r.outcome, "REFUSED"); // destructive confirm missing
  const rec = r.diagnostics?.records?.[0];
  assert.equal(rec?.recordVersion, "ae-devtools.diagnostics/v1");
  assert.equal(rec?.kind, "transport-outcome");
});

// ---- Issue #127 review fixes: outcome normalization + failure precedence ----

await at("diagnostics: failureOutcome normalizes spellings; failure status beats COMPLETED wire outcome", async () => {
  // wire uppercase REFUSED (used to slip through FAILURE_OUTCOMES)
  assert.equal(failureOutcome({ outcome: "REFUSED" }, "REFUSED"), "REFUSED");
  // adapter lowercase status with no wire outcome
  assert.equal(failureOutcome({ status: "refused", reason: "CONSENT_DENIED" }, "refused"), "REFUSED");
  // adapter ok:false payload: wire COMPLETED + status failed → FAILED wins
  assert.equal(failureOutcome({ outcome: "COMPLETED", status: "failed" }, "COMPLETED"), "FAILED");
  // clean completion is not a failure
  assert.equal(failureOutcome({ outcome: "COMPLETED" }, "COMPLETED"), null);
  assert.equal(isFailureResult({ outcome: "COMPLETED" }, "COMPLETED"), false);
  // host error object is failure evidence even with a clean outcome
  assert.equal(failureOutcome({ outcome: "COMPLETED", error: { message: "x" } }, "COMPLETED"), "FAILED");
});

t("normalizedOutcome/isUnknownOutcome normalize spellings; null-safe (Issue #226)", () => {
  // lowercase/mixed-case spellings normalize to the wire vocabulary
  assert.equal(normalizedOutcome({ status: "refused" }), "REFUSED");
  assert.equal(normalizedOutcome({ outcome: "completed" }), "COMPLETED");
  assert.equal(normalizedOutcome({ outcome: "WeIrD" }), "WeIrD"); // unknown spellings pass through verbatim
  assert.equal(normalizedOutcome(null), null);
  assert.equal(normalizedOutcome({}), null);
  // explicit outcome argument wins over result fields
  assert.equal(normalizedOutcome({ outcome: "COMPLETED" }, "failed"), "FAILED");
  // UNKNOWN detection is spelling-normalized: lowercase "unknown" is
  // the recoverable in-flight state; null/missing is not
  assert.equal(isUnknownOutcome({ outcome: "UNKNOWN" }), true);
  assert.equal(isUnknownOutcome({ status: "unknown" }), true);
  assert.equal(isUnknownOutcome({ outcome: "COMPLETED" }), false);
  assert.equal(isUnknownOutcome(null), false);
  assert.equal(isUnknownOutcome({}), false);
});

t("verify accepts --args and completes (readArgs forwarding, Issue #226)", () => {
  const r = run(["verify", "--session", "fake", "--consent", "grant",
    "--read-op", "read.projectSummary", "--args", '{"unused":true}']);
  assert.equal(r.body.outcome, "COMPLETED");
});

t("wire REFUSED outcome exits 1 and carries a diagnostics block", () => {
  const reply = JSON.stringify({
    ok: false,
    refusal: { code: "HOST_BUSY", message: "host reported busy/modal before execution" },
  });
  const r = run(["execute", "read.projectSummary", "--session", "fake", "--consent", "grant"],
    { AE_DEVTOOLS_CLI_FAKE_REPLY: reply });
  assert.equal(r.body.outcome, "REFUSED");
  assert.equal(r.code, 1);
  const rec = r.body.diagnostics?.records?.[0];
  assert.equal(rec?.kind, "transport-outcome");
  assert.equal(rec?.outcome, "REFUSED");
  assert.equal(rec?.severity, "warning");
  // reason code appears once (as code), host message is not dropped
  assert.match(rec?.message ?? "", /HOST_BUSY/);
  assert.match(rec?.message ?? "", /host reported busy\/modal/);
});

t("adapter payload failure reports FAILED outcome, exits 1 with FAILED record", () => {
  const reply = JSON.stringify({
    ok: true,
    result: JSON.stringify({ ok: false, error: { message: "adapter boom" } }),
  });
  const r = run(["execute", "read.projectSummary", "--session", "fake", "--consent", "grant"],
    { AE_DEVTOOLS_CLI_FAKE_REPLY: reply });
  // Issue #196: the reported outcome is normalized at the adapter —
  // a failure-bearing dispatch must never read COMPLETED on any surface.
  assert.equal(r.body.outcome, "FAILED");
  assert.equal(r.body.result?.status, "failed"); // adapter level
  assert.equal(r.body.result?.outcome, "FAILED");
  assert.equal(r.code, 1, "failure-bearing status must drive the exit code");
  const rec = r.body.diagnostics?.records?.[0];
  assert.equal(rec?.kind, "transport-outcome");
  assert.equal(rec?.outcome, "FAILED");
  assert.equal(rec?.severity, "error");
  assert.match(rec?.message ?? "", /adapter boom/);
});

t("diagnose resolves a stored --out evidence file through sourcemaps", () => {
  const dir = mkdtempSync(join(tmpdir(), "diag-evidence-"));
  const out = join(dir, "evidence.json");
  const hostError = JSON.stringify({
    name: "Error", message: "diag target", line: 3, file: DIAG_FIXTURE_JSX,
  });
  run(["execute", "read.projectSummary", "--session", "fake", "--consent", "grant",
    "--out", out], { AE_DEVTOOLS_CLI_FAKE_HOST_ERROR: hostError });
  const d = run(["diagnose", out]).body;
  assert.equal(d.schema, "ae-devtools.cli.diagnose/v1");
  assert.equal(d.recordCount, 1);
  assert.equal(d.results[0].recordValid, true);
  assert.equal(d.results[0].resolution.status, "mapped");
  assert.equal(d.results[0].resolution.original.file, "runtime-error.ts");
  rmSync(dir, { recursive: true, force: true });
});

t("diagnose accepts a bare diagnostics record and a surviving run marker", () => {
  const dir = mkdtempSync(join(tmpdir(), "diag-record-"));
  try {
    // bare ae-devtools.diagnostics/v1 record
    const recPath = join(dir, "record.json");
    writeFileSync(recPath, JSON.stringify({
      recordVersion: "ae-devtools.diagnostics/v1",
      kind: "script-exception",
      severity: "error",
      message: "bare record",
      collector: "test",
      occurredAt: new Date().toISOString(),
      source: { assetKind: "jsx-script", path: DIAG_FIXTURE_JSX, line: 3 },
    }));
    const d1 = run(["diagnose", recPath]).body;
    assert.equal(d1.recordCount, 1);
    assert.equal(d1.results[0].resolution.status, "mapped");

    // surviving marker (close-failed) linked to its --out evidence
    freshRunsDir();
    const out = join(dir, "run-evidence.json");
    const hostError = JSON.stringify({
      name: "Error", message: "marker run", line: 3, file: DIAG_FIXTURE_JSX,
    });
    const r = run(["execute", "read.projectSummary", "--session", "fake", "--consent", "grant",
      "--out", out], {
      AE_DEVTOOLS_CLI_FAKE_HOST_ERROR: hostError,
      AE_DEVTOOLS_CLI_FAKE_CLOSE: "throw",
    });
    assert.equal(r.code, 3);
    const marker = run(["runs"]).body.runs[0];
    assert.ok(marker, "expected a surviving run marker");
    const d2 = run(["diagnose", marker.runId]).body;
    assert.equal(d2.target.via, "run-marker");
    assert.equal(d2.recordCount, 1);
    assert.equal(d2.results[0].resolution.status, "mapped");
  } finally {
    rmSync(dir, { recursive: true, force: true });
    // The close-failed run intentionally survives — do not leak its
    // marker into the shared runs dir for later cases.
    freshRunsDir();
  }
});

await at("guard: attachEvidence refuses to overwrite a corrupt marker", async () => {
  const dir = mkdtempSync(join(tmpdir(), "guard-test-"));
  try {
    const runId = "run-corrupt-marker";
    const file = join(dir, `${runId}.json`);
    const corrupt = "{ this is not json ";
    writeFileSync(file, corrupt);
    // readMarker synthesizes a {status:"corrupt"} stub; writing it back
    // would destroy the original residue — attachEvidence must refuse.
    assert.equal(attachEvidence(dir, runId, { file: "/tmp/evidence.json" }), false);
    assert.equal(readFileSync(file, "utf8"), corrupt);
    // A healthy marker still accepts the link.
    const { runId: ok } = await beginRun({ dir, sessionKind: "fake" });
    assert.equal(attachEvidence(dir, ok, { file: "/tmp/evidence.json" }), true);
    const marker = JSON.parse(readFileSync(join(dir, `${ok}.json`), "utf8"));
    assert.equal(marker.evidenceFile, "/tmp/evidence.json");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

t("diagnose reports usage/IO errors honestly", () => {
  const missing = run(["diagnose", "/nonexistent/nope.json"]);
  assert.equal(missing.code, 2);
  assert.equal(missing.body.schema, "ae-devtools.cli.diagnose/v1");
  const noArg = run(["diagnose"]);
  assert.equal(noArg.code, 2);
});

t("diagnose recognizes a CLI error document explicitly", () => {
  const dir = mkdtempSync(join(tmpdir(), "diag-err-"));
  try {
    const p = join(dir, "err.json");
    writeFileSync(p, JSON.stringify({
      schema: "ae-devtools.cli.error/v1", code: "CLI_ERROR", message: "boom",
    }));
    const d = run(["diagnose", p]).body;
    assert.equal(d.source, "cli-error");
    assert.equal(d.recordCount, 0);
    assert.ok(d.notes.some((n) => n.includes("CLI_ERROR")), JSON.stringify(d.notes));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ---- Issue #197: shared argv parser + real-run kit -------------------

t("argv: --flag value / --flag=value / boolean / positional", () => {
  const { pos, flags } = parseArgs([
    "cmd", "tail", "--out", "ev.json", "--name=My Comp", "--force",
    "--empty=", "--next", "--other",
  ]);
  assert.deepEqual(pos, ["cmd", "tail"]);
  assert.equal(flags.out, "ev.json");
  assert.equal(flags.name, "My Comp");
  assert.equal(flags.force, true);
  assert.equal(flags.empty, "");
  // --next is followed by another flag → boolean, not a value
  assert.equal(flags.next, true);
  assert.equal(flags.other, true);
});

t("argv: multi collects repeated flags; singles stay last-wins", () => {
  const { flags, multi } = parseArgs(
    ["--reports-dir", "a", "--reports-dir=b", "--sentry-dir", "s", "--once", "1", "--once", "2"],
    { multi: ["reports-dir", "sentry-dir"] },
  );
  assert.deepEqual(multi["reports-dir"], ["a", "b"]);
  assert.deepEqual(multi["sentry-dir"], ["s"]);
  assert.equal(flags.once, "2");
  assert.equal(flags["reports-dir"], undefined);
});

t("argv: arg() returns string values only; hasFlag sees bare flags", () => {
  const argv = ["--install-dir", "/Applications/AE.app", "--force", "--empty="];
  assert.equal(argvArg("--install-dir", argv), "/Applications/AE.app");
  assert.equal(argvArg("--install-dir=/x", argv), undefined);
  assert.equal(argvArg("--missing", argv), undefined);
  // bare boolean is not a value
  assert.equal(argvArg("--force", argv), undefined);
  assert.equal(argvArg("--empty", argv), "");
  assert.equal(hasFlag("--force", argv), true);
  assert.equal(hasFlag("--missing", argv), false);
  // --flag=value form
  assert.equal(argvArg("--out", ["--out=/tmp/e.json"]), "/tmp/e.json");
});

await at("kit: createEvalDispatch binds consent scope and runScript args shape", async () => {
  const pin = { sessionId: "sess-1", aeVersion: "26.0", dispatchId: "d1" };
  const seen = [];
  const runner = { runScript: async (input) => { seen.push(input); return { outcome: "COMPLETED" }; } };
  let identity = "proj-a";
  const dispatch = createEvalDispatch({
    runner, pin,
    projectIdentity: () => identity,
    operationId: "op.test.eval",
    scriptProvenance: "test",
  });
  const r1 = await dispatch("source-one", "req-1");
  assert.equal(r1.outcome, "COMPLETED");
  const expectedScope = consentScopeFor({
    pin, operationId: "op.test.eval",
    args: { source: "source-one", dispatchArgs: null },
    projectIdentity: "proj-a",
  });
  assert.deepEqual(seen[0].consent.scope, expectedScope);
  assert.equal(seen[0].source, "source-one");
  assert.equal(seen[0].args, null);
  assert.equal(seen[0].projectIdentity, "proj-a");
  assert.equal(seen[0].trustedScriptOptIn, true);
  assert.equal(seen[0].scriptProvenance, "test");
  assert.equal(seen[0].requestId, "req-1");
  // lazy projectIdentity: re-bound identity is used on the next dispatch
  identity = "proj-b";
  await dispatch("source-two", "req-2", { extra: 1 });
  assert.equal(seen[1].projectIdentity, "proj-b");
  assert.deepEqual(seen[1].args, { extra: 1 });
  assert.deepEqual(seen[1].consent.scope, consentScopeFor({
    pin, operationId: "op.test.eval",
    args: { source: "source-two", dispatchArgs: { extra: 1 } },
    projectIdentity: "proj-b",
  }));
});

await at("kit: withTimeout rejects with TIMEOUT tag", async () => {
  await assert.rejects(
    withTimeout(new Promise(() => {}), 20, "probe"),
    /TIMEOUT probe/,
  );
  assert.equal(await withTimeout(Promise.resolve(7), 1000, "ok"), 7);
});

await at("kit: spawnMcpStdio round-trips NDJSON against a stub server", async () => {
  const records = [];
  const stub = [
    "const rl = require('node:readline').createInterface({ input: process.stdin });",
    "rl.on('line', (l) => {",
    "  const m = JSON.parse(l);",
    "  if (m.id !== undefined) process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: m.id, result: { echo: m.method } }) + '\\n');",
    "});",
  ].join(" ");
  const { child, send, notify, call } = spawnMcpStdio({
    scriptArgs: ["-e", stub],
    cwd: tmpdir(),
    onRecord: (o) => records.push(o),
    onStderr: () => {},
  });
  try {
    const res = await withTimeout(send("ping", {}), 5000, "stub");
    assert.equal(res.result.echo, "ping");
    notify("notifications/initialized");
    const tool = await withTimeout(call("ae_discover", {}), 5000, "stub-call");
    assert.equal(tool.result.echo, "tools/call");
    assert.ok(records.some((r) => r.rx && r.rx.result));
  } finally {
    child.kill("SIGKILL");
  }
});

await at("kit: spawnMcpStdio rejects pending sends when the child exits (Issue #219)", async () => {
  const { child, send } = spawnMcpStdio({
    scriptArgs: ["-e", "setTimeout(() => process.exit(0), 50)"],
    cwd: tmpdir(),
    onStderr: () => {},
  });
  try {
    await assert.rejects(
      withTimeout(send("ping", {}), 5000, "dead-child"),
      /exited with requests in flight/,
    );
  } finally {
    child.kill("SIGKILL");
  }
});

t("kit: aeProcessSnapshot and gitHeadAndDirty degrade honestly", async () => {
  const snap = await aeProcessSnapshot("ae-devtools-definitely-no-such-proc-197");
  assert.ok(Array.isArray(snap), JSON.stringify(snap));
  const git = await gitHeadAndDirty(HERE);
  assert.ok("head" in git && "dirty" in git);
  assert.ok(git.head === null || typeof git.head === "string");
});

// ---- Issue #384: conformance verdict helpers (fake-level) ----

t("kit: isCleanTimeoutProbe requires UNKNOWN AND exactly one send", () => {
  assert.equal(isCleanTimeoutProbe({ outcome: "UNKNOWN", sendDelta: 1 }), true);
  // A resend still lands UNKNOWN — the delta is what catches it.
  assert.equal(isCleanTimeoutProbe({ outcome: "UNKNOWN", sendDelta: 2 }), false);
  assert.equal(isCleanTimeoutProbe({ outcome: "UNKNOWN", sendDelta: 0 }), false);
  assert.equal(isCleanTimeoutProbe({ outcome: "COMPLETED", sendDelta: 1 }), false);
});

t("kit: isCleanServerShutdown requires the server's own exit-143 path", () => {
  const clean = { shutdownConfirmed: true, forcedKill: false, exitCode: 143, signalCode: null };
  assert.equal(isCleanServerShutdown(clean), true);
  // Exit 1 during shutdown (e.g. unhandled rejection in close) is NOT clean.
  assert.equal(isCleanServerShutdown({ ...clean, exitCode: 1 }), false);
  assert.equal(isCleanServerShutdown({ ...clean, exitCode: 0 }), false);
  // Death by signal means session.close() never confirmed the AE close.
  assert.equal(isCleanServerShutdown({ ...clean, exitCode: null, signalCode: "SIGTERM" }), false);
  assert.equal(isCleanServerShutdown({ ...clean, exitCode: null, signalCode: "SIGKILL" }), false);
  // SIGKILL rescue or unconfirmed exit is never clean.
  assert.equal(isCleanServerShutdown({ ...clean, forcedKill: true }), false);
  assert.equal(isCleanServerShutdown({ ...clean, shutdownConfirmed: false, exitCode: null, signalCode: null }), false);
});


// ---- Issue #227: runId path-traversal + AppleScript injection guards ----

await at("guard: non-run-* ids can never reach marker paths", async () => {
  const base = mkdtempSync(join(tmpdir(), "guard-trav-"));
  const dir = join(base, "runs");
  try {
    // A foreign .json in the runs dir is not a marker and is ignored.
    const { mkdirSync } = await import("node:fs");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "notes.json"), "{}");
    assert.equal((await listRuns({ dir, aliveFn: () => false })).length, 0);

    // reap on a traversal id refuses before touching the filesystem.
    let v = await reapRun("../../etc/passwd", { dir, confirm: true, exec: async () => ({ stdout: "" }) });
    assert.equal(v.verdict, "REFUSED");
    assert.equal(v.reason, "INVALID_RUN_ID");
    v = await reapRun("run-x/../../y", { dir, confirm: true, exec: async () => ({ stdout: "" }) });
    assert.equal(v.reason, "INVALID_RUN_ID");

    // endRun on a traversal id must not delete outside the runs dir.
    const victim = join(base, "victim.json");
    writeFileSync(victim, "{}");
    endRun(dir, "../victim", "closed");
    assert.ok(existsSync(victim), "endRun deleted a file outside the runs dir");
    rmSync(victim, { force: true });
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

await at("guard: reap delegates terminate to ae-a8n provenance — never a local osascript", async () => {
  const dir = mkdtempSync(join(tmpdir(), "guard-osa-"));
  try {
    // Issue #434: the quit is ae-a8n's AfterEffects.terminate, addressed
    // by the launch-provenance pid — a marker-controlled app path can no
    // longer reach an AppleScript literal at all. The exec seam throws
    // on osascript so any regression to a local quit fails loudly.
    const appPath = "/Applications/AE \"quoted\".app";
    const sessionRoot = seedSessionRoot(dir, {
      executable: `${appPath}/Contents/MacOS/After Effects`,
    });
    const { runId } = await beginRun({ dir, sessionKind: "a8n" });
    markSession(dir, runId, {
      kind: "a8n", ownership: { kind: "owned", evidence: "t" },
      installDir: "/x", appPath, sessionRoot,
    });
    endRun(dir, runId, "close-failed");
    noteSessionProcess(dir, runId, {
      aePid: 4242,
      attestation: {
        source: ATTESTATION_SOURCE,
        ownershipKind: "owned",
        ownershipEvidence: "probe answered in owned session",
      },
    });
    const exec = async (cmd, args) => {
      if (cmd === "osascript") throw new Error("reap must not run osascript directly");
      if (cmd === "ps" && args[0] === "-axo") {
        return { stdout: "  4242 " + appPath + "/Contents/MacOS/After Effects\n" };
      }
      return { stdout: "" };
    };
    let terminateArgs = null;
    const v = await reapRun(runId, {
      dir, confirm: true, aliveFn: () => false, exec,
      terminateFn: async (args) => { terminateArgs = args; return terminatedReport(); },
    });
    assert.equal(v.verdict, "REAPED");
    assert.ok(terminateArgs, "terminate delegate was not invoked");
    assert.equal(terminateArgs.provenance.host.pid, 4242);
    assert.equal(terminateArgs.provenance.host.executable, `${appPath}/Contents/MacOS/After Effects`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

await at("guard: reap refuses markers without launch provenance or with a pid mismatch", async () => {
  const dir = mkdtempSync(join(tmpdir(), "guard-prov-"));
  try {
    const psOut = "  4242 /x.app/Contents/MacOS/After Effects\n";
    const exec = async (cmd, args) => {
      if (cmd === "ps" && args[0] === "-axo") return { stdout: psOut };
      return { stdout: "" };
    };
    const base = {
      kind: "a8n", ownership: { kind: "owned", evidence: "t" },
      installDir: "/x", appPath: "/x.app",
    };
    const attest = {
      aePid: 4242,
      attestation: {
        source: ATTESTATION_SOURCE,
        ownershipKind: "owned",
        ownershipEvidence: "probe answered in owned session",
      },
    };
    const opts = {
      dir, confirm: true, aliveFn: () => false, exec,
      terminateFn: async () => terminatedReport(),
    };

    // Marker written before #434 (no sessionRoot) → no provenance.
    const { runId: old } = await beginRun({ dir, sessionKind: "a8n" });
    markSession(dir, old, { ...base });
    endRun(dir, old, "close-failed");
    noteSessionProcess(dir, old, attest);
    let v = await reapRun(old, opts);
    assert.equal(v.verdict, "REFUSED");
    assert.equal(v.reason, "NO_LAUNCH_PROVENANCE");

    // Provenance names a different pid than the attested aePid.
    const sessionRoot = seedSessionRoot(dir, { pid: 9999 });
    const { runId: mismatched } = await beginRun({ dir, sessionKind: "a8n" });
    markSession(dir, mismatched, { ...base, sessionRoot });
    endRun(dir, mismatched, "close-failed");
    noteSessionProcess(dir, mismatched, attest);
    v = await reapRun(mismatched, opts);
    assert.equal(v.verdict, "REFUSED");
    assert.equal(v.reason, "PROVENANCE_PID_MISMATCH");
    assert.equal(v.provenancePid, 9999);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

await at("guard: reap maps survived/unproven terminate reports honestly", async () => {
  const dir = mkdtempSync(join(tmpdir(), "guard-term-"));
  try {
    const sessionRoot = seedSessionRoot(dir);
    const psOut = "  4242 /x.app/Contents/MacOS/After Effects\n";
    const exec = async (cmd, args) => {
      if (cmd === "ps" && args[0] === "-axo") return { stdout: psOut };
      return { stdout: "" };
    };
    const seed = async () => {
      const { runId } = await beginRun({ dir, sessionKind: "a8n" });
      markSession(dir, runId, {
        kind: "a8n", ownership: { kind: "owned", evidence: "t" },
        installDir: "/x", appPath: "/x.app", sessionRoot,
      });
      endRun(dir, runId, "close-failed");
      noteSessionProcess(dir, runId, {
        aePid: 4242,
        attestation: {
          source: ATTESTATION_SOURCE,
          ownershipKind: "owned",
          ownershipEvidence: "probe answered in owned session",
        },
      });
      return runId;
    };
    const base = { dir, confirm: true, aliveFn: () => false, exec };

    let runId = await seed();
    let v = await reapRun(runId, {
      ...base,
      terminateFn: async () => terminatedReport({ outcome: "survived", method: "graceful", disappearanceProven: false }),
    });
    assert.equal(v.verdict, "QUIT_UNCONFIRMED");
    assert.ok(existsSync(join(dir, `${runId}.json`)), "marker kept when the host survives");

    runId = await seed();
    v = await reapRun(runId, {
      ...base,
      terminateFn: async () => terminatedReport({ outcome: "unproven", method: "graceful", disappearanceProven: false }),
    });
    assert.equal(v.verdict, "TERMINATE_UNPROVEN");
    assert.ok(existsSync(join(dir, `${runId}.json`)), "marker kept when disappearance is unproven");

    // already-gone is a proven resolution too — the marker closes.
    runId = await seed();
    v = await reapRun(runId, {
      ...base,
      terminateFn: async () => terminatedReport({ outcome: "already-gone", method: "none", disappearanceProven: true }),
    });
    assert.equal(v.verdict, "REAPED");
    assert.equal(v.terminate.method, "none");
    assert.equal(existsSync(join(dir, `${runId}.json`)), false);

    // An unresolvable/unsupported ae-a8n build refuses fail-closed —
    // nothing was signalled and the marker is kept.
    runId = await seed();
    const unavailable = new Error("no terminate surface");
    unavailable.code = "TERMINATE_DELEGATE_UNAVAILABLE";
    v = await reapRun(runId, { ...base, terminateFn: async () => { throw unavailable; } });
    assert.equal(v.verdict, "REFUSED");
    assert.equal(v.reason, "TERMINATE_DELEGATE_UNAVAILABLE");
    assert.ok(existsSync(join(dir, `${runId}.json`)), "marker kept when the delegate is unavailable");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

await at("guard: terminateOwnedHost wires provenance into a sessionRoot and requires the permit surface", async () => {
  const provenance = {
    schema: "a8n.launch-provenance/v1",
    host: { pid: 4242, startedAt: 1700000000000, executable: "/x.app/Contents/MacOS/After Effects", platform: "darwin" },
  };
  let seen = null;
  let written = null;
  const aeA8nModule = {
    TERMINATE_PERMIT: "terminate-owned-host",
    AfterEffects: {
      terminate: async (options) => {
        seen = options;
        // Read inside the call — the delegate removes the temp
        // sessionRoot before returning.
        written = JSON.parse(readFileSync(join(options.sessionRoot, "launch-provenance.json"), "utf8"));
        return terminatedReport();
      },
    },
  };
  const report = await terminateOwnedHost({ provenance, aeA8nModule });
  assert.equal(report.outcome, "terminated");
  assert.equal(seen.permit, "terminate-owned-host");
  assert.equal(seen.force, false, "the reaper never escalates to force kill");
  assert.equal(typeof seen.sessionRoot, "string");
  assert.equal(written.host.pid, 4242);
  // The temp sessionRoot is removed after the call.
  assert.equal(existsSync(seen.sessionRoot), false);

  // A build without the terminate surface fails closed.
  await assert.rejects(
    () => terminateOwnedHost({ provenance, aeA8nModule: { AfterEffects: {} } }),
    (e) => e?.code === "TERMINATE_DELEGATE_UNAVAILABLE",
  );
});

// ---- pidLiveness canonical semantics (Issues #253 item 2, #423) ----
// The guard and the recovery orchestrator share this probe. alive/dead/
// unknown are three DISTINCT states: "alive" only on kill-success or
// EPERM, "dead" ONLY on ESRCH, and EVERY other outcome — unexpected
// errno, a thrown non-errno, an invalid pid — is "unknown". Paths that
// require death proof (reap, verify-exit) must refuse on "unknown";
// paths that require alive proof (authorizeRecovery) must refuse on
// anything but "alive". pidAlive remains the boolean "proven alive"
// view for alive-only consumers.

t("guard: pidLiveness — success/EPERM alive, ESRCH dead, everything else unknown", () => {
  const errno = (code) => () => { const e = new Error("x"); e.code = code; throw e; };
  assert.equal(pidLiveness(1234, () => {}), "alive");
  assert.equal(pidLiveness(1234, errno("EPERM")), "alive");
  assert.equal(pidLiveness(1234, errno("ESRCH")), "dead");
  assert.equal(pidLiveness(1234, errno("EINVAL")), "unknown");
  assert.equal(pidLiveness(1234, () => { throw new Error("no code"); }), "unknown");
  assert.equal(pidLiveness(0, () => {}), "unknown");
  assert.equal(pidLiveness(-1, () => {}), "unknown");
  assert.equal(pidLiveness(1.5, () => {}), "unknown");
  assert.equal(pidLiveness("1234", () => {}), "unknown");
  assert.equal(pidLiveness(NaN, () => {}), "unknown");
});

t("guard: pidAlive is the proven-alive boolean view of pidLiveness", () => {
  const errno = (code) => () => { const e = new Error("x"); e.code = code; throw e; };
  assert.equal(pidAlive(1234, () => {}), true);
  assert.equal(pidAlive(1234, errno("EPERM")), true);
  assert.equal(pidAlive(1234, errno("ESRCH")), false);
  assert.equal(pidAlive(1234, errno("EINVAL")), false);
  assert.equal(pidAlive(1234, () => { throw new Error("no code"); }), false);
  assert.equal(pidAlive(0, () => {}), false);
  assert.equal(pidAlive(-1, () => {}), false);
  assert.equal(pidAlive(1.5, () => {}), false);
  assert.equal(pidAlive("1234", () => {}), false);
});

t("guard: livenessValue normalizes tri-state and legacy boolean probes", () => {
  assert.equal(livenessValue("alive"), "alive");
  assert.equal(livenessValue("dead"), "dead");
  assert.equal(livenessValue("unknown"), "unknown");
  assert.equal(livenessValue(true), "alive");
  assert.equal(livenessValue(false), "dead");
});

t("guard: processStartStampSync returns trimmed stamp or null", () => {
  const stamp = processStartStampSync(1, () => "  Mon Jan  1 00:00:00 2024\n");
  assert.equal(stamp, "Mon Jan  1 00:00:00 2024");
  assert.equal(processStartStampSync(1, () => "   \n"), null);
  assert.equal(processStartStampSync(1, () => { throw new Error("no ps"); }), null);
});

t("diagnose refuses marker-lookup traversal ids", () => {
  freshRunsDir();
  const r = run(["diagnose", "../outside-marker"]);
  assert.equal(r.code, 2);
  assert.equal(r.body.schema, "ae-devtools.cli.diagnose/v1");
  assert.ok(r.body.notes.some((n) => n.includes("no such file or run marker")), JSON.stringify(r.body.notes));
});

// ------------------------------------------------ supervision status (Issue #409)
// Fake level only: durable ae-a8n.supervision/v1 files in temp dirs.
// The CLI supervision command reads files — no session, no AE.

function writeSupDoc(dir, overrides = {}) {
  const doc = {
    schemaVersion: "ae-a8n.supervision/v1",
    sessionId: "s1",
    phase: "running",
    observationHealth: "ok",
    blocking: null,
    pendingRequests: [],
    enteredAt: new Date().toISOString(),
    deadline: null,
    evidence: [],
    monitor: {
      ownerId: "m", pid: 1, pidStart: null,
      acquiredAt: new Date().toISOString(), heartbeatAt: new Date().toISOString(),
    },
    history: [],
    updatedAt: new Date().toISOString(),
    ...overrides,
  };
  writeFileSync(join(dir, "supervision.json"), `${JSON.stringify(doc, null, 2)}\n`);
}

t("supervision --session-root reports the durable report, needs-human verbatim", () => {
  const dir = mkdtempSync(join(tmpdir(), "ae-sup-cli-"));
  writeSupDoc(dir, {
    phase: "needs-human",
    deadline: new Date(Date.now() + 60_000).toISOString(),
    blocking: {
      host: "none", detail: "sign-in required",
      windows: [{
        title: "Sign In", role: "AXWindow", subrole: "AXDialog", blocking: true,
        tier: "human-required", dialogClass: "sign-in", code: "X",
        texts: [], buttons: ["Cancel", "Sign In"],
      }],
    },
  });
  const r = run(["supervision", "--session-root", dir]);
  assert.equal(r.code, 0);
  assert.equal(r.body.schema, "ae-devtools.cli.supervision/v1");
  assert.equal(r.body.resolvedFrom, "session-root");
  assert.equal(r.body.supervision.status, "observed");
  assert.equal(r.body.supervision.phase, "needs-human");
  assert.equal(r.body.supervision.needsHuman.reason, "sign-in required");
  assert.deepEqual(r.body.supervision.needsHuman.options.sort(), ["Cancel", "Sign In"]);
  assert.match(r.body.supervision.needsHuman.resumePath, /supervision status/);
  rmSync(dir, { recursive: true, force: true });
});

t("supervision --workdir derives <workdir>/a8n-session; absent state is unavailable", () => {
  const workdir = mkdtempSync(join(tmpdir(), "ae-sup-wd-"));
  const sessionDir = join(workdir, "a8n-session");
  mkdirSync(sessionDir, { recursive: true });
  const absent = run(["supervision", "--workdir", workdir]);
  assert.equal(absent.code, 1);
  assert.equal(absent.body.resolvedFrom, "workdir");
  assert.equal(absent.body.supervision.status, "unavailable");
  assert.equal(absent.body.supervision.source, "absent");
  writeSupDoc(sessionDir);
  const observed = run(["supervision", "--workdir", workdir]);
  assert.equal(observed.code, 0);
  assert.equal(observed.body.supervision.phase, "running");
  rmSync(workdir, { recursive: true, force: true });
});

t("supervision without a resolvable dir is a usage error", () => {
  const r = run(["supervision"]);
  assert.equal(r.code, 2);
  assert.equal(r.body.code, "USAGE");
});

t("supervision absent/corrupt state exits 1, never reports healthy", () => {
  const dir = mkdtempSync(join(tmpdir(), "ae-sup-none-"));
  const absent = run(["supervision", "--session-root", dir]);
  assert.equal(absent.code, 1);
  assert.equal(absent.body.supervision.status, "unavailable");
  assert.equal(absent.body.supervision.source, "absent");
  writeFileSync(join(dir, "supervision.json"), "not json");
  const corrupt = run(["supervision", "--session-root", dir]);
  assert.equal(corrupt.code, 1);
  assert.equal(corrupt.body.supervision.source, "corrupt");
  rmSync(dir, { recursive: true, force: true });
});

t("supervision --wait-ms is bounded: running phase times out honestly", () => {
  const dir = mkdtempSync(join(tmpdir(), "ae-sup-wait-"));
  writeSupDoc(dir);
  const started = Date.now();
  const r = run(["supervision", "--session-root", dir, "--wait-ms", "200", "--wait-phases", "blocked,needs-human"]);
  assert.equal(r.code, 0);
  assert.equal(r.body.wait.timedOut, true);
  assert.equal(r.body.supervision.phase, "running");
  assert.ok(Date.now() - started < 10_000);
  rmSync(dir, { recursive: true, force: true });
});

// ---- panel command (Issue #436 / ae-a8n#343) ----

t("panel refuses without --consent grant before any session opens", () => {
  const r = run(["panel", "identify", "--locator", '{"title":"Project"}', "--session", "fake"]);
  assert.equal(r.code, 2);
  assert.equal(r.body.schema, "ae-devtools.panel/v1");
  assert.equal(r.body.status, "refused");
  assert.equal(r.body.reason, "CONSENT_NOT_GRANTED");
  assert.equal(r.body.dispatched, false);
});

t("panel on fake session reports unavailable honestly (no ae-a8n host)", () => {
  const r = run(["panel", "identify", "--locator", '{"title":"Project"}', "--session", "fake", "--consent", "grant"]);
  assert.equal(r.code, 1);
  assert.equal(r.body.schema, "ae-devtools.panel/v1");
  assert.equal(r.body.status, "unavailable");
  assert.equal(r.body.dispatched, false);
  assert.equal(r.body.session.kind, "fake");
  assert.equal(r.body.session.evidenceLevel, "fake/mock only");
  assert.ok(Array.isArray(r.body.nextActions) && r.body.nextActions.length > 0);
  assert.ok(r.body.cleanup, "panel runs still settle session cleanup");
});

t("panel capabilities on fake session is unavailable, not a fabricated catalog", () => {
  const r = run(["panel", "capabilities", "--session", "fake", "--consent", "grant"]);
  assert.equal(r.code, 1);
  assert.equal(r.body.status, "unavailable");
});

t("panel usage errors refuse BEFORE session open (bad action / locator / size)", () => {
  const badAction = run(["panel", "bogus", "--consent", "grant"]);
  assert.equal(badAction.code, 2);
  assert.match(badAction.body.error, /usage: panel/);

  // Missing/empty/malformed locator and missing resize size are usage
  // errors — validated pre-flight so they never open a session.
  const noLocator = run(["panel", "identify", "--session", "fake", "--consent", "grant"]);
  assert.equal(noLocator.code, 2);
  assert.equal(noLocator.body.code, "USAGE");
  assert.match(noLocator.body.message, /locator must be an object/);

  const badLocatorJson = run(["panel", "identify", "--locator", "{oops", "--consent", "grant"]);
  assert.equal(badLocatorJson.code, 2);
  assert.equal(badLocatorJson.body.code, "USAGE");

  const emptyLocator = run(["panel", "identify", "--locator", "{}", "--consent", "grant"]);
  assert.equal(emptyLocator.code, 2);
  assert.equal(emptyLocator.body.code, "USAGE");
  assert.match(emptyLocator.body.message, /at least one field/);

  const noSize = run(["panel", "resize", "--locator", '{"title":"x"}', "--consent", "grant"]);
  assert.equal(noSize.code, 2);
  assert.equal(noSize.body.code, "USAGE");
  assert.match(noSize.body.message, /size must be an object/);
});

t("panel run leaves no run marker after clean close (residue parity)", async () => {
  freshRunsDir();
  const r = run(["panel", "capabilities", "--session", "fake", "--consent", "grant"]);
  assert.equal(r.code, 1);
  const markers = await listRuns({ dir: RUNS_DIR });
  assert.equal(markers.length, 0, "cleanly closed run must not leave a marker");
});

// ---- workspace command (Issue #438 / ae-a8n#345) ----

t("workspace refuses without --consent grant before any session opens", () => {
  const r = run(["workspace", "observe", "--session", "fake"]);
  assert.equal(r.code, 2);
  assert.equal(r.body.schema, "ae-devtools.workspace/v1");
  assert.equal(r.body.status, "refused");
  assert.equal(r.body.reason, "CONSENT_NOT_GRANTED");
  assert.equal(r.body.dispatched, false);
});

t("workspace on fake session reports unavailable honestly (no ae-a8n host)", () => {
  const r = run(["workspace", "observe", "--session", "fake", "--consent", "grant"]);
  assert.equal(r.code, 1);
  assert.equal(r.body.schema, "ae-devtools.workspace/v1");
  assert.equal(r.body.status, "unavailable");
  assert.equal(r.body.dispatched, false);
  assert.equal(r.body.session.kind, "fake");
  assert.equal(r.body.session.evidenceLevel, "fake/mock only");
  assert.ok(Array.isArray(r.body.nextActions) && r.body.nextActions.length > 0);
  assert.ok(r.body.cleanup, "workspace runs still settle session cleanup");
});

t("workspace capabilities on fake session is unavailable, not a fabricated catalog", () => {
  const r = run(["workspace", "capabilities", "--session", "fake", "--consent", "grant"]);
  assert.equal(r.code, 1);
  assert.equal(r.body.status, "unavailable");
});

t("workspace usage errors refuse BEFORE session open (bad action / name / request / expected)", () => {
  const badAction = run(["workspace", "bogus", "--consent", "grant"]);
  assert.equal(badAction.code, 2);
  assert.match(badAction.body.error, /usage: workspace/);

  const noName = run(["workspace", "switchTo", "--session", "fake", "--consent", "grant"]);
  assert.equal(noName.code, 2);
  assert.equal(noName.body.code, "USAGE");
  assert.match(noName.body.message, /name must be a non-empty string/);

  const emptyName = run(["workspace", "switchTo", "--name", "  ", "--session", "fake", "--consent", "grant"]);
  assert.equal(emptyName.code, 2);
  assert.equal(emptyName.body.code, "USAGE");

  const noRequest = run(["workspace", "arrange", "--session", "fake", "--consent", "grant"]);
  assert.equal(noRequest.code, 2);
  assert.equal(noRequest.body.code, "USAGE");
  assert.match(noRequest.body.message, /request must be a JSON object/);

  const badRequestJson = run(["workspace", "arrange", "--request", "{oops", "--session", "fake", "--consent", "grant"]);
  assert.equal(badRequestJson.code, 2);
  assert.equal(badRequestJson.body.code, "USAGE");
  assert.match(badRequestJson.body.message, /--request is not valid JSON/);

  const noExpected = run(["workspace", "verifyRestore", "--session", "fake", "--consent", "grant"]);
  assert.equal(noExpected.code, 2);
  assert.equal(noExpected.body.code, "USAGE");
  assert.match(noExpected.body.message, /expected must be a JSON object/);
});

t("workspace run leaves no run marker after clean close (residue parity)", async () => {
  freshRunsDir();
  const r = run(["workspace", "capabilities", "--session", "fake", "--consent", "grant"]);
  assert.equal(r.code, 1);
  const markers = await listRuns({ dir: RUNS_DIR });
  assert.equal(markers.length, 0, "cleanly closed run must not leave a marker");
});


// ---- evidence command (Issue #439 / ae-a8n#346) ----

t("evidence refuses without --consent grant before any session opens", () => {
  const r = run(["evidence", "document", "--session", "fake"]);
  assert.equal(r.code, 2);
  assert.equal(r.body.schema, "ae-devtools.evidence/v1");
  assert.equal(r.body.status, "refused");
  assert.equal(r.body.reason, "CONSENT_NOT_GRANTED");
  assert.equal(r.body.dispatched, false);
});

t("evidence on fake session reports unavailable honestly (no ae-a8n host)", () => {
  const r = run(["evidence", "capabilities", "--session", "fake", "--consent", "grant"]);
  assert.equal(r.code, 1);
  assert.equal(r.body.schema, "ae-devtools.evidence/v1");
  assert.equal(r.body.evidence?.status ?? r.body.status, "unavailable");
  assert.ok(r.body.cleanup, "evidence runs still settle session cleanup");
});

t("evidence capabilities on fake session is unavailable, not a fabricated catalog", () => {
  const r = run(["evidence", "capabilities", "--session", "fake", "--consent", "grant"]);
  assert.equal(r.body.status, "unavailable");
  assert.equal(r.body.dispatched, false);
  assert.match(r.body.nextActions[0], /--session a8n/);
});

t("evidence usage errors refuse BEFORE session open (bad action / requestId / refs / scope / options / id)", () => {
  const badAction = run(["evidence", "bogus", "--consent", "grant"]);
  assert.equal(badAction.code, 2);
  assert.match(badAction.body.error, /usage: evidence/);

  const noRequestId = run(["evidence", "join", "--session", "fake", "--consent", "grant"]);
  assert.equal(noRequestId.code, 2);
  assert.equal(noRequestId.body.code, "USAGE");

  const blankRequestId = run(["evidence", "join", "--request-id", "  ", "--session", "fake", "--consent", "grant"]);
  assert.equal(blankRequestId.code, 2);
  assert.equal(blankRequestId.body.code, "USAGE");

  const noRefs = run(["evidence", "setRefs", "--session", "fake", "--consent", "grant"]);
  assert.equal(noRefs.code, 2);
  assert.equal(noRefs.body.code, "USAGE");

  const badRefsJson = run(["evidence", "setRefs", "--refs", "{oops", "--session", "fake", "--consent", "grant"]);
  assert.equal(badRefsJson.code, 2);
  assert.match(badRefsJson.body.message, /--refs is not valid JSON/);

  const noScope = run(["evidence", "recordStart", "--session", "fake", "--consent", "grant"]);
  assert.equal(noScope.code, 2);
  assert.equal(noScope.body.code, "USAGE");

  const badKind = run(["evidence", "recordStart", "--scope", '{"kind":"screen"}', "--session", "fake", "--consent", "grant"]);
  assert.equal(badKind.code, 2);
  assert.equal(badKind.body.code, "USAGE");

  const noId = run(["evidence", "recordStop", "--session", "fake", "--consent", "grant"]);
  assert.equal(noId.code, 2);
  assert.equal(noId.body.code, "USAGE");
});

t("evidence run leaves no run marker after clean close (residue parity)", async () => {
  freshRunsDir();
  const r = run(["evidence", "capabilities", "--session", "fake", "--consent", "grant"]);
  assert.equal(r.code, 1);
  const markers = await listRuns({ dir: RUNS_DIR });
  assert.equal(markers.length, 0, "cleanly closed run must not leave a marker");
});


// ---- input command (Issue #437 / ae-a8n#344) ----

t("input refuses without --consent grant before any session opens", () => {
  const r = run(["input", "identify", "--locator", '{"title":"x"}', "--session", "fake"]);
  assert.equal(r.code, 2);
  assert.equal(r.body.schema, "ae-devtools.input/v1");
  assert.equal(r.body.status, "refused");
  assert.equal(r.body.reason, "CONSENT_NOT_GRANTED");
  assert.equal(r.body.dispatched, false);
});

t("input on fake session reports unavailable honestly (no ae-a8n host)", () => {
  const r = run(["input", "identify", "--locator", '{"title":"x"}', "--session", "fake", "--consent", "grant"]);
  assert.equal(r.code, 1);
  assert.equal(r.body.schema, "ae-devtools.input/v1");
  assert.equal(r.body.status, "unavailable");
  assert.equal(r.body.dispatched, false);
  assert.ok(r.body.cleanup, "input runs still settle session cleanup");
});

t("input capabilities on fake session is unavailable, not a fabricated matrix", () => {
  const r = run(["input", "capabilities", "--session", "fake", "--consent", "grant"]);
  assert.equal(r.body.status, "unavailable");
  assert.equal(r.body.dispatched, false);
  assert.match(r.body.nextActions[0], /--session a8n/);
});

t("input usage errors refuse BEFORE session open (bad action / locator / args)", () => {
  const badAction = run(["input", "bogus", "--consent", "grant"]);
  assert.equal(badAction.code, 2);
  assert.match(badAction.body.error, /usage: input/);

  const noLocator = run(["input", "identify", "--session", "fake", "--consent", "grant"]);
  assert.equal(noLocator.code, 2);
  assert.equal(noLocator.body.code, "USAGE");
  assert.match(noLocator.body.message, /locator must be an object/);

  const badLocatorJson = run(["input", "identify", "--locator", "{oops", "--session", "fake", "--consent", "grant"]);
  assert.equal(badLocatorJson.code, 2);
  assert.match(badLocatorJson.body.message, /--locator is not valid JSON/);

  const emptyLocator = run(["input", "identify", "--locator", "{}", "--session", "fake", "--consent", "grant"]);
  assert.equal(emptyLocator.code, 2);
  assert.equal(emptyLocator.body.code, "USAGE");

  const badArgsJson = run(["input", "press", "--locator", '{"title":"x"}', "--args", "{oops", "--session", "fake", "--consent", "grant"]);
  assert.equal(badArgsJson.code, 2);
  assert.match(badArgsJson.body.message, /--args is not valid JSON/);

  const noKey = run(["input", "press", "--locator", '{"title":"x"}', "--session", "fake", "--consent", "grant"]);
  assert.equal(noKey.code, 2);
  assert.equal(noKey.body.code, "USAGE");
  assert.match(noKey.body.message, /args\.key/);

  const noText = run(["input", "typeDirect", "--locator", '{"title":"x"}', "--session", "fake", "--consent", "grant"]);
  assert.equal(noText.code, 2);
  assert.equal(noText.body.code, "USAGE");
  assert.match(noText.body.message, /args\.text/);
});

t("input run leaves no run marker after clean close (residue parity)", async () => {
  freshRunsDir();
  const r = run(["input", "capabilities", "--session", "fake", "--consent", "grant"]);
  assert.equal(r.code, 1);
  const markers = await listRuns({ dir: RUNS_DIR });
  assert.equal(markers.length, 0, "cleanly closed run must not leave a marker");
});

// ---- Issue #435: CLI/MCP/VSCode supervision parity ----
// All three surfaces must return the SAME runtime facts for the same
// durable ae-a8n.supervision/v1 state: same snapshot fields, same
// nextActions/stateFile passthrough. VSCode delegates literally to the
// MCP tool; the contract pinned here is CLI-subprocess vs MCP callTool
// vs the dir-addressed shared reader — identical modulo wall-clock
// readAt stamps.

const NEW_A8N_MOD = { supervisionReport: upstreamSupervisionReport };

function supervisionFixtureDir() {
  const dir = mkdtempSync(join(tmpdir(), "ae-sup-parity-"));
  writeFileSync(join(dir, "supervision.json"), `${JSON.stringify({
    schemaVersion: "ae-a8n.supervision/v1",
    sessionId: "s1", phase: "needs-human", observationHealth: "ok",
    blocking: {
      host: "none", detail: "modal up",
      windows: [{
        title: "License", role: "AXWindow", subrole: "AXDialog", blocking: true,
        tier: "human-required", dialogClass: "license", code: "X",
        texts: [], buttons: ["OK"],
      }],
    },
    pendingRequests: [],
    enteredAt: new Date(Date.now() - 60_000).toISOString(),
    deadline: new Date(Date.now() + 60_000).toISOString(),
    evidence: [],
    monitor: {
      ownerId: "m", pid: 1, pidStart: null,
      acquiredAt: new Date(Date.now() - 120_000).toISOString(),
      heartbeatAt: new Date(Date.now() - 1_000).toISOString(),
    },
    history: [], updatedAt: new Date().toISOString(),
  }, null, 2)}\n`);
  return dir;
}

function stripReadAt(value) {
  if (Array.isArray(value)) return value.map(stripReadAt);
  if (value !== null && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value)
        .filter(([k]) => k !== "readAt")
        .map(([k, v]) => [k, stripReadAt(v)]),
    );
  }
  return value;
}

await at("supervision parity: CLI / MCP / VSCode return identical runtime facts (Issue #435)", async () => {
  const dir = supervisionFixtureDir();
  try {
    // Surface 1 — CLI subprocess: `supervision --session-root`.
    const cli = run(["supervision", "--session-root", dir]);
    assert.equal(cli.code, 0, `cli supervision failed: ${JSON.stringify(cli.body)}`);
    assert.equal(cli.body.schema, "ae-devtools.cli.supervision/v1");
    const cliSnap = cli.body.supervision;
    assert.equal(cliSnap.status, "observed");
    assert.equal(cliSnap.phase, "needs-human");

    // Surface 2 — MCP ae_supervision with explicit sessionRoot and no
    // open session: resolves the module lazily, same durable read.
    const mcpRes = await callTool("ae_supervision", { sessionRoot: dir }, {
      peekSession: () => ({ session: null }),
      resolveSupervisionModule: async () => NEW_A8N_MOD,
    });
    const mcpPayload = JSON.parse(mcpRes?.content?.[0]?.text ?? "{}");
    const mcpSnap = mcpPayload.supervision;
    assert.equal(mcpSnap.status, "observed");
    assert.equal(mcpSnap.phase, "needs-human");

    // Surface 3 — VSCode controller.supervision delegates to the SAME
    // MCP tool (structural parity by construction; verified end-to-end
    // here against a stubbed session factory that must never be called).
    const spyCalls = [];
    const controller = createController({
      sessionFactory: async () => { spyCalls.push("open"); return openFakeSession(); },
      ui: { confirm: async () => true, info: async () => {}, error: async () => {} },
    });
    const vsc = await controller.supervision({ sessionRoot: dir });
    assert.equal(vsc.command, "ae_supervision");
    assert.equal(vsc.supervision.status, "observed");
    assert.equal(spyCalls.length, 0, "supervision must never open a session");

    // Parity: identical facts across all three surfaces (readAt is a
    // wall-clock stamp, not a runtime fact).
    assert.deepEqual(stripReadAt(mcpSnap), stripReadAt(cliSnap));
    assert.deepEqual(stripReadAt(vsc.supervision), stripReadAt(cliSnap));

    // The shared dir-addressed reader produces the same snapshot the
    // surfaces embed — one decode path, no per-surface drift.
    const shared = supervisionSnapshotForDir(dir, { aeA8n: NEW_A8N_MOD });
    assert.deepEqual(stripReadAt(shared), stripReadAt(cliSnap));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

await finish("tests passed");
