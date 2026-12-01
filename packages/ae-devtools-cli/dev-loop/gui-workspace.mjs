/**
 * gui-workspace.mjs — ae-a8n workspace-surface adapter for the dev-loop
 * core (ae-devtools#438 B-WORKSPACE, parent ae-devtools#426 /
 * ae-a8n#345 W1).
 *
 * The ae-a8n workspace contract (`ae.workspace()` →
 * observe/listWorkspaces/switchTo/arrange/verifyRestore,
 * `ae.workspaceCapabilities()`) is NOT an ExtendScript dispatch — it
 * never crosses the JSX registry or runOperation. This module is the
 * single place every devtools surface (CLI `workspace`, MCP
 * `ae_workspace`, VSCode `ae-devtools.workspace`) reaches it, so the
 * runtime facts — capability honesty, typed refusals, nextActions —
 * are identical on all three. Same shape as gui-panel.mjs (#436).
 *
 * Session wiring: `dev-loop/session-open.mjs` attaches
 * `session.workspace = createGuiWorkspace(slice.ae)` for a8n session
 * kinds and `null` for fake. The handle is a plain object of functions
 * — it does not serialize into tool payloads.
 *
 * Honest degradation is the contract:
 *   - no session workspace handle (fake)     → status "unavailable"
 *   - ae-a8n without the workspace API       → status "unsupported" + upgrade hint
 *   - ae-a8n WorkspaceError / hold refusals  → status "error" verbatim + nextActions
 * Never a fabricated success, never a silent no-op.
 */

export const WORKSPACE_SCHEMA = "ae-devtools.workspace/v1";

/** Actions `ae_workspace`/`workspace` accept. `capabilities` needs no args. */
export const WORKSPACE_ACTIONS = Object.freeze([
  "capabilities",
  "observe",
  "listWorkspaces",
  "switchTo",
  "arrange",
  "verifyRestore",
]);

/** Actions that mutate AE GUI state — consent + ae-a8n gates apply. */
export const WORKSPACE_MUTATING_ACTIONS = Object.freeze(["switchTo", "arrange"]);

/**
 * Build the session's workspace surface from the raw ae-a8n session
 * object. Returns a handle `{ available, reason, capabilities(),
 * workspace() }` or `null` when there is no ae-a8n host at all (fake
 * sessions pass `ae === null`). `available:false` means the resolved
 * ae-a8n predates the workspace API — reported, never thrown.
 */
export function createGuiWorkspace(ae) {
  if (ae === null || ae === undefined || typeof ae !== "object") {
    return null;
  }
  const hasWorkspace = typeof ae.workspace === "function";
  const hasCapabilities = typeof ae.workspaceCapabilities === "function";
  if (!hasWorkspace && !hasCapabilities) {
    return {
      available: false,
      reason:
        "the resolved @ido-bata/ae-a8n does not expose the workspace API " +
        "(ae.workspace / ae.workspaceCapabilities) — the workspace surface " +
        "requires ae-a8n 0.7.0 or later; the pinned 0.6.0 predates it",
    };
  }
  return {
    available: true,
    reason: null,
    capabilities:
      hasCapabilities && typeof ae.workspaceCapabilities === "function"
        ? () => ae.workspaceCapabilities()
        : null,
    workspace: hasWorkspace ? () => ae.workspace() : null,
  };
}

function resultBase(session, action) {
  return {
    schema: WORKSPACE_SCHEMA,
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
 * Map an ae-a8n-side failure to the honest payload. WorkspaceError
 * codes (unsupported/stale-locator/indeterminate/refused/…) and the
 * UNKNOWN-hold error (A8N-UNK-001) pass through verbatim — the
 * consumer sees the same contract ae-a8n publishes, plus the allowed
 * next action.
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
  } else if (code === "unsupported" || code === "unavailable") {
    nextActions = [
      "this workspace capability is not available on the current platform/session — check action 'capabilities' for per-op support and reasons (e.g. arrange needs the unimplemented drag vehicle)",
    ];
  } else if (code === "stale-locator" || code === "not-found" || code === "ambiguous-target" || code === "unproven") {
    nextActions = [
      "the workspace/panel identity could not be proven — re-run 'observe' or 'listWorkspaces' and retry with fresh state; never resend blindly",
    ];
  } else if (code === "refused" || code === "refused-gate") {
    nextActions = [
      "the ae-a8n safety gate refused this mutation — the reason is authoritative; observe the gate decision before expecting it to change",
    ];
  } else if (code === "indeterminate") {
    nextActions = [
      "the outcome is unknown — do NOT resend; re-observe (observe/listWorkspaces) and reconcile before acting again",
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

function requireName(raw) {
  if (typeof raw !== "string" || raw.trim().length === 0) {
    throw usageError("name must be a non-empty string — pick a target from action 'listWorkspaces'");
  }
  return raw;
}

function requireObject(raw, label) {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
    throw usageError(`${label} must be a JSON object`);
  }
  return raw;
}

/**
 * Validate caller-supplied action input BEFORE any session work —
 * surfaces call this pre-flight so malformed args never launch AE
 * just to discover a usage error. Throws USAGE-coded errors only;
 * returns the normalized args.
 */
export function validateWorkspaceArgs(action, input = {}) {
  if (!WORKSPACE_ACTIONS.includes(action)) {
    throw usageError(`action must be one of ${WORKSPACE_ACTIONS.join(", ")}`);
  }
  switch (action) {
    case "capabilities":
    case "observe":
    case "listWorkspaces":
      return {};
    case "switchTo":
      return { name: requireName(input.name) };
    case "arrange":
      return { request: requireObject(input.request, "request") };
    case "verifyRestore":
      return { expected: requireObject(input.expected, "expected") };
    default:
      throw usageError(`unhandled action '${action}'`);
  }
}

/**
 * Run one workspace action against the session's ae-a8n workspace
 * surface. Returns a structured `ae-devtools.workspace/v1` payload —
 * never throws for host-side outcomes (refusals/errors are data);
 * throws only for caller-usage mistakes, which surfaces treat as
 * CLI/MCP usage errors.
 *
 * @param {object} session — dev-loop session ({kind, evidenceLevel, workspace})
 * @param {{action:string, name?:string, request?:object, expected?:object}} input
 */
export async function workspaceAct(session, input = {}) {
  const action = typeof input.action === "string" ? input.action : "";
  const args = validateWorkspaceArgs(action, input);

  const handle = session?.workspace ?? null;
  if (handle === null) {
    return unavailable(
      session,
      action,
      `session kind '${session?.kind ?? "unknown"}' has no ae-a8n workspace surface (fake sessions carry no host)`,
      ["open a real session (--session a8n / MCP --session a8n) — workspace ops require an ae-a8n host"],
    );
  }
  if (handle.available !== true) {
    return {
      ...resultBase(session, action),
      status: "unsupported",
      reason: handle.reason ?? "workspace API unavailable on the resolved ae-a8n",
      nextActions: [
        "upgrade @ido-bata/ae-a8n to the release carrying the workspace API (0.7.0+) or point --ae-a8n-root / aeA8nRoot at a checkout with a built dist/",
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
          reason: "the resolved ae-a8n exposes ae.workspace but not ae.workspaceCapabilities — per-op support cannot be reported honestly",
          nextActions: ["use a newer ae-a8n build that exports workspaceCapabilities alongside workspace"],
          dispatched: false,
        };
      }
      const capabilities = await handle.capabilities();
      return { ...resultBase(session, action), status: "ok", result: capabilities, dispatched: true };
    }
    if (handle.workspace === null) {
      return {
        ...resultBase(session, action),
        status: "unsupported",
        reason: "the resolved ae-a8n exposes ae.workspaceCapabilities but not ae.workspace — the operation handle is unavailable",
        nextActions: ["use a newer ae-a8n build that exports workspace alongside workspaceCapabilities"],
        dispatched: false,
      };
    }

    const ws = handle.workspace();
    let result;
    switch (action) {
      case "observe":
        result = await ws.observe();
        break;
      case "listWorkspaces":
        result = await ws.listWorkspaces();
        break;
      case "switchTo":
        result = await ws.switchTo(args.name);
        break;
      case "arrange":
        result = await ws.arrange(args.request);
        break;
      case "verifyRestore":
        result = await ws.verifyRestore(args.expected);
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
