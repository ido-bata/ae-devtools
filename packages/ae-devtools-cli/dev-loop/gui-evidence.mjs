/**
 * gui-evidence.mjs — ae-a8n GUI-evidence surface adapter for the
 * dev-loop core (ae-devtools#439 B-EVIDENCE, parent ae-devtools#426 /
 * ae-a8n#346).
 *
 * The ae-a8n evidence contract (`ae.evidence` →
 * document/setConsumerRefs/consumerRefs/consumerArtifacts/
 * joinOperation/discoverRenderOutputs, `ae.record` →
 * start/stop/active) is NOT an ExtendScript dispatch — it never
 * crosses the JSX registry or runOperation. This module is the single
 * place every devtools surface (CLI `evidence`, MCP `ae_evidence`,
 * VSCode `ae-devtools.evidence`) reaches it, so the runtime facts —
 * index honesty, §5.7 authorization refusals, join verdicts — are
 * identical on all three. Same shape as gui-panel.mjs (#436) and
 * gui-workspace.mjs (#438).
 *
 * Session wiring: `dev-loop/session-open.mjs` attaches
 * `session.evidence = createGuiEvidence(s.ae)` for a8n session kinds
 * and `null` for fake. The handle is a plain object of functions — it
 * does not serialize into tool payloads.
 *
 * Honest degradation is the contract:
 *   - no session evidence handle (fake)     → status "unavailable"
 *   - ae-a8n without the evidence API       → status "unsupported" + upgrade hint
 *   - ae-a8n RecordingError/EvidenceError   → status "error" verbatim + nextActions
 * The §5.7 recording-authorization gate is NEVER bypassed here:
 * `recordStart` forwards `options.authorization` verbatim — a missing
 * or non-covering grant refuses inside ae-a8n exactly as it would for
 * a direct caller.
 */

export const EVIDENCE_SCHEMA = "ae-devtools.evidence/v1";

/** Actions `ae_evidence`/`evidence` accept. */
export const EVIDENCE_ACTIONS = Object.freeze([
  "capabilities",
  "document",
  "refs",
  "setRefs",
  "artifacts",
  "join",
  "discover",
  "recordStart",
  "recordStop",
  "recordActive",
]);

/**
 * Actions that change host/index state — start/stop OS recording,
 * write consumerRefs, or register discovered render outputs. The
 * VSCode surface renders these as modal GUI-state mutations; read
 * actions stay observe-class. Consent is required for ALL actions on
 * every surface regardless (opening the session can launch AE).
 */
export const EVIDENCE_MUTATING_ACTIONS = Object.freeze([
  "setRefs",
  "discover",
  "recordStart",
  "recordStop",
]);

/** Capture scope kinds ae-a8n `record.start` accepts (spec §5.2). */
const SCOPE_KINDS = Object.freeze(["window", "region", "display", "session"]);
const SESSION_KINDS = Object.freeze(["isolated", "attached", "console"]);

/**
 * Build the session's evidence surface from the raw ae-a8n session
 * object. Returns a handle `{ available, reason, evidence(), record() }`
 * or `null` when there is no ae-a8n host at all (fake sessions pass
 * `ae === null`). `available:false` means the resolved ae-a8n predates
 * the evidence API — reported, never thrown.
 */
export function createGuiEvidence(ae) {
  if (ae === null || ae === undefined || typeof ae !== "object") {
    return null;
  }
  // `ae.evidence`/`ae.record` are getters — reading them constructs the
  // API objects; presence of the getter itself is the capability check.
  const hasEvidence = typeof ae.evidence === "object" && ae.evidence !== null;
  const hasRecord = typeof ae.record === "object" && ae.record !== null;
  if (!hasEvidence && !hasRecord) {
    return {
      available: false,
      reason:
        "the resolved @ido-bata/ae-a8n does not expose the GUI evidence API " +
        "(ae.evidence / ae.record) — the evidence surface requires " +
        "ae-a8n 0.7.0 or later; the pinned 0.6.0 predates it",
    };
  }
  return {
    available: true,
    reason: null,
    evidence: hasEvidence ? () => ae.evidence : null,
    record: hasRecord ? () => ae.record : null,
  };
}

function resultBase(session, action) {
  return {
    schema: EVIDENCE_SCHEMA,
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
 * Map an ae-a8n-side failure to the honest payload. RecordingError
 * codes (unauthorized/invalid/unavailable/indeterminate/refused…) and
 * the UNKNOWN-hold error (A8N-UNK-001) pass through verbatim — the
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
  } else if (code === "unauthorized") {
    nextActions = [
      "the §5.7 recording-authorization gate refused this scope — pass options.authorization naming BOTH the scope kind and the session kind (see action 'capabilities' for the session kind), or choose a narrower scope (window/region of an owned panel)",
    ];
  } else if (code === "unsupported" || code === "unavailable") {
    nextActions = [
      "this evidence capability is not available on the current platform/session — check action 'capabilities' and the ae-a8n guiEvidenceCapabilities matrix for per-lane support",
    ];
  } else if (code === "invalid") {
    nextActions = [
      "the request failed ae-a8n input validation — check the scope/options shape against the ae-a8n record/evidence contract; nothing was recorded",
    ];
  } else if (code === "indeterminate") {
    nextActions = [
      "the outcome is unknown — do NOT resend; inspect 'document'/'recordActive' and reconcile before acting again",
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

/**
 * Normalize a caller-supplied CaptureScope. Only the discriminant and
 * the fields ae-a8n requires are checked here — the PanelTarget/frame
 * payloads pass through verbatim and ae-a8n re-validates attribution
 * itself (an unproven target refuses inside record.start, honestly).
 */
function normalizeScope(raw) {
  const scope = requireObject(raw, "scope");
  if (!SCOPE_KINDS.includes(scope.kind)) {
    throw usageError(
      `scope.kind must be one of ${SCOPE_KINDS.join(", ")} — got ${JSON.stringify(scope.kind)}`,
    );
  }
  switch (scope.kind) {
    case "window":
      requireObject(scope.window, "scope.window (a PanelTarget from action 'identify')");
      return { kind: "window", window: scope.window };
    case "region": {
      const frame = requireObject(scope.frame, "scope.frame");
      for (const k of ["x", "y", "width", "height"]) {
        if (typeof frame[k] !== "number") {
          throw usageError(`scope.frame.${k} must be a number`);
        }
      }
      const parent = optionalObject(scope.parent, "scope.parent");
      return {
        kind: "region",
        frame: { x: frame.x, y: frame.y, width: frame.width, height: frame.height },
        ...(parent === undefined ? {} : { parent }),
      };
    }
    case "display":
      return {
        kind: "display",
        ...(typeof scope.displayId === "string"
          ? { displayId: scope.displayId }
          : {}),
      };
    case "session":
      if (!SESSION_KINDS.includes(scope.sessionKind)) {
        throw usageError(
          `scope.sessionKind must be one of ${SESSION_KINDS.join(", ")}`,
        );
      }
      return { kind: "session", sessionKind: scope.sessionKind };
    default:
      throw usageError(`unhandled scope kind`);
  }
}

/**
 * Validate caller-supplied action input BEFORE any session work —
 * surfaces call this pre-flight so malformed args never launch AE
 * just to discover a usage error. Throws USAGE-coded errors only;
 * returns the normalized args.
 */
export function validateEvidenceArgs(action, input = {}) {
  if (!EVIDENCE_ACTIONS.includes(action)) {
    throw usageError(`action must be one of ${EVIDENCE_ACTIONS.join(", ")}`);
  }
  switch (action) {
    case "capabilities":
    case "document":
    case "refs":
    case "artifacts":
    case "discover":
    case "recordActive":
      return {};
    case "setRefs":
      return { refs: requireObject(input.refs, "refs") };
    case "join":
      return { requestId: requireString(input.requestId, "requestId") };
    case "recordStart": {
      const scope = normalizeScope(input.scope);
      const options = optionalObject(input.options, "options") ?? {};
      // The §5.7 grant passes through VERBATIM — devtools never mints,
      // widens or infers consent. ae-a8n validates coverage itself.
      return { scope, options };
    }
    case "recordStop":
      return { id: requireString(input.id, "id") };
    default:
      throw usageError(`unhandled action '${action}'`);
  }
}

/**
 * Run one evidence action against the session's ae-a8n evidence/record
 * surface. Returns a structured `ae-devtools.evidence/v1` payload —
 * never throws for host-side outcomes (refusals/errors are data);
 * throws only for caller-usage mistakes, which surfaces treat as
 * CLI/MCP usage errors.
 *
 * @param {object} session — dev-loop session ({kind, evidenceLevel, evidence})
 * @param {object} input — {action, requestId?, refs?, scope?, options?, id?}
 */
export async function evidenceAct(session, input = {}) {
  const action = typeof input.action === "string" ? input.action : "";
  const args = validateEvidenceArgs(action, input);

  const handle = session?.evidence ?? null;
  if (handle === null) {
    return unavailable(
      session,
      action,
      `session kind '${session?.kind ?? "unknown"}' has no ae-a8n evidence surface (fake sessions carry no host)`,
      ["open a real session (--session a8n / MCP --session a8n) — evidence ops require an ae-a8n host"],
    );
  }
  if (handle.available !== true) {
    return unsupported(
      session,
      action,
      handle.reason ?? "evidence API unavailable on the resolved ae-a8n",
      [
        "upgrade @ido-bata/ae-a8n to the release carrying the evidence API (0.7.0+) or point --ae-a8n-root / aeA8nRoot at a checkout with a built dist/",
      ],
    );
  }

  const needsEvidence = [
    "document",
    "refs",
    "setRefs",
    "artifacts",
    "join",
    "discover",
  ];
  const needsRecord = ["recordStart", "recordStop", "recordActive"];

  try {
    if (action === "capabilities") {
      return {
        ...resultBase(session, action),
        status: "ok",
        result: {
          evidenceApi: handle.evidence !== null,
          recordApi: handle.record !== null,
        },
        dispatched: true,
      };
    }
    if (needsEvidence.includes(action)) {
      if (handle.evidence === null) {
        return unsupported(
          session,
          action,
          "the resolved ae-a8n exposes ae.record but not ae.evidence — the index surface is unavailable",
          ["use a newer ae-a8n build that exports evidence alongside record"],
        );
      }
      const ev = handle.evidence();
      let result;
      switch (action) {
        case "document":
          result = ev.document();
          break;
        case "refs":
          result = ev.consumerRefs();
          break;
        case "setRefs": {
          const saved = ev.setConsumerRefs(args.refs);
          result = saved.error === undefined ? { saved: true } : { saved: false, error: saved.error };
          break;
        }
        case "artifacts":
          result = ev.consumerArtifacts();
          break;
        case "join":
          result = ev.joinOperation(args.requestId);
          break;
        case "discover":
          result = await ev.discoverRenderOutputs();
          break;
        default:
          throw usageError(`unhandled action '${action}'`);
      }
      return { ...resultBase(session, action), status: "ok", result, dispatched: true };
    }
    if (needsRecord.includes(action)) {
      if (handle.record === null) {
        return unsupported(
          session,
          action,
          "the resolved ae-a8n exposes ae.evidence but not ae.record — the recording lifecycle is unavailable",
          ["use a newer ae-a8n build that exports record alongside evidence"],
        );
      }
      const rec = handle.record();
      let result;
      switch (action) {
        case "recordStart":
          result = await rec.start(args.scope, args.options);
          break;
        case "recordStop":
          result = await rec.stop(args.id);
          break;
        case "recordActive":
          result = rec.active();
          break;
        default:
          throw usageError(`unhandled action '${action}'`);
      }
      return { ...resultBase(session, action), status: "ok", result, dispatched: true };
    }
    throw usageError(`unhandled action '${action}'`);
  } catch (error) {
    if (error?.code === "USAGE") throw error;
    return failurePayload(session, action, error);
  }
}
