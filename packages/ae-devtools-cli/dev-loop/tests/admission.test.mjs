/**
 * admission.test.mjs — execution-boundary admission fixtures for
 * Issue #471 (contract: skills/debug-execution hard-timeout reference).
 *
 * Proves, without any real After Effects:
 *   - fake sessions never consult the gate (no OS process);
 *   - a8n / a8n-attached opens are admitted BEFORE transport import —
 *     a refusing gate yields DebugAdmissionError and the launch path
 *     is never reached;
 *   - an admitting gate lets the open proceed to the transport layer
 *     (which then fails on ae-a8n resolution in tests — proving order);
 *   - an unresolvable ae-a8n gate fails CLOSED (ADMISSION_UNAVAILABLE);
 *   - debug-routes.json stays honest: every real-host route is
 *     unqualified/unknown with a blockedReason (the unqualified-route
 *     list is itself the proof artifact).
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

import { openSession } from "../session-open.mjs";
import {
  admitSessionRoute,
  DebugAdmissionError,
  SESSION_ROUTE_BY_KIND,
} from "../../core/debug-admission.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const PKG_ROOT = join(HERE, "..", "..");
const ROUTES_PATH = join(PKG_ROOT, "debug-routes.json");

function refusingGate(calls) {
  return {
    admit(routeId, owner) {
      calls.push({ routeId, owner });
      const e = new Error(`route "${routeId}" refused: unqualified`);
      e.name = "RouteAdmissionError";
      throw e;
    },
  };
}

function admittingGate(calls) {
  return {
    admit(routeId, owner) {
      calls.push({ routeId, owner });
      return {
        route: { id: routeId },
        containment: { verdict: "enforceable", detail: "stub" },
      };
    },
  };
}

test("fake session bypasses admission entirely", async () => {
  const calls = [];
  const s = await openSession("fake", { admissionGate: refusingGate(calls) });
  assert.equal(s.kind, "fake");
  assert.equal(calls.length, 0, "fake host must not consult the real-host gate");
});

test("a8n open is refused by an unqualified route before transport import", async () => {
  const calls = [];
  await assert.rejects(
    openSession("a8n", { admissionGate: refusingGate(calls) }),
    (e) => {
      assert.ok(e instanceof DebugAdmissionError);
      assert.equal(e.code, "ADMISSION_REFUSED");
      return true;
    },
  );
  assert.deepEqual(calls, [
    { routeId: "devtools-session-owned-ae", owner: "ae-devtools" },
  ]);
});

test("a8n-attached open is refused by an unqualified route before transport import", async () => {
  const calls = [];
  await assert.rejects(
    openSession("a8n-attached", { admissionGate: refusingGate(calls) }),
    (e) => e instanceof DebugAdmissionError && e.code === "ADMISSION_REFUSED",
  );
  assert.deepEqual(calls, [
    { routeId: "devtools-session-attached-ae", owner: "ae-devtools" },
  ]);
});

test("an admitted route proceeds past the gate to the transport layer", async () => {
  const calls = [];
  // The stub admits; the open then reaches the real transport import and
  // fails on ae-a8n resolution — anything OTHER than
  // DebugAdmissionError proves admission ordering.
  await assert.rejects(
    openSession("a8n", { admissionGate: admittingGate(calls) }),
    (e) => !(e instanceof DebugAdmissionError),
  );
  assert.equal(calls.length, 1);
  assert.equal(calls[0].routeId, "devtools-session-owned-ae");
});

test("missing ae-a8n gate fails closed", async () => {
  await assert.rejects(
    openSession("a8n", { aeA8nRoot: "/nonexistent/ae-a8n-root" }),
    (e) => {
      assert.ok(e instanceof DebugAdmissionError);
      assert.equal(e.code, "ADMISSION_UNAVAILABLE");
      return true;
    },
  );
});

test("admitSessionRoute returns the gate admission for a stubbed gate", async () => {
  const calls = [];
  const admitted = await admitSessionRoute("devtools-session-owned-ae", {
    admissionGate: admittingGate(calls),
  });
  assert.equal(admitted.route.id, "devtools-session-owned-ae");
  assert.equal(calls[0].owner, "ae-devtools");
});

test("route record stays honest: real-host routes unqualified with blockedReason", () => {
  const record = JSON.parse(readFileSync(ROUTES_PATH, "utf8"));
  assert.equal(record.version, 1);
  const byId = new Map(record.routes.map((r) => [r.id, r]));

  // Every session kind maps to a recorded route.
  for (const routeId of Object.values(SESSION_ROUTE_BY_KIND)) {
    assert.ok(byId.has(routeId), `missing route record for ${routeId}`);
  }

  const realHost = record.routes.filter((r) => r.backend !== "fake-host");
  assert.ok(realHost.length >= 3, "expected the real-host route inventory");
  for (const r of realHost) {
    assert.ok(
      r.qualification === "unqualified" || r.qualification === "unknown",
      `${r.id} must not claim qualification without real-host evidence`,
    );
    assert.equal(typeof r.blockedReason, "string");
    assert.ok(r.blockedReason.length > 0, `${r.id} needs a blockedReason`);
    for (const f of ["id", "platform", "backend", "entrypoint", "owner", "containment", "deadline", "evidence"]) {
      assert.equal(typeof r[f], "string", `${r.id}.${f} must be a string`);
    }
  }
});
