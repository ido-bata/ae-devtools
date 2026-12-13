/**
 * supervision.test.mjs — ae-a8n supervision contract consumer tests
 * (Issue #408; delegation/removal per Issue #434 / ADR-0018).
 *
 * The durable-state decode/health/report assembly is owned by ae-a8n's
 * `supervisionReport` export — these tests verify the CONSUMER side:
 * delegation, the honest `unsupported` fallback, the surface mappings
 * (snapshot / needs-human / verdict escalation), and the local
 * phase-deadline bounded wait. No After Effects, no monitor, no GUI.
 */
import assert from "node:assert/strict";
import { test } from "node:test";

import {
  SUPERVISION_SCHEMA_VERSION,
  SUPERVISION_STATE_FILE,
  aeA8nModuleFor,
  supervisionForSession,
  supervisionReportFor,
  needsHumanInfo,
  supervisionBlocksClean,
  supervisionEscalation,
  supervisionSnapshot,
  stricterVerdict,
  supervisionStatePath,
  supportsSupervisionApi,
  waitForSupervisionPhase,
} from "../../lifecycle/supervision.mjs";

const NOW = new Date("2026-11-20T12:00:00.000Z");

function doc(overrides = {}) {
  return {
    schemaVersion: SUPERVISION_SCHEMA_VERSION,
    sessionId: "sess-1",
    phase: "running",
    observationHealth: "ok",
    blocking: null,
    pendingRequests: [],
    enteredAt: "2026-11-20T11:59:00.000Z",
    deadline: null,
    evidence: [],
    monitor: {
      ownerId: "mon-1",
      pid: 1234,
      pidStart: null,
      acquiredAt: "2026-11-20T11:58:00.000Z",
      heartbeatAt: "2026-11-20T11:59:59.000Z",
    },
    history: [],
    updatedAt: "2026-11-20T11:59:59.000Z",
    ...overrides,
  };
}

/** An `observed` report literal in the upstream supervisionReport shape. */
function observed(overrides = {}, docOverrides = {}) {
  return {
    status: "observed",
    source: "state",
    doc: doc(docOverrides),
    health: "ok",
    healthDetail: null,
    readAt: NOW.toISOString(),
    ...overrides,
  };
}

/** A mod whose supervisionReport returns `report` (or calls `fn`). */
function modWith(reportOrFn) {
  return {
    supervisionReport: typeof reportOrFn === "function"
      ? reportOrFn
      : () => reportOrFn,
  };
}

// ------------------------------------------------------------ paths/constants

test("supervisionStatePath names the durable state file inside the session dir", () => {
  assert.equal(supervisionStatePath("/tmp/s"), "/tmp/s/supervision.json");
  assert.equal(SUPERVISION_STATE_FILE, "supervision.json");
  assert.equal(SUPERVISION_SCHEMA_VERSION, "ae-a8n.supervision/v1");
});

// ------------------------------------------------------------ delegation

test("supervisionReportFor delegates to upstream supervisionReport when the module exports it", () => {
  const calls = [];
  const mod = {
    supervisionReport: (sessionDir, options) => {
      calls.push([sessionDir, options]);
      return {
        status: "observed", source: "state", upstream: true,
        doc: { phase: "blocked" }, health: "ok", healthDetail: null,
        readAt: "t", stateFile: "/x", nextActions: [],
      };
    },
  };
  const r = supervisionReportFor(mod, "/tmp/s", { now: NOW });
  assert.equal(r.upstream, true);
  assert.equal(r.stateFile, "/x");
  assert.equal(calls.length, 1);
  assert.equal(calls[0][0], "/tmp/s");
});

test("supervisionReportFor returns honest unavailable for modules lacking the export", () => {
  // ADR-0018 removal release: there is no local decoder. A pre-contract
  // build, failed resolution, or synthetic session must NOT fabricate a
  // report — source "unsupported" is the honest answer.
  for (const mod of [null, {}, { supervisionReport: "nope" }]) {
    const r = supervisionReportFor(mod, "/tmp/s", { now: NOW });
    assert.equal(r.status, "unavailable");
    assert.equal(r.source, "unsupported");
    assert.match(r.reason, /supervisionReport/);
    assert.equal(r.stateFile, "/tmp/s/supervision.json");
    assert.equal(r.readAt, NOW.toISOString());
  }
});

test("supportsSupervisionApi reports export presence only", () => {
  assert.equal(supportsSupervisionApi(modWith({})), true);
  assert.equal(supportsSupervisionApi({}), false);
  assert.equal(supportsSupervisionApi(null), false);
  assert.equal(supportsSupervisionApi({ supervisionReport: 1 }), false);
});

// ------------------------------------------------------------ session wiring

test("aeA8nModuleFor reads top-level and slice-carried modules; rejects non-objects", () => {
  const mod = { supervisionReport: () => ({}) };
  assert.equal(aeA8nModuleFor({ aeA8nModule: mod }), mod);
  assert.equal(aeA8nModuleFor({ slice: { aeA8nModule: mod } }), mod);
  assert.equal(aeA8nModuleFor({ slice: {} }), null);
  assert.equal(aeA8nModuleFor(null), null);
  assert.equal(aeA8nModuleFor({ aeA8nModule: "bad" }), null);
});

test("supervisionForSession delegates through the session's resolved module; null dir → null", () => {
  const seen = [];
  const mod = {
    supervisionReport: (d) => {
      seen.push(d);
      return { status: "observed", source: "upstream", doc: { phase: "running" } };
    },
  };
  const r = supervisionForSession({ slice: { sessionRoot: "/tmp/s", aeA8nModule: mod } }, { now: NOW });
  assert.equal(r.source, "upstream");
  assert.deepEqual(seen, ["/tmp/s"]);
  // Fake session (no ae-a8n root) → honest non-applicability.
  assert.equal(supervisionForSession({ kind: "fake" }), null);
  // Session root but no resolved module → unsupported, never fabricated.
  const r2 = supervisionForSession({ slice: { sessionRoot: "/tmp/s" } }, { now: NOW });
  assert.equal(r2.status, "unavailable");
  assert.equal(r2.source, "unsupported");
});

// ------------------------------------------------------------ snapshot + needs-human

test("supervisionSnapshot carries phase/health/needsHuman and stays honest on unavailable", () => {
  const absent = supervisionSnapshot({
    status: "unavailable", source: "absent", reason: "no supervision state",
    readAt: NOW.toISOString(),
  });
  assert.equal(absent.status, "unavailable");
  assert.equal(absent.needsHuman ?? null, null);
  assert.equal(absent.stateFile, null);
  assert.equal(absent.nextActions, null);

  const report = observed({}, {
    phase: "needs-human",
    deadline: "2026-11-20T12:10:00.000Z",
    blocking: {
      host: "none",
      detail: "sign-in dialog is up",
      windows: [{
        title: "Sign In", role: "AXDialog", subrole: null, blocking: true,
        tier: "human-required", dialogClass: "sign-in", code: "A8N-AUTH-001",
        texts: ["Please sign in"], buttons: ["Cancel", "Sign In"],
      }],
    },
  });
  report.stateFile = "/tmp/s/supervision.json";
  report.nextActions = [{ kind: "wait", allowed: true }];
  const s2 = supervisionSnapshot(report);
  assert.equal(s2.phase, "needs-human");
  assert.equal(s2.health, "ok");
  assert.equal(s2.needsHuman.phase, "needs-human");
  assert.deepEqual(s2.needsHuman.options.sort(), ["Cancel", "Sign In"]);
  assert.match(s2.needsHuman.resumePath, /supervision status/);
  assert.equal(s2.stateFile, "/tmp/s/supervision.json");
  assert.deepEqual(s2.nextActions, [{ kind: "wait", allowed: true }]);
});

test("needsHumanInfo is null for non-human phases and unavailable reports", () => {
  assert.equal(needsHumanInfo(observed({}, { phase: "blocked", deadline: "2026-11-20T12:05:00.000Z" })), null);
  assert.equal(needsHumanInfo({ status: "unavailable", source: "absent" }), null);
  assert.equal(needsHumanInfo(null), null);
});

// ------------------------------------------------------------ verdict mapping

test("supervisionEscalation: corrupt → unknown, absent/unsupported → null", () => {
  assert.equal(supervisionEscalation({ status: "unavailable", source: "absent" }), null);
  assert.equal(supervisionEscalation({ status: "unavailable", source: "unsupported" }), null);
  assert.equal(supervisionEscalation({ status: "unavailable", source: "corrupt" }), "unknown");
});

test("supervisionEscalation: monitor-lost/unavailable health → unknown regardless of phase", () => {
  assert.equal(
    supervisionEscalation(observed({ health: "monitor-lost" }, { phase: "running" })),
    "unknown",
  );
  assert.equal(
    supervisionEscalation(observed({ health: "unavailable" }, { phase: "running" })),
    "unknown",
  );
});

test("supervisionEscalation: phase mapping", () => {
  const cases = [
    ["quarantined", "quarantined"],
    ["needs-human", "quarantined"],
    ["blocked", "await-original"],
    ["recovering", "await-original"],
    ["running", null],
    ["resumed", null],
  ];
  for (const [phase, expected] of cases) {
    const deadline = phase === "running" || phase === "resumed" ? null : "2026-11-20T12:05:00.000Z";
    assert.equal(supervisionEscalation(observed({}, { phase, deadline })), expected, phase);
  }
});

test("supervisionEscalation: degraded health does not escalate but is not clean", () => {
  const report = observed({ health: "degraded" }, { observationHealth: "degraded" });
  assert.equal(supervisionEscalation(report), null);
  assert.equal(supervisionBlocksClean(report), true);
});

test("supervisionBlocksClean: ok+running passes; ok+blocked fails; absent is not blocking", () => {
  assert.equal(supervisionBlocksClean(observed()), false);
  assert.equal(
    supervisionBlocksClean(observed({}, { phase: "blocked", deadline: "2026-11-20T12:05:00.000Z" })),
    true,
  );
  assert.equal(supervisionBlocksClean({ status: "unavailable", source: "absent" }), false);
  assert.equal(supervisionBlocksClean({ status: "unavailable", source: "corrupt" }), true);
});

test("stricterVerdict only escalates", () => {
  assert.equal(stricterVerdict("await-original", "quarantined"), "quarantined");
  assert.equal(stricterVerdict("quarantined", "await-original"), "quarantined");
  assert.equal(stricterVerdict("clean", "unknown"), "unknown");
  assert.equal(stricterVerdict("unknown", null), "unknown");
  assert.equal(stricterVerdict("await-original", null), "await-original");
});

// ------------------------------------------------------------ bounded wait (local phase-deadline adapter)

test("waitForSupervisionPhase returns immediately on matching phase", async () => {
  const mod = modWith(observed({}, {
    phase: "blocked", deadline: "2026-11-20T12:05:00.000Z",
  }));
  const r = await waitForSupervisionPhase("/tmp/s", {
    phases: ["blocked"], timeoutMs: 50, now: () => NOW, aeA8n: mod,
  });
  assert.equal(r.timedOut, false);
  assert.equal(r.report.doc.phase, "blocked");
});

test("waitForSupervisionPhase real-clock bound: times out on running phase", async () => {
  const mod = modWith(observed());
  const started = Date.now();
  const r = await waitForSupervisionPhase("/tmp/s", {
    phases: ["blocked"], timeoutMs: 120, intervalMs: 30, aeA8n: mod,
  });
  assert.equal(r.timedOut, true);
  assert.ok(Date.now() - started < 2_000, "wait stayed bounded");
});

test("waitForSupervisionPhase honours the phase deadline over a larger timeout", async () => {
  const mod = modWith(observed({}, {
    phase: "needs-human",
    deadline: new Date(Date.now() - 1_000).toISOString(),
    blocking: { host: "none", detail: "x", windows: [] },
  }));
  // phases excludes needs-human → must wait, but deadline already passed → deadlineExceeded
  const r = await waitForSupervisionPhase("/tmp/s", {
    phases: ["resumed"], timeoutMs: 60_000, intervalMs: 50, aeA8n: mod,
  });
  assert.equal(r.deadlineExceeded, true);
  assert.equal(r.timedOut, false);
});

test("waitForSupervisionPhase without a contract build polls unavailable and stays bounded", async () => {
  const started = Date.now();
  const r = await waitForSupervisionPhase("/tmp/s", {
    phases: ["blocked"], timeoutMs: 120, intervalMs: 30, aeA8n: null,
  });
  assert.equal(r.timedOut, true);
  assert.equal(r.report.status, "unavailable");
  assert.equal(r.report.source, "unsupported");
  assert.ok(Date.now() - started < 2_000);
});

// ------------------------------------------------------------ delegation seam

test("waitForSupervisionPhase polls through the delegated report", async () => {
  let calls = 0;
  const mod = modWith(() => {
    calls += 1;
    return observed({}, {
      phase: calls >= 2 ? "blocked" : "running",
      deadline: "2026-11-20T13:00:00.000Z",
    });
  });
  let t = NOW.getTime();
  const out = await waitForSupervisionPhase("/tmp/s", {
    phases: ["blocked"], timeoutMs: 5_000, intervalMs: 1,
    now: () => new Date(t += 1),
    sleep: async () => {},
    aeA8n: mod,
  });
  assert.equal(out.timedOut, false);
  assert.equal(out.deadlineExceeded, false);
  assert.equal(out.report.doc.phase, "blocked");
  assert.ok(calls >= 2, "delegated report must be re-polled, not cached");
});

test("waitForSupervisionPhase with a delegated report still honours the phase deadline", async () => {
  const mod = modWith(observed({}, {
    phase: "blocked", deadline: "2026-11-20T11:00:00.000Z",
  }));
  const out = await waitForSupervisionPhase("/tmp/s", {
    phases: ["needs-human"], timeoutMs: 60_000, intervalMs: 1,
    now: () => NOW, sleep: async () => {}, aeA8n: mod,
  });
  assert.equal(out.deadlineExceeded, true);
  assert.equal(out.timedOut, false);
});
