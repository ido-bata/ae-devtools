/**
 * supervision-contract.test.mjs — Issue #435 (parent #425 T004,
 * D-INTEGRATION): the fake-host contract matrix for the ADR-0018
 * delegation removal.
 *
 * Cells pinned here:
 *
 *   - old build (pre-contract ae-a8n: no `supervisionReport` export)
 *     → honest `unavailable`/`unsupported`, never a fabricated report;
 *   - new build + durable state → verbatim upstream report;
 *   - absent / corrupt / future-schema state → unavailable, and corrupt
 *     escalates to `unknown` (never clean);
 *   - stale monitor heartbeat → `monitor-lost` → `unknown`;
 *   - expired phase deadline → bounded wait reports deadlineExceeded;
 *   - UNKNOWN/late-result verdict discipline → supervision can only
 *     escalate, never upgrade a verdict;
 *   - unsafe reap negatives → foreign/attached ownership, missing
 *     attestation, live runner all refuse;
 *   - attached read-only → a failed target-guard serves no stale report.
 *
 * Plus the mechanical absence check #425's AC demands: the retired
 * local decoder / health re-evaluation / lease port must not exist in
 * the supervision modules — `waitForSupervisionPhase` remains ONLY as
 * the ADR-permitted phase-deadline adapter.
 *
 * Everything is fake/contract level: durable JSON in tmp dirs, injected
 * liveness probes, the real pinned ae-a8n `supervisionReport` as the
 * "new build". No After Effects, no monitor, no GUI.
 */
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";

import {
  supervisionSnapshotForDir,
  awaitSupervisionPhaseForDir,
  guardedSupervisionSnapshot,
  supervisionSnapshotForSession,
} from "../supervision.mjs";
import {
  supervisionEscalation,
  supervisionBlocksClean,
  stricterVerdict,
  supervisionStatePath,
  supervisionReportFor,
  supportsSupervisionApi,
} from "../../a8n-transport/supervision.mjs";
import { supervisionReport as upstreamSupervisionReport } from "@ido-bata/ae-a8n";
import { reapRun, GUARD_SCHEMA } from "../../devtools-cli/session-guard.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const PKG = join(HERE, "..", "..");

// The "new build": the pinned ae-a8n module's real supervisionReport —
// the same shape openSliceSession attaches as slice.aeA8nModule.
const NEW_BUILD = { supervisionReport: upstreamSupervisionReport };
// The "old build": ae-a8n 0.6.0-era — no supervision contract export.
const OLD_BUILD = {};

function tmp() {
  return mkdtempSync(join(tmpdir(), "ae-sup-contract-"));
}

function writeDoc(dir, overrides = {}, monitorOverrides = {}) {
  const now = new Date();
  const doc = {
    schemaVersion: "ae-a8n.supervision/v1",
    sessionId: "s1",
    phase: "running",
    observationHealth: "ok",
    blocking: null,
    pendingRequests: [],
    enteredAt: new Date(now.getTime() - 60_000).toISOString(),
    deadline: null,
    evidence: [],
    monitor: {
      ownerId: "m", pid: 1, pidStart: null,
      acquiredAt: new Date(now.getTime() - 120_000).toISOString(),
      heartbeatAt: new Date(now.getTime() - 1_000).toISOString(),
      ...monitorOverrides,
    },
    history: [],
    updatedAt: now.toISOString(),
    ...overrides,
  };
  writeFileSync(supervisionStatePath(dir), `${JSON.stringify(doc, null, 2)}\n`);
  return doc;
}

function stripVolatile(snapshot) {
  // readAt/readAt-derived fields differ between surfaces by wall clock;
  // parity is asserted on everything else.
  const { readAt: _r, ...rest } = snapshot ?? {};
  return JSON.parse(JSON.stringify(rest));
}

// ------------------------------------------------------------ build matrix

test("matrix: new build serves the upstream report verbatim", () => {
  const dir = tmp();
  writeDoc(dir, { phase: "blocked", deadline: new Date(Date.now() + 60_000).toISOString() });
  const snap = supervisionSnapshotForDir(dir, { aeA8n: NEW_BUILD });
  assert.equal(snap.status, "observed");
  assert.equal(snap.phase, "blocked");
  assert.equal(snap.health, "ok");
});

test("matrix: old build (no supervisionReport export) is honest unsupported — for every read shape", () => {
  const dir = tmp();
  writeDoc(dir);
  for (const mod of [OLD_BUILD, null, { supervisionReport: "nope" }]) {
    const report = supervisionReportFor(mod, dir);
    assert.equal(report.status, "unavailable");
    assert.equal(report.source, "unsupported");
    const snap = supervisionSnapshotForDir(dir, { aeA8n: mod });
    assert.equal(snap.status, "unavailable");
    assert.equal(snap.source, "unsupported");
  }
  assert.equal(supportsSupervisionApi(OLD_BUILD), false);
  assert.equal(supportsSupervisionApi(NEW_BUILD), true);
});

test("matrix: absent and corrupt state stay unavailable — corrupt escalates unknown, never clean", () => {
  const absent = supervisionSnapshotForDir(tmp(), { aeA8n: NEW_BUILD });
  assert.equal(absent.status, "unavailable");
  assert.equal(absent.source, "absent");

  const corruptDir = tmp();
  writeFileSync(supervisionStatePath(corruptDir), "{not json");
  const corrupt = supervisionSnapshotForDir(corruptDir, { aeA8n: NEW_BUILD });
  assert.equal(corrupt.status, "unavailable");
  assert.equal(corrupt.source, "corrupt");
  // The escalation mapping receives the SNAPSHOT-level report shape the
  // surfaces actually hold: unavailable/corrupt → unknown.
  assert.equal(
    supervisionEscalation({ status: "unavailable", source: "corrupt" }),
    "unknown",
  );
  assert.equal(supervisionBlocksClean({ status: "unavailable", source: "corrupt" }), true);
});

test("matrix: future schema version is not observed as healthy", () => {
  const dir = tmp();
  writeDoc(dir, { schemaVersion: "ae-a8n.supervision/v999" });
  const snap = supervisionSnapshotForDir(dir, { aeA8n: NEW_BUILD });
  // Whatever the upstream contract decides, the consumer must not see a
  // fabricated "running/ok" — only verbatim upstream truth.
  if (snap.status === "observed") {
    assert.notEqual(snap.health, "ok", "future schema must not read as healthy");
  } else {
    assert.equal(snap.status, "unavailable");
  }
});

test("matrix: stale monitor heartbeat re-evaluates to monitor-lost → unknown", () => {
  const dir = tmp();
  writeDoc(dir, {}, {
    heartbeatAt: new Date(Date.now() - 60 * 60 * 1000).toISOString(),
  });
  const snap = supervisionSnapshotForDir(dir, { aeA8n: NEW_BUILD });
  assert.equal(snap.status, "observed");
  assert.equal(snap.health, "monitor-lost");
  // Snapshot-level escalation on the same facts.
  assert.equal(
    supervisionEscalation({ status: "observed", source: "state", health: "monitor-lost", doc: { phase: "running" } }),
    "unknown",
  );
  assert.equal(supervisionBlocksClean({ status: "observed", source: "state", health: "monitor-lost", doc: { phase: "running" } }), true);
});

// ------------------------------------------------------------ phase deadline

test("matrix: expired phase deadline bounds the wait — deadlineExceeded, never a hang", async () => {
  const dir = tmp();
  writeDoc(dir, {
    phase: "blocked",
    deadline: new Date(Date.now() - 1_000).toISOString(),
    blocking: { host: "busy-suspected", detail: "stuck", windows: [] },
  });
  const out = await awaitSupervisionPhaseForDir(dir, {
    timeoutMs: 60_000, intervalMs: 20, phases: ["resumed"], aeA8n: NEW_BUILD,
  });
  assert.equal(out.deadlineExceeded, true);
  assert.equal(out.timedOut, false);
  assert.equal(out.snapshot.phase, "blocked");
});

// ------------------------------------------------------------ UNKNOWN / late result

test("matrix: supervision escalation can only escalate a verdict — UNKNOWN/late results never upgrade", () => {
  // A late/unknown outcome keeps its severity; supervision adds nothing.
  assert.equal(stricterVerdict("unknown", null), "unknown");
  assert.equal(stricterVerdict("unknown", "await-original"), "unknown");
  // Running/resumed with ok health → no escalation at all.
  assert.equal(
    supervisionEscalation({ status: "observed", source: "state", health: "ok", doc: { phase: "running" } }),
    null,
  );
  // A blocked phase escalates await-original but cannot launder into clean.
  assert.equal(
    supervisionEscalation({ status: "observed", source: "state", health: "ok", doc: { phase: "blocked" } }),
    "await-original",
  );
  assert.equal(
    supervisionBlocksClean({ status: "observed", source: "state", health: "ok", doc: { phase: "blocked" } }),
    true,
  );
});

// ------------------------------------------------------------ attached read-only

test("matrix: attached session behind a failing target-guard serves no stale report", async () => {
  const dir = tmp();
  writeDoc(dir, { phase: "needs-human", deadline: new Date(Date.now() + 60_000).toISOString() });
  const session = {
    kind: "a8n-attached",
    sessionRoot: dir,
    policy: { readOnly: true, mode: "attached", mutation: { allowedOps: [] } },
    targetGuard: async () => ({ ok: false, code: "ATTACHED_TARGET_CHANGED", detail: "pid changed" }),
    aeA8nModule: NEW_BUILD,
  };
  const snap = await guardedSupervisionSnapshot(session);
  assert.equal(snap.status, "unavailable");
  assert.equal(snap.source, "target-guard");
  assert.equal(snap.code, "ATTACHED_TARGET_CHANGED");
  // Owned sessions with the same dir DO serve the report — the guard is
  // attached-only, not a global read block.
  const owned = await guardedSupervisionSnapshot({
    kind: "a8n", sessionRoot: dir, policy: null, targetGuard: null, aeA8nModule: NEW_BUILD,
  });
  assert.equal(owned.status, "observed");
  assert.equal(owned.phase, "needs-human");
});

// ------------------------------------------------------------ unsafe reap negatives

function writeMarker(dir, runId, session) {
  const marker = {
    schema: GUARD_SCHEMA,
    runId,
    status: "open",
    pid: 4242,
    pidStartStamp: "stamp-1",
    sessionKind: "a8n",
    surface: "cli",
    session,
    requests: [],
    startedAt: new Date().toISOString(),
  };
  writeFileSync(join(dir, `${runId}.json`), JSON.stringify(marker, null, 2));
  return marker;
}

test("matrix: reap refuses foreign/attached ownership, missing attestation, and live runners", async () => {
  const dir = tmp();
  const dead = () => "dead";

  // (a) attached/foreign host — ownership.kind !== "owned" refuses before
  // any process scan.
  writeMarker(dir, "run-attached-1", {
    ownership: { kind: "attached", evidence: "user session" },
  });
  let v = await reapRun("run-attached-1", { dir, aliveFn: dead, exec: async () => "" });
  assert.equal(v.verdict, "REFUSED");
  assert.equal(v.reason, "OWNERSHIP_NOT_OWNED");

  // (b) owned claim without ae-a8n attestation — self-declared JSON
  // cannot mint quit authority.
  writeMarker(dir, "run-noattest-1", {
    ownership: { kind: "owned" },
    process: { aePid: 777 },
  });
  v = await reapRun("run-noattest-1", { dir, aliveFn: dead, exec: async () => "" });
  assert.equal(v.verdict, "REFUSED");
  assert.equal(v.reason, "NO_A8N_ATTESTATION");

  // (c) runner still alive — never reap under a live owner.
  writeMarker(dir, "run-alive-1", {
    ownership: { kind: "owned" },
    process: {
      aePid: 777,
      attestation: { source: "ae-a8n:AfterEffects.recoveryTarget()", ownershipEvidence: "launch receipt" },
    },
    appPath: "/Applications/After Effects.app",
  });
  v = await reapRun("run-alive-1", {
    dir, aliveFn: () => "alive", stampFn: async () => "stamp-1", exec: async () => "",
  });
  assert.equal(v.verdict, "REFUSED");
  assert.equal(v.reason, "RUNNER_ALIVE");
});

// ------------------------------------------------------------ mechanical absence (#425 AC)

const RETIRED_SYMBOLS = [
  "decodeSupervisionDoc",
  "readSupervisionState",
  "evaluateObservationHealth",
  "readMonitorLease",
  "monitorLeasePath",
  "DEFAULT_MONITOR_TTL_MS",
];

test("absence: retired decoder/health/lease symbols exist nowhere in supervision sources", () => {
  const sources = [
    join(PKG, "a8n-transport", "supervision.mjs"),
    join(PKG, "dev-loop", "supervision.mjs"),
  ];
  for (const file of sources) {
    const text = readFileSync(file, "utf8");
    for (const symbol of RETIRED_SYMBOLS) {
      assert.equal(
        text.includes(symbol),
        false,
        `${file} must not contain retired symbol ${symbol} (ADR-0018 removal, #434)`,
      );
    }
    // No second local supervisionReport implementation may reappear.
    assert.equal(
      /export\s+(async\s+)?function\s+supervisionReport\b/.test(text),
      false,
      `${file} must not define a local supervisionReport — reads delegate to the resolved ae-a8n build`,
    );
  }
});

test("absence: the sanctioned adapter still delegates every poll read", () => {
  const text = readFileSync(join(PKG, "a8n-transport", "supervision.mjs"), "utf8");
  // waitForSupervisionPhase is the ONE permitted local primitive; it must
  // remain and must delegate through supervisionReportFor, not decode.
  assert.match(text, /export\s+async\s+function\s+waitForSupervisionPhase/);
  assert.match(text, /supervisionReportFor\(aeA8n, sessionDir/);
});
