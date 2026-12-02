import test from "node:test";
import assert from "node:assert/strict";

import {
  createGuiEvidence,
  evidenceAct,
  validateEvidenceArgs,
  EVIDENCE_ACTIONS,
  EVIDENCE_SCHEMA,
} from "../gui-evidence.mjs";

const SESSION = { kind: "a8n", evidenceLevel: "verified on real host (macOS)" };

function fakeAe(overrides = {}) {
  const calls = [];
  // ae-a8n exposes ae.evidence / ae.record as property objects (getters),
  // not factory methods — mirror that shape.
  const ae = {
    evidence: {
      document: () => ({ schema: "ae-a8n.gui-evidence/v1", segments: [], artifacts: [], operations: [] }),
      consumerRefs: () => ({ testId: "t-1" }),
      setConsumerRefs: (refs) => { calls.push(["setConsumerRefs", refs]); return {}; },
      consumerArtifacts: () => [{ name: "render-0.png", path: "renders/0.png", bytes: 10, kind: "render" }],
      joinOperation: (requestId) => { calls.push(["join", requestId]); return { requestId, sameRun: { verified: false, checks: [] } }; },
      discoverRenderOutputs: async () => { calls.push(["discover"]); return { added: ["art-1"] }; },
    },
    record: {
      start: async (scope, options) => { calls.push(["start", scope, options]); return { id: "seg-001" }; },
      stop: async (id) => { calls.push(["stop", id]); return { segment: { id, playable: true } }; },
      active: () => ["seg-001"],
    },
    ...overrides,
  };
  return { calls, ae };
}

function sessionWith(handle) {
  return { ...SESSION, evidence: handle };
}

test("createGuiEvidence: null/absent ae → null; ae without evidence API → available:false", () => {
  assert.equal(createGuiEvidence(null), null);
  assert.equal(createGuiEvidence(undefined), null);
  const old = createGuiEvidence({});
  assert.equal(old.available, false);
  assert.match(old.reason, /evidence API/);
  // evidence-only is still usable for the read actions
  const evOnly = createGuiEvidence({ evidence: { document: () => null } });
  assert.equal(evOnly.available, true);
  assert.equal(evOnly.record, null);
  // record-only likewise
  const recOnly = createGuiEvidence({ record: { active: () => [] } });
  assert.equal(recOnly.available, true);
  assert.equal(recOnly.evidence, null);
});

test("evidenceAct: session without an evidence handle → unavailable, never dispatched", async () => {
  const r = await evidenceAct({ kind: "fake", evidenceLevel: "fake/mock only", evidence: null }, { action: "document" });
  assert.equal(r.schema, EVIDENCE_SCHEMA);
  assert.equal(r.status, "unavailable");
  assert.equal(r.dispatched, false);
  assert.match(r.reason, /no ae-a8n evidence surface/);
});

test("evidenceAct: ae-a8n predating the evidence API → unsupported with upgrade hint", async () => {
  const r = await evidenceAct(sessionWith(createGuiEvidence({})), { action: "document" });
  assert.equal(r.status, "unsupported");
  assert.equal(r.dispatched, false);
  assert.match(r.nextActions[0], /0\.7\.0/);
});

test("evidenceAct: capabilities reports which halves exist", async () => {
  const { ae } = fakeAe();
  const r = await evidenceAct(sessionWith(createGuiEvidence(ae)), { action: "capabilities" });
  assert.equal(r.status, "ok");
  assert.deepEqual(r.result, { evidenceApi: true, recordApi: true });
  assert.equal(r.dispatched, true);
});

test("evidenceAct: read actions reach ae.evidence and return ok", async () => {
  const { ae } = fakeAe();
  const s = sessionWith(createGuiEvidence(ae));
  for (const action of ["document", "refs", "artifacts", "discover"]) {
    const r = await evidenceAct(s, { action });
    assert.equal(r.status, "ok", action);
    assert.equal(r.dispatched, true);
  }
  const join = await evidenceAct(s, { action: "join", requestId: "req-1" });
  assert.equal(join.status, "ok");
  assert.equal(join.result.requestId, "req-1");
  const refs = await evidenceAct(s, { action: "setRefs", refs: { testId: "t", runId: "r" } });
  assert.equal(refs.status, "ok");
  assert.equal(refs.result.saved, true);
});

test("evidenceAct: record actions reach ae.record; authorization passes through verbatim", async () => {
  const { ae, calls } = fakeAe();
  const s = sessionWith(createGuiEvidence(ae));
  const grant = { scopes: ["display"], sessionKinds: ["console"], grantedBy: "tester" };
  const start = await evidenceAct(s, {
    action: "recordStart",
    scope: { kind: "display" },
    options: { fps: 15, maxDurationMs: 60_000, authorization: grant },
  });
  assert.equal(start.status, "ok");
  assert.equal(start.result.id, "seg-001");
  const startCall = calls.find((c) => c[0] === "start");
  assert.deepEqual(startCall[1], { kind: "display" });
  assert.deepEqual(startCall[2].authorization, grant);

  const stop = await evidenceAct(s, { action: "recordStop", id: "seg-001" });
  assert.equal(stop.status, "ok");
  const active = await evidenceAct(s, { action: "recordActive" });
  assert.deepEqual(active.result, ["seg-001"]);
});

test("evidenceAct: window/region scopes normalize and pass PanelTarget/frame through", async () => {
  const { ae, calls } = fakeAe();
  const s = sessionWith(createGuiEvidence(ae));
  const target = { pid: 1, surface: { kind: "window", windowNumber: 42 } };
  const frame = { x: 1, y: 2, width: 300, height: 200 };
  await evidenceAct(s, { action: "recordStart", scope: { kind: "window", window: target } });
  await evidenceAct(s, { action: "recordStart", scope: { kind: "region", frame, parent: target } });
  await evidenceAct(s, { action: "recordStart", scope: { kind: "session", sessionKind: "console" } });
  const starts = calls.filter((c) => c[0] === "start");
  assert.deepEqual(starts[0][1], { kind: "window", window: target });
  assert.deepEqual(starts[1][1], { kind: "region", frame, parent: target });
  assert.deepEqual(starts[2][1], { kind: "session", sessionKind: "console" });
});

test("evidenceAct: usage mistakes throw USAGE before dispatch", async () => {
  const { ae } = fakeAe();
  const s = sessionWith(createGuiEvidence(ae));
  await assert.rejects(() => evidenceAct(s, { action: "bogus" }), /action must be one of/);
  await assert.rejects(() => evidenceAct(s, { action: "join" }), /requestId must be a non-empty string/);
  await assert.rejects(() => evidenceAct(s, { action: "join", requestId: " " }), /requestId must be a non-empty string/);
  await assert.rejects(() => evidenceAct(s, { action: "setRefs" }), /refs must be a JSON object/);
  await assert.rejects(() => evidenceAct(s, { action: "recordStop" }), /id must be a non-empty string/);
  await assert.rejects(() => evidenceAct(s, { action: "recordStart" }), /scope must be a JSON object/);
  await assert.rejects(
    () => evidenceAct(s, { action: "recordStart", scope: { kind: "screen" } }),
    /scope\.kind must be one of/,
  );
  await assert.rejects(
    () => evidenceAct(s, { action: "recordStart", scope: { kind: "window" } }),
    /scope\.window/,
  );
  await assert.rejects(
    () => evidenceAct(s, { action: "recordStart", scope: { kind: "region", frame: { x: 0, y: 0, width: "w", height: 1 } } }),
    /scope\.frame\.width must be a number/,
  );
  await assert.rejects(
    () => evidenceAct(s, { action: "recordStart", scope: { kind: "session", sessionKind: "bogus" } }),
    /scope\.sessionKind must be one of/,
  );
});

test("validateEvidenceArgs: recordStart returns normalized scope + verbatim options", () => {
  const out = validateEvidenceArgs("recordStart", {
    scope: { kind: "display", displayId: "1" },
    options: { authorization: { scopes: ["display"], sessionKinds: ["console"], grantedBy: "u" } },
  });
  assert.deepEqual(out.scope, { kind: "display", displayId: "1" });
  assert.equal(out.options.authorization.grantedBy, "u");
});

test("evidenceAct: RecordingError codes pass through verbatim with nextActions", async () => {
  const ae = {
    evidence: {
      document: () => { const e = new Error("held"); e.code = "A8N-UNK-001"; e.name = "UnknownScopeHoldError"; throw e; },
      consumerRefs: () => null, setConsumerRefs: () => ({}), consumerArtifacts: () => [],
      joinOperation: () => null, discoverRenderOutputs: async () => ({}),
    },
    record: {
      start: async () => { const e = new Error("no grant"); e.code = "unauthorized"; throw e; },
      stop: async () => { const e = new Error("no backend"); e.code = "unsupported"; throw e; },
      active: () => [],
    },
  };
  const s = sessionWith(createGuiEvidence(ae));

  const hold = await evidenceAct(s, { action: "document" });
  assert.equal(hold.status, "error");
  assert.equal(hold.error.code, "A8N-UNK-001");
  assert.match(hold.nextActions[0], /UNKNOWN outcome holding/);

  const unauth = await evidenceAct(s, { action: "recordStart", scope: { kind: "display" } });
  assert.equal(unauth.status, "error");
  assert.equal(unauth.error.code, "unauthorized");
  assert.match(unauth.nextActions[0], /§5\.7|authorization/);

  const uns = await evidenceAct(s, { action: "recordStop", id: "seg-1" });
  assert.equal(uns.error.code, "unsupported");
  assert.match(uns.nextActions[0], /capabilit/);
});

test("evidenceAct: half-present APIs degrade honestly per action", async () => {
  // evidence-only host: record actions report unsupported, reads work
  const evOnly = createGuiEvidence({
    evidence: {
      document: () => ({ ok: true }),
      consumerRefs: () => null, setConsumerRefs: () => ({}), consumerArtifacts: () => [],
      joinOperation: () => null, discoverRenderOutputs: async () => ({}),
    },
    record: undefined,
  });
  const s = sessionWith(evOnly);
  const doc = await evidenceAct(s, { action: "document" });
  assert.equal(doc.status, "ok");
  const rec = await evidenceAct(s, { action: "recordActive" });
  assert.equal(rec.status, "unsupported");
  assert.match(rec.reason, /ae\.record/);

  // record-only host: evidence reads report unsupported
  const recOnly = createGuiEvidence({
    record: { start: async () => ({}), stop: async () => ({}), active: () => [] },
    evidence: undefined,
  });
  const s2 = sessionWith(recOnly);
  const doc2 = await evidenceAct(s2, { action: "document" });
  assert.equal(doc2.status, "unsupported");
  const act = await evidenceAct(s2, { action: "recordActive" });
  assert.equal(act.status, "ok");
});

test("evidenceAct: host throw without a code → generic error + supervision nextAction", async () => {
  const ae = {
    evidence: {
      document: () => { throw new Error("transport died"); },
      consumerRefs: () => null, setConsumerRefs: () => ({}), consumerArtifacts: () => [],
      joinOperation: () => null, discoverRenderOutputs: async () => ({}),
    },
    record: null,
  };
  // record getter absent → record half unavailable; evidence still usable
  const handle = createGuiEvidence(ae);
  const r = await evidenceAct(sessionWith(handle), { action: "document" });
  assert.equal(r.status, "error");
  assert.equal(r.error.code, null);
  assert.match(r.nextActions[0], /supervision/);
});
