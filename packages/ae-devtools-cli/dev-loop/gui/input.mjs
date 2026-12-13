/**
 * gui-input.mjs — ae-a8n OS-input surface adapter for the dev-loop
 * core (ae-devtools#437 B-IME, parent ae-devtools#426 / ae-a8n#344).
 *
 * The ae-a8n input contract (`ae.inputCapabilities()` and
 * `ae.input(locator)` → identify/imeModeQuery/clipboardRead/
 * compositionObserve/focus/press/keyDown/keyUp/typeSequential/
 * typeDirect/selectAll/replace/deleteBackward/deleteForward/
 * clipboardWrite/imeModeSelect/click/drag/scroll/hover) is NOT an
 * ExtendScript dispatch — it never crosses the JSX registry or
 * runOperation. This module is the single place every devtools
 * surface (CLI `input`, MCP `ae_input`, VSCode
 * `ae-devtools.input`) reaches it, so the runtime facts — gate
 * verdicts, focus-proof refusals, audit records — are identical on
 * all three. Same shape as gui-panel.mjs (#436), gui-workspace.mjs
 * (#438) and gui-evidence.mjs (#439).
 *
 * Session wiring: `dev-loop/session-open.mjs` attaches
 * `session.input = createGuiInput(s.ae)` for a8n session kinds and
 * `null` for fake. The handle is a plain object of functions — it
 * does not serialize into tool payloads.
 *
 * Honest degradation is the contract:
 *   - no session input handle (fake)        → status "unavailable"
 *   - ae-a8n without the input API          → status "unsupported" + upgrade hint
 *   - ae-a8n InputError                     → status "error" verbatim + nextActions
 *   - mutation gate refusals                → returned INSIDE the
 *     InputAuditRecord (`verdict:"refused"`/`refusal.code`) — a
 *     refusal is evidence, not an exception, and passes through
 *     verbatim. This surface never bypasses inputMutationGate,
 *     focus proof, GUI lease, or cleanup — ae-a8n owns all of it.
 */

import { requireLocator } from "./panel.mjs";

export const INPUT_SCHEMA = "ae-devtools.input/v1";

/** Actions `ae_input`/`input` accept. */
export const INPUT_ACTIONS = Object.freeze([
  "capabilities",
  "identify",
  "imeModeQuery",
  "clipboardRead",
  "compositionObserve",
  "focus",
  "press",
  "keyDown",
  "keyUp",
  "typeSequential",
  "typeDirect",
  "selectAll",
  "replace",
  "deleteBackward",
  "deleteForward",
  "clipboardWrite",
  "imeModeSelect",
  "click",
  "drag",
  "scroll",
  "hover",
]);

/**
 * Observe-class actions — they resolve the surface and read state
 * without posting input. Everything else mutates the target (or the
 * shared input/clipboard state) and is gated host-side.
 */
export const INPUT_OBSERVE_ACTIONS = Object.freeze([
  "capabilities",
  "identify",
  "imeModeQuery",
  "clipboardRead",
  "compositionObserve",
]);

export const INPUT_MUTATING_ACTIONS = Object.freeze(
  INPUT_ACTIONS.filter((a) => !INPUT_OBSERVE_ACTIONS.includes(a)),
);

/**
 * Build the session's input surface from the raw ae-a8n session
 * object. Returns a handle `{ available, reason, capabilities(),
 * input(locator) }` or `null` when there is no ae-a8n host at all
 * (fake sessions pass `ae === null`). `available:false` means the
 * resolved ae-a8n predates the input API — reported, never thrown.
 */
export function createGuiInput(ae) {
  if (ae === null || ae === undefined || typeof ae !== "object") {
    return null;
  }
  const hasCapabilities = typeof ae.inputCapabilities === "function";
  const hasInput = typeof ae.input === "function";
  if (!hasCapabilities && !hasInput) {
    return {
      available: false,
      reason:
        "the resolved @ido-bata/ae-a8n does not expose the OS input API " +
        "(ae.inputCapabilities / ae.input) — the input surface requires " +
        "ae-a8n 0.7.0 or later; the pinned 0.6.0 predates it",
    };
  }
  return {
    available: true,
    reason: null,
    capabilities: hasCapabilities ? () => ae.inputCapabilities() : null,
    input: hasInput ? (locator) => ae.input(locator) : null,
  };
}

function resultBase(session, action) {
  return {
    schema: INPUT_SCHEMA,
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

function unsupported(session, action, reason, nextActions) {
  return {
    ...resultBase(session, action),
    status: "unsupported",
    reason,
    nextActions,
    dispatched: false,
  };
}

/**
 * Map an ae-a8n-side failure to the honest payload. InputError codes
 * (not-found/ambiguous-target/unproven/unsupported/refused/
 * unavailable/indeterminate/focus-unproven/focus-lost/
 * blocked-foreign-focus) and the UNKNOWN-hold error (A8N-UNK-001)
 * pass through verbatim — the consumer sees the same contract
 * ae-a8n publishes, plus the allowed next action.
 */
function failurePayload(session, action, error) {
  const code = typeof error?.code === "string" ? error.code : null;
  const name = typeof error?.name === "string" ? error.name : "Error";
  const message = String(error?.message ?? error);

  let nextActions;
  if (code === "A8N-UNK-001" || /unknown/i.test(name)) {
    nextActions = [
      "an earlier request left an UNKNOWN outcome holding this scope — reconcile it (authoritative readback) or acknowledge it (ae.acknowledgeUnknown), or rebuild the session; do not retry blindly",
    ];
  } else if (code === "blocked-foreign-focus" || code === "focus-lost") {
    nextActions = [
      "focus left the intended target mid-sequence — posted steps are reported in the audit record and cleanup already released pressed keys; re-run 'identify' to re-resolve the surface, and check what stole focus before retrying",
    ];
  } else if (code === "focus-unproven") {
    nextActions = [
      "the three-step focus proof could not bind the intended element — the surface may be occluded or the locator may resolve to a non-text element; try a narrower locator or a click first",
    ];
  } else if (code === "ambiguous-target") {
    nextActions = [
      "more than one surface matched the locator — narrow it (titleMatch:'exact', role/subrole, or windowNumber from 'identify'/'capabilities')",
    ];
  } else if (code === "unproven") {
    nextActions = [
      "the resolved surface's pid attribution is not 'owned' — input never acts on an unproven surface; verify session ownership or re-attach",
    ];
  } else if (code === "refused" || code === "unsupported" || code === "unavailable") {
    nextActions = [
      "this input capability is gated closed on the current platform/session — check action 'capabilities' for the per-capability support/gate matrix; session-stream and shared-state input additionally need a GlobalInputAuthorization grant inside ae-a8n",
    ];
  } else if (code === "indeterminate") {
    nextActions = [
      "the outcome is unknown — do NOT resend; inspect 'clipboardRead'/'imeModeQuery' and the session supervision state before acting again",
    ];
  } else {
    nextActions = [
      "inspect the error and the session's supervision state (ae_supervision / CLI supervision) before retrying",
    ];
  }

  return {
    ...resultBase(session, action),
    status: "error",
    error: { name, code, message },
    nextActions,
    dispatched: true,
  };
}

function usageError(message) {
  const e = new Error(message);
  e.code = "USAGE";
  return e;
}

function requireString(raw, label) {
  if (typeof raw !== "string" || raw.trim().length === 0) {
    throw usageError(`${label} must be a non-empty string`);
  }
  return raw;
}

function requireObject(raw, label) {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
    throw usageError(`${label} must be a JSON object`);
  }
  return raw;
}

function optionalObject(raw, label) {
  if (raw === undefined || raw === null) return undefined;
  return requireObject(raw, label);
}

function optionalStringArray(raw, label) {
  if (raw === undefined) return undefined;
  if (!Array.isArray(raw) || !raw.every((v) => typeof v === "string")) {
    throw usageError(`${label} must be an array of strings`);
  }
  return raw;
}

function optionalCount(raw, label, fallback) {
  if (raw === undefined) return fallback;
  if (!Number.isInteger(raw) || raw <= 0) {
    throw usageError(`${label} must be a positive integer`);
  }
  return raw;
}

function optionalPoint(raw, label) {
  if (raw === undefined) return undefined;
  const p = requireObject(raw, label);
  if (typeof p.x !== "number" || typeof p.y !== "number") {
    throw usageError(`${label} must be {x, y} numbers (points)`);
  }
  return { x: p.x, y: p.y };
}

/**
 * Normalize the per-action `args` object into the exact call shape
 * the ae-a8n Input method expects. Validation here is shape-only —
 * ae-a8n re-validates keys, text, modes and coordinates itself.
 */
function normalizeArgs(action, raw) {
  const args = optionalObject(raw, "args") ?? {};
  switch (action) {
    case "capabilities":
      return {};
    case "identify":
    case "imeModeQuery":
    case "clipboardRead":
    case "focus":
    case "selectAll":
      return {};
    case "compositionObserve":
      return { options: args };
    case "press":
    case "keyDown":
    case "keyUp": {
      const key = requireString(args.key, "args.key");
      const modifiers = optionalStringArray(args.modifiers, "args.modifiers");
      const times = action === "press" ? optionalCount(args.times, "args.times", 1) : undefined;
      return {
        method: action,
        key,
        options: {
          ...(modifiers !== undefined ? { modifiers } : {}),
          ...(times !== undefined ? { times } : {}),
        },
      };
    }
    case "typeSequential":
    case "typeDirect":
    case "clipboardWrite":
      return { method: action, text: requireString(args.text, "args.text") };
    case "replace": {
      const text = requireString(args.text, "args.text");
      const entry = args.entry;
      if (entry !== undefined && entry !== "sequential" && entry !== "direct") {
        throw usageError("args.entry must be 'sequential' or 'direct'");
      }
      return {
        method: action,
        text,
        options: entry !== undefined ? { entry } : {},
      };
    }
    case "deleteBackward":
    case "deleteForward":
      return {
        method: action,
        count: optionalCount(args.count, "args.count", 1),
      };
    case "imeModeSelect":
      return { method: action, mode: requireString(args.mode, "args.mode") };
    case "click": {
      const x = args.x;
      const y = args.y;
      if (x !== undefined && typeof x !== "number") throw usageError("args.x must be a number");
      if (y !== undefined && typeof y !== "number") throw usageError("args.y must be a number");
      const button = args.button;
      if (button !== undefined && button !== "left" && button !== "right") {
        throw usageError("args.button must be 'left' or 'right'");
      }
      return {
        method: action,
        options: {
          ...(x !== undefined ? { x } : {}),
          ...(y !== undefined ? { y } : {}),
          ...(button !== undefined ? { button } : {}),
        },
      };
    }
    case "drag": {
      const from = requireObject(args.from, "args.from");
      const to = requireObject(args.to, "args.to");
      for (const [label, p] of [["args.from", from], ["args.to", to]]) {
        if (typeof p.x !== "number" || typeof p.y !== "number") {
          throw usageError(`${label} must be {x, y} numbers (points)`);
        }
      }
      return { method: action, from: { x: from.x, y: from.y }, to: { x: to.x, y: to.y } };
    }
    case "scroll":
      return { method: action, options: args };
    case "hover": {
      const point = optionalPoint(args, "args");
      return { method: action, options: point ?? {} };
    }
    default:
      throw usageError(`unhandled action '${action}'`);
  }
}

/**
 * Validate caller-supplied action input BEFORE any session work —
 * surfaces call this pre-flight so malformed args never launch AE
 * just to discover a usage error. Throws USAGE-coded errors only;
 * returns the normalized {locator, args}.
 */
export function validateInputArgs(action, input = {}) {
  if (!INPUT_ACTIONS.includes(action)) {
    throw usageError(`action must be one of ${INPUT_ACTIONS.join(", ")}`);
  }
  if (action === "capabilities") {
    return { locator: undefined, args: {} };
  }
  const locator = requireLocator(input.locator);
  const normalized = normalizeArgs(action, input.args);
  // Strip the internal `method` marker — callers see only real args.
  const { method: _method, ...rest } = normalized;
  return { locator, args: rest };
}

/**
 * Run one input action against the session's ae-a8n input surface.
 * Returns a structured `ae-devtools.input/v1` payload — never throws
 * for host-side outcomes (gate refusals and InputAuditRecords are
 * data); throws only for caller-usage mistakes, which surfaces
 * treat as CLI/MCP usage errors.
 *
 * @param {object} session — dev-loop session ({kind, evidenceLevel, input})
 * @param {object} input — {action, locator?, args?}
 */
export async function inputAct(session, input = {}) {
  const action = typeof input.action === "string" ? input.action : "";
  const { locator, args } = validateInputArgs(action, input);

  const handle = session?.input ?? null;
  if (handle === null) {
    return unavailable(
      session,
      action,
      `session kind '${session?.kind ?? "unknown"}' has no ae-a8n input surface (fake sessions carry no host)`,
      ["open a real session (--session a8n / MCP --session a8n) — input ops require an ae-a8n host"],
    );
  }
  if (handle.available !== true) {
    return unsupported(
      session,
      action,
      handle.reason ?? "input API unavailable on the resolved ae-a8n",
      [
        "upgrade @ido-bata/ae-a8n to the release carrying the input API (0.7.0+) or point --ae-a8n-root / aeA8nRoot at a checkout with a built dist/",
      ],
    );
  }

  try {
    if (action === "capabilities") {
      if (handle.capabilities === null) {
        return unsupported(
          session,
          action,
          "the resolved ae-a8n exposes ae.input but not ae.inputCapabilities — the capability matrix is unavailable",
          ["use a newer ae-a8n build that exports inputCapabilities alongside input"],
        );
      }
      return {
        ...resultBase(session, action),
        status: "ok",
        result: handle.capabilities(),
        dispatched: true,
      };
    }

    if (handle.input === null) {
      return unsupported(
        session,
        action,
        "the resolved ae-a8n exposes ae.inputCapabilities but not ae.input — the per-surface handle is unavailable",
        ["use a newer ae-a8n build that exports input alongside inputCapabilities"],
      );
    }
    const surface = handle.input(locator);

    let result;
    switch (action) {
      case "identify":
        result = await surface.identify();
        break;
      case "imeModeQuery":
        result = await surface.imeModeQuery();
        break;
      case "clipboardRead":
        result = await surface.clipboardRead();
        break;
      case "compositionObserve":
        result = await surface.compositionObserve(args.options ?? {});
        break;
      case "focus":
        result = await surface.focus();
        break;
      case "press":
        result = await surface.press(args.key, args.options ?? {});
        break;
      case "keyDown":
        result = await surface.keyDown(args.key, args.options ?? {});
        break;
      case "keyUp":
        result = await surface.keyUp(args.key, args.options ?? {});
        break;
      case "typeSequential":
        result = await surface.typeSequential(args.text);
        break;
      case "typeDirect":
        result = await surface.typeDirect(args.text);
        break;
      case "selectAll":
        result = await surface.selectAll();
        break;
      case "replace":
        result = await surface.replace(args.text, args.options ?? {});
        break;
      case "deleteBackward":
        result = await surface.deleteBackward(args.count);
        break;
      case "deleteForward":
        result = await surface.deleteForward(args.count);
        break;
      case "clipboardWrite":
        result = await surface.clipboardWrite(args.text);
        break;
      case "imeModeSelect":
        result = await surface.imeModeSelect(args.mode);
        break;
      case "click":
        result = await surface.click(args.options ?? {});
        break;
      case "drag":
        result = await surface.drag(args.from, args.to);
        break;
      case "scroll":
        result = await surface.scroll(args.options ?? {});
        break;
      case "hover":
        result = await surface.hover(args.options ?? {});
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
