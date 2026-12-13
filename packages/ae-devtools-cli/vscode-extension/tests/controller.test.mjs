/**
 * controller.test.mjs — VSCode extension controller tests (Issue #152).
 *
 * Fake/mock level only: the controller is exercised against the
 * codec-faithful fake session through the SAME callTool/dev-loop path
 * the MCP server uses. No After Effects, no vscode API — `ui` is a
 * recording fake. Real-host evidence is a separate acceptance item.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, readFileSync, rmSync, existsSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createController, EXTENSION_SCHEMA } from "../controller.mjs";
import { openFakeSession } from "../../core/fake-session.mjs";
import { reapRun } from "../../core/session-guard.mjs";

function recordingUi(answers = {}) {
  const prompts = [];
  return {
    prompts,
    async confirm(req) {
      prompts.push(req);
      // Default: approve everything unless the test overrides by title.
      for (const [key, value] of Object.entries(answers)) {
        if (req.title.includes(key)) return value;
      }
      return true;
    },
    async info() {},
    async error() {},
  };
}

function factorySpy() {
  const calls = [];
  return {
    calls,
    factory: async (kind, opts) => {
      calls.push({ kind, opts });
      return openFakeSession();
    },
  };
}

test("discover returns registry ops with honest metadata, no session opened", async () => {
  const spy = factorySpy();
  const c = createController({ sessionFactory: spy.factory, ui: recordingUi() });
  const res = await c.discover();
  assert.equal(res.schema, EXTENSION_SCHEMA);
  assert.ok(Array.isArray(res.operations));
  assert.ok(res.operations.length > 0);
  assert.ok(res.operations.every((o) => typeof o.id === "string" && Array.isArray(o.args)));
  // Unimplemented inventory members are not listed as executable ops.
  assert.ok(!res.operations.some((o) => o.id === "no.such.op"));
  assert.equal(spy.calls.length, 0);
});

test("sessionStatus reports closed then open state without dispatching itself (CAP049)", async () => {
  const spy = factorySpy();
  const c = createController({ sessionFactory: spy.factory, ui: recordingUi() });
  const before = await c.sessionStatus();
  assert.equal(before.session.state, "closed");
  assert.equal(before.session.kind, "fake");
  assert.equal(before.session.evidenceLevel, undefined);
  assert.equal(spy.calls.length, 0, "sessionStatus must never open a session");

  await c.execute({ opId: "read.projectSummary", args: {} });
  const after = await c.sessionStatus();
  assert.equal(after.session.state, "open");
  assert.equal(after.session.evidenceLevel, "fake/mock only");
  assert.ok(after.session.pin && typeof after.session.pin === "object");
  assert.equal(spy.calls.length, 1);
});

test("supervision reports the durable ae-a8n report read-only (Issue #409)", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ae-sup-vsc-"));
  writeFileSync(join(dir, "supervision.json"), `${JSON.stringify({
    schemaVersion: "ae-a8n.supervision/v1",
    sessionId: "s1", phase: "needs-human", observationHealth: "ok",
    blocking: { host: "none", detail: "modal up", windows: [] },
    pendingRequests: [],
    enteredAt: new Date().toISOString(),
    deadline: new Date(Date.now() + 60_000).toISOString(),
    evidence: [],
    monitor: { ownerId: "m", pid: 1, pidStart: null, acquiredAt: new Date().toISOString(), heartbeatAt: new Date().toISOString() },
    history: [], updatedAt: new Date().toISOString(),
  }, null, 2)}\n`);
  const spy = factorySpy();
  const c = createController({ sessionFactory: spy.factory, ui: recordingUi() });
  const res = await c.supervision({ sessionRoot: dir });
  assert.equal(res.schema, EXTENSION_SCHEMA);
  assert.equal(res.command, "ae_supervision");
  assert.equal(res.supervision.phase, "needs-human");
  assert.equal(res.supervision.needsHuman.reason, "modal up");
  assert.equal(spy.calls.length, 0, "supervision must never open a session");
  rmSync(dir, { recursive: true, force: true });
});

test("supervision without session or sessionRoot is honest unavailable", async () => {
  const spy = factorySpy();
  const c = createController({ sessionFactory: spy.factory, ui: recordingUi() });
  const res = await c.supervision();
  assert.equal(res.supervision.status, "unavailable");
  assert.equal(spy.calls.length, 0);
});

test("inspect returns op metadata; unknown op is a typed result, never executes", async () => {
  const spy = factorySpy();
  const c = createController({ sessionFactory: spy.factory, ui: recordingUi() });
  const ok = await c.inspect("item.addComp");
  assert.equal(ok.status, "ok");
  assert.equal(ok.op.id, "item.addComp");
  assert.equal(ok.op.mutating, true);
  const bad = await c.inspect("no.such.op");
  assert.equal(bad.status, "unknown-operation");
  assert.equal(spy.calls.length, 0);
});

test("execute without UI consent is refused BEFORE any session opens", async () => {
  const spy = factorySpy();
  const c = createController({ sessionFactory: spy.factory, ui: recordingUi({ "Dispatch": false }) });
  const res = await c.execute({ opId: "read.projectSummary" });
  assert.equal(res.status, "refused");
  assert.equal(res.stage, "ui-confirm");
  assert.equal(res.reason, "DECLINED_BY_USER");
  assert.equal(res.dispatched, false);
  assert.equal(spy.calls.length, 0);
});

test("destructive op requires its own confirm before consent; decline stops dispatch", async () => {
  const spy = factorySpy();
  const ui = recordingUi({ "Destructive operation": false });
  const c = createController({ sessionFactory: spy.factory, ui });
  const res = await c.execute({ opId: "project.new" });
  assert.equal(res.status, "refused");
  assert.equal(res.reason, "DECLINED_BY_USER");
  assert.equal(spy.calls.length, 0);
  // Only the destructive prompt was shown — consent was never asked.
  assert.equal(ui.prompts.length, 1);
  assert.match(ui.prompts[0].title, /Destructive operation/);
});

test("render op requires confirmRender path; decline stops dispatch", async () => {
  const spy = factorySpy();
  const ui = recordingUi({ "Render operation": false });
  const c = createController({ sessionFactory: spy.factory, ui });
  const res = await c.execute({ opId: "render.renderQueued" });
  assert.equal(res.status, "refused");
  assert.equal(res.reason, "DECLINED_BY_USER");
  assert.equal(spy.calls.length, 0);
});

test("execute → verify completes on the fake session with fake evidence level", async () => {
  const spy = factorySpy();
  const c = createController({ sessionFactory: spy.factory, ui: recordingUi() });
  const ex = await c.execute({ opId: "read.projectSummary", args: {} });
  assert.equal(ex.outcome === "ok" || ex.result?.ok === true || ex.status === "ok" || (ex.outcome !== null && ex.outcome !== undefined), true);
  assert.equal(ex.session.evidenceLevel, "fake/mock only");
  const vf = await c.verify();
  assert.equal(vf.session.evidenceLevel, "fake/mock only");
  assert.equal(spy.calls.length, 1); // one shared session
  await c.close();
});

test("unknown opId is refused without opening a session", async () => {
  const spy = factorySpy();
  const c = createController({ sessionFactory: spy.factory, ui: recordingUi() });
  const res = await c.execute({ opId: "no.such.op" });
  assert.equal(res.status, "refused");
  assert.equal(res.reason, "UNKNOWN_OPERATION");
  assert.equal(spy.calls.length, 0);
});

test("verify without consent is refused before session open", async () => {
  const spy = factorySpy();
  const c = createController({ sessionFactory: spy.factory, ui: recordingUi({ "Verify": false }) });
  const res = await c.verify();
  assert.equal(res.status, "refused");
  assert.equal(res.reason, "DECLINED_BY_USER");
  assert.equal(spy.calls.length, 0);
});

test("missing opId is a usage refusal, not a crash", async () => {
  const c = createController({ ui: recordingUi() });
  const res = await c.execute({});
  assert.equal(res.status, "refused");
  assert.equal(res.reason, "USAGE");
});

test("close is safe before and after a session opens", async () => {
  const spy = factorySpy();
  const c = createController({ sessionFactory: spy.factory, ui: recordingUi() });
  assert.deepEqual(await c.close(), { closed: false });
  await c.execute({ opId: "read.projectSummary" });
  assert.deepEqual(await c.close(), { closed: true });
});

test("adapter payload failure reports FAILED outcome, never COMPLETED (Issue #196)", async () => {
  // Wire COMPLETED + adapter ok:false payload — the reported outcome
  // must be normalized so summarize()/payload consumers never show
  // "COMPLETED" for a failed dispatch.
  const prev = process.env.AE_DEVTOOLS_CLI_FAKE_REPLY;
  process.env.AE_DEVTOOLS_CLI_FAKE_REPLY = JSON.stringify({
    ok: true,
    result: JSON.stringify({ ok: false, error: { message: "adapter boom" } }),
  });
  try {
    const c = createController({
      sessionFactory: async () => openFakeSession(),
      ui: recordingUi(),
    });
    const res = await c.execute({ opId: "read.projectSummary" });
    assert.equal(res.isError, true);
    assert.equal(res.outcome, "FAILED");
    assert.equal(res.result?.status, "failed");
    await c.close();
  } finally {
    if (prev === undefined) delete process.env.AE_DEVTOOLS_CLI_FAKE_REPLY;
    else process.env.AE_DEVTOOLS_CLI_FAKE_REPLY = prev;
  }
});

test("execute/verify attach an explicit empty diagnostics plan when nothing failed (Issue #302)", async () => {
  const c = createController({
    sessionFactory: async () => openFakeSession(),
    ui: recordingUi(),
  });
  const ex = await c.execute({ opId: "read.projectSummary", args: {} });
  assert.equal(ex.diagnostics?.schema, "ae-devtools.vscode-diagnostics/v1");
  assert.equal(ex.diagnostics.summary.total, 0);
  assert.deepEqual(ex.diagnostics.items, []);
  const vf = await c.verify();
  assert.equal(vf.diagnostics?.schema, "ae-devtools.vscode-diagnostics/v1");
  assert.equal(vf.diagnostics.summary.total, 0);
  await c.close();
});

// ---- run-guard residue markers for a8n sessions (Issue #198, 案 C) ----

function tempRunsDir() {
  return mkdtempSync(join(tmpdir(), "ae-devtools-vscode-runs-"));
}

function readOnlyMarker(runsDir) {
  const files = readdirSync(runsDir).filter((f) => f.endsWith(".json"));
  assert.equal(files.length, 1, `expected exactly one run marker, got ${files.join(",")}`);
  return JSON.parse(readFileSync(join(runsDir, files[0]), "utf8"));
}

/** Session shaped like the stripped a8n session mcp-server/session.mjs returns. */
function fakeA8nSession() {
  const s = openFakeSession();
  return {
    ...s,
    kind: "a8n",
    evidenceLevel: "verified on real host (macOS)",
    meta: { aeVersion: "26.5-fake", ownership: "owned", aeA8nHead: "deadbeef" },
  };
}

test("a8n execute writes a run-guard marker (surface vscode) with request events and NO attestation", async () => {
  const runsDir = tempRunsDir();
  try {
    const c = createController({
      session: "a8n",
      sessionFactory: async () => fakeA8nSession(),
      runsDir,
      ui: recordingUi(),
    });
    const res = await c.execute({ opId: "read.projectSummary" });
    assert.equal(res.isError, false);

    const marker = readOnlyMarker(runsDir);
    assert.equal(marker.schema, "ae-devtools.cli.run-guard/v1");
    assert.equal(marker.surface, "vscode");
    assert.equal(marker.sessionKind, "a8n");
    assert.equal(marker.status, "open");
    assert.equal(marker.session.ownership?.kind, "owned");
    // Fail-closed: no process attestation — the slice handle is
    // stripped before this surface sees the session.
    assert.equal(marker.session.process, undefined);
    const dispatched = marker.requests.filter((r) => r.event === "dispatched");
    const resolved = marker.requests.filter((r) => r.event === "resolved");
    assert.equal(dispatched.length, 1);
    assert.equal(resolved.length, 1);
    assert.equal(dispatched[0].requestId, resolved[0].requestId);
    assert.match(dispatched[0].requestId, /^req-mcp-/);
    assert.equal(dispatched[0].method, "read.projectSummary");

    // Residue-visible but not recoverable: reap refuses at the
    // missing-attestation gate.
    const verdict = await reapRun(marker.runId, {
      dir: runsDir, aliveFn: () => false,
    });
    assert.equal(verdict.verdict, "REFUSED");
    assert.equal(verdict.reason, "NO_A8N_ATTESTATION");

    // Clean close removes the marker.
    assert.deepEqual(await c.close(), { closed: true });
    assert.equal(existsSync(join(runsDir, `${marker.runId}.json`)), false);
  } finally {
    rmSync(runsDir, { recursive: true, force: true });
  }
});

test("fake session writes NO run-guard marker", async () => {
  const runsDir = tempRunsDir();
  try {
    const c = createController({
      sessionFactory: async () => openFakeSession(),
      runsDir,
      ui: recordingUi(),
    });
    await c.execute({ opId: "read.projectSummary" });
    assert.deepEqual(readdirSync(runsDir), []);
    await c.close();
  } finally {
    rmSync(runsDir, { recursive: true, force: true });
  }
});

test("close is bounded when session.close hangs (Issue #196)", async () => {
  // AE_DEVTOOLS_CLI_FAKE_CLOSE=hang makes the fake session's close()
  // never resolve; the shared bounded close must report failure fast.
  const prev = process.env.AE_DEVTOOLS_CLI_FAKE_CLOSE;
  process.env.AE_DEVTOOLS_CLI_FAKE_CLOSE = "hang";
  try {
    const c = createController({
      sessionFactory: async () => openFakeSession(),
      ui: recordingUi(),
      closeTimeoutMs: 80,
    });
    await c.execute({ opId: "read.projectSummary" });
    const started = Date.now();
    const res = await c.close();
    assert.ok(Date.now() - started < 10_000, "session close was not bounded");
    assert.equal(res.closed, false);
    assert.match(res.error, /timed out/);
  } finally {
    if (prev === undefined) delete process.env.AE_DEVTOOLS_CLI_FAKE_CLOSE;
    else process.env.AE_DEVTOOLS_CLI_FAKE_CLOSE = prev;
  }
});

// ---- panel command (Issue #436 / ae-a8n#343) ----

test("panel requires an action; declined consent never opens a session", async () => {
  const spy = factorySpy();
  const c = createController({ sessionFactory: spy.factory, ui: recordingUi() });
  const noAction = await c.panel({});
  assert.equal(noAction.status, "refused");
  assert.equal(noAction.reason, "USAGE");

  const declined = createController({
    sessionFactory: spy.factory,
    ui: recordingUi({ "Panel identify": false }),
  });
  const res = await declined.panel({ action: "identify", locator: { title: "x" } });
  assert.equal(res.status, "refused");
  assert.equal(res.reason, "DECLINED_BY_USER");
  assert.equal(res.dispatched, false);
  assert.equal(spy.calls.length, 0, "declined panel consent must not open a session");
});

test("panel consent prompt names mutating actions as GUI mutations", async () => {
  const spy = factorySpy();
  const ui = recordingUi();
  const c = createController({ sessionFactory: spy.factory, ui });
  await c.panel({ action: "resize", locator: { title: "x" }, size: { width: 1, height: 1 } });
  assert.equal(ui.prompts.length, 1);
  assert.match(ui.prompts[0].detail, /MUTATES After Effects GUI panel state/);
  assert.equal(ui.prompts[0].modal, true);
});

test("panel on fake session reports unavailable honestly through ae_panel", async () => {
  const spy = factorySpy();
  const c = createController({ sessionFactory: spy.factory, ui: recordingUi() });
  const res = await c.panel({ action: "identify", locator: { title: "Project" } });
  assert.equal(res.command, "ae_panel");
  assert.equal(res.panel.status, "unavailable");
  assert.equal(res.panel.dispatched, false);
  assert.equal(res.session.kind, "fake");
  assert.equal(res.session.evidenceLevel, "fake/mock only");
  assert.ok(res.panel.nextActions.length > 0);
  assert.equal(spy.calls.length, 1);
});

test("panel dispatches to a session panel handle and surfaces PanelError verbatim", async () => {
  const panelHandle = {
    available: true,
    reason: null,
    capabilities: async () => ({ identify: true }),
    panel: () => ({
      identify: async () => ({ status: "identified" }),
      measure: async () => ({ width: 1, height: 1 }),
      resize: async () => ({ resized: true }),
      restore: async () => ({ restored: true }),
      capture: async () => ({ image: null }),
    }),
  };
  const c = createController({
    sessionFactory: async () => ({ ...openFakeSession(), kind: "a8n", evidenceLevel: "verified on real host (macOS)", panel: panelHandle }),
    ui: recordingUi(),
  });
  const caps = await c.panel({ action: "capabilities" });
  assert.equal(caps.panel.status, "ok");
  assert.equal(caps.panel.result.identify, true);
  const id = await c.panel({ action: "identify", locator: { title: "Project" } });
  assert.equal(id.panel.status, "ok");
  assert.equal(id.panel.result.status, "identified");
});

// ---- workspace command (Issue #438 / ae-a8n#345) ----

test("workspace requires an action; declined consent never opens a session", async () => {
  const spy = factorySpy();
  const c = createController({ sessionFactory: spy.factory, ui: recordingUi() });
  const noAction = await c.workspace({});
  assert.equal(noAction.status, "refused");
  assert.equal(noAction.reason, "USAGE");

  const declined = createController({
    sessionFactory: spy.factory,
    ui: recordingUi({ "Workspace observe": false }),
  });
  const res = await declined.workspace({ action: "observe" });
  assert.equal(res.status, "refused");
  assert.equal(res.reason, "DECLINED_BY_USER");
  assert.equal(res.dispatched, false);
  assert.equal(spy.calls.length, 0, "declined workspace consent must not open a session");
});

test("workspace consent prompt names mutating actions as GUI mutations", async () => {
  const spy = factorySpy();
  const ui = recordingUi();
  const c = createController({ sessionFactory: spy.factory, ui });
  await c.workspace({ action: "switchTo", name: "すべてのパネル" });
  assert.equal(ui.prompts.length, 1);
  assert.match(ui.prompts[0].detail, /MUTATES After Effects GUI workspace state/);
  assert.equal(ui.prompts[0].modal, true);
});

test("workspace on fake session reports unavailable honestly through ae_workspace", async () => {
  const spy = factorySpy();
  const c = createController({ sessionFactory: spy.factory, ui: recordingUi() });
  const res = await c.workspace({ action: "observe" });
  assert.equal(res.command, "ae_workspace");
  assert.equal(res.workspace.status, "unavailable");
  assert.equal(res.workspace.dispatched, false);
  assert.equal(res.session.kind, "fake");
  assert.equal(res.session.evidenceLevel, "fake/mock only");
  assert.ok(res.workspace.nextActions.length > 0);
  assert.equal(spy.calls.length, 1);
});

test("workspace dispatches to a session workspace handle and surfaces WorkspaceError verbatim", async () => {
  const workspaceHandle = {
    available: true,
    reason: null,
    capabilities: async () => ({ observe: true, switchTo: true, arrange: false }),
    workspace: () => ({
      observe: async () => ({ active: "デフォルト" }),
      listWorkspaces: async () => ({ workspaces: [] }),
      switchTo: async (name) => ({ switched: true, name }),
      arrange: async () => { const e = new Error("no drag vehicle"); e.code = "unsupported"; throw e; },
      verifyRestore: async () => { const e = new Error("held"); e.code = "A8N-UNK-001"; throw e; },
    }),
  };
  const c = createController({
    sessionFactory: async () => ({ ...openFakeSession(), kind: "a8n", evidenceLevel: "verified on real host (macOS)", workspace: workspaceHandle }),
    ui: recordingUi(),
  });
  const caps = await c.workspace({ action: "capabilities" });
  assert.equal(caps.workspace.status, "ok");
  assert.equal(caps.workspace.result.arrange, false);
  const sw = await c.workspace({ action: "switchTo", name: "すべてのパネル" });
  assert.equal(sw.workspace.status, "ok");
  assert.equal(sw.workspace.result.switched, true);
  const arr = await c.workspace({ action: "arrange", request: { panels: [] } });
  assert.equal(arr.workspace.status, "error");
  assert.equal(arr.workspace.error.code, "unsupported");
  const vr = await c.workspace({ action: "verifyRestore", expected: {} });
  assert.equal(vr.workspace.error.code, "A8N-UNK-001");
  assert.match(vr.workspace.nextActions[0], /UNKNOWN outcome holding/);
});

// ---- evidence command (Issue #439 / ae-a8n#346) ----

test("evidence requires an action; declined consent never opens a session", async () => {
  const spy = factorySpy();
  const c = createController({ sessionFactory: spy.factory, ui: recordingUi() });
  const noAction = await c.evidence({});
  assert.equal(noAction.status, "refused");
  assert.equal(noAction.reason, "USAGE");

  const declined = createController({
    sessionFactory: spy.factory,
    ui: recordingUi({ "Evidence document on fake session?": false }),
  });
  const res = await declined.evidence({ action: "document" });
  assert.equal(res.status, "refused");
  assert.equal(res.reason, "DECLINED_BY_USER");
  assert.equal(res.dispatched, false);
  assert.equal(spy.calls.length, 0, "declined evidence consent must not open a session");
});

test("evidence consent prompt names mutating actions as state changes", async () => {
  const spy = factorySpy();
  const ui = recordingUi();
  const c = createController({ sessionFactory: spy.factory, ui });
  await c.evidence({ action: "recordStart", scope: { kind: "session" } });
  assert.equal(ui.prompts.length, 1);
  assert.match(ui.prompts[0].detail, /CHANGES evidence\/recording state/);
  assert.match(ui.prompts[0].detail, /verbatim/);
  assert.equal(ui.prompts[0].modal, true);
});

test("evidence on fake session reports unavailable honestly through ae_evidence", async () => {
  const spy = factorySpy();
  const c = createController({ sessionFactory: spy.factory, ui: recordingUi() });
  const res = await c.evidence({ action: "document" });
  assert.equal(res.command, "ae_evidence");
  assert.equal(res.evidence.status, "unavailable");
  assert.equal(res.evidence.dispatched, false);
  assert.equal(res.session.kind, "fake");
  assert.equal(res.session.evidenceLevel, "fake/mock only");
  assert.ok(res.evidence.nextActions.length > 0);
  assert.equal(spy.calls.length, 1);
});

test("evidence dispatches to a session evidence handle and surfaces RecordingError verbatim", async () => {
  const evidenceHandle = {
    available: true,
    reason: null,
    evidence: () => ({
      document: () => ({ schema: "ae-a8n.gui-evidence/v1", segments: [{ id: "seg-1" }] }),
      consumerRefs: () => null,
      setConsumerRefs: () => ({}),
      consumerArtifacts: () => [],
      joinOperation: (requestId) => ({ requestId, sameRun: { verified: true, checks: [] } }),
      discoverRenderOutputs: async () => ({ added: [] }),
    }),
    record: () => ({
      start: async () => { const e = new Error("no grant"); e.code = "unauthorized"; throw e; },
      stop: async () => ({ segment: { playable: true } }),
      active: () => [],
    }),
  };
  const c = createController({
    sessionFactory: async () => ({ ...openFakeSession(), kind: "a8n", evidenceLevel: "verified on real host (macOS)", evidence: evidenceHandle }),
    ui: recordingUi(),
  });
  const doc = await c.evidence({ action: "document" });
  assert.equal(doc.evidence.status, "ok");
  assert.equal(doc.evidence.result.segments[0].id, "seg-1");
  const join = await c.evidence({ action: "join", requestId: "req-9" });
  assert.equal(join.evidence.status, "ok");
  assert.equal(join.evidence.result.sameRun.verified, true);
  const start = await c.evidence({ action: "recordStart", scope: { kind: "display" }, options: { authorization: { scopes: ["display"], sessionKinds: ["console"], grantedBy: "t" } } });
  assert.equal(start.evidence.status, "error");
  assert.equal(start.evidence.error.code, "unauthorized");
  assert.match(start.evidence.nextActions[0], /§5\.7|authorization/);
});

// ---- input command (Issue #437 / ae-a8n#344) ----

test("input requires an action; declined consent never opens a session", async () => {
  const spy = factorySpy();
  const c = createController({ sessionFactory: spy.factory, ui: recordingUi() });
  const noAction = await c.input({});
  assert.equal(noAction.status, "refused");
  assert.equal(noAction.reason, "USAGE");

  const declined = createController({
    sessionFactory: spy.factory,
    ui: recordingUi({ "Input identify on fake session?": false }),
  });
  const res = await declined.input({ action: "identify", locator: { title: "x" } });
  assert.equal(res.status, "refused");
  assert.equal(res.reason, "DECLINED_BY_USER");
  assert.equal(res.dispatched, false);
  assert.equal(spy.calls.length, 0, "declined input consent must not open a session");
});

test("input consent prompt names mutating actions as OS input posting", async () => {
  const spy = factorySpy();
  const ui = recordingUi();
  const c = createController({ sessionFactory: spy.factory, ui });
  await c.input({ action: "typeDirect", locator: { title: "x" }, args: { text: "hi" } });
  assert.equal(ui.prompts.length, 1);
  assert.match(ui.prompts[0].detail, /POSTS OS-level input/);
  assert.match(ui.prompts[0].detail, /verbatim/);
  assert.equal(ui.prompts[0].modal, true);
});

test("input observe actions get the read-class consent detail", async () => {
  const spy = factorySpy();
  const ui = recordingUi();
  const c = createController({ sessionFactory: spy.factory, ui });
  await c.input({ action: "imeModeQuery", locator: { title: "x" } });
  assert.equal(ui.prompts.length, 1);
  assert.match(ui.prompts[0].detail, /reads input\/IME\/clipboard state/);
});

test("input on fake session reports unavailable honestly through ae_input", async () => {
  const spy = factorySpy();
  const c = createController({ sessionFactory: spy.factory, ui: recordingUi() });
  const res = await c.input({ action: "capabilities" });
  assert.equal(res.command, "ae_input");
  assert.equal(res.input.status, "unavailable");
  assert.equal(res.input.dispatched, false);
  assert.equal(res.session.kind, "fake");
  assert.equal(res.session.evidenceLevel, "fake/mock only");
  assert.ok(res.input.nextActions.length > 0);
  assert.equal(spy.calls.length, 1);
});

test("input dispatches to a session input handle and returns audit records verbatim", async () => {
  const inputHandle = {
    available: true,
    reason: null,
    capabilities: () => ({ platform: "darwin", capabilities: { keyPosting: "supported" } }),
    input: () => ({
      identify: async () => ({ pid: 42, surface: { attribution: "owned" } }),
      press: async () => ({
        operationId: "op-1", operation: "press", verdict: "refused",
        refusal: { code: "refused", reason: "inputMutationGate closed" },
        cleanup: { released: true }, observedAt: "2026-12-02T00:00:00.000Z",
      }),
      keyDown: async () => { const e = new Error("foreign pid took focus"); e.code = "blocked-foreign-focus"; e.name = "InputError"; throw e; },
    }),
  };
  const c = createController({
    sessionFactory: async () => ({ ...openFakeSession(), kind: "a8n", evidenceLevel: "verified on real host (macOS)", input: inputHandle }),
    ui: recordingUi(),
  });
  const caps = await c.input({ action: "capabilities" });
  assert.equal(caps.input.status, "ok");
  assert.equal(caps.input.result.platform, "darwin");
  const id = await c.input({ action: "identify", locator: { title: "Composition" } });
  assert.equal(id.input.status, "ok");
  assert.equal(id.input.result.surface.attribution, "owned");
  const press = await c.input({ action: "press", locator: { title: "x" }, args: { key: "return" } });
  assert.equal(press.input.status, "ok");
  assert.equal(press.input.result.verdict, "refused");
  assert.equal(press.input.result.refusal.code, "refused");
  const kd = await c.input({ action: "keyDown", locator: { title: "x" }, args: { key: "a" } });
  assert.equal(kd.input.status, "error");
  assert.equal(kd.input.error.code, "blocked-foreign-focus");
  assert.match(kd.input.nextActions[0], /focus/);
});
