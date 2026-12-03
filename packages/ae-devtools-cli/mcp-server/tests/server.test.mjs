/**
 * server.test.mjs — MCP server tests (Issue #20). Fake/mock level only.
 *
 * Covers: JSON-RPC handshake (initialize/ping/tools/list/tools/call),
 * the four dev-loop tools, consent default-deny, confirm-flag gates,
 * evidence-level honesty, and the no-retry-on-UNKNOWN contract.
 * No After Effects is involved — the default session is the in-repo
 * codec-faithful fake host.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { PassThrough } from "node:stream";
import { spawn } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { createServer, SERVER_NAME } from "../server.mjs";
import { loadTrustedCodec, createJsxRunner } from "../../trusted-execution/runner.mjs";
import { openFakeSession } from "../../devtools-cli/fake-session.mjs";
import { reapRun } from "../../devtools-cli/session-guard.mjs";
import { supervisionReport as upstreamSupervisionReport } from "@ido-bata/ae-a8n";

// Fake a8n-shaped sessions carry the same aeA8nModule openSliceSession
// attaches (Issue #433); the durable supervision read delegates to the
// real pinned export (Issue #434 removed the local decoder).
const A8N_MOD = { supervisionReport: upstreamSupervisionReport };
import { mkdtempSync, readdirSync, readFileSync, rmSync, existsSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";

const HERE = dirname(fileURLToPath(import.meta.url));
const SERVER = join(HERE, "..", "server.mjs");

function tempRunsDir() {
  return mkdtempSync(join(tmpdir(), "ae-devtools-mcp-runs-"));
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
    aeA8nModule: A8N_MOD,
    meta: { aeVersion: "26.5-fake", ownership: "owned", aeA8nHead: "deadbeef" },
  };
}

/** In-process MCP client over PassThrough streams. */
function makeClient(serverOpts = {}) {
  const input = new PassThrough();
  const output = new PassThrough();
  const server = createServer({ input, output, ...serverOpts });
  output.setEncoding("utf8");

  let buf = "";
  const inbox = [];
  const waiters = [];
  output.on("data", (chunk) => {
    buf += chunk;
    let i;
    while ((i = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, i);
      buf = buf.slice(i + 1);
      if (line.trim().length === 0) continue;
      const msg = JSON.parse(line);
      const w = waiters.findIndex((x) => x.id === msg.id);
      if (w >= 0) waiters.splice(w, 1)[0].resolve(msg);
      else inbox.push(msg);
    }
  });

  let nextId = 1;
  function request(method, params) {
    const id = nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`timeout waiting for ${method}`)), 15_000);
      waiters.push({
        id,
        resolve: (msg) => { clearTimeout(timer); resolve(msg); },
      });
      input.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
    });
  }
  function notify(method, params) {
    input.write(JSON.stringify({ jsonrpc: "2.0", method, params }) + "\n");
  }
  function raw(line) {
    input.write(line + "\n");
  }
  return { request, notify, raw, server, inbox };
}

function toolPayload(response) {
  assert.equal(response.error, undefined, `unexpected rpc error: ${JSON.stringify(response.error)}`);
  assert.ok(response.result?.content?.[0]?.text, "tool result missing text content");
  return {
    payload: JSON.parse(response.result.content[0].text),
    isError: response.result.isError === true,
  };
}

function countingSessionFactory(inner) {
  const calls = { count: 0 };
  const factory = async (kind, opts) => {
    calls.count++;
    calls.kind = kind;
    calls.opts = opts;
    return inner ?? (await import("../session.mjs")).openSession(kind, opts);
  };
  return { factory, calls };
}

test("initialize returns protocol version, capabilities, serverInfo", async () => {
  const c = makeClient();
  const res = await c.request("initialize", { protocolVersion: "2025-06-18", capabilities: {} });
  assert.equal(res.result.protocolVersion, "2025-06-18");
  assert.equal(res.result.serverInfo.name, SERVER_NAME);
  assert.ok(res.result.capabilities.tools);
  c.notify("notifications/initialized", {});
  const ping = await c.request("ping");
  assert.deepEqual(ping.result, {});
  await c.server.close();
});

test("initialize falls back to latest supported protocol version", async () => {
  const c = makeClient();
  const res = await c.request("initialize", { protocolVersion: "1999-01-01" });
  assert.equal(res.result.protocolVersion, "2025-06-18");
  await c.server.close();
});

test("tools/list exposes the dev-loop tools including ae_session", async () => {
  const c = makeClient();
  const res = await c.request("tools/list");
  const names = res.result.tools.map((t) => t.name).sort();
  assert.deepEqual(names, ["ae_discover", "ae_evidence", "ae_execute", "ae_input", "ae_inspect", "ae_panel", "ae_session", "ae_supervision", "ae_verify", "ae_workspace"]);
  for (const t of res.result.tools) {
    assert.equal(t.inputSchema.type, "object");
    assert.ok(t.description.length > 0);
  }
  const exec = res.result.tools.find((t) => t.name === "ae_execute");
  assert.ok(exec.inputSchema.required.includes("consent"));
  const panel = res.result.tools.find((t) => t.name === "ae_panel");
  assert.ok(panel.inputSchema.required.includes("consent"));
  assert.ok(panel.inputSchema.required.includes("action"));
  assert.deepEqual(panel.inputSchema.properties.action.enum.sort(),
    ["capabilities", "capture", "identify", "measure", "resize", "restore"].sort());
  const workspace = res.result.tools.find((t) => t.name === "ae_workspace");
  assert.ok(workspace.inputSchema.required.includes("consent"));
  assert.ok(workspace.inputSchema.required.includes("action"));
  assert.deepEqual(workspace.inputSchema.properties.action.enum.sort(),
    ["arrange", "capabilities", "listWorkspaces", "observe", "switchTo", "verifyRestore"].sort());
  await c.server.close();
});

test("unknown method → JSON-RPC method-not-found; bad JSON → parse error", async () => {
  const c = makeClient();
  const res = await c.request("resources/list");
  assert.equal(res.error.code, -32601);
  c.raw("{not json");
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(c.inbox.length, 1);
  assert.equal(c.inbox[0].error.code, -32700);
  assert.equal(c.inbox[0].id, null);
  await c.server.close();
});

test("id-less tools/call is a notification: no dispatch, no response (Issue #219)", async () => {
  const { factory, calls } = countingSessionFactory();
  const c = makeClient({ sessionFactory: factory });
  await c.request("initialize", { protocolVersion: "2025-06-18", capabilities: {} });
  c.notify("tools/call", {
    name: "ae_execute",
    arguments: { opId: "read.projectSummary", consent: "grant" },
  });
  await new Promise((r) => setTimeout(r, 200));
  // No response may be written for a notification, and the session
  // factory must never have been invoked.
  assert.equal(c.inbox.length, 0);
  assert.equal(calls.count, 0);
  const ping = await c.request("ping");
  assert.deepEqual(ping.result, {});
  await c.server.close();
});

test("ae_discover lists ops with honest evidence; opens no session", async () => {
  const { factory, calls } = countingSessionFactory();
  const c = makeClient({ sessionFactory: factory });
  const { payload, isError } = toolPayload(await c.request("tools/call", {
    name: "ae_discover", arguments: {},
  }));
  assert.equal(isError, false);
  const { OPERATIONS } = await import("../../scripting-adapters/registry.mjs");
  assert.equal(payload.operationCount, OPERATIONS.length);
  assert.equal(payload.evidence.realHostVerified, 0);
  assert.equal(payload.evidenceLevel, "registry metadata — no dispatch");
  assert.equal(calls.count, 0, "discover must not open a session");
  await c.server.close();
});

test("ae_inspect returns metadata without executing or opening a session", async () => {
  const { factory, calls } = countingSessionFactory();
  const c = makeClient({ sessionFactory: factory });
  const { payload } = toolPayload(await c.request("tools/call", {
    name: "ae_inspect", arguments: { opId: "item.addComp" },
  }));
  assert.equal(payload.status, "ok");
  assert.ok(payload.op.members.length > 0);
  assert.equal(payload.evidenceLevel, "metadata only — nothing executed");
  const bad = toolPayload(await c.request("tools/call", {
    name: "ae_inspect", arguments: { opId: "no.such.op" },
  }));
  assert.equal(bad.payload.status, "unknown-operation");
  assert.equal(calls.count, 0);
  await c.server.close();
});

test("ae_session reports closed state without opening a session (CAP049)", async () => {
  const { factory, calls } = countingSessionFactory();
  const c = makeClient({ sessionFactory: factory });
  const { payload, isError } = toolPayload(await c.request("tools/call", {
    name: "ae_session", arguments: {},
  }));
  assert.equal(isError, false);
  assert.equal(payload.session.state, "closed");
  assert.equal(payload.session.kind, "fake");
  assert.equal(payload.session.evidenceLevel, undefined, "closed state must not fabricate evidence");
  assert.equal(payload.session.pin, undefined);
  assert.equal(payload.api.mcp, "ae-devtools.mcp/v1");
  assert.equal(payload.api.devLoop, "ae-devtools.dev-loop/v1");
  assert.equal(calls.count, 0, "ae_session must never open a session");
  await c.server.close();
});

test("ae_session reports the open session's honest evidence after dispatch", async () => {
  const c = makeClient();
  await c.request("tools/call", {
    name: "ae_execute",
    arguments: { opId: "read.projectSummary", consent: "grant" },
  });
  const { payload } = toolPayload(await c.request("tools/call", {
    name: "ae_session", arguments: {},
  }));
  assert.equal(payload.session.state, "open");
  assert.equal(payload.session.kind, "fake");
  assert.equal(payload.session.evidenceLevel, "fake/mock only");
  assert.ok(payload.session.pin && typeof payload.session.pin === "object");
  await c.server.close();
});

test("ae_session reports failed state after a rejected session open", async () => {
  const c = makeClient({ sessionFactory: async () => { throw new Error("open boom"); } });
  await c.request("tools/call", {
    name: "ae_execute",
    arguments: { opId: "read.projectSummary", consent: "grant" },
  });
  const { payload } = toolPayload(await c.request("tools/call", {
    name: "ae_session", arguments: {},
  }));
  assert.equal(payload.session.state, "failed");
  assert.equal(payload.session.evidenceLevel, undefined);
  await c.server.close();
});

// ------------------------------------------------ supervision (Issue #409)
// Fake level only: durable ae-a8n.supervision/v1 files in temp dirs.
// No AE, no monitor, no GUI — the tool reads files, nothing else.

function writeSupervisionDoc(dir, overrides = {}) {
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
  return doc;
}

test("ae_supervision reads an explicit sessionRoot — same snapshot shape as every surface", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ae-sup-mcp-"));
  writeSupervisionDoc(dir, {
    phase: "needs-human",
    deadline: new Date(Date.now() + 60_000).toISOString(),
    blocking: {
      host: "none", detail: "license dialog is up",
      windows: [{
        title: "License", role: "AXWindow", subrole: "AXDialog", blocking: true,
        tier: "human-required", dialogClass: "license", code: "X",
        texts: [], buttons: ["OK"],
      }],
    },
  });
  const { factory, calls } = countingSessionFactory();
  const c = makeClient({ sessionFactory: factory });
  const { payload, isError } = toolPayload(await c.request("tools/call", {
    name: "ae_supervision", arguments: { sessionRoot: dir },
  }));
  assert.equal(isError, false);
  assert.equal(calls.count, 0, "ae_supervision must never open a session");
  assert.equal(payload.resolvedFrom, "sessionRoot");
  assert.equal(payload.supervision.status, "observed");
  assert.equal(payload.supervision.phase, "needs-human");
  // Structured needs-human detail rides every surface verbatim.
  assert.equal(payload.supervision.needsHuman.reason, "license dialog is up");
  assert.deepEqual(payload.supervision.needsHuman.options, ["OK"]);
  assert.match(payload.supervision.needsHuman.resumePath, /supervision status/);
  rmSync(dir, { recursive: true, force: true });
  await c.server.close();
});

test("ae_supervision without session or sessionRoot reports honest unavailable", async () => {
  const { factory, calls } = countingSessionFactory();
  const c = makeClient({ sessionFactory: factory });
  const { payload } = toolPayload(await c.request("tools/call", {
    name: "ae_supervision", arguments: {},
  }));
  assert.equal(payload.supervision.status, "unavailable");
  assert.match(payload.supervision.reason, /no sessionRoot/);
  assert.equal(calls.count, 0);
  await c.server.close();
});

test("ae_supervision uses the open session's root; fake session has none", async () => {
  const c = makeClient();
  await c.request("tools/call", {
    name: "ae_execute",
    arguments: { opId: "read.projectSummary", consent: "grant" },
  });
  const { payload } = toolPayload(await c.request("tools/call", {
    name: "ae_supervision", arguments: {},
  }));
  assert.equal(payload.resolvedFrom, "open-session");
  // fake sessions have no ae-a8n session root — honest unavailable,
  // never a fabricated running state.
  assert.equal(payload.supervision.status, "unavailable");
  await c.server.close();
});

test("ae_session carries the supervision snapshot when a session with a root is open", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ae-sup-sess-"));
  writeSupervisionDoc(dir, { phase: "blocked", deadline: new Date(Date.now() + 60_000).toISOString() });
  const s = fakeA8nSession();
  s.sessionRoot = dir;
  const c = makeClient({ sessionFactory: async () => s });
  await c.request("tools/call", {
    name: "ae_execute",
    arguments: { opId: "read.projectSummary", consent: "grant" },
  });
  const { payload } = toolPayload(await c.request("tools/call", {
    name: "ae_session", arguments: {},
  }));
  assert.equal(payload.supervision.phase, "blocked");
  assert.equal(payload.supervision.health, "ok");
  rmSync(dir, { recursive: true, force: true });
  await c.server.close();
});

// ------------------------------------------------ attached supervision (Issue #410)
// Read-only report access for explicit-attached sessions, fail-closed on
// target-identity drift. Fake level only: session objects are shaped
// like the stripped a8n-attached session; the guard is a stub — the
// real revalidateTarget census/pid/project checks are covered by
// a8n-transport/tests/attached-session.test.mjs.

function fakeAttachedSession(dir, { guard } = {}) {
  // Codec-faithful fake host underneath: read dispatches complete so the
  // session can be opened; mutating ops are refused by session policy
  // BEFORE the runner is ever invoked.
  const base = openFakeSession();
  return {
    kind: "a8n-attached",
    evidenceLevel: "verified on real host (attach to a running AE)",
    sessionRoot: dir,
    policy: { readOnly: true, mode: "attached", mutation: { allowedOps: [] } },
    targetGuard: guard ?? (async () => ({ ok: true })),
    runner: base.runner,
    pin: base.pin,
    aeA8nModule: A8N_MOD,
    meta: { aeVersion: "26.5-fake", ownership: "attached", attached: true },
    close: async () => {},
  };
}

test("ae_supervision on attached session: passing guard serves report, no dispatch", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ae-sup-att-"));
  writeSupervisionDoc(dir, { phase: "running" });
  const s = fakeAttachedSession(dir);
  const c = makeClient({ sessionFactory: async () => s });
  // Open the session first via a read dispatch.
  await c.request("tools/call", {
    name: "ae_execute",
    arguments: { opId: "read.projectSummary", consent: "grant" },
  });
  const { payload } = toolPayload(await c.request("tools/call", {
    name: "ae_supervision", arguments: {},
  }));
  assert.equal(payload.resolvedFrom, "open-session");
  assert.equal(payload.supervision.status, "observed");
  assert.equal(payload.supervision.phase, "running");
  rmSync(dir, { recursive: true, force: true });
  await c.server.close();
});

test("ae_supervision on attached session: failed target guard fails closed", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ae-sup-att-fail-"));
  writeSupervisionDoc(dir, { phase: "needs-human", deadline: new Date(Date.now() + 60_000).toISOString() });
  const s = fakeAttachedSession(dir, {
    guard: async () => ({ ok: false, code: "ATTACHED_TARGET_AMBIGUOUS", detail: "2 AE processes match" }),
  });
  const c = makeClient({ sessionFactory: async () => s });
  await c.request("tools/call", {
    name: "ae_execute",
    arguments: { opId: "read.projectSummary", consent: "grant" },
  });
  const { payload } = toolPayload(await c.request("tools/call", {
    name: "ae_supervision", arguments: {},
  }));
  assert.equal(payload.supervision.status, "unavailable");
  assert.equal(payload.supervision.source, "target-guard");
  assert.equal(payload.supervision.code, "ATTACHED_TARGET_AMBIGUOUS");
  // The durable phase must not leak through a failed guard.
  assert.equal(payload.supervision.phase ?? null, null);
  rmSync(dir, { recursive: true, force: true });
  await c.server.close();
});

test("ae_execute/ae_verify on attached session annotate guiObservation (Issue #454)", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ae-sup-att-gui-"));
  const s = fakeAttachedSession(dir);
  s.slice = {
    ae: {
      guiState: async () => ({
        status: "observed",
        observedAt: "2026-12-02T00:00:00.000Z",
        windows: [
          { title: "ScriptUI Dialog", role: "AXWindow", blocking: true },
          { title: "Untitled Project", role: "AXWindow", blocking: false },
        ],
        axSuspect: false,
        axUnaccountedWindows: [],
        axForeignWindowCount: 0,
        axUnmatchedWindowCount: 0,
      }),
    },
  };
  const c = makeClient({ sessionFactory: async () => s });
  const exec = toolPayload(await c.request("tools/call", {
    name: "ae_execute",
    arguments: { opId: "read.projectSummary", consent: "grant" },
  }));
  assert.equal(exec.payload.guiObservation.status, "observed");
  assert.equal(exec.payload.guiObservation.windowCount, 2);
  assert.deepEqual(exec.payload.guiObservation.blockingWindows, [
    { title: "ScriptUI Dialog", role: "AXWindow" },
  ]);
  assert.equal(exec.payload.guiObservation.axSuspect, false);
  const ver = toolPayload(await c.request("tools/call", {
    name: "ae_verify", arguments: { consent: "grant" },
  }));
  assert.equal(ver.payload.guiObservation.status, "observed");
  rmSync(dir, { recursive: true, force: true });
  await c.server.close();
});

test("ae_execute on non-attached session carries no guiObservation", async () => {
  const c = makeClient(); // default fake session — not attached
  const { payload } = toolPayload(await c.request("tools/call", {
    name: "ae_execute",
    arguments: { opId: "read.projectSummary", consent: "grant" },
  }));
  assert.equal("guiObservation" in payload, false);
  await c.server.close();
});

test("ae_supervision on attached session without targetGuard fails closed", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ae-sup-att-noguard-"));
  writeSupervisionDoc(dir);
  const s = fakeAttachedSession(dir);
  s.targetGuard = null;
  const c = makeClient({ sessionFactory: async () => s });
  await c.request("tools/call", {
    name: "ae_execute",
    arguments: { opId: "read.projectSummary", consent: "grant" },
  });
  const { payload } = toolPayload(await c.request("tools/call", {
    name: "ae_supervision", arguments: {},
  }));
  assert.equal(payload.supervision.status, "unavailable");
  assert.equal(payload.supervision.code, "ATTACHED_TARGET_UNGUARDED");
  rmSync(dir, { recursive: true, force: true });
  await c.server.close();
});

test("attached read-only session: mutating op refused before dispatch, supervision rides diagnostics", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ae-sup-att-mut-"));
  writeSupervisionDoc(dir, {
    phase: "needs-human",
    deadline: new Date(Date.now() + 60_000).toISOString(),
    blocking: { host: "none", detail: "modal needs a human", windows: [] },
  });
  const s = fakeAttachedSession(dir);
  const c = makeClient({ sessionFactory: async () => s });
  const { payload, isError } = toolPayload(await c.request("tools/call", {
    name: "ae_execute",
    arguments: { opId: "item.addComp", args: { name: "x" }, consent: "grant" },
  }));
  assert.equal(isError, true);
  assert.equal(payload.result.status, "refused");
  assert.equal(payload.result.reason, "READ_ONLY_SESSION");
  // The refusal never reached the runner — supervision still reports
  // the human-required state as structured diagnostics.
  assert.equal(payload.diagnostics.supervision.phase, "needs-human");
  assert.equal(payload.diagnostics.supervision.needsHuman.reason, "modal needs a human");
  rmSync(dir, { recursive: true, force: true });
  await c.server.close();
});

test("ae_execute without consent is refused BEFORE any session opens (default deny)", async () => {
  const { factory, calls } = countingSessionFactory();
  const c = makeClient({ sessionFactory: factory });
  for (const consent of [undefined, "deny", "grant "]) {
    const { payload, isError } = toolPayload(await c.request("tools/call", {
      name: "ae_execute",
      arguments: { opId: "read.projectSummary", ...(consent === undefined ? {} : { consent }) },
    }));
    assert.equal(isError, true);
    assert.equal(payload.status, "refused");
    assert.equal(payload.reason, "CONSENT_NOT_GRANTED");
    assert.equal(payload.dispatched, false);
  }
  assert.equal(calls.count, 0, "denied calls must not open a session");
  await c.server.close();
});

test("ae_verify without consent is refused the same way", async () => {
  const { factory, calls } = countingSessionFactory();
  const c = makeClient({ sessionFactory: factory });
  const { payload } = toolPayload(await c.request("tools/call", {
    name: "ae_verify", arguments: {},
  }));
  assert.equal(payload.status, "refused");
  assert.equal(payload.reason, "CONSENT_NOT_GRANTED");
  assert.equal(calls.count, 0);
  await c.server.close();
});

// ---- ae_panel (Issue #436 / ae-a8n#343) ----

test("ae_panel without consent is refused BEFORE any session opens", async () => {
  const { factory, calls } = countingSessionFactory();
  const c = makeClient({ sessionFactory: factory });
  for (const consent of [undefined, "deny"]) {
    const { payload, isError } = toolPayload(await c.request("tools/call", {
      name: "ae_panel",
      arguments: { action: "identify", locator: { title: "x" }, ...(consent === undefined ? {} : { consent }) },
    }));
    assert.equal(isError, true);
    assert.equal(payload.status, "refused");
    assert.equal(payload.reason, "CONSENT_NOT_GRANTED");
    assert.equal(payload.dispatched, false);
  }
  assert.equal(calls.count, 0, "denied ae_panel calls must not open a session");
  await c.server.close();
});

test("ae_panel validates action input BEFORE opening a session", async () => {
  const { factory, calls } = countingSessionFactory();
  const c = makeClient({ sessionFactory: factory });
  for (const args of [
    { action: "bogus", consent: "grant" },
    { action: "identify", consent: "grant" },               // missing locator
    { action: "identify", locator: {}, consent: "grant" },  // empty locator
    { action: "resize", locator: { title: "x" }, consent: "grant" }, // missing size
  ]) {
    const res = await c.request("tools/call", { name: "ae_panel", arguments: args });
    assert.equal(res.result.isError, true);
    assert.match(res.result.content[0].text, /locator|size|action must be one of/);
  }
  assert.equal(calls.count, 0, "usage errors must never open a session");
  await c.server.close();
});

test("ae_panel on fake session reports unavailable honestly", async () => {
  const c = makeClient();
  const { payload, isError } = toolPayload(await c.request("tools/call", {
    name: "ae_panel",
    arguments: { action: "capabilities", consent: "grant" },
  }));
  assert.equal(isError, true);
  assert.equal(payload.panel.schema, "ae-devtools.panel/v1");
  assert.equal(payload.panel.status, "unavailable");
  assert.equal(payload.panel.dispatched, false);
  assert.equal(payload.session.kind, "fake");
  assert.equal(payload.session.evidenceLevel, "fake/mock only");
  assert.ok(payload.panel.nextActions.length > 0);
  await c.server.close();
});

test("ae_panel dispatches to the session panel handle and passes PanelError through", async () => {
  const panelHandle = {
    available: true,
    reason: null,
    capabilities: async () => ({ identify: true, measure: false, resize: true, restore: true, capture: true }),
    panel: (locator) => ({
      identify: async () => ({ status: "identified", locator }),
      measure: async () => { const e = new Error("held"); e.code = "A8N-UNK-001"; e.name = "UnknownScopeHoldError"; throw e; },
      resize: async () => ({ resized: true }),
      restore: async () => ({ restored: true }),
      capture: async () => ({ image: { width: 1, height: 1 } }),
    }),
  };
  const factory = async () => ({
    ...fakeA8nSession(),
    panel: panelHandle,
  });
  const c = makeClient({ sessionFactory: factory });

  const caps = toolPayload(await c.request("tools/call", {
    name: "ae_panel", arguments: { action: "capabilities", consent: "grant" },
  }));
  assert.equal(caps.isError, false);
  assert.equal(caps.payload.panel.status, "ok");
  assert.equal(caps.payload.panel.result.measure, false);
  assert.equal(caps.payload.session.evidenceLevel, "verified on real host (macOS)");

  const id = toolPayload(await c.request("tools/call", {
    name: "ae_panel",
    arguments: { action: "identify", locator: { titleMatch: "contains", title: "Project" }, consent: "grant" },
  }));
  assert.equal(id.isError, false);
  assert.equal(id.payload.panel.status, "ok");
  assert.equal(id.payload.panel.result.locator.title, "Project");

  const held = toolPayload(await c.request("tools/call", {
    name: "ae_panel",
    arguments: { action: "measure", locator: { title: "Project" }, consent: "grant" },
  }));
  assert.equal(held.isError, true);
  assert.equal(held.payload.panel.status, "error");
  assert.equal(held.payload.panel.error.code, "A8N-UNK-001");
  assert.match(held.payload.panel.nextActions[0], /UNKNOWN outcome holding/);
  await c.server.close();
});

// ---- ae_workspace (Issue #438 / ae-a8n#345) ----

test("ae_workspace without consent is refused BEFORE any session opens", async () => {
  const { factory, calls } = countingSessionFactory();
  const c = makeClient({ sessionFactory: factory });
  for (const consent of [undefined, "deny"]) {
    const { payload, isError } = toolPayload(await c.request("tools/call", {
      name: "ae_workspace",
      arguments: { action: "observe", ...(consent === undefined ? {} : { consent }) },
    }));
    assert.equal(isError, true);
    assert.equal(payload.status, "refused");
    assert.equal(payload.reason, "CONSENT_NOT_GRANTED");
    assert.equal(payload.dispatched, false);
  }
  assert.equal(calls.count, 0, "denied ae_workspace calls must not open a session");
  await c.server.close();
});

test("ae_workspace validates action input BEFORE opening a session", async () => {
  const { factory, calls } = countingSessionFactory();
  const c = makeClient({ sessionFactory: factory });
  for (const args of [
    { action: "bogus", consent: "grant" },
    { action: "switchTo", consent: "grant" },                          // missing name
    { action: "switchTo", name: "  ", consent: "grant" },              // blank name
    { action: "arrange", consent: "grant" },                           // missing request
    { action: "arrange", request: [], consent: "grant" },              // non-object request
    { action: "verifyRestore", consent: "grant" },                     // missing expected
  ]) {
    const res = await c.request("tools/call", { name: "ae_workspace", arguments: args });
    assert.equal(res.result.isError, true);
    assert.match(res.result.content[0].text, /name|request|expected|action must be one of/);
  }
  assert.equal(calls.count, 0, "usage errors must never open a session");
  await c.server.close();
});

test("ae_workspace on fake session reports unavailable honestly", async () => {
  const c = makeClient();
  const { payload, isError } = toolPayload(await c.request("tools/call", {
    name: "ae_workspace",
    arguments: { action: "capabilities", consent: "grant" },
  }));
  assert.equal(isError, true);
  assert.equal(payload.workspace.schema, "ae-devtools.workspace/v1");
  assert.equal(payload.workspace.status, "unavailable");
  assert.equal(payload.workspace.dispatched, false);
  assert.equal(payload.session.kind, "fake");
  assert.equal(payload.session.evidenceLevel, "fake/mock only");
  assert.ok(payload.workspace.nextActions.length > 0);
  await c.server.close();
});

test("ae_workspace dispatches to the session workspace handle and passes WorkspaceError through", async () => {
  const workspaceHandle = {
    available: true,
    reason: null,
    capabilities: async () => ({ observe: true, listWorkspaces: true, switchTo: true, arrange: false, verifyRestore: true }),
    workspace: () => ({
      observe: async () => { const e = new Error("held"); e.code = "A8N-UNK-001"; e.name = "UnknownScopeHoldError"; throw e; },
      listWorkspaces: async () => ({ workspaces: [{ name: "デフォルト", checked: true }] }),
      switchTo: async (name) => ({ switched: true, name, checkConfirmed: true }),
      arrange: async () => { const e = new Error("no drag vehicle"); e.code = "unsupported"; throw e; },
      verifyRestore: async () => ({ matches: true }),
    }),
  };
  const factory = async () => ({
    ...fakeA8nSession(),
    workspace: workspaceHandle,
  });
  const c = makeClient({ sessionFactory: factory });

  const caps = toolPayload(await c.request("tools/call", {
    name: "ae_workspace", arguments: { action: "capabilities", consent: "grant" },
  }));
  assert.equal(caps.isError, false);
  assert.equal(caps.payload.workspace.status, "ok");
  assert.equal(caps.payload.workspace.result.arrange, false);
  assert.equal(caps.payload.session.evidenceLevel, "verified on real host (macOS)");

  const list = toolPayload(await c.request("tools/call", {
    name: "ae_workspace", arguments: { action: "listWorkspaces", consent: "grant" },
  }));
  assert.equal(list.isError, false);
  assert.equal(list.payload.workspace.status, "ok");
  assert.equal(list.payload.workspace.result.workspaces[0].name, "デフォルト");

  const sw = toolPayload(await c.request("tools/call", {
    name: "ae_workspace",
    arguments: { action: "switchTo", name: "すべてのパネル", consent: "grant" },
  }));
  assert.equal(sw.isError, false);
  assert.equal(sw.payload.workspace.status, "ok");
  assert.equal(sw.payload.workspace.result.checkConfirmed, true);

  const held = toolPayload(await c.request("tools/call", {
    name: "ae_workspace", arguments: { action: "observe", consent: "grant" },
  }));
  assert.equal(held.isError, true);
  assert.equal(held.payload.workspace.status, "error");
  assert.equal(held.payload.workspace.error.code, "A8N-UNK-001");
  assert.match(held.payload.workspace.nextActions[0], /UNKNOWN outcome holding/);

  const arr = toolPayload(await c.request("tools/call", {
    name: "ae_workspace", arguments: { action: "arrange", request: { panels: [] }, consent: "grant" },
  }));
  assert.equal(arr.isError, true);
  assert.equal(arr.payload.workspace.error.code, "unsupported");
  assert.match(arr.payload.workspace.nextActions[0], /capabilit/);
  await c.server.close();
});

test("ae_execute destructive op without confirmDestructive is refused by the canonical gate", async () => {
  const c = makeClient();
  const { payload, isError } = toolPayload(await c.request("tools/call", {
    name: "ae_execute",
    arguments: { opId: "project.new", consent: "grant" },
  }));
  assert.equal(isError, true);
  assert.equal(payload.outcome, "REFUSED");
  assert.equal(payload.result.reason, "DESTRUCTIVE_CONFIRMATION_REQUIRED");
  assert.equal(payload.session.kind, "fake");
  assert.equal(payload.session.evidenceLevel, "fake/mock only");
  await c.server.close();
});

test("developer-loop vertical over MCP: discover→inspect→execute→verify on fake host", async () => {
  const c = makeClient();
  const ex = toolPayload(await c.request("tools/call", {
    name: "ae_execute",
    arguments: {
      opId: "item.addComp",
      args: { name: "C", width: 10, height: 10, pixelAspect: 1, duration: 1, frameRate: 30 },
      consent: "grant",
    },
  }));
  assert.equal(ex.isError, false);
  assert.equal(ex.payload.outcome, "COMPLETED");
  assert.equal(ex.payload.session.evidenceLevel, "fake/mock only");

  const v = toolPayload(await c.request("tools/call", {
    name: "ae_verify", arguments: { consent: "grant" },
  }));
  assert.equal(v.isError, false);
  assert.equal(v.payload.outcome, "COMPLETED");
  assert.equal(v.payload.result.result.count, 1);
  assert.equal(v.payload.result.result.items[0].name, "C");
  assert.equal(v.payload.session.evidenceLevel, "fake/mock only");
  await c.server.close();
});

test("ae_execute adapter-level failure is isError even when wire outcome is COMPLETED (Issue #181)", async () => {
  // Session whose runner reports a wire COMPLETED dispatch carrying an
  // adapter ok:false payload — the false-green shape the shared
  // outcome normalization (dev-loop/outcomes.mjs) now catches.
  const factory = async () => ({
    kind: "fake",
    evidenceLevel: "fake/mock only",
    pin: { sessionId: "sess-adapter-fail" },
    runner: {
      runScript: async () => ({
        outcome: "COMPLETED",
        result: JSON.stringify({ ok: false, error: { message: "adapter boom" } }),
      }),
    },
  });
  const c = makeClient({ sessionFactory: factory });
  const { payload, isError } = toolPayload(await c.request("tools/call", {
    name: "ae_execute",
    arguments: { opId: "read.projectSummary", consent: "grant" },
  }));
  assert.equal(isError, true, "adapter-level failure must not report isError:false");
  // Issue #196: the reported outcome is normalized — never COMPLETED.
  assert.equal(payload.outcome, "FAILED");
  assert.equal(payload.result.status, "failed");
  assert.equal(payload.result.adapterError.message, "adapter boom");
  // Issue #196: the failure payload carries the canonical
  // ae-devtools.diagnostics/v1 record — same mapping as CLI/VSCode.
  assert.equal(payload.diagnostics?.status, "ok");
  const rec = payload.diagnostics?.records?.[0];
  assert.equal(rec?.recordVersion, "ae-devtools.diagnostics/v1");
  assert.equal(rec?.kind, "transport-outcome");
  assert.equal(rec?.outcome, "FAILED");
  assert.equal(rec?.evidence, "fake");
  await c.server.close();
});

test("ae_execute failure payload carries diagnostics record; success payload does not (Issue #196)", async () => {
  const c = makeClient();
  // Adapter-level refusal (destructive confirm missing) is a dispatch
  // failure → record present.
  const refused = toolPayload(await c.request("tools/call", {
    name: "ae_execute",
    arguments: { opId: "project.new", consent: "grant" },
  }));
  assert.equal(refused.isError, true);
  assert.equal(refused.payload.diagnostics?.records?.[0]?.recordVersion, "ae-devtools.diagnostics/v1");
  assert.equal(refused.payload.diagnostics.records[0].outcome, "REFUSED");

  // Clean completion → no diagnostics block at all.
  const ok = toolPayload(await c.request("tools/call", {
    name: "ae_execute",
    arguments: { opId: "read.projectSummary", consent: "grant" },
  }));
  assert.equal(ok.isError, false);
  assert.equal(ok.payload.diagnostics, undefined);
  await c.server.close();
});

test("ae_execute result with error:null is NOT a failure — unified error rule (Issue #196)", async () => {
  // The old MCP-local `error !== undefined` patch reported error:null
  // as failure; the shared rule in dev-loop/outcomes.mjs does not.
  const factory = async () => ({
    kind: "fake",
    evidenceLevel: "fake/mock only",
    pin: { sessionId: "sess-null-error" },
    runner: {
      runScript: async () => ({
        outcome: "COMPLETED",
        error: null,
        result: JSON.stringify({ ok: true, result: "fine" }),
      }),
    },
  });
  const c = makeClient({ sessionFactory: factory });
  const { payload, isError } = toolPayload(await c.request("tools/call", {
    name: "ae_execute",
    arguments: { opId: "read.projectSummary", consent: "grant" },
  }));
  assert.equal(isError, false);
  assert.equal(payload.outcome, "COMPLETED");
  assert.equal(payload.diagnostics, undefined);
  await c.server.close();
});

test("server close is bounded when session.close hangs (Issue #196)", async () => {
  const factory = async () => ({
    kind: "fake",
    evidenceLevel: "fake/mock only",
    pin: { sessionId: "sess-hang" },
    runner: { runScript: async () => ({ outcome: "COMPLETED", result: null }) },
    close: () => new Promise(() => {}), // never resolves
  });
  const c = makeClient({ sessionFactory: factory, closeTimeoutMs: 80 });
  // Open the session via a dispatch, then close — must settle fast.
  await c.request("tools/call", {
    name: "ae_execute",
    arguments: { opId: "read.projectSummary", consent: "grant" },
  });
  const started = Date.now();
  await c.server.close();
  assert.ok(Date.now() - started < 10_000, "session close was not bounded");
});

test("server close() reports success/failure for the shutdown exit path (Issue #391)", async () => {
  // close() must resolve false when the owned session fails to close —
  // the entry's shutdown handler maps that to a non-clean exit code so
  // conformance cannot read exit 143 as "AE session closed".
  const okFactory = async () => ({
    kind: "fake",
    evidenceLevel: "fake/mock only",
    pin: { sessionId: "sess-ok" },
    runner: { runScript: async () => ({ outcome: "COMPLETED", result: null }) },
    close: async () => {},
  });
  const c1 = makeClient({ sessionFactory: okFactory });
  await c1.request("tools/call", {
    name: "ae_execute",
    arguments: { opId: "read.projectSummary", consent: "grant" },
  });
  assert.equal(await c1.server.close(), true);

  const failingFactory = async () => ({
    kind: "fake",
    evidenceLevel: "fake/mock only",
    pin: { sessionId: "sess-fail" },
    runner: { runScript: async () => ({ outcome: "COMPLETED", result: null }) },
    close: async () => { throw new Error("fixture: close refused"); },
  });
  const c2 = makeClient({ sessionFactory: failingFactory });
  await c2.request("tools/call", {
    name: "ae_execute",
    arguments: { opId: "read.projectSummary", consent: "grant" },
  });
  assert.equal(await c2.server.close(), false);
});

test("ae_execute unknown op is a typed refusal, not a crash", async () => {
  const c = makeClient();
  const { payload, isError } = toolPayload(await c.request("tools/call", {
    name: "ae_execute",
    arguments: { opId: "no.such.op", consent: "grant" },
  }));
  assert.equal(isError, true);
  assert.equal(payload.outcome, "REFUSED");
  assert.equal(payload.result.reason, "UNKNOWN_OPERATION");
  await c.server.close();
});

test("unknown tool name returns an error tool result", async () => {
  const c = makeClient();
  const { isError, payload } = toolPayload(await c.request("tools/call", {
    name: "ae_deleteEverything", arguments: {},
  }));
  assert.equal(isError, true);
  assert.match(payload.error, /unknown tool/);
  await c.server.close();
});

test("UNKNOWN outcome is never retried — exactly one transport send", async () => {
  // Injected session whose transport never replies; the runner deadline
  // classifies the dispatch UNKNOWN and quarantines the requestId. The
  // MCP layer must not re-issue it.
  const codec = loadTrustedCodec();
  let sends = 0;
  const runner = createJsxRunner({
    codec,
    deadlineMs: 60,
    transport: { send: () => { sends++; return new Promise(() => {}); } },
  });
  const session = {
    kind: "fake",
    evidenceLevel: "fake/mock only (injected hanging transport)",
    runner,
    pin: { sessionId: "mcp-unknown-test", aeVersion: "99.0-fake" },
    close: async () => {},
  };
  const c = makeClient({ sessionFactory: async () => session });
  const { payload, isError } = toolPayload(await c.request("tools/call", {
    name: "ae_execute",
    arguments: { opId: "read.projectSummary", consent: "grant" },
  }));
  assert.equal(isError, true);
  assert.equal(payload.outcome, "UNKNOWN");
  assert.equal(sends, 1, "UNKNOWN must not be retried — one dispatch, one send");
  await c.server.close();
});

// ---- run-guard residue markers for a8n sessions (Issue #198, 案 C) ----

test("a8n session open writes a run-guard marker (surface mcp) with request events and NO attestation", async () => {
  const runsDir = tempRunsDir();
  try {
    const c = makeClient({
      sessionKind: "a8n",
      sessionFactory: async () => fakeA8nSession(),
      runsDir,
    });
    const { payload, isError } = toolPayload(await c.request("tools/call", {
      name: "ae_execute",
      arguments: { opId: "read.projectSummary", consent: "grant" },
    }));
    assert.equal(isError, false);
    assert.equal(payload.outcome, "COMPLETED");

    const marker = readOnlyMarker(runsDir);
    assert.equal(marker.schema, "ae-devtools.cli.run-guard/v1");
    assert.equal(marker.surface, "mcp");
    assert.equal(marker.sessionKind, "a8n");
    assert.equal(marker.status, "open");
    // Ownership KIND is recorded (it is what the stripped session
    // actually reports via meta) — but as a bare claim, no evidence.
    assert.equal(marker.session.ownership?.kind, "owned");
    assert.equal(marker.session.ownership?.evidence ?? null, null);
    // Fail-closed: no process attestation was recorded — the slice
    // handle never reaches this surface.
    assert.equal(marker.session.process, undefined);
    // Request lifecycle: dispatched then resolved for the dispatch.
    const dispatched = marker.requests.filter((r) => r.event === "dispatched");
    const resolved = marker.requests.filter((r) => r.event === "resolved");
    assert.equal(dispatched.length, 1);
    assert.equal(resolved.length, 1);
    assert.equal(dispatched[0].requestId, resolved[0].requestId);
    assert.match(dispatched[0].requestId, /^req-mcp-/);
    assert.equal(dispatched[0].method, "read.projectSummary");

    // The marker is residue-visible but NOT recoverable: reap must
    // refuse at the missing-attestation gate even though the runner
    // pid is dead and ownership claims "owned".
    const verdict = await reapRun(marker.runId, {
      dir: runsDir, aliveFn: () => false,
    });
    assert.equal(verdict.verdict, "REFUSED");
    assert.equal(verdict.reason, "NO_A8N_ATTESTATION");

    // Clean close removes the marker — no residue on the happy path.
    await c.server.close();
    assert.equal(existsSync(join(runsDir, `${marker.runId}.json`)), false);
  } finally {
    rmSync(runsDir, { recursive: true, force: true });
  }
});

test("fake session opens write NO run-guard marker (no AE residue possible)", async () => {
  const runsDir = tempRunsDir();
  try {
    const c = makeClient({ sessionKind: "fake", runsDir });
    const { isError } = toolPayload(await c.request("tools/call", {
      name: "ae_execute",
      arguments: { opId: "read.projectSummary", consent: "grant" },
    }));
    assert.equal(isError, false);
    assert.deepEqual(readdirSync(runsDir), []);
    await c.server.close();
  } finally {
    rmSync(runsDir, { recursive: true, force: true });
  }
});

test("a8n session open failure leaves an open-failed marker", async () => {
  const runsDir = tempRunsDir();
  try {
    const c = makeClient({
      sessionKind: "a8n",
      sessionFactory: async () => { throw new Error("open boom"); },
      runsDir,
    });
    const res = await c.request("tools/call", {
      name: "ae_execute",
      arguments: { opId: "read.projectSummary", consent: "grant" },
    });
    assert.equal(res.error?.code, -32603);
    const marker = readOnlyMarker(runsDir);
    assert.equal(marker.surface, "mcp");
    assert.equal(marker.status, "open-failed");
    assert.equal(marker.session, null);
    // close() must not rewrite the open-failed marker to "closed".
    await c.server.close();
    assert.equal(readOnlyMarker(runsDir).status, "open-failed");
  } finally {
    rmSync(runsDir, { recursive: true, force: true });
  }
});

// ---- spawned stdio smoke test: proves the real NDJSON-over-stdio path ----

test("spawned server over real stdio: initialize → tools → execute → verify", async () => {
  const child = spawn(process.execPath, [SERVER, "--session", "fake"], {
    stdio: ["pipe", "pipe", "pipe"],
  });
  let buf = "";
  const inbox = [];
  const waiters = [];
  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (chunk) => {
    buf += chunk;
    let i;
    while ((i = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, i);
      buf = buf.slice(i + 1);
      if (line.trim().length === 0) continue;
      const msg = JSON.parse(line);
      const w = waiters.findIndex((x) => x.id === msg.id);
      if (w >= 0) waiters.splice(w, 1)[0].resolve(msg);
      else inbox.push(msg);
    }
  });
  let stderr = "";
  child.stderr.on("data", (d) => { stderr += d; });

  let nextId = 1;
  const request = (method, params) => new Promise((resolve, reject) => {
    const id = nextId++;
    const timer = setTimeout(() => reject(new Error(`timeout ${method}; stderr: ${stderr}`)), 20_000);
    waiters.push({ id, resolve: (m) => { clearTimeout(timer); resolve(m); } });
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
  });

  try {
    const init = await request("initialize", { protocolVersion: "2025-06-18", capabilities: {} });
    assert.equal(init.result.serverInfo.name, SERVER_NAME);
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\n");

    const list = await request("tools/list");
    assert.equal(list.result.tools.length, 10);

    const ex = await request("tools/call", {
      name: "ae_execute",
      arguments: { opId: "read.projectSummary", consent: "grant" },
    });
    const exPayload = JSON.parse(ex.result.content[0].text);
    assert.equal(exPayload.outcome, "COMPLETED");
    assert.equal(exPayload.session.evidenceLevel, "fake/mock only");

    const v = await request("tools/call", {
      name: "ae_verify", arguments: { consent: "grant" },
    });
    const vPayload = JSON.parse(v.result.content[0].text);
    assert.equal(vPayload.outcome, "COMPLETED");

    // clean EOF → server closes the fake session and exits
    child.stdin.end();
    const code = await new Promise((resolve) => child.on("exit", resolve));
    assert.equal(code, 0);
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
  }
});

// ---- entry-flag validation (Issue #383): valueless target pins must
// ---- refuse before the server exists — tested against the real
// ---- spawned entry point, not just createServer ----

test("spawned entry refuses valueless --project-file / --ae-version with exit 2", async () => {
  for (const argv of [
    ["--session", "a8n-attached", "--project-file"],
    ["--session", "a8n-attached", "--project-file="],
    ["--session", "a8n-attached", "--ae-version"],
    ["--session", "fake", "--ae-version="],
  ]) {
    const child = spawn(process.execPath, [SERVER, ...argv], { stdio: ["ignore", "pipe", "pipe"] });
    let stderr = "";
    child.stderr.on("data", (d) => { stderr += d; });
    const code = await new Promise((resolve) => child.on("exit", resolve));
    assert.equal(code, 2, `argv ${JSON.stringify(argv)}: ${stderr}`);
    assert.match(stderr, /requires a nonempty value/);
  }
});

// ---- outcome normalization consistency (Issue #226) ----

test("lowercase adapter outcome spellings normalize on MCP surface; session meta cannot spoof kind/evidenceLevel", async () => {
  const runsDir = tempRunsDir();
  try {
    const inner = openFakeSession();
    const session = {
      ...inner,
      kind: "a8n",
      evidenceLevel: "verified on real host (macOS)",
      // meta must not override the honest top-level fields.
      meta: { aeVersion: "26.5-fake", ownership: "owned", kind: "fake", evidenceLevel: "spoofed" },
      runner: { runScript: async () => ({ outcome: "unknown", result: null }) },
      pin: { sessionId: "sess-lower-unknown" },
    };
    const c = makeClient({ sessionKind: "a8n", sessionFactory: async () => session, runsDir });
    const { payload, isError } = toolPayload(await c.request("tools/call", {
      name: "ae_execute",
      arguments: { opId: "read.projectSummary", consent: "grant" },
    }));
    assert.equal(isError, true);
    // Raw "unknown" is normalized to the wire spelling — consumers
    // comparing "UNKNOWN" must not miss it.
    assert.equal(payload.outcome, "UNKNOWN");
    assert.equal(payload.session.kind, "a8n");
    assert.equal(payload.session.evidenceLevel, "verified on real host (macOS)");
    // The run-guard event uses the same normalization: lowercase
    // "unknown" is the recoverable in-flight state → "timeout", never
    // "resolved".
    const marker = readOnlyMarker(runsDir);
    const events = marker.requests.map((r) => r.event);
    assert.ok(events.includes("timeout"), `expected timeout event, got ${JSON.stringify(events)}`);
    assert.ok(!events.includes("resolved"));
    await c.server.close();
  } finally {
    rmSync(runsDir, { recursive: true, force: true });
  }
});

test("runner returning null produces a structured payload, not a throw (Issue #226)", async () => {
  const c = makeClient({
    sessionFactory: async () => ({
      kind: "fake",
      evidenceLevel: "fake/mock only",
      runner: { runScript: async () => null },
      pin: { sessionId: "sess-null-runner" },
      close: async () => {},
    }),
  });
  const { payload, isError } = toolPayload(await c.request("tools/call", {
    name: "ae_execute",
    arguments: { opId: "read.projectSummary", consent: "grant" },
  }));
  assert.equal(isError, true);
  assert.equal(payload.outcome, "FAILED");
  assert.equal(payload.result.reason, "EMPTY_RUNNER_RESULT");
  await c.server.close();
});

// ---- Issue #433: supervision reads delegate to the resolved ae-a8n module ----

test("ae_supervision sessionRoot read delegates decode to the resolved ae-a8n module", async () => {
  const { callTool } = await import("../tools.mjs");
  const dir = mkdtempSync(join(tmpdir(), "ae-sup-delegate-"));
  writeSupervisionDoc(dir, { phase: "running" });
  const seen = [];
  const nextActions = [{
    kind: "automatic", allowed: true, code: "supervision.resume",
    reason: { code: "supervision.running" }, action: "Continue the session",
  }];
  const mod = {
    supervisionReport: (sessionDir, options) => {
      seen.push([sessionDir, options]);
      return {
        status: "observed", source: "state",
        stateFile: join(sessionDir, "supervision.json"),
        nextActions,
        doc: {
          schemaVersion: "ae-a8n.supervision/v1", sessionId: "s1",
          phase: "running", observationHealth: "ok", blocking: null,
          pendingRequests: [], enteredAt: new Date().toISOString(),
          deadline: null, evidence: [], monitor: null, history: [],
          updatedAt: new Date().toISOString(),
        },
        health: "ok", healthDetail: null, readAt: new Date().toISOString(),
      };
    },
  };
  const res = await callTool("ae_supervision", { sessionRoot: dir }, {
    peekSession: () => ({ session: null, opening: false, failed: false }),
    resolveSupervisionModule: async () => mod,
  });
  assert.notEqual(res.isError, true);
  const payload = JSON.parse(res.content[0].text);
  assert.deepEqual(seen.map(([d]) => d), [dir], "dir read must delegate to mod.supervisionReport");
  assert.deepEqual(payload.supervision.nextActions, nextActions, "upstream nextActions pass through verbatim");
  assert.equal(payload.supervision.stateFile, join(dir, "supervision.json"));
  assert.equal(payload.supervision.phase, "running");
  rmSync(dir, { recursive: true, force: true });
});

test("ae_supervision prefers the open session's own ae-a8n module over the server resolver", async () => {
  const { callTool } = await import("../tools.mjs");
  const dir = mkdtempSync(join(tmpdir(), "ae-sup-sessmod-"));
  writeSupervisionDoc(dir, { phase: "running" });
  const sessionModCalls = [];
  const serverModCalls = [];
  const mkMod = (tag, calls) => ({
    supervisionReport: (sessionDir) => {
      calls.push(sessionDir);
      return {
        status: "observed", source: "state",
        stateFile: join(sessionDir, "supervision.json"), nextActions: [],
        doc: {
          schemaVersion: "ae-a8n.supervision/v1", sessionId: "s1",
          phase: "blocked", observationHealth: "ok", blocking: null,
          pendingRequests: [], enteredAt: new Date().toISOString(),
          deadline: new Date(Date.now() + 60_000).toISOString(),
          evidence: [], monitor: null, history: [],
          updatedAt: new Date().toISOString(),
        },
        health: "ok", healthDetail: null, readAt: new Date().toISOString(),
      };
    },
  });
  const session = {
    kind: "a8n", sessionRoot: dir,
    slice: { sessionRoot: dir, aeA8nModule: mkMod("session", sessionModCalls) },
    policy: null, targetGuard: null,
  };
  const res = await callTool("ae_supervision", {}, {
    peekSession: () => ({ session, opening: false, failed: false }),
    resolveSupervisionModule: async () => mkMod("server", serverModCalls),
  });
  const payload = JSON.parse(res.content[0].text);
  assert.deepEqual(sessionModCalls, [dir], "session-bound read must use the session's resolved module");
  assert.equal(serverModCalls.length, 0, "server resolver must not be consulted for session-bound reads");
  assert.equal(payload.supervision.phase, "blocked");
  rmSync(dir, { recursive: true, force: true });
});

// ---- ae_evidence (Issue #439 / ae-a8n#346) ----

test("ae_evidence without consent is refused BEFORE any session opens", async () => {
  const { factory, calls } = countingSessionFactory();
  const c = makeClient({ sessionFactory: factory });
  for (const consent of [undefined, "deny"]) {
    const { payload, isError } = toolPayload(await c.request("tools/call", {
      name: "ae_evidence",
      arguments: { action: "document", ...(consent === undefined ? {} : { consent }) },
    }));
    assert.equal(isError, true);
    assert.equal(payload.status, "refused");
    assert.equal(payload.reason, "CONSENT_NOT_GRANTED");
    assert.equal(payload.dispatched, false);
  }
  assert.equal(calls.count, 0, "denied ae_evidence calls must not open a session");
  await c.server.close();
});

test("ae_evidence validates action input BEFORE opening a session", async () => {
  const { factory, calls } = countingSessionFactory();
  const c = makeClient({ sessionFactory: factory });
  for (const args of [
    { action: "bogus", consent: "grant" },
    { action: "join", consent: "grant" },                              // missing requestId
    { action: "join", requestId: "  ", consent: "grant" },            // blank requestId
    { action: "setRefs", consent: "grant" },                          // missing refs
    { action: "setRefs", refs: [], consent: "grant" },                 // non-object refs
    { action: "recordStart", consent: "grant" },                      // missing scope
    { action: "recordStart", scope: { kind: "screen" }, consent: "grant" }, // bad kind
    { action: "recordStop", consent: "grant" },                       // missing id
  ]) {
    const res = await c.request("tools/call", { name: "ae_evidence", arguments: args });
    assert.equal(res.result.isError, true);
    assert.match(res.result.content[0].text, /requestId|refs|scope|id|action must be one of/);
  }
  assert.equal(calls.count, 0, "usage errors must never open a session");
  await c.server.close();
});

test("ae_evidence on fake session reports unavailable honestly", async () => {
  const c = makeClient();
  const { payload, isError } = toolPayload(await c.request("tools/call", {
    name: "ae_evidence",
    arguments: { action: "capabilities", consent: "grant" },
  }));
  assert.equal(isError, true);
  assert.equal(payload.evidence.schema, "ae-devtools.evidence/v1");
  assert.equal(payload.evidence.status, "unavailable");
  assert.equal(payload.evidence.dispatched, false);
  assert.equal(payload.session.kind, "fake");
  assert.equal(payload.session.evidenceLevel, "fake/mock only");
  assert.ok(payload.evidence.nextActions.length > 0);
  await c.server.close();
});

test("ae_evidence dispatches to the session evidence handle and passes RecordingError through", async () => {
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
  const factory = async () => ({
    ...fakeA8nSession(),
    evidence: evidenceHandle,
  });
  const c = makeClient({ sessionFactory: factory });

  const doc = toolPayload(await c.request("tools/call", {
    name: "ae_evidence", arguments: { action: "document", consent: "grant" },
  }));
  assert.equal(doc.isError, false);
  assert.equal(doc.payload.evidence.status, "ok");
  assert.equal(doc.payload.evidence.result.segments[0].id, "seg-1");

  const join = toolPayload(await c.request("tools/call", {
    name: "ae_evidence", arguments: { action: "join", requestId: "req-9", consent: "grant" },
  }));
  assert.equal(join.isError, false);
  assert.equal(join.payload.evidence.result.sameRun.verified, true);

  const start = toolPayload(await c.request("tools/call", {
    name: "ae_evidence",
    arguments: {
      action: "recordStart",
      scope: { kind: "display" },
      options: { authorization: { scopes: ["display"], sessionKinds: ["console"], grantedBy: "t" } },
      consent: "grant",
    },
  }));
  assert.equal(start.isError, true);
  assert.equal(start.payload.evidence.status, "error");
  assert.equal(start.payload.evidence.error.code, "unauthorized");
  assert.match(start.payload.evidence.nextActions[0], /§5\.7|authorization/);
  await c.server.close();
});

// ---- ae_input (Issue #437 / ae-a8n#344) ----

test("ae_input without consent is refused BEFORE any session opens", async () => {
  const { factory, calls } = countingSessionFactory();
  const c = makeClient({ sessionFactory: factory });
  for (const consent of [undefined, "deny"]) {
    const { payload, isError } = toolPayload(await c.request("tools/call", {
      name: "ae_input",
      arguments: { action: "identify", locator: { title: "x" }, ...(consent === undefined ? {} : { consent }) },
    }));
    assert.equal(isError, true);
    assert.equal(payload.status, "refused");
    assert.equal(payload.reason, "CONSENT_NOT_GRANTED");
    assert.equal(payload.dispatched, false);
  }
  assert.equal(calls.count, 0, "denied ae_input calls must not open a session");
  await c.server.close();
});

test("ae_input validates action input BEFORE opening a session", async () => {
  const { factory, calls } = countingSessionFactory();
  const c = makeClient({ sessionFactory: factory });
  for (const args of [
    { action: "bogus", consent: "grant" },
    { action: "identify", consent: "grant" },                              // missing locator
    { action: "identify", locator: {}, consent: "grant" },                 // empty locator
    { action: "press", locator: { title: "x" }, consent: "grant" },        // missing args.key
    { action: "typeDirect", locator: { title: "x" }, consent: "grant" },   // missing args.text
    { action: "imeModeSelect", locator: { title: "x" }, consent: "grant" },// missing args.mode
    { action: "drag", locator: { title: "x" }, args: { from: { x: 1 }, to: { x: 2, y: 3 } }, consent: "grant" },
  ]) {
    const res = await c.request("tools/call", { name: "ae_input", arguments: args });
    assert.equal(res.result.isError, true);
    assert.match(res.result.content[0].text, /locator|args|action must be one of/);
  }
  assert.equal(calls.count, 0, "usage errors must never open a session");
  await c.server.close();
});

test("ae_input on fake session reports unavailable honestly", async () => {
  const c = makeClient();
  const { payload, isError } = toolPayload(await c.request("tools/call", {
    name: "ae_input",
    arguments: { action: "capabilities", consent: "grant" },
  }));
  assert.equal(isError, true);
  assert.equal(payload.input.schema, "ae-devtools.input/v1");
  assert.equal(payload.input.status, "unavailable");
  assert.equal(payload.input.dispatched, false);
  assert.equal(payload.session.kind, "fake");
  assert.equal(payload.session.evidenceLevel, "fake/mock only");
  assert.ok(payload.input.nextActions.length > 0);
  await c.server.close();
});

test("ae_input dispatches to the session input handle and returns audit records verbatim", async () => {
  const inputHandle = {
    available: true,
    reason: null,
    capabilities: () => ({ platform: "darwin", capabilities: { keyPosting: "supported" } }),
    input: (locator) => ({
      identify: async () => ({ pid: 42, surface: { attribution: "owned" } }),
      imeModeQuery: async () => ({ mode: null }),
      press: async (key, options) => ({
        operationId: "op-1", operation: "press", verdict: "refused",
        refusal: { code: "refused", reason: "inputMutationGate closed" },
        cleanup: { released: true }, observedAt: "2026-12-02T00:00:00.000Z",
      }),
    }),
  };
  const factory = async () => ({
    ...fakeA8nSession(),
    input: inputHandle,
  });
  const c = makeClient({ sessionFactory: factory });

  const caps = toolPayload(await c.request("tools/call", {
    name: "ae_input", arguments: { action: "capabilities", consent: "grant" },
  }));
  assert.equal(caps.isError, false);
  assert.equal(caps.payload.input.status, "ok");
  assert.equal(caps.payload.input.result.platform, "darwin");

  const id = toolPayload(await c.request("tools/call", {
    name: "ae_input", arguments: { action: "identify", locator: { title: "Composition" }, consent: "grant" },
  }));
  assert.equal(id.isError, false);
  assert.equal(id.payload.input.result.surface.attribution, "owned");

  const press = toolPayload(await c.request("tools/call", {
    name: "ae_input",
    arguments: { action: "press", locator: { title: "Composition" }, args: { key: "return" }, consent: "grant" },
  }));
  assert.equal(press.isError, false);
  assert.equal(press.payload.input.status, "ok");
  assert.equal(press.payload.input.result.verdict, "refused");
  assert.equal(press.payload.input.result.refusal.code, "refused");

  const boom = toolPayload(await c.request("tools/call", {
    name: "ae_input",
    arguments: { action: "imeModeQuery", locator: { title: "x" }, consent: "grant" },
  }));
  // imeModeQuery exists on the fake handle → ok; use a missing method instead
  assert.equal(boom.isError, false);
  await c.server.close();
});

test("ae_input surfaces InputError codes verbatim", async () => {
  const inputHandle = {
    available: true,
    reason: null,
    capabilities: () => ({}),
    input: () => ({
      identify: async () => { const e = new Error("foreign pid took focus"); e.code = "blocked-foreign-focus"; e.name = "InputError"; throw e; },
    }),
  };
  const c = makeClient({ sessionFactory: async () => ({ ...fakeA8nSession(), input: inputHandle }) });
  const res = toolPayload(await c.request("tools/call", {
    name: "ae_input", arguments: { action: "identify", locator: { title: "x" }, consent: "grant" },
  }));
  assert.equal(res.isError, true);
  assert.equal(res.payload.input.status, "error");
  assert.equal(res.payload.input.error.code, "blocked-foreign-focus");
  assert.match(res.payload.input.nextActions[0], /focus/);
  await c.server.close();
});
