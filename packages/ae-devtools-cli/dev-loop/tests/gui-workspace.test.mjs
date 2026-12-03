import test from "node:test";
import assert from "node:assert/strict";

import { createGuiWorkspace, workspaceAct, WORKSPACE_ACTIONS, WORKSPACE_SCHEMA } from "../gui-workspace.mjs";

const SESSION = { kind: "a8n", evidenceLevel: "verified on real host (macOS)" };

function fakeAe(overrides = {}) {
  const calls = [];
  const workspace = () => {
    calls.push(["workspace"]);
    return {
      observe: async () => ({ active: "デフォルト", workspaces: [{ name: "デフォルト", checked: true }] }),
      listWorkspaces: async () => ({ workspaces: [{ name: "デフォルト", checked: true }, { name: "すべてのパネル", checked: false }] }),
      switchTo: async (name) => ({ switched: true, name, checkConfirmed: true }),
      arrange: async (request) => { const e = new Error("no drag vehicle"); e.code = "unsupported"; throw e; },
      verifyRestore: async (expected) => ({ matches: true, expected }),
    };
  };
  return {
    calls,
    ae: {
      workspace,
      workspaceCapabilities: async () => ({ observe: true, listWorkspaces: true, switchTo: true, arrange: false, verifyRestore: true }),
      ...overrides,
    },
  };
}

function sessionWith(wsHandle) {
  return { ...SESSION, workspace: wsHandle };
}

test("createGuiWorkspace: null/absent ae → null; ae without workspace API → available:false", () => {
  assert.equal(createGuiWorkspace(null), null);
  assert.equal(createGuiWorkspace(undefined), null);
  const old = createGuiWorkspace({});
  assert.equal(old.available, false);
  assert.match(old.reason, /workspace API/);
  // capabilities-only is still usable for the capabilities action
  const capsOnly = createGuiWorkspace({ workspaceCapabilities: async () => ({}) });
  assert.equal(capsOnly.available, true);
  assert.equal(capsOnly.workspace, null);
});

test("workspaceAct: session without a workspace handle → unavailable, never dispatched", async () => {
  const r = await workspaceAct({ kind: "fake", evidenceLevel: "fake/mock only", workspace: null }, { action: "observe" });
  assert.equal(r.schema, WORKSPACE_SCHEMA);
  assert.equal(r.status, "unavailable");
  assert.equal(r.dispatched, false);
  assert.match(r.reason, /no ae-a8n workspace surface/);
  assert.ok(Array.isArray(r.nextActions) && r.nextActions.length > 0);
});

test("workspaceAct: ae-a8n predating the workspace API → unsupported with upgrade hint", async () => {
  const handle = createGuiWorkspace({});
  const r = await workspaceAct(sessionWith(handle), { action: "observe" });
  assert.equal(r.status, "unsupported");
  assert.equal(r.dispatched, false);
  assert.match(r.nextActions[0], /0\.7\.0/);
});

test("workspaceAct: capabilities reports host capabilities verbatim", async () => {
  const { ae } = fakeAe();
  const r = await workspaceAct(sessionWith(createGuiWorkspace(ae)), { action: "capabilities" });
  assert.equal(r.status, "ok");
  assert.equal(r.result.switchTo, true);
  assert.equal(r.result.arrange, false);
  assert.equal(r.dispatched, true);
  assert.equal(r.session.kind, "a8n");
});

test("workspaceAct: capabilities on a workspace-only host → honest unsupported", async () => {
  const ae = { workspace: () => ({ observe: async () => ({}) }) };
  const r = await workspaceAct(sessionWith(createGuiWorkspace(ae)), { action: "capabilities" });
  assert.equal(r.status, "unsupported");
  assert.match(r.reason, /workspaceCapabilities/);
});

test("workspaceAct: observe/listWorkspaces reach ae.workspace and return ok", async () => {
  const { ae, calls } = fakeAe();
  const s = sessionWith(createGuiWorkspace(ae));
  for (const action of ["observe", "listWorkspaces"]) {
    const r = await workspaceAct(s, { action });
    assert.equal(r.status, "ok", action);
    assert.equal(r.action, action);
    assert.equal(r.dispatched, true);
  }
  assert.equal(calls.filter((c) => c[0] === "workspace").length, 2);
});

test("workspaceAct: switchTo passes the name through; arrange/verifyRestore pass objects", async () => {
  const seen = [];
  const ae = {
    workspace: () => ({
      observe: async () => ({}),
      listWorkspaces: async () => ({}),
      switchTo: async (name) => { seen.push(["switchTo", name]); return { switched: true, name }; },
      arrange: async (request) => { seen.push(["arrange", request]); return { arranged: true }; },
      verifyRestore: async (expected) => { seen.push(["verifyRestore", expected]); return { matches: true }; },
    }),
    workspaceCapabilities: async () => ({}),
  };
  const s = sessionWith(createGuiWorkspace(ae));
  const sw = await workspaceAct(s, { action: "switchTo", name: "すべてのパネル" });
  assert.equal(sw.status, "ok");
  assert.equal(sw.result.switched, true);
  const ar = await workspaceAct(s, { action: "arrange", request: { panels: [] } });
  assert.equal(ar.status, "ok");
  const vr = await workspaceAct(s, { action: "verifyRestore", expected: { active: "x" } });
  assert.equal(vr.status, "ok");
  assert.deepEqual(seen, [
    ["switchTo", "すべてのパネル"],
    ["arrange", { panels: [] }],
    ["verifyRestore", { active: "x" }],
  ]);
});

test("workspaceAct: usage mistakes throw USAGE (bad action/name/request/expected)", async () => {
  const { ae } = fakeAe();
  const s = sessionWith(createGuiWorkspace(ae));
  await assert.rejects(() => workspaceAct(s, { action: "bogus" }), /action must be one of/);
  await assert.rejects(() => workspaceAct(s, { action: "switchTo" }), /name must be a non-empty string/);
  await assert.rejects(() => workspaceAct(s, { action: "switchTo", name: "  " }), /name must be a non-empty string/);
  await assert.rejects(() => workspaceAct(s, { action: "arrange" }), /request must be a JSON object/);
  await assert.rejects(() => workspaceAct(s, { action: "arrange", request: [1] }), /request must be a JSON object/);
  await assert.rejects(() => workspaceAct(s, { action: "verifyRestore" }), /expected must be a JSON object/);
  await assert.rejects(() => workspaceAct(s, { action: "verifyRestore", expected: "x" }), /expected must be a JSON object/);
});

test("workspaceAct: WorkspaceError codes pass through verbatim with nextActions", async () => {
  const { ae } = fakeAe({
    workspace: () => ({
      observe: async () => { const e = new Error("held"); e.code = "A8N-UNK-001"; e.name = "UnknownScopeHoldError"; throw e; },
      listWorkspaces: async () => { const e = new Error("no menu"); e.code = "unsupported"; throw e; },
      switchTo: async () => { const e = new Error("gate"); e.code = "refused-gate"; throw e; },
      arrange: async () => { const e = new Error("stale"); e.code = "stale-locator"; throw e; },
      verifyRestore: async () => { const e = new Error("maybe"); e.code = "indeterminate"; throw e; },
    }),
  });
  const s = sessionWith(createGuiWorkspace(ae));

  const hold = await workspaceAct(s, { action: "observe" });
  assert.equal(hold.status, "error");
  assert.equal(hold.error.code, "A8N-UNK-001");
  assert.match(hold.nextActions[0], /UNKNOWN outcome holding/);

  const uns = await workspaceAct(s, { action: "listWorkspaces" });
  assert.equal(uns.error.code, "unsupported");
  assert.match(uns.nextActions[0], /capabilit/);

  const refused = await workspaceAct(s, { action: "switchTo", name: "x" });
  assert.equal(refused.error.code, "refused-gate");
  assert.match(refused.nextActions[0], /safety gate refused/);

  const stale = await workspaceAct(s, { action: "arrange", request: {} });
  assert.equal(stale.error.code, "stale-locator");
  assert.match(stale.nextActions[0], /observe.*listWorkspaces/);

  const indet = await workspaceAct(s, { action: "verifyRestore", expected: {} });
  assert.equal(indet.error.code, "indeterminate");
  assert.match(indet.nextActions[0], /do NOT resend/);
});

test("workspaceAct: host throw without a code → generic error + supervision nextAction", async () => {
  const { ae } = fakeAe({
    workspace: () => ({
      observe: async () => { throw new Error("transport died"); },
      listWorkspaces: async () => ({}), switchTo: async () => ({}), arrange: async () => ({}), verifyRestore: async () => ({}),
    }),
  });
  const r = await workspaceAct(sessionWith(createGuiWorkspace(ae)), { action: "observe" });
  assert.equal(r.status, "error");
  assert.equal(r.error.code, null);
  assert.match(r.nextActions[0], /supervision/);
});
