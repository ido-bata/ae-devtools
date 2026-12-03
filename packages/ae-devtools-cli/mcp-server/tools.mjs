/**
 * tools.mjs — the dev-loop MCP tools (Issue #20, CAP051 slice;
 * ae_panel added for Issue #436 / ae-a8n#343).
 *
 * Thin wrappers over ../dev-loop/devloop.mjs — the ONLY
 * dispatch path is runOperation() underneath execute()/verify(). This
 * file adds no permission path:
 *
 *   ae_discover — list executable ops + honest evidence levels
 *                 (registry metadata; never opens a session)
 *   ae_inspect  — op schema/metadata (never executes, never opens a
 *                 session)
 *   ae_execute  — dispatch via devloop.execute → runOperation.
 *                 Requires arguments.consent === "grant" (default deny,
 *                 checked BEFORE the session is opened so a denied call
 *                 cannot launch AE). Destructive ops additionally need
 *                 confirmDestructive:true and render ops confirmRender:
 *                 true — enforced by runOperation itself; this layer only
 *                 forwards the flags untouched.
 *   ae_verify   — post-execution read-back via devloop.verify (default
 *                 read.projectSummary; mutating readOpIds are refused
 *                 by the core). Same consent contract as ae_execute.
 *
 * UNKNOWN outcomes are never retried: each tools/call is exactly one
 * dispatch; the trusted runner quarantines UNKNOWN requestIds and this
 * layer never re-issues them.
 *
 * Every result payload carries the session/registry evidence level —
 * fake/mock results are never presented as real-host verification.
 */
import { discover, inspect, execute, verify, sessionStatus, DEVLOOP_SCHEMA } from "../dev-loop/devloop.mjs";
import { failureOutcome, normalizedOutcome, isUnknownOutcome } from "../dev-loop/outcomes.mjs";
import { recordFromExecuteResult } from "../dev-loop/failure-record.mjs";
import {
  supervisionSnapshotForDir,
  awaitSupervisionPhaseForDir,
  guardedSupervisionSnapshot,
  attachedTargetGuardVerdict,
  attachedGuiObservation,
} from "../dev-loop/supervision.mjs";
import { sessionDirFor, aeA8nModuleFor } from "../a8n-transport/supervision.mjs";
import { panelAct, validatePanelArgs, PANEL_ACTIONS, PANEL_SCHEMA } from "../dev-loop/gui-panel.mjs";
import { workspaceAct, validateWorkspaceArgs, WORKSPACE_ACTIONS, WORKSPACE_SCHEMA } from "../dev-loop/gui-workspace.mjs";
import { evidenceAct, validateEvidenceArgs, EVIDENCE_ACTIONS, EVIDENCE_SCHEMA } from "../dev-loop/gui-evidence.mjs";
import { inputAct, validateInputArgs, INPUT_ACTIONS, INPUT_SCHEMA } from "../dev-loop/gui-input.mjs";

export const MCP_SCHEMA = "ae-devtools.mcp/v1";

const OBJECT = { type: "object" };
const STRING = { type: "string" };
const BOOLEAN = { type: "boolean" };

export const TOOLS = [
  {
    name: "ae_discover",
    description:
      "List executable After Effects operations with honest metadata (mutating/destructive/confirm gates, arg names, evidence levels). Registry metadata only — nothing is dispatched.",
    inputSchema: {
      ...OBJECT,
      properties: { domain: { ...STRING, description: "Optional domain filter, e.g. project-items-comps-layers" } },
      additionalProperties: false,
    },
  },
  {
    name: "ae_inspect",
    description:
      "Return one operation's schema/metadata (id, permission, mutating, destructive, requiresConfirm, args, claimed inventory members). Never executes and never opens a session.",
    inputSchema: {
      ...OBJECT,
      properties: { opId: { ...STRING, description: "Registry operation id, e.g. item.addComp" } },
      required: ["opId"],
      additionalProperties: false,
    },
  },
  {
    name: "ae_execute",
    description:
      "Dispatch a registry operation through the canonical trusted-execution path. Requires consent:\"grant\"; destructive ops also require confirmDestructive:true, render ops confirmRender:true. Default is deny — no consent argument means refusal before any session opens.",
    inputSchema: {
      ...OBJECT,
      properties: {
        opId: { ...STRING, description: "Registry operation id" },
        args: { ...OBJECT, description: "Operation arguments per ae_inspect schema", default: {} },
        consent: { ...STRING, description: 'Must be exactly "grant" to permit dispatch', enum: ["grant"] },
        confirmDestructive: { ...BOOLEAN, description: "Required true for destructive ops (e.g. project.new, item.remove)" },
        confirmRender: { ...BOOLEAN, description: "Required true for render ops (render.renderQueued)" },
      },
      required: ["opId", "consent"],
      additionalProperties: false,
    },
  },
  {
    name: "ae_verify",
    description:
      "Post-execution read-back: re-reads observable state via a read-only registry op (default read.projectSummary). Reports host-observed state — never infers success from a write outcome. Requires consent:\"grant\".",
    inputSchema: {
      ...OBJECT,
      properties: {
        readOpId: { ...STRING, description: "Read-only op id (default read.projectSummary)", default: "read.projectSummary" },
        args: { ...OBJECT, description: "Arguments for the read op", default: {} },
        consent: { ...STRING, description: 'Must be exactly "grant" to permit dispatch', enum: ["grant"] },
      },
      required: ["consent"],
      additionalProperties: false,
    },
  },
  {
    name: "ae_session",
    description:
      "Report session/API metadata: configured session kind, whether a session is open/opening/failed/closed in this server process, and the evidence level of an open session. Metadata only — never opens a session and never dispatches.",
    inputSchema: { ...OBJECT, properties: {}, additionalProperties: false },
  },
  {
    name: "ae_supervision",
    description:
      "Read the ae-a8n GUI-supervision status for a session (ae-a8n.supervision/v1 durable report): phase, observation health, pending requests, the structured needs-human request (blocking dialog, reason, options, required action, resume path) when a human must act, plus the upstream machine-readable nextActions/stateFile when the resolved ae-a8n build provides them. Read-only — never opens a session, never dispatches, never probes the GUI. Pass sessionRoot to read a specific ae-a8n session dir; otherwise the already-open session's supervision state is reported. monitor-lost/degraded/unavailable health is reported verbatim, never as healthy.",
    inputSchema: {
      ...OBJECT,
      properties: {
        sessionRoot: { ...STRING, description: "ae-a8n session directory holding supervision.json (optional; defaults to the open session's root)" },
        waitMs: { type: "number", description: "Optional bounded wait (ms) for the phase to reach waitPhases; also capped by the phase deadline. 0/absent = single read." },
        waitPhases: { type: "array", items: { ...STRING }, description: "Phases to wait for when waitMs is set (default: blocked/recovering/needs-human/quarantined)" },
      },
      additionalProperties: false,
    },
  },
  {
    name: "ae_panel",
    description:
      "Operate the ae-a8n GUI panel surface (ae.panel / ae.panelCapabilities) — identify, measure, resize, restore, capture panels by PanelLocator {title,titleMatch,role,subrole,windowNumber}, plus 'capabilities' for per-capability support. This is NOT a registry op: it never crosses runOperation/ExtendScript; ae-a8n's own panelMutationGate and UNKNOWN-hold rules apply on the host side. Requires consent:\"grant\" for every action — even read-only actions lazily open the session (which can launch AE). resize/restore additionally pass through ae-a8n's mutation gate. Returns ae-devtools.panel/v1 with status ok/unavailable/unsupported/refused/error and nextActions — PanelError codes and A8N-UNK-001 pass through verbatim; UNKNOWN outcomes are never retried.",
    inputSchema: {
      ...OBJECT,
      properties: {
        action: { ...STRING, description: "capabilities | identify | measure | resize | restore | capture", enum: [...PANEL_ACTIONS] },
        locator: {
          ...OBJECT,
          description: "PanelLocator for identify/measure/resize/restore/capture — at least one of title/titleMatch/role/subrole/windowNumber",
        },
        size: { ...OBJECT, description: "resize only: {width, height} in points" },
        consent: { ...STRING, description: 'Must be exactly "grant" to permit dispatch', enum: ["grant"] },
      },
      required: ["action", "consent"],
      additionalProperties: false,
    },
  },
  {
    name: "ae_workspace",
    description:
      "Operate the ae-a8n workspace surface (ae.workspace / ae.workspaceCapabilities) — capabilities, observe, listWorkspaces, switchTo(name), arrange(request), verifyRestore(expected). NOT a registry op: never crosses runOperation/ExtendScript; ae-a8n's workspaceMutationGate and UNKNOWN-hold rules apply host-side (switchTo permitted on the cleared menu-invoke class; arrange refuses unsupported until the drag vehicle lands). Requires consent:\"grant\" for every action — even read-only actions lazily open the session (which can launch AE). Returns ae-devtools.workspace/v1 with status ok/unavailable/unsupported/refused/error and nextActions — WorkspaceError codes and A8N-UNK-001 pass through verbatim; UNKNOWN outcomes are never retried.",
    inputSchema: {
      ...OBJECT,
      properties: {
        action: { ...STRING, description: "capabilities | observe | listWorkspaces | switchTo | arrange | verifyRestore", enum: [...WORKSPACE_ACTIONS] },
        name: { ...STRING, description: "switchTo only: workspace name from listWorkspaces" },
        request: { ...OBJECT, description: "arrange only: arrange request object per ae-a8n contract" },
        expected: { ...OBJECT, description: "verifyRestore only: expected state object (a prior observe() result)" },
        consent: { ...STRING, description: 'Must be exactly "grant" to permit dispatch', enum: ["grant"] },
      },
      required: ["action", "consent"],
      additionalProperties: false,
    },
  },
  {
    name: "ae_evidence",
    description:
      "Operate the ae-a8n GUI-evidence surface (ae.evidence / ae.record) — capabilities, document, refs, setRefs(refs), artifacts, join(requestId), discover, recordStart(scope,options), recordStop(id), recordActive. NOT a registry op: never crosses runOperation/ExtendScript; ae-a8n's §5.7 recording-authorization gate applies host-side — recordStart forwards options.authorization VERBATIM (devtools never mints or widens consent). Requires consent:\"grant\" for every action — even read-only actions lazily open the session (which can launch AE). Returns ae-devtools.evidence/v1 with status ok/unavailable/unsupported/refused/error and nextActions — RecordingError codes (incl. unauthorized) and A8N-UNK-001 pass through verbatim; UNKNOWN outcomes are never retried.",
    inputSchema: {
      ...OBJECT,
      properties: {
        action: { ...STRING, description: "capabilities | document | refs | setRefs | artifacts | join | discover | recordStart | recordStop | recordActive", enum: [...EVIDENCE_ACTIONS] },
        requestId: { ...STRING, description: "join only: the evidence envelope requestId (operations[] row / artifact operationIds)" },
        refs: { ...OBJECT, description: "setRefs only: {testId?, runId?, suite?} — caller-supplied consumer identities, echoed verbatim" },
        scope: {
          ...OBJECT,
          description: "recordStart only: CaptureScope — {kind:'display'} | {kind:'session',sessionKind} | {kind:'window',window:<PanelTarget from ae_panel identify>} | {kind:'region',frame:{x,y,width,height},parent?}",
        },
        options: {
          ...OBJECT,
          description: "recordStart only: RecordStartOptions — {maxDurationMs?, fps?, exclude?, authorization?}; authorization is the §5.7 grant {scopes:[...], sessionKinds:[...], grantedBy} passed through verbatim",
        },
        id: { ...STRING, description: "recordStop only: segment id from recordStart/recordActive" },
        consent: { ...STRING, description: 'Must be exactly "grant" to permit dispatch', enum: ["grant"] },
      },
      required: ["action", "consent"],
      additionalProperties: false,
    },
  },
  {
    name: "ae_input",
    description:
      "Operate the ae-a8n OS-input surface (ae.inputCapabilities / ae.input(locator)) — capabilities, identify, imeModeQuery, clipboardRead, compositionObserve, focus, press, keyDown, keyUp, typeSequential, typeDirect, selectAll, replace, deleteBackward, deleteForward, clipboardWrite, imeModeSelect, click, drag, scroll, hover. NOT a registry op: never crosses runOperation/ExtendScript; ae-a8n's inputMutationGate, GUI lease, three-step focus proof and §5.5 cleanup apply host-side — mutations return the InputAuditRecord verdict verbatim (a refusal is evidence, not an exception). Requires consent:\"grant\" for every action — even read-only actions lazily open the session (which can launch AE). Returns ae-devtools.input/v1 with status ok/unavailable/unsupported/refused/error and nextActions — InputError codes (incl. blocked-foreign-focus/focus-lost) and A8N-UNK-001 pass through verbatim; UNKNOWN outcomes are never retried.",
    inputSchema: {
      ...OBJECT,
      properties: {
        action: { ...STRING, description: "capabilities | identify | imeModeQuery | clipboardRead | compositionObserve | focus | press | keyDown | keyUp | typeSequential | typeDirect | selectAll | replace | deleteBackward | deleteForward | clipboardWrite | imeModeSelect | click | drag | scroll | hover", enum: [...INPUT_ACTIONS] },
        locator: {
          ...OBJECT,
          description: "PanelLocator naming the input surface — same vocabulary as ae_panel identify (title/titleMatch/role/subrole/windowNumber). Required for every action except capabilities",
        },
        args: {
          ...OBJECT,
          description: "Per-action arguments: press/keyDown/keyUp {key,modifiers?,times?}; typeSequential/typeDirect/clipboardWrite {text}; replace {text,entry?}; deleteBackward/deleteForward {count?}; imeModeSelect {mode}; click {x?,y?,button?}; drag {from:{x,y},to:{x,y}}; scroll/hover/compositionObserve options object",
        },
        consent: { ...STRING, description: 'Must be exactly "grant" to permit dispatch', enum: ["grant"] },
      },
      required: ["action", "consent"],
      additionalProperties: false,
    },
  },
];

const TOOL_NAMES = new Set(TOOLS.map((t) => t.name));

function toolResult(payload, isError = false) {
  return {
    content: [{ type: "text", text: JSON.stringify(payload, null, 2) }],
    ...(isError ? { isError: true } : {}),
  };
}

// Outcome normalization is shared with the CLI diagnostics block and
// the VSCode collector (dev-loop/outcomes.mjs, Issue #181): adapter
// `status` spellings and the failure-beats-COMPLETED rule are handled
// identically on every surface — the previous local check only looked
// at `outcome ?? status` and reported adapter-level failures as
// COMPLETED/isError:false. The `error`-field rule lives in
// failureOutcome too (Issue #196): any non-nullish value is failure
// evidence; `error: null` is not — the old local `!== undefined` patch
// produced exactly that false positive.
function isBadOutcome(result) {
  return failureOutcome(result) !== null;
}

// diagnostics/collectors.mjs is loaded lazily and only on the failure
// path: a damaged/partial install degrades to an honest "unavailable"
// diagnostics block instead of keeping the whole MCP server from
// starting (same discipline as devtools-cli/diagnostics.mjs).
let collectorsPromise = null;
function diagnosticsCollectors() {
  collectorsPromise ??= import("../diagnostics/collectors.mjs").then((m) => ({
    fromAeError: m.fromAeError,
    fromTransportOutcome: m.fromTransportOutcome,
  }));
  return collectorsPromise;
}

/**
 * Failure → canonical ae-devtools.diagnostics/v1 record for the tool
 * payload (Issue #196): the SAME recordFromExecuteResult mapping the
 * CLI evidence block and the VSCode Problems collector use, so an
 * ae_execute/ae_verify failure carries identical diagnostics.records
 * semantics on every surface. Returns null when the result is not
 * failure-shaped; an "unavailable" block when the packaged
 * diagnostics/ module cannot be loaded.
 */
async function failureDiagnostics({ result, session, requestId }) {
  const state = failureOutcome(result);
  if (state === null) return null;
  try {
    const collectors = await diagnosticsCollectors();
    // Durable supervision snapshot (Issue #408/#410): read-only consume
    // of the ae-a8n supervision contract; attached sessions get the same
    // view behind the target-identity guard — this never mutates.
    const supervision = await guardedSupervisionSnapshot(session);
    const record = recordFromExecuteResult({
      result,
      outcome: state,
      session: { kind: session.kind, pin: session.pin },
      requestId,
      supervision,
      collectors,
    });
    return record === null
      ? null
      : {
          status: "ok",
          records: [record],
          ...(supervision !== null ? { supervision } : {}),
        };
  } catch (e) {
    return { status: "unavailable", reason: String(e?.message ?? e), records: [] };
  }
}

function consentRefusal(opLabel, consent) {
  return {
    schema: MCP_SCHEMA,
    status: "refused",
    stage: "consent",
    reason: "CONSENT_NOT_GRANTED",
    detail: `${opLabel} requires consent:"grant"; got ${JSON.stringify(consent ?? null)}. Default is deny — this refusal happened before any session was opened.`,
    dispatched: false,
    evidenceLevel: "no dispatch — consent gate",
  };
}

function sessionBlock(session) {
  // meta first: session-supplied fields must not override the honest
  // top-level kind/evidenceLevel (Issue #226). `policy` is the
  // session-imposed dispatch scope (Issue #366) — attached sessions
  // record exactly which mutating ops were granted at open time.
  return {
    ...(session.meta ?? {}),
    kind: session.kind,
    evidenceLevel: session.evidenceLevel,
    policy: session.policy ?? null,
  };
}

let requestCounter = 0;

/**
 * @param {string} name — tool name
 * @param {object} args — tool arguments
 * @param {{getSession: () => Promise<object>,
 *   onRequestEvent?: (ev:{requestId:string,method:string|null,event:string})=>*}} ctx
 *   — lazy session accessor; only ae_execute/ae_verify (and only after
 *   the consent pre-gate passes) call it, so discover/inspect/denied
 *   calls never open a session. `onRequestEvent` is an optional sink
 *   for run-guard request lifecycle events (Issue #198); surfaces
 *   without a marker simply omit it.
 */
export async function callTool(name, args = {}, ctx = {}) {
  if (!TOOL_NAMES.has(name)) {
    return toolResult({ schema: MCP_SCHEMA, error: `unknown tool '${name}'`, knownTools: [...TOOL_NAMES] }, true);
  }
  if (args === null || typeof args !== "object" || Array.isArray(args)) {
    return toolResult({ schema: MCP_SCHEMA, error: "arguments must be a JSON object" }, true);
  }

  switch (name) {
    case "ae_discover": {
      const d = discover({ domain: typeof args.domain === "string" ? args.domain : null });
      return toolResult({
        schema: MCP_SCHEMA,
        evidenceLevel: "registry metadata — no dispatch",
        ...d,
      });
    }
    case "ae_inspect": {
      if (typeof args.opId !== "string" || args.opId.length === 0) {
        return toolResult({ schema: MCP_SCHEMA, error: "ae_inspect requires arguments.opId (string)" }, true);
      }
      const i = inspect(args.opId);
      return toolResult({
        schema: MCP_SCHEMA,
        evidenceLevel: "metadata only — nothing executed",
        ...i,
      });
    }
    case "ae_execute": {
      if (typeof args.opId !== "string" || args.opId.length === 0) {
        return toolResult({ schema: MCP_SCHEMA, error: "ae_execute requires arguments.opId (string)" }, true);
      }
      if (args.consent !== "grant") {
        return toolResult(consentRefusal(`ae_execute('${args.opId}')`, args.consent), true);
      }
      const session = await ctx.getSession();
      // consent === "grant" was verified before the session opened; the
      // provider exists because runOperation requires one for EVERY
      // dispatch — it is not an approval of its own.
      const requestId = `req-mcp-${++requestCounter}`;
      // Request lifecycle → run-guard marker when the surface keeps one
      // (a8n sessions, Issue #198). "timeout" is recorded only for a
      // wire UNKNOWN outcome — the same recoverable-state rule the CLI
      // uses; these events are residue visibility, never authority.
      ctx.onRequestEvent?.({ requestId, method: args.opId, event: "dispatched" });
      const result = await execute({
        opId: args.opId,
        args: args.args ?? {},
        runner: session.runner,
        pin: session.pin,
        projectIdentity: session.hostProjectGuard ?? "mcp-devtools",
        hostProjectGuard: session.hostProjectGuard ?? null,
        hostProjectGuardRequired: session.hostProjectGuardRequired === true,
        consentProvider: async () => ({ approved: true }),
        consentAudit: ctx.consentAudit ?? null,
        trustedScriptOptIn: true,
        scriptProvenance: "mcp-server",
        requestId,
        sessionPolicy: session.policy ?? null,
        // Attached-session target re-validation (Issue #366).
        targetGuard: session.targetGuard ?? null,
        confirmDestructive: args.confirmDestructive === true,
        confirmRender: args.confirmRender === true,
      });
      ctx.onRequestEvent?.({
        requestId, method: args.opId,
        event: isUnknownOutcome(result) ? "timeout" : "resolved",
      });
      const diagnostics = await failureDiagnostics({ result, session, requestId });
      // Attached-session GUI observation (Issue #454): the durable
      // supervision contract cannot see the attached host's windows —
      // ae.guiState() is the read-only census. Annotation only, never a
      // dispatch gate; null for non-attached/no-guiState sessions.
      const guiObservation = await attachedGuiObservation(session);
      return toolResult({
        schema: MCP_SCHEMA,
        session: sessionBlock(session),
        outcome: normalizedOutcome(result),
        result,
        ...(diagnostics !== null ? { diagnostics } : {}),
        ...(guiObservation !== null ? { guiObservation } : {}),
      }, isBadOutcome(result));
    }
    case "ae_verify": {
      if (args.consent !== "grant") {
        return toolResult(consentRefusal("ae_verify", args.consent), true);
      }
      const session = await ctx.getSession();
      const readOpId = typeof args.readOpId === "string" && args.readOpId.length > 0 ? args.readOpId : "read.projectSummary";
      const requestId = `req-mcp-${++requestCounter}`;
      ctx.onRequestEvent?.({ requestId, method: readOpId, event: "dispatched" });
      const result = await verify({
        readOpId,
        readArgs: args.args ?? {},
        runner: session.runner,
        pin: session.pin,
        projectIdentity: session.hostProjectGuard ?? "mcp-devtools",
        hostProjectGuard: session.hostProjectGuard ?? null,
        hostProjectGuardRequired: session.hostProjectGuardRequired === true,
        consentProvider: async () => ({ approved: true }),
        consentAudit: ctx.consentAudit ?? null,
        trustedScriptOptIn: true,
        scriptProvenance: "mcp-server",
        requestId,
      });
      ctx.onRequestEvent?.({
        requestId, method: readOpId,
        event: isUnknownOutcome(result) ? "timeout" : "resolved",
      });
      const diagnostics = await failureDiagnostics({ result, session, requestId });
      const guiObservation = await attachedGuiObservation(session);
      return toolResult({
        schema: MCP_SCHEMA,
        session: sessionBlock(session),
        outcome: normalizedOutcome(result),
        result,
        ...(diagnostics !== null ? { diagnostics } : {}),
        ...(guiObservation !== null ? { guiObservation } : {}),
      }, isBadOutcome(result));
    }
    case "ae_session": {
      const peek = typeof ctx.peekSession === "function" ? ctx.peekSession() : {};
      const openSession = peek.session ?? null;
      // Additive supervision snapshot (Issue #409/#410): when a session
      // is already open its durable ae-a8n supervision state rides
      // along — the same report ae_supervision returns, behind the
      // attached-target guard. Absent when no session is open or the
      // session has no ae-a8n root (fake). Read-only.
      const sup = openSession !== null ? await guardedSupervisionSnapshot(openSession) : null;
      return toolResult({
        schema: MCP_SCHEMA,
        evidenceLevel: "metadata only — this call never opens a session",
        ...sessionStatus({
          session: openSession,
          sessionKind: ctx.sessionKind ?? null,
          opening: peek.opening === true,
          failed: peek.failed === true,
        }),
        ...(sup !== null ? { supervision: sup } : {}),
        api: { mcp: MCP_SCHEMA, devLoop: DEVLOOP_SCHEMA },
      });
    }
    case "ae_supervision": {
      // Read-only durable supervision status (Issue #409). Resolution:
      // explicit args.sessionRoot wins; otherwise the ALREADY-OPEN
      // session's root is used — this tool never opens a session, so a
      // closed server reports an honest unavailable, not a fabricated
      // state. Attached sessions get the identical read-only view.
      const peek = typeof ctx.peekSession === "function" ? ctx.peekSession() : {};
      const openSession = peek.session ?? null;
      const explicitRoot = typeof args.sessionRoot === "string" && args.sessionRoot.length > 0
        ? args.sessionRoot
        : null;
      const dir = explicitRoot ?? (openSession !== null ? sessionDirFor(openSession) : null);
      const waitMs = Number.isFinite(Number(args.waitMs)) && Number(args.waitMs) > 0
        ? Number(args.waitMs)
        : 0;
      const phases = Array.isArray(args.waitPhases)
        ? args.waitPhases.filter((p) => typeof p === "string" && p.length > 0)
        : null;
      // Issue #433: the durable-state decode delegates to the resolved
      // ae-a8n build's supervisionReport — the ONLY implementation since
      // the ADR-0018 removal release (Issue #434). Session-bound reads
      // use the module the session itself resolved (it may differ from
      // the npm pin under --ae-a8n-root); dir-addressed reads resolve
      // lazily through the server — never opening a session — and a
      // missing/failed resolution yields an honest unavailable report.
      const supMod = (openSession !== null && explicitRoot === null
        ? aeA8nModuleFor(openSession)
        : null) ?? (typeof ctx.resolveSupervisionModule === "function"
        ? await ctx.resolveSupervisionModule()
        : null);
      let snapshot = null;
      let wait = null;
      if (dir !== null) {
        // Attached sessions (Issue #410): the durable state file is only
        // served while the session's target identity re-validates —
        // checked before AND after any bounded wait, so a session
        // change / PID reuse / second instance mid-wait fails closed.
        const guardCheck = async () =>
          openSession !== null && explicitRoot === null
            ? attachedTargetGuardVerdict(openSession)
            : { ok: true, code: null, detail: null };
        const before = await guardCheck();
        if (!before.ok) {
          snapshot = {
            status: "unavailable",
            source: "target-guard",
            code: before.code,
            reason: `attached target re-validation failed (${before.code}): ${before.detail} — the durable supervision state may describe a different After Effects instance`,
            readAt: new Date().toISOString(),
          };
        } else if (waitMs > 0) {
          const outcome = await awaitSupervisionPhaseForDir(dir, {
            timeoutMs: waitMs,
            phases: phases !== null && phases.length > 0 ? phases : undefined,
            aeA8n: supMod,
          });
          const after = await guardCheck();
          snapshot = after.ok ? outcome.snapshot : {
            status: "unavailable",
            source: "target-guard",
            code: after.code,
            reason: `attached target re-validation failed after wait (${after.code}): ${after.detail}`,
            readAt: new Date().toISOString(),
          };
          wait = { timeoutMs: waitMs, timedOut: outcome.timedOut, deadlineExceeded: outcome.deadlineExceeded };
        } else if (openSession !== null && explicitRoot === null) {
          // Session-bound read goes through the guarded snapshot so the
          // report is only served for a proven attached target.
          snapshot = await guardedSupervisionSnapshot(openSession);
        } else {
          snapshot = supervisionSnapshotForDir(dir, { aeA8n: supMod });
        }
      }
      return toolResult({
        schema: MCP_SCHEMA,
        evidenceLevel: "read-only durable state — no session opened, nothing dispatched",
        resolvedFrom: explicitRoot !== null ? "sessionRoot" : openSession !== null ? "open-session" : null,
        ...(openSession !== null ? { session: sessionBlock(openSession) } : {}),
        supervision: snapshot ?? {
          status: "unavailable",
          source: null,
          reason: explicitRoot === null && openSession === null
            ? "no session is open in this server and no sessionRoot was given; pass sessionRoot to read a specific ae-a8n session dir"
            : "the resolved session has no ae-a8n supervision state",
          readAt: new Date().toISOString(),
        },
        ...(wait !== null ? { wait } : {}),
      });
    }
    case "ae_panel": {
      if (args.consent !== "grant") {
        return toolResult(consentRefusal(`ae_panel('${args.action ?? "?"}')`, args.consent), true);
      }
      // Validate action input BEFORE getSession — a malformed locator
      // must never open/launch a session just to discover a usage error.
      let validated;
      try {
        validated = validatePanelArgs(typeof args.action === "string" ? args.action : "", {
          locator: args.locator,
          size: args.size,
        });
      } catch (error) {
        return toolResult({ schema: MCP_SCHEMA, error: String(error?.message ?? error) }, true);
      }
      const session = await ctx.getSession();
      const payload = await panelAct(session, {
        action: args.action,
        locator: validated.locator,
        size: validated.size,
      });
      return toolResult({
        schema: MCP_SCHEMA,
        session: sessionBlock(session),
        panel: { schema: PANEL_SCHEMA, ...payload },
      }, payload.status !== "ok");
    }
    case "ae_workspace": {
      if (args.consent !== "grant") {
        return toolResult(consentRefusal(`ae_workspace('${args.action ?? "?"}')`, args.consent), true);
      }
      // Validate action input BEFORE getSession — malformed args must
      // never open/launch a session just to discover a usage error.
      let validated;
      try {
        validated = validateWorkspaceArgs(typeof args.action === "string" ? args.action : "", {
          name: args.name,
          request: args.request,
          expected: args.expected,
        });
      } catch (error) {
        return toolResult({ schema: MCP_SCHEMA, error: String(error?.message ?? error) }, true);
      }
      const session = await ctx.getSession();
      const payload = await workspaceAct(session, {
        action: args.action,
        ...validated,
      });
      return toolResult({
        schema: MCP_SCHEMA,
        session: sessionBlock(session),
        workspace: { schema: WORKSPACE_SCHEMA, ...payload },
      }, payload.status !== "ok");
    }
    case "ae_evidence": {
      if (args.consent !== "grant") {
        return toolResult(consentRefusal(`ae_evidence('${args.action ?? "?"}')`, args.consent), true);
      }
      // Validate action input BEFORE getSession — malformed args must
      // never open/launch a session just to discover a usage error.
      let validated;
      try {
        validated = validateEvidenceArgs(typeof args.action === "string" ? args.action : "", {
          requestId: args.requestId,
          refs: args.refs,
          scope: args.scope,
          options: args.options,
          id: args.id,
        });
      } catch (error) {
        return toolResult({ schema: MCP_SCHEMA, error: String(error?.message ?? error) }, true);
      }
      const session = await ctx.getSession();
      const payload = await evidenceAct(session, {
        action: args.action,
        ...validated,
      });
      return toolResult({
        schema: MCP_SCHEMA,
        session: sessionBlock(session),
        evidence: { schema: EVIDENCE_SCHEMA, ...payload },
      }, payload.status !== "ok");
    }
    case "ae_input": {
      if (args.consent !== "grant") {
        return toolResult(consentRefusal(`ae_input('${args.action ?? "?"}')`, args.consent), true);
      }
      // Validate action input BEFORE getSession — malformed args must
      // never open/launch a session just to discover a usage error.
      let validated;
      try {
        validated = validateInputArgs(typeof args.action === "string" ? args.action : "", {
          locator: args.locator,
          args: args.args,
        });
      } catch (error) {
        return toolResult({ schema: MCP_SCHEMA, error: String(error?.message ?? error) }, true);
      }
      const session = await ctx.getSession();
      const payload = await inputAct(session, {
        action: args.action,
        ...validated,
      });
      return toolResult({
        schema: MCP_SCHEMA,
        session: sessionBlock(session),
        input: { schema: INPUT_SCHEMA, ...payload },
      }, payload.status !== "ok");
    }
    default:
      return toolResult({ schema: MCP_SCHEMA, error: `unhandled tool '${name}'` }, true);
  }
}
