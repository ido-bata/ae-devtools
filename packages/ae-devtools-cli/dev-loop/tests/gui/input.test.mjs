// gui-input.mjs contract tests (Issue #437 / ae-a8n#344) — fake ae
// objects only; no AE is ever launched. The real-host facts (gate
// verdicts, focus proof, audit records) are ae-a8n's contract and are
// exercised by its own suite — here we pin the adapter's honest
// degradation, arg validation, and verbatim pass-through.
import test from "node:test";
import assert from "node:assert/strict";
import {
  createGuiInput,
  inputAct,
  validateInputArgs,
  INPUT_ACTIONS,
  INPUT_OBSERVE_ACTIONS,
  INPUT_MUTATING_ACTIONS,
} from "../../gui/input.mjs";

const SESSION = { kind: "a8n", evidenceLevel: "verified on real host (macOS)" };

function fakeAe(overrides = {}) {
  const calls = [];
  const surface = {
    identify: async () => { calls.push(["identify"]); return { pid: 1, surface: { attribution: "owned" } }; },
    imeModeQuery: async () => { calls.push(["imeModeQuery"]); return { mode: "com.apple.inputmethod.Kotoeri.RomajiTyping.Japanese" }; },
    clipboardRead: async () => { calls.push(["clipboardRead"]); return { text: "clip", formats: ["public.utf8-plain-text"] }; },
    compositionObserve: async (opts) => { calls.push(["compositionObserve", opts]); return { records: [], rejections: [] }; },
    focus: async () => { calls.push(["focus"]); return auditRecord("focus"); },
    press: async (key, options) => { calls.push(["press", key, options]); return auditRecord("press"); },
    keyDown: async (key, options) => { calls.push(["keyDown", key, options]); return auditRecord("keyDown"); },
    keyUp: async (key, options) => { calls.push(["keyUp", key, options]); return auditRecord("keyUp"); },
    typeSequential: async (text) => { calls.push(["typeSequential", text]); return auditRecord("typeSequential"); },
    typeDirect: async (text) => { calls.push(["typeDirect", text]); return auditRecord("typeDirect"); },
    selectAll: async () => { calls.push(["selectAll"]); return auditRecord("selectAll"); },
    replace: async (text, options) => { calls.push(["replace", text, options]); return auditRecord("replace"); },
    deleteBackward: async (count) => { calls.push(["deleteBackward", count]); return auditRecord("deleteBackward"); },
    deleteForward: async (count) => { calls.push(["deleteForward", count]); return auditRecord("deleteForward"); },
    clipboardWrite: async (text) => { calls.push(["clipboardWrite", text]); return auditRecord("clipboardWrite"); },
    imeModeSelect: async (mode) => { calls.push(["imeModeSelect", mode]); return auditRecord("imeModeSelect"); },
    click: async (options) => { calls.push(["click", options]); return auditRecord("click"); },
    drag: async (from, to) => { calls.push(["drag", from, to]); return auditRecord("drag"); },
    scroll: async (options) => { calls.push(["scroll", options]); return auditRecord("scroll"); },
    hover: async (options) => { calls.push(["hover", options]); return auditRecord("hover"); },
  };
  const ae = {
    inputCapabilities: () => ({ platform: "darwin", sessionKind: "console", capabilities: { keyPosting: "supported", ime: "supported" } }),
    input: (locator) => { calls.push(["input", locator]); return surface; },
    ...overrides,
  };
  return { calls, ae, surface };
}

function auditRecord(op) {
  return {
    operationId: `op-${op}-1`,
    operation: op,
    verdict: "refused",
    refusal: { code: "refused", reason: "inputMutationGate closed in this slice" },
    cleanup: { released: true },
    observedAt: "2026-12-02T00:00:00.000Z",
  };
}

function sessionWith(handle) {
  return { ...SESSION, input: handle };
}

const LOCATOR = { title: "Composition" };

test("INPUT_ACTIONS / observe-mutating partition is stable", () => {
  assert.equal(INPUT_ACTIONS.length, 21);
  assert.deepEqual([...INPUT_OBSERVE_ACTIONS].sort(),
    ["capabilities", "clipboardRead", "compositionObserve", "identify", "imeModeQuery"].sort());
  for (const a of INPUT_OBSERVE_ACTIONS) assert.ok(!INPUT_MUTATING_ACTIONS.includes(a));
  for (const a of INPUT_MUTATING_ACTIONS) assert.ok(!INPUT_OBSERVE_ACTIONS.includes(a));
  assert.equal(INPUT_OBSERVE_ACTIONS.length + INPUT_MUTATING_ACTIONS.length, INPUT_ACTIONS.length);
});

test("createGuiInput: null/absent ae → null handle; missing API → available:false", () => {
  assert.equal(createGuiInput(null), null);
  assert.equal(createGuiInput(undefined), null);
  const h = createGuiInput({});
  assert.equal(h.available, false);
  assert.match(h.reason, /0\.7\.0/);
});

test("inputAct: no session handle → unavailable (fake sessions)", async () => {
  const res = await inputAct({ kind: "fake", evidenceLevel: "fake/mock only" }, { action: "identify", locator: LOCATOR });
  assert.equal(res.status, "unavailable");
  assert.equal(res.dispatched, false);
  assert.match(res.nextActions[0], /--session a8n/);
});

test("inputAct: capabilities returns the host matrix verbatim", async () => {
  const { ae } = fakeAe();
  const res = await inputAct(sessionWith(createGuiInput(ae)), { action: "capabilities" });
  assert.equal(res.status, "ok");
  assert.equal(res.result.platform, "darwin");
  assert.equal(res.dispatched, true);
});

test("inputAct: observe actions reach the surface with the resolved locator", async () => {
  const { calls, ae } = fakeAe();
  const s = sessionWith(createGuiInput(ae));
  const id = await inputAct(s, { action: "identify", locator: LOCATOR });
  assert.equal(id.status, "ok");
  assert.equal(id.result.surface.attribution, "owned");
  const ime = await inputAct(s, { action: "imeModeQuery", locator: LOCATOR });
  assert.equal(ime.status, "ok");
  assert.match(ime.result.mode, /Kotoeri/);
  const clip = await inputAct(s, { action: "clipboardRead", locator: LOCATOR });
  assert.equal(clip.result.text, "clip");
  const comp = await inputAct(s, { action: "compositionObserve", locator: LOCATOR, args: { surface: "fixture" } });
  assert.equal(comp.status, "ok");
  assert.deepEqual(calls.find((c) => c[0] === "compositionObserve")[1], { surface: "fixture" });
  // locator was resolved once per action through ae.input(locator)
  assert.equal(calls.filter((c) => c[0] === "input").length, 4);
});

test("inputAct: mutations return the InputAuditRecord verbatim — refusal is evidence", async () => {
  const { calls, ae } = fakeAe();
  const s = sessionWith(createGuiInput(ae));
  const res = await inputAct(s, {
    action: "typeSequential",
    locator: LOCATOR,
    args: { text: "日本語" },
  });
  assert.equal(res.status, "ok");
  assert.equal(res.result.verdict, "refused");
  assert.equal(res.result.refusal.code, "refused");
  assert.equal(res.result.cleanup.released, true);
  assert.deepEqual(calls.find((c) => c[0] === "typeSequential")[1], "日本語");
});

test("inputAct: press/keyDown/keyUp/replace/delete*/click/drag/scroll/hover arg shapes", async () => {
  const { calls, ae } = fakeAe();
  const s = sessionWith(createGuiInput(ae));
  await inputAct(s, { action: "press", locator: LOCATOR, args: { key: "return", modifiers: ["cmd"], times: 2 } });
  assert.deepEqual(calls.find((c) => c[0] === "press").slice(1), ["return", { modifiers: ["cmd"], times: 2 }]);
  await inputAct(s, { action: "keyDown", locator: LOCATOR, args: { key: "a" } });
  assert.deepEqual(calls.find((c) => c[0] === "keyDown").slice(1), ["a", {}]);
  await inputAct(s, { action: "replace", locator: LOCATOR, args: { text: "v", entry: "direct" } });
  assert.deepEqual(calls.find((c) => c[0] === "replace").slice(1), ["v", { entry: "direct" }]);
  await inputAct(s, { action: "deleteBackward", locator: LOCATOR });
  assert.deepEqual(calls.find((c) => c[0] === "deleteBackward").slice(1), [1]);
  await inputAct(s, { action: "imeModeSelect", locator: LOCATOR, args: { mode: "m" } });
  assert.deepEqual(calls.find((c) => c[0] === "imeModeSelect").slice(1), ["m"]);
  await inputAct(s, { action: "drag", locator: LOCATOR, args: { from: { x: 1, y: 2 }, to: { x: 3, y: 4 } } });
  assert.deepEqual(calls.find((c) => c[0] === "drag").slice(1), [{ x: 1, y: 2 }, { x: 3, y: 4 }]);
  await inputAct(s, { action: "hover", locator: LOCATOR, args: { x: 5, y: 6 } });
  assert.deepEqual(calls.find((c) => c[0] === "hover").slice(1), [{ x: 5, y: 6 }]);
});

test("inputAct: InputError codes pass through verbatim with nextActions", async () => {
  const ae = {
    inputCapabilities: () => ({}),
    input: () => ({
      identify: async () => { const e = new Error("no match"); e.code = "not-found"; e.name = "InputError"; throw e; },
      press: async () => { const e = new Error("foreign pid took focus"); e.code = "blocked-foreign-focus"; e.name = "InputError"; throw e; },
    }),
  };
  const s = sessionWith(createGuiInput(ae));
  const nf = await inputAct(s, { action: "identify", locator: LOCATOR });
  assert.equal(nf.status, "error");
  assert.equal(nf.error.code, "not-found");
  const ff = await inputAct(s, { action: "press", locator: LOCATOR, args: { key: "a" } });
  assert.equal(ff.status, "error");
  assert.equal(ff.error.code, "blocked-foreign-focus");
  assert.match(ff.nextActions[0], /focus/);
});

test("inputAct: UNKNOWN-hold error maps to reconcile guidance", async () => {
  const ae = {
    inputCapabilities: () => ({}),
    input: () => ({
      identify: async () => { const e = new Error("held"); e.code = "A8N-UNK-001"; e.name = "UnknownScopeHoldError"; throw e; },
    }),
  };
  const res = await inputAct(sessionWith(createGuiInput(ae)), { action: "identify", locator: LOCATOR });
  assert.equal(res.status, "error");
  assert.equal(res.error.code, "A8N-UNK-001");
  assert.match(res.nextActions[0], /UNKNOWN outcome holding/);
});

test("inputAct: half-present APIs degrade honestly per action", async () => {
  const capsOnly = createGuiInput({ inputCapabilities: () => ({ ok: true }) });
  const s1 = sessionWith(capsOnly);
  const caps = await inputAct(s1, { action: "capabilities" });
  assert.equal(caps.status, "ok");
  const id = await inputAct(s1, { action: "identify", locator: LOCATOR });
  assert.equal(id.status, "unsupported");

  const inputOnly = createGuiInput({ input: () => ({ identify: async () => ({}) }) });
  const s2 = sessionWith(inputOnly);
  const caps2 = await inputAct(s2, { action: "capabilities" });
  assert.equal(caps2.status, "unsupported");
});

test("validateInputArgs: usage mistakes throw USAGE before dispatch", () => {
  assert.throws(() => validateInputArgs("bogus", {}), /action must be one of/);
  assert.throws(() => validateInputArgs("identify", {}), /locator must be an object/);
  assert.throws(() => validateInputArgs("identify", { locator: {} }), /at least one field/);
  assert.throws(() => validateInputArgs("press", { locator: LOCATOR, args: {} }), /args\.key/);
  assert.throws(() => validateInputArgs("typeDirect", { locator: LOCATOR, args: {} }), /args\.text/);
  assert.throws(() => validateInputArgs("imeModeSelect", { locator: LOCATOR, args: {} }), /args\.mode/);
  assert.throws(() => validateInputArgs("drag", { locator: LOCATOR, args: { from: { x: 1 }, to: { x: 2, y: 3 } } }), /args\.from/);
  assert.throws(() => validateInputArgs("replace", { locator: LOCATOR, args: { text: "x", entry: "bogus" } }), /args\.entry/);
  assert.throws(() => validateInputArgs("press", { locator: LOCATOR, args: { key: "a", times: 0 } }), /args\.times/);
  // capabilities needs nothing
  assert.deepEqual(validateInputArgs("capabilities", {}), { locator: undefined, args: {} });
});
