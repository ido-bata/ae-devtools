/**
 * gui-panel.mjs — ae-a8n panel-surface adapter for the dev-loop core
 * (ae-devtools#436, parent ae-devtools#426 T001 / ae-a8n#343 B-PANEL).
 *
 * The ae-a8n panel contract (`ae.panel(locator)` →
 * identify/measure/resize/restore/capture, `ae.panelCapabilities()`)
 * is NOT an ExtendScript dispatch — it never crosses the JSX registry
 * or runOperation. This module is the single place every devtools
 * surface (CLI `panel`, MCP `ae_panel`, VSCode `ae-devtools.panel`)
 * reaches it, so the runtime facts — capability honesty, typed
 * refusals, nextActions — are identical on all three.
 *
 * Session wiring: `dev-loop/session-open.mjs` attaches
 * `session.panel = createGuiPanel(slice.ae)` for a8n session kinds and
 * `null` for fake. The handle is a plain object of functions — it does
 * not serialize into tool payloads and carries no transport internals.
 *
 * Honest degradation is the contract, not an error path:
 *   - no session panel handle (fake)      → status "unavailable"
 *   - ae-a8n without the panel API (0.6.0)→ status "unsupported" + upgrade hint
 *   - ae-a8n PanelError / hold refusals   → status "refused"/"error" verbatim + nextActions
 * Never a fabricated success, never a silent no-op.
 */

export const PANEL_SCHEMA = "ae-devtools.panel/v1";

/** Actions `ae_panel`/`panel` accept. `capabilities` needs no locator. */
export const PANEL_ACTIONS = Object.freeze([
  "capabilities",
  "identify",
  "measure",
  "resize",
  "restore",
  "capture",
]);

/** Actions that mutate AE GUI state — consent + ae-a8n gates apply. */
export const PANEL_MUTATING_ACTIONS = Object.freeze(["resize", "restore"]);

const LOCATOR_FIELDS = new Set(["title", "titleMatch", "role", "subrole", "windowNumber"]);

/**
 * Build the session's panel surface from the raw ae-a8n session object.
 * Returns a handle `{ available, reason, capabilities(), panel(locator) }`
 * or `null` when there is no ae-a8n host at all (fake sessions pass
 * `ae === null`). `available:false` means the resolved ae-a8n predates
 * the panel API — reported, never thrown, so callers can return the
 * structured unsupported result.
 */
export function createGuiPanel(ae) {
  if (ae === null || ae === undefined || typeof ae !== "object") {
    return null;
  }
  const hasPanel = typeof ae.panel === "function";
  const hasCapabilities = typeof ae.panelCapabilities === "function";
  if (!hasPanel && !hasCapabilities) {
    return {
      available: false,
      reason:
        "the resolved @ido-bata/ae-a8n does not expose the panel API " +
        "(ae.panel / ae.panelCapabilities) — the panel surface requires " +
        "ae-a8n 0.7.0 or later; the pinned 0.6.0 predates it",
    };
  }
  return {
    available: true,
    reason: null,
    capabilities:
      hasCapabilities && typeof ae.panelCapabilities === "function"
        ? () => ae.panelCapabilities()
        : null,
    panel: hasPanel ? (locator) => ae.panel(locator) : null,
  };
}

function resultBase(session, action) {
  return {
    schema: PANEL_SCHEMA,
    action,
    session: {
      kind: session?.kind ?? null,
      evidenceLevel: session?.evidenceLevel ?? null,
    },
    at: new Date().toISOString(),
  };
}

function unavailable(session, action, reason, nextActions) {
  return {
    ...resultBase(session, action),
    status: "unavailable",
    reason,
    nextActions,
    dispatched: false,
  };
}

/**
 * Map an ae-a8n-side failure to the honest payload. PanelError codes
 * (not-found/ambiguous-target/unproven/unsupported/refused/indeterminate)
 * and the UNKNOWN-hold error (A8N-UNK-001) pass through verbatim — the
 * consumer sees the same contract ae-a8n publishes, plus the allowed
 * next action.
 */
function failurePayload(session, action, error) {
  const code = typeof error?.code === "string" ? error.code : null;
  const name = typeof error?.name === "string" ? error.name : "Error";
  const message = String(error?.message ?? error);
  const candidates = Array.isArray(error?.candidates) ? error.candidates : undefined;

  let nextActions;
  if (code === "A8N-UNK-001" || /unknown/i.test(name)) {
    nextActions = [
      "an earlier request left an UNKNOWN outcome holding this scope — reconcile it (authoritative readback) or acknowledge it (ae.acknowledgeUnknown), or rebuild the session; do not retry blindly",
    ];
  } else if (code === "unproven" || code === "not-found" || code === "ambiguous-target") {
    nextActions = [
      "refine the panel locator (title/titleMatch/role/subrole/windowNumber) — run action 'identify' with candidate locators or 'capabilities' to see what this session can resolve",
    ];
  } else if (code === "unsupported" || code === "unavailable") {
    nextActions = [
      "this panel capability is not available on the current platform/session — check action 'capabilities' for per-capability support and reasons",
    ];
  } else if (code === "refused" || code === "refused-gate") {
    nextActions = [
      "the ae-a8n safety gate refused this mutation — the reason is authoritative; observe the gate decision before expecting it to change",
    ];
  } else if (code === "indeterminate") {
    nextActions = [
      "the outcome is unknown — do NOT resend; re-observe (identify/measure) and reconcile before acting again",
    ];
  } else {
    nextActions = [
      "inspect the error and the session's supervision state (ae_supervision / CLI supervision) before retrying",
    ];
  }

  return {
    ...resultBase(session, action),
    status: "error",
    error: { name, code, message, ...(candidates !== undefined ? { candidates } : {}) },
    nextActions,
    dispatched: true,
  };
}

/**
 * Validate caller-supplied action input BEFORE any session work —
 * surfaces call this pre-flight so a malformed locator/size never
 * launches AE just to discover a usage error. Throws USAGE-coded
 * errors only; returns the normalized {locator, size}.
 */
export function validatePanelArgs(action, { locator, size } = {}) {
  if (!PANEL_ACTIONS.includes(action)) {
    throw usageError(`action must be one of ${PANEL_ACTIONS.join(", ")}`);
  }
  if (action === "capabilities") return { locator: undefined, size: undefined };
  return { locator: requireLocator(locator), size: action === "resize" ? requireSize(size) : undefined };
}

/** Validate the caller-supplied locator into a clean PanelLocator.
 * Exported for sibling input/workspace surfaces that address the same
 * panel vocabulary (Issue #437). */
export function requireLocator(raw) {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
    throw usageError("locator must be an object (PanelLocator: title/titleMatch/role/subrole/windowNumber)");
  }
  const locator = {};
  for (const [key, value] of Object.entries(raw)) {
    if (!LOCATOR_FIELDS.has(key)) {
      throw usageError(`locator.${key} is not a PanelLocator field (title/titleMatch/role/subrole/windowNumber)`);
    }
    locator[key] = value;
  }
  if (Object.keys(locator).length === 0) {
    throw usageError("locator must name at least one field — an empty locator would match every panel");
  }
  if (locator.titleMatch !== undefined && locator.titleMatch !== "exact" && locator.titleMatch !== "contains") {
    throw usageError("locator.titleMatch must be 'exact' or 'contains'");
  }
  if (locator.windowNumber !== undefined && (!Number.isInteger(locator.windowNumber) || locator.windowNumber <= 0)) {
    throw usageError("locator.windowNumber must be a positive integer (CGWindowID)");
  }
  return locator;
}

function requireSize(raw) {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
    throw usageError("size must be an object {width, height} in points");
  }
  const { width, height } = raw;
  if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) {
    throw usageError("size.width and size.height must be positive numbers (points)");
  }
  return { width, height };
}

function usageError(message) {
  const e = new Error(message);
  e.code = "USAGE";
  return e;
}

/**
 * Run one panel action against the session's ae-a8n panel surface.
 * Returns a structured `ae-devtools.panel/v1` payload — never throws
 * for host-side outcomes (refusals/errors are data); throws only for
 * caller-usage mistakes (bad action/locator/size), which surfaces
 * treat as CLI/MCP usage errors.
 *
 * @param {object} session — dev-loop session ({kind, evidenceLevel, panel})
 * @param {{action:string, locator?:object, size?:object}} input
 */
export async function panelAct(session, input = {}) {
  const action = typeof input.action === "string" ? input.action : "";
  const { locator, size } = validatePanelArgs(action, input);

  const handle = session?.panel ?? null;
  if (handle === null) {
    return unavailable(
      session,
      action,
      `session kind '${session?.kind ?? "unknown"}' has no ae-a8n panel surface (fake sessions carry no host)`,
      ["open a real session (--session a8n / MCP --session a8n) — panel ops require an ae-a8n host"],
    );
  }
  if (handle.available !== true) {
    return {
      ...resultBase(session, action),
      status: "unsupported",
      reason: handle.reason ?? "panel API unavailable on the resolved ae-a8n",
      nextActions: [
        "upgrade @ido-bata/ae-a8n to the release carrying the panel API (0.7.0+) or point --ae-a8n-root / aeA8nRoot at a checkout with a built dist/",
      ],
      dispatched: false,
    };
  }

  try {
    if (action === "capabilities") {
      if (handle.capabilities === null) {
        return {
          ...resultBase(session, action),
          status: "unsupported",
          reason: "the resolved ae-a8n exposes ae.panel but not ae.panelCapabilities — per-capability support cannot be reported honestly",
          nextActions: ["use a newer ae-a8n build that exports panelCapabilities alongside panel"],
          dispatched: false,
        };
      }
      const capabilities = await handle.capabilities();
      return { ...resultBase(session, action), status: "ok", result: capabilities, dispatched: true };
    }

    const panel = handle.panel(locator);
    let result;
    switch (action) {
      case "identify":
        result = await panel.identify();
        break;
      case "measure":
        result = await panel.measure();
        break;
      case "resize":
        result = await panel.resize(size);
        break;
      case "restore":
        result = await panel.restore();
        break;
      case "capture":
        result = await panel.capture();
        break;
      default:
        throw usageError(`unhandled action '${action}'`);
    }
    return { ...resultBase(session, action), status: "ok", result, dispatched: true };
  } catch (error) {
    if (error?.code === "USAGE") throw error;
    return failurePayload(session, action, error);
  }
}
