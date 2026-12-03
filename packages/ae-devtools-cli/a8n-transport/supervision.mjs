/**
 * supervision.mjs — ae-a8n GUI-supervision contract consumer (Issue #408,
 * Epic #407; ae-a8n specs/gui-supervision/spec.md, schema
 * `ae-a8n.supervision/v1`).
 *
 * This module is the ONE place ae-devtools reads the durable supervision
 * state ae-a8n's monitor publishes. Consumers (recovery-orchestrator,
 * dev-loop, devtools-cli, MCP, VSCode) NEVER implement their own GUI
 * probing, dialog pressing or recovery policy — they read this contract
 * and map it onto their own verdict/surface vocabulary.
 *
 * Read path (spec §Durable shared state, US6):
 *
 *   <sessionDir>/supervision.json       — the state document, atomic-published
 *   <sessionDir>/monitor.lease.json     — the monitor lease record
 *
 * `sessionDir` is the ae-a8n session root (`slice.sessionRoot` for a8n
 * sessions).
 *
 * ADR-0018 removal release (Issue #434 / #425 T003): the decode, schema
 * validation, heartbeat health re-evaluation and report assembly are
 * DELEGATED to the resolved ae-a8n build's `supervisionReport` export —
 * `supervisionReportFor(mod, dir, options)` requires it. ae-a8n 0.7.0+
 * is the pinned minimum and returns the same `ae-a8n.supervision/v1`
 * report contract plus `stateFile`/`nextActions` additively. There is
 * no local decoder left: a build that does not export
 * `supervisionReport` (pre-contract `--ae-a8n-root`, unresolvable
 * install) yields an honest `unavailable` report — never a fabricated
 * healthy one, and never a silent fallback to a second implementation.
 * `supportsSupervisionApi(mod)` reports whether a resolved build offers
 * the contract.
 *
 * `waitForSupervisionPhase` remains a LOCAL bounded-wait adapter: the
 * upstream `waitForSupervisionPhase` does not bind waits to the phase
 * `deadline` recorded in the state document, so the phase-deadline
 * arithmetic stays here while every per-poll read delegates (per
 * ADR-0018 §D2/D5-1). It is the single sanctioned local supervision
 * primitive.
 *
 * Honesty rules (inherited from the upstream report contract):
 *
 *   - absent / corrupt / future-version state is `unavailable`, never a
 *     fabricated healthy report;
 *   - the stored `observationHealth` is re-evaluated against the monitor
 *     heartbeat clock at read time — a stale heartbeat is `monitor-lost`
 *     regardless of what the document claims;
 *   - `monitor-lost` / `degraded` / `unavailable` health is NEVER folded
 *     into "healthy" by the verdict mapping below.
 */
import { join } from "node:path";

export const SUPERVISION_SCHEMA_VERSION = "ae-a8n.supervision/v1";
export const SUPERVISION_STATE_FILE = "supervision.json";

export function supervisionStatePath(sessionDir) {
  return join(sessionDir, SUPERVISION_STATE_FILE);
}

// ------------------------------------------------------------ assessment

/**
 * Compact, surface-safe snapshot of a supervision report for embedding
 * in evidence/diagnostics payloads. Keeps the honesty axes (status,
 * source, phase, health) and the structured human request; drops only
 * fields consumers never act on (full history, raw evidence refs stay).
 * Returns null for a null/undefined report.
 */
export function supervisionSnapshot(report) {
  if (report === null || report === undefined || typeof report !== "object") return null;
  if (report.status !== "observed") {
    return {
      status: "unavailable",
      source: report.source ?? null,
      reason: typeof report.reason === "string" ? report.reason : null,
      // ae-a8n 0.7.0+ reports name the attempted state file and the
      // machine-readable next actions even when the read failed
      // (Issue #433); builds predating the contract omit both — null
      // here means "the report did not carry them", never "none owed".
      stateFile: typeof report.stateFile === "string" ? report.stateFile : null,
      nextActions: Array.isArray(report.nextActions) ? report.nextActions : null,
      readAt: report.readAt ?? null,
    };
  }
  const doc = report.doc;
  return {
    status: "observed",
    source: report.source ?? "state",
    schemaVersion: doc.schemaVersion ?? SUPERVISION_SCHEMA_VERSION,
    phase: doc.phase ?? null,
    health: report.health ?? doc.observationHealth ?? null,
    healthDetail: report.healthDetail ?? null,
    blocking: doc.blocking ?? null,
    pendingRequests: Array.isArray(doc.pendingRequests) ? doc.pendingRequests : [],
    deadline: doc.deadline ?? null,
    enteredAt: doc.enteredAt ?? null,
    updatedAt: doc.updatedAt ?? null,
    monitor: doc.monitor ?? null,
    needsHuman: needsHumanInfo(report),
    stateFile: typeof report.stateFile === "string" ? report.stateFile : null,
    nextActions: Array.isArray(report.nextActions) ? report.nextActions : null,
    readAt: report.readAt ?? null,
  };
}

/**
 * Structured human-escalation payload (spec US4): what is blocking, why
 * automation stopped, the choices the human has, and how to resume.
 * Returns null unless the phase actually requires a human
 * (`needs-human` or `quarantined`).
 *
 * `options` lists the button labels the blocking windows expose — they
 * are the measured choices a human may take, not automation permissions.
 * `requiredAction` and `resumePath` are guidance text; consumers must
 * surface them verbatim rather than re-deriving policy.
 */
export function needsHumanInfo(report) {
  if (report === null || report === undefined || report.status !== "observed") return null;
  const doc = report.doc;
  if (doc.phase !== "needs-human" && doc.phase !== "quarantined") return null;
  const blocking = doc.blocking ?? null;
  const windows = (blocking?.windows ?? []).filter((w) => w.blocking === true);
  const dialogs = windows.map((w) => ({
    title: w.title ?? "",
    role: w.role ?? "",
    subrole: w.subrole ?? null,
    tier: w.tier ?? "unknown",
    dialogClass: w.dialogClass ?? null,
    code: w.code ?? null,
    buttons: Array.isArray(w.buttons) ? [...w.buttons] : [],
    texts: Array.isArray(w.texts) ? [...w.texts] : [],
  }));
  const options = [...new Set(dialogs.flatMap((d) => d.buttons))];
  const what =
    dialogs.length > 0
      ? dialogs.map((d) => (d.title !== "" ? d.title : `${d.role}${d.dialogClass ? ` (${d.dialogClass})` : ""}`)).join(", ")
      : (blocking?.detail ?? `supervision phase '${doc.phase}'`);
  return {
    phase: doc.phase,
    reason: blocking?.detail ?? `After Effects supervision is '${doc.phase}'`,
    host: blocking?.host ?? null,
    dialogs,
    options,
    requiredAction:
      doc.phase === "quarantined"
        ? "Inspect the After Effects window and resolve the blocking state manually; automation will not press unmeasured dialogs."
        : "A human decision is required in the After Effects window; automation is paused, not failed.",
    resumePath:
      "Resolve the dialog/state in After Effects, then re-read supervision status " +
      "(ae-devtools supervision status / ae-a8n supervise status) — the session resumes when the monitor observes recovery.",
    deadline: doc.deadline ?? null,
    enteredAt: doc.enteredAt ?? null,
    evidence: Array.isArray(doc.evidence) ? [...doc.evidence] : [],
    readAt: report.readAt ?? null,
  };
}

// ------------------------------------------------------------ verdict mapping

/**
 * Supervision health/phase → recovery-orchestrator verdict escalation
 * (Issue #408). Returns one of:
 *
 *   "unknown"      — observation cannot be trusted (corrupt state,
 *                    monitor-lost, unavailable health). NEVER clean.
 *   "quarantined"  — phase quarantined or needs-human: a structured
 *                    stop; a human must act. needsHumanInfo() carries
 *                    the dialog/reason/options/resume detail.
 *   "await-original" — phase blocked/recovering: the affected request
 *                    may still complete; wait within the phase
 *                    deadline, never resend.
 *   null           — no escalation (running/resumed with ok/degraded
 *                    health, or no supervision state at all — "absent"
 *                    is honest non-applicability, not a verdict).
 *
 * `degraded` health deliberately does NOT escalate: the monitor still
 * reports, so the phase is evidence — but it is recorded on the
 * snapshot and must never be read as "healthy" by callers.
 */
export function supervisionEscalation(report) {
  if (report === null || report === undefined || typeof report !== "object") return null;
  if (report.status !== "observed") {
    // Corrupt state cannot be classified — unknown, never clean.
    // "absent" means supervision never ran for this session dir: honest
    // non-applicability, not a failure and not a healthy claim.
    return report.source === "corrupt" ? "unknown" : null;
  }
  const health = report.health ?? report.doc?.observationHealth ?? null;
  if (health === "monitor-lost" || health === "unavailable") return "unknown";
  const phase = report.doc?.phase ?? null;
  if (phase === "quarantined" || phase === "needs-human") return "quarantined";
  if (phase === "blocked" || phase === "recovering") return "await-original";
  return null;
}

/**
 * Whether a supervision report forbids a "clean" verdict: observation
 * health is not ok, or the phase still records an unresolved blocking
 * state. Used by verify-exit style acceptance where "clean" asserts the
 * GUI is provably unobstructed.
 */
export function supervisionBlocksClean(report) {
  if (report === null || report === undefined || report.status !== "observed") {
    // Absent supervision cannot disprove cleanliness either way — the
    // caller's other evidence channels decide. Corrupt state, however,
    // means the GUI state is unclassifiable: not clean.
    return report?.source === "corrupt";
  }
  const health = report.health ?? report.doc?.observationHealth ?? null;
  if (health !== "ok") return true;
  const phase = report.doc?.phase ?? null;
  return phase !== "running" && phase !== "resumed";
}

/**
 * Pick the stricter of an existing verdict and a supervision escalation.
 * Ordering (most severe first): unknown > quarantined > refused >
 * residue > await-original > clean/crash-*. Supervision can only ever
 * escalate — it never downgrades a verdict the recovery path earned.
 */
const VERDICT_SEVERITY = {
  unknown: 60,
  quarantined: 50,
  "crash-suspect": 45,
  "crash-verified": 40,
  "crash-unconfirmed": 35,
  residue: 30,
  refused: 20,
  "await-original": 10,
  clean: 0,
};

export function stricterVerdict(base, escalation) {
  if (escalation === null || escalation === undefined) return base;
  const a = VERDICT_SEVERITY[base] ?? 0;
  const b = VERDICT_SEVERITY[escalation] ?? 0;
  return b > a ? escalation : base;
}

// ------------------------------------------------------------ session wiring

/**
 * The session directory a devtools session's supervision state lives
 * in. `slice` is the raw openSliceSession/openAttachedSliceSession
 * result (a8n-transport/session-open.mjs keeps it internal); the
 * stripped session may also carry `sessionRoot` directly.
 */
export function sessionDirFor(session) {
  const root = session?.slice?.sessionRoot ?? session?.sessionRoot ?? null;
  return typeof root === "string" && root.length > 0 ? root : null;
}

/**
 * The resolved ae-a8n module namespace a session was opened against
 * (Issue #433 / ADR-0018 §D2): openSliceSession/openAttachedSliceSession
 * expose it as `slice.aeA8nModule`; surfaces may also attach it at the
 * top level. Null for fake sessions and for sessions opened before the
 * field existed — callers treat null as "no upstream API to prefer".
 */
export function aeA8nModuleFor(session) {
  const mod = session?.aeA8nModule ?? session?.slice?.aeA8nModule ?? null;
  return mod !== null && typeof mod === "object" ? mod : null;
}

/**
 * Whether a resolved ae-a8n module exports the supervision API
 * (`supervisionReport`, ae-a8n #287; stateFile/nextActions additively
 * from 0.7.0). This is now a HARD requirement for reads, not a
 * preference: ADR-0018's removal release deleted the local decoder, so
 * a build without the export cannot serve supervision state at all.
 */
export function supportsSupervisionApi(mod) {
  return (
    mod !== null &&
    typeof mod === "object" &&
    typeof mod.supervisionReport === "function"
  );
}

/**
 * Delegated supervision read (Issue #433 / ADR-0018 §D2 "委譲"; local
 * port removed in the #434 removal release): the resolved ae-a8n
 * build's `supervisionReport` is the ONLY implementation — same
 * `(sessionDir, {now, monitorTtlMs})` call shape, same
 * `ae-a8n.supervision/v1` report contract.
 *
 * A module that lacks the export (pre-contract `--ae-a8n-root` build,
 * failed resolution, synthetic session) gets an honest `unavailable`
 * report — source "unsupported" — rather than a fabricated state or a
 * second decoder. `supervisionEscalation` maps it to no escalation
 * (honest non-applicability), and surfaces report it as unavailable.
 */
export function supervisionReportFor(mod, sessionDir, options = {}) {
  if (supportsSupervisionApi(mod)) {
    return mod.supervisionReport(sessionDir, options);
  }
  const now = options.now ?? new Date();
  return {
    status: "unavailable",
    source: "unsupported",
    reason:
      "the resolved ae-a8n build does not export supervisionReport; " +
      "supervision reads require ae-a8n >= 0.7.0 (or a --ae-a8n-root " +
      "build providing the supervision contract)",
    stateFile: supervisionStatePath(sessionDir),
    nextActions: null,
    readAt: now instanceof Date ? now.toISOString() : new Date().toISOString(),
  };
}

/**
 * Read the supervision report for an open dev-loop session. Returns
 * null when the session has no ae-a8n session root (fake sessions) —
 * callers treat null as "supervision not applicable", which is honest:
 * a fake host has no GUI to supervise.
 *
 * Read-only by construction: this only reads files ae-a8n's monitor
 * published via the upstream export. It never starts a monitor, never
 * takes a lease, never touches After Effects — safe for attached
 * sessions (Issue #410).
 */
export function supervisionForSession(session, options = {}) {
  const dir = sessionDirFor(session);
  if (dir === null) return null;
  return supervisionReportFor(aeA8nModuleFor(session), dir, options);
}

/**
 * Bounded wait for a supervision phase transition (Issue #408:
 * "eliminate indefinite waits"). Polls the durable state file — never
 * AE — until `phases` includes the current phase, `timeoutMs` elapses,
 * or the document's own phase `deadline` passes, whichever is first.
 * The wait is ALWAYS bounded: a missing deadline does not extend it.
 *
 * This is the ONE local supervision primitive kept by ADR-0018: the
 * upstream `waitForSupervisionPhase` does not bind waits to the phase
 * deadline, so the deadline arithmetic stays here. Every per-poll read
 * still delegates to the resolved module's `supervisionReport`.
 *
 * @param {object} [options.aeA8n] resolved ae-a8n module namespace —
 *   its `supervisionReport` performs each poll read; absent or
 *   pre-contract → every poll reports `unavailable` and the wait ends
 *   at `timeoutMs` (bounded, honest).
 * @returns {Promise<{timedOut:boolean, deadlineExceeded:boolean, report:object}>}
 */
export async function waitForSupervisionPhase(sessionDir, {
  phases = null,
  timeoutMs = 10_000,
  intervalMs = 250,
  now = () => new Date(),
  sleep = (ms) => new Promise((r) => setTimeout(r, ms)),
  aeA8n = null,
} = {}) {
  const started = now().getTime();
  const cap = Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : 10_000;
  const poll = Number.isFinite(intervalMs) && intervalMs > 0 ? intervalMs : 250;
  const wanted = Array.isArray(phases) ? new Set(phases) : null;
  const read = () => supervisionReportFor(aeA8n, sessionDir, { now: now() });
  let last = read();
  for (;;) {
    const phase = last.status === "observed" ? last.doc.phase : null;
    if (wanted === null || (phase !== null && wanted.has(phase))) {
      return { timedOut: false, deadlineExceeded: false, report: last };
    }
    const elapsed = now().getTime() - started;
    // The phase deadline bounds the wait even when timeoutMs is larger.
    const docDeadline = last.status === "observed" && typeof last.doc.deadline === "string"
      ? Date.parse(last.doc.deadline)
      : null;
    const deadlineExceeded = docDeadline !== null && !Number.isNaN(docDeadline) && now().getTime() >= docDeadline;
    if (elapsed >= cap || deadlineExceeded) {
      return { timedOut: elapsed >= cap && !deadlineExceeded, deadlineExceeded, report: last };
    }
    await sleep(Math.min(poll, cap - elapsed));
    last = read();
  }
}
