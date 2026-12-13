/**
 * debug-admission.mjs — execution-boundary admission for real-host
 * session routes (Issue #471; contract: skills/debug-execution
 * hard-timeout reference, upstream ae-a8n src/admission/).
 *
 * Every path that can launch or attach a real After Effects process
 * funnels through dev-loop/session-open.mjs. This module is the gate
 * that boundary consults BEFORE any transport import or launch:
 *
 *   admitSessionRoute(routeId, {aeA8nRoot})
 *     → resolves the ae-a8n admission implementation
 *       (dist/admission/{gate,routes}.js — release-0-8.0+ or a local
 *       checkout with a built dist/), evaluates THIS package's
 *       debug-routes.json through ae-a8n's RouteGate, and returns the
 *       admitted route or throws DebugAdmissionError.
 *
 * Delegation, not duplication: the qualification/containment logic
 * lives in ae-a8n (the owner of the real-host boundary). ae-devtools
 * ships only its own route RECORD; enforcement semantics — owner,
 * platform, version, qualification, containment assessment, quarantine
 * — are ae-a8n's compiled gate. When the resolved ae-a8n has no built
 * admission (npm pin 0.7.0 predates it), every real-host route refuses:
 * missing enforcement is BLOCKED, never assumed.
 *
 * `admissionGate` is the test/embedding override: an object with
 * `admit(routeId, owner)` (a RouteGate or compatible stub). Production
 * callers never pass it.
 */
import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const ROUTES_PATH = join(HERE, "..", "debug-routes.json");
const OWNER = "ae-devtools";

/** Route record ids keyed by session-open kind. fake never reaches the
 *  gate (no OS process); unknown kinds throw before lookup. */
export const SESSION_ROUTE_BY_KIND = Object.freeze({
  a8n: "devtools-session-owned-ae",
  "a8n-attached": "devtools-session-attached-ae",
});

export class DebugAdmissionError extends Error {
  /**
   * @param {string} code — "ADMISSION_UNAVAILABLE" (no enforceable gate
   *   could be resolved) or "ADMISSION_REFUSED" (the gate refused the
   *   route: unqualified, unknown, platform/owner/version mismatch,
   *   containment unproven, quarantine)
   */
  constructor(code, message, options = {}) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause });
    this.name = "DebugAdmissionError";
    this.code = code;
  }
}

/** Resolve the ae-a8n package root that should supply the gate. */
async function resolveA8nRoot(aeA8nRoot) {
  if (typeof aeA8nRoot === "string" && aeA8nRoot.length > 0) return aeA8nRoot;
  try {
    const req = createRequire(import.meta.url);
    // Exports map exposes only "." and "./testing"; resolving the main
    // entry yields <pkg>/dist/index.js — the package root is two up.
    const entry = req.resolve("@ido-bata/ae-a8n");
    return join(dirname(entry), "..", "..");
  } catch {
    return null;
  }
}

const implCache = new Map();

/**
 * Load ae-a8n's compiled admission modules from `root` (or the pinned
 * npm install). Cached per resolved root — the modules are stateless;
 * RouteGate instances are constructed per admission attempt.
 */
async function loadA8nAdmission(aeA8nRoot) {
  const root = await resolveA8nRoot(aeA8nRoot);
  if (root === null) {
    throw new DebugAdmissionError(
      "ADMISSION_UNAVAILABLE",
      "ae-a8n admission gate is not resolvable: @ido-bata/ae-a8n is not " +
        "installed and no --ae-a8n-root checkout was given. Real-host " +
        "routes stay BLOCKED until an ae-a8n build with dist/admission " +
        "(release-0-8.0+) is resolved.",
    );
  }
  if (implCache.has(root)) return implCache.get(root);
  const promise = (async () => {
    const gatePath = join(root, "dist", "admission", "gate.js");
    const routesPath = join(root, "dist", "admission", "routes.js");
    if (!existsSync(gatePath) || !existsSync(routesPath)) {
      throw new DebugAdmissionError(
        "ADMISSION_UNAVAILABLE",
        `ae-a8n at ${root} has no built admission gate ` +
          `(dist/admission/{gate,routes}.js missing) — real-host routes ` +
          `stay BLOCKED. Use an ae-a8n release-0-8.0+ checkout with ` +
          `\`npm run build\`, or wait for the published package.`,
      );
    }
    const { RouteGate } = await import(pathToFileURL(gatePath).href);
    const { loadRouteRecord } = await import(pathToFileURL(routesPath).href);
    return { RouteGate, loadRouteRecord };
  })();
  // A rejected load must not poison the cache.
  promise.catch(() => implCache.delete(root));
  implCache.set(root, promise);
  return promise;
}

/**
 * Admit `routeId` against this package's debug-routes.json through the
 * resolved ae-a8n RouteGate. Returns the admitted route + containment
 * assessment; throws DebugAdmissionError on any refusal — callers let
 * it propagate so the session never opens.
 *
 * @param {string} routeId — id from debug-routes.json
 * @param {object} [options]
 *   aeA8nRoot     — local ae-a8n checkout root (overrides npm pin)
 *   admissionGate — RouteGate-compatible override ({admit(routeId, owner)})
 *                   for tests/embedding; production never passes it
 */
export async function admitSessionRoute(routeId, { aeA8nRoot, admissionGate } = {}) {
  let gate = admissionGate ?? null;
  if (gate === null) {
    const { RouteGate, loadRouteRecord } = await loadA8nAdmission(aeA8nRoot);
    gate = new RouteGate(loadRouteRecord(ROUTES_PATH));
  }
  try {
    return gate.admit(routeId, OWNER);
  } catch (e) {
    throw new DebugAdmissionError(
      "ADMISSION_REFUSED",
      e instanceof Error ? e.message : String(e),
      { cause: e },
    );
  }
}
