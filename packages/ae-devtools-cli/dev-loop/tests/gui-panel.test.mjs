import test from "node:test";
import assert from "node:assert/strict";

import { createGuiPanel, panelAct, PANEL_ACTIONS, PANEL_SCHEMA } from "../gui-panel.mjs";

const SESSION = { kind: "a8n", evidenceLevel: "verified on real host (macOS)" };

function fakeAe(overrides = {}) {
  const calls = [];
  const panel = (locator) => {
    calls.push(["panel", locator]);
    return {
      identify: async () => ({ status: "identified", locator }),
      measure: async () => ({ width: 320, height: 240 }),
      resize: async (size) => ({ resized: true, size }),
      restore: async () => ({ restored: true }),
      capture: async () => ({ image: { width: 320, height: 240 }, bytes: 12 }),
    };
  };
  return {
    calls,
    ae: {
      panel,
      panelCapabilities: async () => ({ identify: true, measure: true, resize: true, restore: true, capture: true }),
      ...overrides,
    },
  };
}

function sessionWith(panelHandle) {
  return { ...SESSION, panel: panelHandle };
}

test("createGuiPanel: null/absent ae → null; ae without panel API → available:false", () => {
  assert.equal(createGuiPanel(null), null);
  assert.equal(createGuiPanel(undefined), null);
  const old = createGuiPanel({});
  assert.equal(old.available, false);
  assert.match(old.reason, /panel API/);
  // capabilities-only is still usable for the capabilities action
  const capsOnly = createGuiPanel({ panelCapabilities: async () => ({}) });
  assert.equal(capsOnly.available, true);
  assert.equal(capsOnly.panel, null);
});

test("panelAct: session without a panel handle → unavailable, never dispatched", async () => {
  const r = await panelAct({ kind: "fake", evidenceLevel: "fake/mock only", panel: null }, { action: "identify", locator: { title: "Project" } });
  assert.equal(r.schema, PANEL_SCHEMA);
  assert.equal(r.status, "unavailable");
  assert.equal(r.dispatched, false);
  assert.match(r.reason, /no ae-a8n panel surface/);
  assert.ok(Array.isArray(r.nextActions) && r.nextActions.length > 0);
});

test("panelAct: ae-a8n predating the panel API → unsupported with upgrade hint", async () => {
  const handle = createGuiPanel({});
  const r = await panelAct(sessionWith(handle), { action: "measure", locator: { title: "x" } });
  assert.equal(r.status, "unsupported");
  assert.equal(r.dispatched, false);
  assert.match(r.nextActions[0], /0\.7\.0/);
});

test("panelAct: capabilities reports host capabilities verbatim", async () => {
  const { ae } = fakeAe();
  const r = await panelAct(sessionWith(createGuiPanel(ae)), { action: "capabilities" });
  assert.equal(r.status, "ok");
  assert.equal(r.result.identify, true);
  assert.equal(r.dispatched, true);
  assert.equal(r.session.kind, "a8n");
});

test("panelAct: capabilities on a panel-only host → honest unsupported", async () => {
  const ae = { panel: () => ({ identify: async () => ({}) }) };
  const r = await panelAct(sessionWith(createGuiPanel(ae)), { action: "capabilities" });
  assert.equal(r.status, "unsupported");
  assert.match(r.reason, /panelCapabilities/);
});

test("panelAct: locator actions reach ae.panel and return ok", async () => {
  const { ae, calls } = fakeAe();
  const s = sessionWith(createGuiPanel(ae));
  const locator = { titleMatch: "contains", title: "Project" };
  for (const action of ["identify", "measure", "capture"]) {
    const r = await panelAct(s, { action, locator });
    assert.equal(r.status, "ok", action);
    assert.equal(r.action, action);
  }
  const rs = await panelAct(s, { action: "resize", locator, size: { width: 500, height: 400 } });
  assert.equal(rs.status, "ok");
  assert.deepEqual(rs.result.size, { width: 500, height: 400 });
  const rr = await panelAct(s, { action: "restore", locator });
  assert.equal(rr.status, "ok");
  assert.equal(calls.filter((c) => c[0] === "panel").length, 5);
});

test("panelAct: usage mistakes throw USAGE (bad action/locator/size)", async () => {
  const { ae } = fakeAe();
  const s = sessionWith(createGuiPanel(ae));
  await assert.rejects(() => panelAct(s, { action: "bogus" }), /action must be one of/);
  await assert.rejects(() => panelAct(s, { action: "identify" }), /locator must be an object/);
  await assert.rejects(() => panelAct(s, { action: "identify", locator: {} }), /at least one field/);
  await assert.rejects(() => panelAct(s, { action: "identify", locator: { bogus: 1 } }), /not a PanelLocator field/);
  await assert.rejects(() => panelAct(s, { action: "identify", locator: { titleMatch: "fuzzy" } }), /titleMatch/);
  await assert.rejects(() => panelAct(s, { action: "identify", locator: { windowNumber: -1 } }), /windowNumber/);
  await assert.rejects(() => panelAct(s, { action: "resize", locator: { title: "x" } }), /size must be an object/);
  await assert.rejects(() => panelAct(s, { action: "resize", locator: { title: "x" }, size: { width: 0, height: 5 } }), /positive numbers/);
});

test("panelAct: PanelError codes pass through verbatim with nextActions", async () => {
  const { ae } = fakeAe({
    panel: () => ({
      identify: async () => { const e = new Error("no panel"); e.code = "not-found"; throw e; },
      measure: async () => { const e = new Error("held"); e.code = "A8N-UNK-001"; e.name = "UnknownScopeHoldError"; throw e; },
      resize: async () => { const e = new Error("gate"); e.code = "refused"; throw e; },
      restore: async () => { const e = new Error("maybe"); e.code = "indeterminate"; throw e; },
      capture: async () => { const e = new Error("two match"); e.code = "ambiguous-target"; e.candidates = [{ a: 1 }]; throw e; },
    }),
  });
  const s = sessionWith(createGuiPanel(ae));
  const locator = { title: "Project" };

  const nf = await panelAct(s, { action: "identify", locator });
  assert.equal(nf.status, "error");
  assert.equal(nf.error.code, "not-found");
  assert.equal(nf.dispatched, true);
  assert.match(nf.nextActions[0], /refine the panel locator/);

  const hold = await panelAct(s, { action: "measure", locator });
  assert.equal(hold.error.code, "A8N-UNK-001");
  assert.match(hold.nextActions[0], /UNKNOWN outcome holding/);

  const refused = await panelAct(s, { action: "resize", locator, size: { width: 1, height: 1 } });
  assert.equal(refused.error.code, "refused");
  assert.match(refused.nextActions[0], /safety gate refused/);

  const indet = await panelAct(s, { action: "restore", locator });
  assert.equal(indet.error.code, "indeterminate");
  assert.match(indet.nextActions[0], /do NOT resend/);

  const amb = await panelAct(s, { action: "capture", locator });
  assert.equal(amb.error.code, "ambiguous-target");
  assert.deepEqual(amb.error.candidates, [{ a: 1 }]);
});

test("panelAct: host throw without a code → generic error + supervision nextAction", async () => {
  const { ae } = fakeAe({
    panel: () => ({
      identify: async () => { throw new Error("transport died"); },
      measure: async () => ({}), resize: async () => ({}), restore: async () => ({}), capture: async () => ({}),
    }),
  });
  const r = await panelAct(sessionWith(createGuiPanel(ae)), { action: "identify", locator: { title: "x" } });
  assert.equal(r.status, "error");
  assert.equal(r.error.code, null);
  assert.match(r.nextActions[0], /supervision/);
});
