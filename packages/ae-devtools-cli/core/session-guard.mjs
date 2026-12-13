/**
 * session-guard.mjs — run markers + external reaper for the devtools CLI
 * (Issue #54).
 *
 * Problem this solves: `cli.mjs` used to call `process.exit()` from inside
 * `out()`, which bypassed `finally { session.close() }` and could leave an
 * owned After Effects running with no owner. Even with cleanup fixed, a
 * runner that is SIGKILLed or crashes cannot clean up after itself — so
 * every execute/verify run leaves a marker file that an external observer
 * (a later `doctor`/`reap` invocation, a human, ae-a8n #108's adopt path)
 * can use to find the residue.
 *
 * Marker lifecycle (statuses actually written today):
 *   beginRun()          — before session open (status "opening")
 *   markSession()       — after open (status "open"), records ownership
 *   endRun("closed")    — clean close: marker removed
 *   endRun("close-failed"|"open-failed") — marker kept, status set
 *
 * `surface` (Issue #198): which dev-loop surface owns the run —
 * "cli" (core/cli.mjs), "mcp" (mcp-server), "vscode"
 * (vscode-extension). Non-CLI surfaces record markers for residue
 * visibility ONLY: they never call noteSessionProcess, so
 * session.process/attestation stays absent and reap/recover keep
 * refusing those markers (fail-closed).
 *
 *   Dead vocabulary note (Issue #196 inventory): "interrupted" and
 *   "error" were documented here historically but no writer ever
 *   emits them — a hard-killed runner simply leaves status "open".
 *   recovery-orchestrator/engine.mjs accepts a WIDER status list
 *   on its own side ("closed","corrupt","open-failed","interrupted",
 *   "error","close-failed"); trimming that list is owned by the
 *   recovery-orchestrator workstream, not this file.
 *
 * Reap rules (fail-closed, mirrors ae-a8n ownership semantics):
 *   - runner liveness "alive"    → refuse (the owner may still clean up)
 *   - runner liveness "unknown"  → refuse (unproven is never dead —
 *     reap/authorize require PROOF, not the absence of contradiction)
 *   - runner pid dead + pid reuse → refuse unless start-time evidence matches
 *   - ownership.kind !== "owned"  → report only, NEVER quit (attached/unknown
 *     hosts belong to someone else; ae-a8n pendingLaunch stays provenance)
 *   - owned + exactly one AE process under the recorded install dir
 *                               → graceful quit delegated to ae-a8n's
 *                                 AfterEffects.terminate (#434), verified
 *                                 by upstream census — never a
 *                                 marker-interpolated AppleScript
 *
 * This is an experiment-level reaper. The durable adopt/resume contract is
 * ae-a8n #108; GUI/modal classification is ae-a8n #109.
 */
import { execFile, execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync,
  rmSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
const HERE = dirname(fileURLToPath(import.meta.url));

export const GUARD_SCHEMA = "ae-devtools.cli.run-guard/v1";
/**
 * Canonical provenance marker for `session.process.attestation.source`.
 * The value is recorded by devtools-cli's a8n session opener from the LIVE
 * ae-a8n session object (`AfterEffects.recoveryTarget()` +
 * `ownership()`); recovery authorization and reap refuse markers that do
 * not carry it, so a self-declared JSON cannot mint GUI-change authority.
 */
export const ATTESTATION_SOURCE = "ae-a8n:AfterEffects.recoveryTarget()";
// Env override exists for tests; production runs always use the tmpdir
// default so markers are visible to ANY later CLI invocation (that is the
// point of an external reaper).
export const RUNS_DIR = process.env.AE_DEVTOOLS_CLI_RUNS_DIR
  ?? join(tmpdir(), "ae-devtools-cli-runs");

/** Run ids are `run-<timestamp>-<rand>` from beginRun(); anything else is
 *  not a marker we own and must never reach a path join (Issue #227). */
export const RUN_ID_RE = /^run-[A-Za-z0-9-]+$/;

/**
 * Tri-state pid liveness — the canonical judgment (Issue #423).
 *
 *   "alive"   — kill(pid, 0) succeeded, or failed with EPERM: the process
 *               exists (EPERM means it is not ours to signal, but it is
 *               provably there).
 *   "dead"    — kill(pid, 0) failed with ESRCH: the ONE errno that proves
 *               no such process exists.
 *   "unknown" — EVERYTHING else: an unexpected errno (EINVAL, …), a
 *               thrown non-errno, an invalid pid argument. Liveness is
 *               unproven and must never be read as either alive or dead.
 *
 * This deliberately differs from BOTH previous local readings:
 * ae-a8n's defaultPidAlive treats every non-ESRCH error as alive
 * ("alive unless proven dead" — safe for lease inspection, but it can
 * never prove death); the old pidAlive here treated every non-EPERM
 * error as dead ("dead unless proven alive" — UNSAFE for reap, where a
 * probe failure could be mistaken for a dead runner and authorize a
 * quit). alive/dead/unknown are three distinct states; consumers pick
 * the proof they require:
 *
 *   - reap / verify-exit need DEATH proof  → proceed only on "dead"
 *   - recover authorization needs ALIVE proof → proceed only on "alive"
 *   - anything else                          → refuse / report unknown
 */
export function pidLiveness(pid, kill = process.kill.bind(process)) {
  if (!Number.isInteger(pid) || pid <= 0) return "unknown";
  try {
    kill(pid, 0);
    return "alive";
  } catch (e) {
    if (e?.code === "EPERM") return "alive";
    if (e?.code === "ESRCH") return "dead";
    return "unknown";
  }
}

/**
 * Boolean view of pidLiveness: true ONLY when liveness is proven "alive".
 * Kept for callers that only need the alive proof (session confirmation,
 * ae-a8n lease probe fallback). Callers that require death proof must use
 * pidLiveness — `false` here conflates "dead" and "unknown".
 */
export function pidAlive(pid, kill = process.kill.bind(process)) {
  return pidLiveness(pid, kill) === "alive";
}

/**
 * Normalize an injected liveness probe result. Probes may return the
 * tri-state string ("alive"|"dead"|"unknown", preferred) or a legacy
 * boolean (true = alive, false = dead — a boolean cannot express
 * "unknown", so legacy injectors keep their historical meaning).
 */
export function livenessValue(probeResult) {
  if (probeResult === "alive" || probeResult === "dead" || probeResult === "unknown") return probeResult;
  if (probeResult === true) return "alive";
  if (probeResult === false) return "dead";
  // Anything else — null, undefined, numbers, arbitrary objects — is not
  // a liveness answer at all: "unknown", never a guessed state.
  return "unknown";
}

/** Raw `ps lstart` string for pid-reuse detection; null when unreadable. */
export function processStartStamp(pid, exec = execFileAsync) {
  return exec("ps", ["-o", "lstart=", "-p", String(pid)], { timeout: 5_000 })
    .then(({ stdout }) => (stdout ?? "").trim() || null)
    .catch(() => null);
}

/**
 * Synchronous variant of processStartStamp for callers that cannot
 * await (recovery-orchestrator's authorizeRecovery probes are sync).
 * Same `ps -o lstart=` probe, same null-on-unreadable contract.
 */
export function processStartStampSync(pid, exec = execFileSync) {
  try {
    const out = exec("ps", ["-o", "lstart=", "-p", String(pid)], {
      encoding: "utf-8", timeout: 5_000, stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    return out.length === 0 ? null : out;
  } catch {
    return null;
  }
}

function markerPath(dir, runId) {
  return join(dir, `${runId}.json`);
}

function writeMarker(dir, marker) {
  mkdirSync(dir, { recursive: true });
  const target = markerPath(dir, marker.runId);
  const tmp = `${target}.tmp-${process.pid}`;
  writeFileSync(tmp, JSON.stringify(marker, null, 2));
  renameSync(tmp, target);
  return target;
}

function readMarker(dir, runId) {
  // Only canonical run-* ids may resolve to a marker path — a foreign id
  // must never escape the runs dir via `../` (Issue #227).
  if (typeof runId !== "string" || !RUN_ID_RE.test(runId)) return null;
  const file = markerPath(dir, runId);
  if (!existsSync(file)) return null;
  try {
    return { ...JSON.parse(readFileSync(file, "utf8")), markerPath: file };
  } catch {
    return { schema: GUARD_SCHEMA, runId, status: "corrupt", markerPath: file };
  }
}

/**
 * Record a run before the session is opened. `sessionKind` is "fake"|"a8n".
 * The marker exists even if openSession throws, so a launch that leaves an
 * unproven AE behind is still attributable to this runId.
 */
export async function beginRun({ dir = RUNS_DIR, sessionKind, argv = [], surface = null, exec = execFileAsync } = {}) {
  const runId = `run-${new Date().toISOString().replace(/[:.]/g, "-")}-${randomUUID().slice(0, 8)}`;
  const marker = {
    schema: GUARD_SCHEMA,
    runId,
    // Which surface owns this run ("cli"|"mcp"|"vscode"). Attribution
    // only — it grants no recovery authority.
    surface: typeof surface === "string" && surface.length > 0 ? surface : null,
    pid: process.pid,
    pidStartStamp: await processStartStamp(process.pid, exec),
    startedAt: new Date().toISOString(),
    argv,
    sessionKind,
    status: "opening",
    session: null,
    // Per-request execution records. A GUI recovery may only target a
    // request whose LATEST event is "timeout" — dispatched-then-resolved
    // or already-recovered requests are not recoverable.
    requests: [],
  };
  writeMarker(dir, marker);
  return { runId, markerPath: markerPath(dir, runId), marker };
}

/**
 * readMarker() returns a synthesized {status:"corrupt"} stub when the
 * marker file cannot be parsed. Mutators must NOT write that stub back —
 * doing so would overwrite the original corrupt content and destroy the
 * residue/forensics it carries. writableMarker() returns null for both
 * absent and corrupt markers.
 */
function writableMarker(dir, runId) {
  const marker = readMarker(dir, runId);
  return marker !== null && marker.status !== "corrupt" ? marker : null;
}

/**
 * ae-a8n's launch-provenance record (`a8n.launch-provenance/v1`), copied
 * into the run marker while the session is still open (Issue #434).
 * ae-a8n writes it under the session's sessionRoot during launch and
 * clears it on close; the marker must outlive the sessionRoot (the
 * opener deletes its workdir), so the record is captured at markSession
 * time. `AfterEffects.terminate` later re-proves pid+start identity
 * against a live census — the stored record is evidence input, never
 * authority by itself.
 */
const LAUNCH_PROVENANCE_SCHEMA = "a8n.launch-provenance/v1";
const LAUNCH_PROVENANCE_FILE = "launch-provenance.json";

function readLaunchProvenance(sessionRoot) {
  if (typeof sessionRoot !== "string" || sessionRoot.length === 0) return null;
  let rec;
  try {
    rec = JSON.parse(readFileSync(join(sessionRoot, LAUNCH_PROVENANCE_FILE), "utf8"));
  } catch {
    return null;
  }
  // Records written before ae-a8n#458 carry no `phase`; upstream treats
  // them as "ready" because they could only be written after the probe.
  const phase = rec?.phase ?? "ready";
  if (
    rec?.schema !== LAUNCH_PROVENANCE_SCHEMA ||
    (phase !== "spawned" && phase !== "ready") ||
    !Number.isInteger(rec?.host?.pid)
  ) {
    return null;
  }
  return rec;
}

/** Attach session evidence once openSession resolves. */
export function markSession(dir, runId, session) {
  const marker = writableMarker(dir, runId);
  if (marker === null) return;
  marker.status = "open";
  marker.session = {
    kind: session.kind,
    evidenceLevel: session.evidenceLevel ?? null,
    meta: session.meta ?? {},
    ownership: session.ownership ?? null,
    installDir: session.installDir ?? null,
    appPath: session.appPath ?? null,
    tracePath: session.tracePath ?? null,
    workdir: session.workdir ?? null,
    sessionRoot: typeof session.sessionRoot === "string" ? session.sessionRoot : null,
    launchProvenance: readLaunchProvenance(session.sessionRoot),
  };
  writeMarker(dir, marker);
}

/**
 * Attach host-process evidence the session opener actually observed:
 * the AE pid, its start stamp (PID-reuse detection), and the GUI session
 * (uid/asid) the process was verified to belong to. Recovery authorization
 * refuses markers that lack this — a self-declared session is not proof.
 */
export function noteSessionProcess(dir, runId, evidence = {}) {
  const marker = writableMarker(dir, runId);
  if (marker === null) return;
  const att = evidence.attestation;
  marker.session = {
    ...marker.session,
    process: {
      aePid: Number.isInteger(evidence.aePid) ? evidence.aePid : null,
      aePidStartStamp: typeof evidence.aePidStartStamp === "string" ? evidence.aePidStartStamp : null,
      guiSession: evidence.guiSession && Number.isFinite(evidence.guiSession.uid)
        ? { uid: evidence.guiSession.uid, asid: evidence.guiSession.asid ?? null }
        : null,
      // Provenance of the ownership claim: which ae-a8n contract attested
      // it and what ownership().evidence said. Absent attestation is
      // recorded as absent — recover/reap refuse it (fail-closed).
      attestation: att && typeof att === "object" && typeof att.source === "string"
        ? {
            source: att.source,
            ownershipKind: typeof att.ownershipKind === "string" ? att.ownershipKind : null,
            ownershipEvidence: typeof att.ownershipEvidence === "string" ? att.ownershipEvidence : null,
            transportKind: typeof att.transportKind === "string" ? att.transportKind : null,
            aeA8nVersion: typeof att.aeA8nVersion === "string" ? att.aeA8nVersion : null,
            recordedAt: new Date().toISOString(),
          }
        : null,
      recordedAt: new Date().toISOString(),
    },
  };
  writeMarker(dir, marker);
}

/**
 * Link a surviving run marker to the evidence file written for the run
 * (--out). Only markers that outlive cleanup (close-failed/open-failed)
 * can carry this — a cleanly closed run removes its marker, so
 * there is nothing to link. `ae-devtools diagnose <runId>` follows this
 * pointer to re-resolve stored diagnostics (Issue #103).
 */
export function attachEvidence(dir, runId, { file } = {}) {
  const marker = writableMarker(dir, runId);
  if (marker === null) return false;
  marker.evidenceFile = typeof file === "string" ? file : null;
  marker.evidenceRecordedAt = new Date().toISOString();
  writeMarker(dir, marker);
  return true;
}

/**
 * Append a request lifecycle event. Events: "dispatched", "timeout",
 * "resolved", "recovery-attempted". The latest event per requestId is the
 * request's state; only "timeout" is recoverable.
 */
export function recordRequestEvent(dir, runId, { requestId, method, event }) {
  const marker = writableMarker(dir, runId);
  if (marker === null) return false;
  if (typeof requestId !== "string" || requestId.length === 0) return false;
  if (!["dispatched", "timeout", "resolved", "recovery-attempted"].includes(event)) return false;
  marker.requests = Array.isArray(marker.requests) ? marker.requests : [];
  marker.requests.push({
    requestId,
    method: typeof method === "string" ? method : null,
    event,
    at: new Date().toISOString(),
  });
  writeMarker(dir, marker);
  return true;
}

/**
 * The latest recorded event for a requestId, or null when the request was
 * never recorded. Used by recovery authorization.
 */
export function latestRequestEvent(marker, requestId) {
  const events = (marker?.requests ?? []).filter((r) => r && r.requestId === requestId);
  return events.length === 0 ? null : events[events.length - 1];
}

/**
 * Close out a run. status "closed" removes the marker; anything else keeps
 * it so `doctor`/`reap` can still find the residue.
 */
export function endRun(dir, runId, status) {
  // A non-canonical runId can never name one of our markers — refuse
  // before markerPath joins it into a filesystem path (Issue #227).
  if (typeof runId !== "string" || !RUN_ID_RE.test(runId)) return;
  const file = markerPath(dir, runId);
  if (!existsSync(file)) return;
  if (status === "closed") {
    rmSync(file, { force: true });
    return;
  }
  const marker = writableMarker(dir, runId);
  if (marker !== null) {
    marker.status = status;
    marker.endedAt = new Date().toISOString();
    writeMarker(dir, marker);
  }
}

/**
 * Call an injected liveness probe defensively: a probe that throws
 * proves nothing — the result is "unknown", never a crash and never a
 * guessed state.
 */
function probeLivenessSafe(aliveFn, pid) {
  try {
    return livenessValue(aliveFn(pid));
  } catch {
    return "unknown";
  }
}

/**
 * Resolve the RUNNING runner's effective liveness for a marker, including
 * the PID-reuse downgrade: a pid proven "alive" whose recorded start
 * stamp no longer matches is reuse — the recorded runner is gone, so the
 * residue is reapable ("dead" for our purposes). An alive pid whose
 * stamp CANNOT be read is "unknown": it may be the recorded runner or a
 * reuser, and neither death nor continued ownership is proven.
 *
 * `aliveFn(pid)` may return "alive"|"dead"|"unknown" (preferred) or a
 * legacy boolean. Shared by listRuns and reapRun so the reported
 * reapable flag can never disagree with the reap verdict.
 */
async function runnerLiveness(marker, { aliveFn = pidLiveness, stampFn = processStartStamp } = {}) {
  let state = probeLivenessSafe(aliveFn, marker.pid);
  if (state === "alive" && marker.pidStartStamp && stampFn) {
    let stamp = null;
    try {
      stamp = await stampFn(marker.pid);
    } catch {
      stamp = null; // unreadable stamp → unknown below
    }
    if (stamp === null) {
      state = "unknown";
    } else if (stamp !== marker.pidStartStamp) {
      state = "dead"; // pid reuse — the recorded runner is gone
    }
  }
  return state;
}

/**
 * Classify every marker. `aliveFn(pid)` decides runner liveness
 * (tri-state preferred, legacy boolean accepted); when the marker
 * recorded a pidStartStamp, a live pid whose stamp differs is PID
 * reuse and counts as dead, while an unreadable stamp is "unknown".
 */
export async function listRuns({
  dir = RUNS_DIR,
  aliveFn = pidLiveness,
  stampFn = processStartStamp,
} = {}) {
  let files = [];
  try {
    files = readdirSync(dir).filter((f) => f.endsWith(".json"));
  } catch {
    return [];
  }
  const runs = [];
  for (const f of files) {
    const runId = f.replace(/\.json$/, "");
    const marker = readMarker(dir, runId);
    if (marker === null) continue;
    const runnerState = await runnerLiveness(marker, { aliveFn, stampFn });
    const owned = marker.session?.ownership?.kind === "owned";
    // reapable must mirror reap()'s gates, not just ownership: without
    // ae-a8n attestation and an app/install identity reap always
    // refuses, so reporting reapable:true would lie about exactly the
    // residue class surface guards (MCP/VSCode) produce (Issue #219).
    const att = marker.session?.process?.attestation;
    const attested = att?.source === ATTESTATION_SOURCE &&
      typeof att?.ownershipEvidence === "string" && att.ownershipEvidence.length > 0 &&
      Number.isInteger(marker.session?.process?.aePid);
    const hasAppIdentity = marker.session?.appPath !== null && marker.session?.appPath !== undefined || marker.session?.installDir !== null && marker.session?.installDir !== undefined;
    const reapBlockReason = runnerState === "alive"
      ? "RUNNER_ALIVE"
      : runnerState === "unknown"
        ? "RUNNER_LIVENESS_UNKNOWN"
        : owned !== true
          ? "OWNERSHIP_NOT_OWNED"
          : !attested
            ? "NO_A8N_ATTESTATION"
            : !hasAppIdentity
              ? "NO_APP_IDENTITY"
              : null;
    runs.push({
      ...marker,
      markerPath: markerPath(dir, runId),
      runnerAlive: runnerState === "alive",
      runnerLiveness: runnerState,
      reapable: reapBlockReason === null && marker.status !== "closed",
      reapBlockReason,
    });
  }
  return runs;
}

/** AE main-executable processes under a recorded install/app path. */
export async function findAeProcesses({ appPath, installDir, exec = execFileAsync } = {}) {
  const { stdout } = await exec("ps", ["-axo", "pid=,comm="], { timeout: 10_000 });
  const roots = [appPath, installDir].filter((p) => typeof p === "string" && p.length > 0);
  if (roots.length === 0) return [];
  return (stdout ?? "")
    .split("\n")
    .map((line) => line.trim().match(/^(\d+)\s+(.+)$/))
    .filter(Boolean)
    .map((m) => ({ pid: Number(m[1]), comm: m[2] }))
    .filter((p) => p.comm.endsWith("MacOS/After Effects"))
    .filter((p) => roots.some((root) => {
      const bundle = root.endsWith(".app") ? root : `${root.replace(/\/$/, "")}.app`;
      return p.comm.startsWith(bundle);
    }));
}

/**
 * Delegate the owned-host terminate to ae-a8n's authorized path
 * (Issue #434): `AfterEffects.terminate` re-proves the recorded
 * pid+start identity against a fresh census, applies the sibling/
 * ambiguity refusals, sends the OS polite request first, and only
 * reports `terminated` when disappearance is census-proven. The
 * marker's stored launch-provenance record is written into a fresh
 * sessionRoot for the call — ae-a8n's own sessionRoot is deleted by
 * the opener's close() before a stale run can be reaped.
 *
 * Graceful-only (`force: false`): the reaper never escalates to
 * SIGKILL/taskkill /F — a surviving host is reported `survived`, and
 * force termination stays an explicit human/ae-a8n decision.
 *
 * Throws `TERMINATE_DELEGATE_UNAVAILABLE` when no usable ae-a8n build
 * can be resolved (missing transport dir, unresolvable pin, or a
 * pre-0.7.0 build without `AfterEffects.terminate`/`TERMINATE_PERMIT`).
 * Anything else thrown is the terminate operation itself failing.
 */
export async function terminateOwnedHost({
  provenance,
  aeA8nRoot,
  aeA8nModule,
  deadlineMs = 30_000,
  gracefulTimeoutMs = 10_000,
} = {}) {
  let mod = aeA8nModule ?? null;
  if (mod === null) {
    const resolverPath = join(HERE, "..", "a8n-transport", "resolver.mjs");
    if (!existsSync(resolverPath)) {
      const e = new Error("a8n-transport/resolver.mjs is not present on this checkout");
      e.code = "TERMINATE_DELEGATE_UNAVAILABLE";
      throw e;
    }
    ({ mod } = await import(pathToFileURL(resolverPath).href)
      .then((m) => m.resolveAeA8n({ aeA8nRoot })));
  }
  const AfterEffects = mod?.AfterEffects;
  const permit = mod?.TERMINATE_PERMIT;
  if (typeof AfterEffects?.terminate !== "function" || permit !== "terminate-owned-host") {
    const e = new Error(
      "resolved ae-a8n build does not provide AfterEffects.terminate + TERMINATE_PERMIT (requires ae-a8n >= 0.7.0)",
    );
    e.code = "TERMINATE_DELEGATE_UNAVAILABLE";
    throw e;
  }
  const root = mkdtempSync(join(tmpdir(), "ae-devtools-reap-"));
  try {
    writeFileSync(
      join(root, LAUNCH_PROVENANCE_FILE),
      `${JSON.stringify(provenance, null, 2)}\n`,
      "utf8",
    );
    return await AfterEffects.terminate({
      sessionRoot: root,
      permit,
      force: false,
      deadlineMs,
      gracefulTimeoutMs,
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

/**
 * Attempt recovery for ONE stale run. Returns a verdict object; never
 * throws for policy refusals. Only an owned session with a resolvable app
 * path and exactly one live AE process is quit — via ae-a8n's
 * AfterEffects.terminate graceful path, disappearance proven by census.
 */
export async function reapRun(runId, {
  dir = RUNS_DIR,
  confirm = false,
  aliveFn = pidLiveness,
  stampFn = processStartStamp,
  exec = execFileAsync,
  aeA8nRoot,
  aeA8nModule,
  terminateFn = terminateOwnedHost,
  terminateDeadlineMs,
  terminateGracefulMs,
} = {}) {
  // A non-canonical runId can never name one of our markers — refuse
  // before markerPath joins it into a filesystem path (Issue #227).
  if (typeof runId !== "string" || !RUN_ID_RE.test(runId)) {
    return { runId, verdict: "REFUSED", reason: "INVALID_RUN_ID" };
  }
  const marker = readMarker(dir, runId);
  if (marker === null) return { runId, verdict: "NO_MARKER" };
  if (marker.status === "closed") return { runId, verdict: "ALREADY_CLOSED" };

  // Reap requires PROOF the runner is dead (ESRCH), not merely "not
  // proven alive". "alive" refuses because the owner may still clean
  // up; "unknown" (unexpected errno, unreadable start stamp, invalid
  // pid) refuses because unproven is never dead (Issue #423).
  const runnerState = await runnerLiveness(marker, { aliveFn, stampFn });
  if (runnerState === "alive") {
    return { runId, verdict: "REFUSED", reason: "RUNNER_ALIVE", pid: marker.pid };
  }
  if (runnerState === "unknown") {
    return {
      runId, verdict: "REFUSED", reason: "RUNNER_LIVENESS_UNKNOWN", pid: marker.pid,
      pidStartStamp: marker.pidStartStamp ?? null,
      note: "runner pid liveness/identity could not be proven (unexpected probe error or unreadable start stamp) — refusing to treat unknown as dead",
    };
  }

  const ownership = marker.session?.ownership;
  if (!ownership || ownership.kind !== "owned") {
    return {
      runId, verdict: "REFUSED", reason: "OWNERSHIP_NOT_OWNED",
      ownership: ownership ?? null,
      note: "attached/unknown hosts are never quit by the reaper; resolve via ae-a8n #108 adopt or manually",
    };
  }

  // Quitting a process is a GUI-class mutation: the marker's ownership
  // claim must trace back to ae-a8n's attestation, and the process to be
  // quit must BE the attested aePid — "an AE under the same install dir"
  // is not proof it is this run's leftover (it could be the user's own
  // session). No attestation → refuse; identity mismatch → refuse.
  const proc = marker.session?.process;
  const attestation = proc?.attestation;
  if (
    !proc || !Number.isInteger(proc.aePid) ||
    !attestation || attestation.source !== ATTESTATION_SOURCE ||
    typeof attestation.ownershipEvidence !== "string" || attestation.ownershipEvidence.length === 0
  ) {
    return {
      runId, verdict: "REFUSED", reason: "NO_A8N_ATTESTATION",
      note: "marker lacks ae-a8n ownership attestation (session.process.attestation) — a self-declared owned claim cannot authorize a quit",
    };
  }

  const appPath = marker.session?.appPath ?? null;
  const installDir = marker.session?.installDir ?? null;
  if (appPath === null && installDir === null) {
    return { runId, verdict: "REFUSED", reason: "NO_APP_IDENTITY", ownership };
  }

  let candidates;
  try {
    candidates = await findAeProcesses({ appPath, installDir, exec });
  } catch (e) {
    return { runId, verdict: "REFUSED", reason: "PROCESS_SCAN_FAILED", message: String(e?.message ?? e) };
  }
  if (candidates.length === 0) {
    // No AE under the recorded install — but the attested pid itself may
    // still be alive somewhere the path-based scan cannot see. Declaring
    // CLEAN then would be a lie, and so would declaring it on an
    // UNPROVEN liveness: only a proven-dead attested pid allows CLEAN.
    const aeState = probeLivenessSafe(aliveFn, proc.aePid);
    if (aeState === "alive") {
      return {
        runId, verdict: "REFUSED", reason: "ATTESTED_PID_ALIVE_UNMATCHED",
        attestedPid: proc.aePid,
        note: "the attested aePid is still alive but was not found under the recorded install path — refusing to declare clean",
      };
    }
    if (aeState === "unknown") {
      return {
        runId, verdict: "REFUSED", reason: "ATTESTED_PID_LIVENESS_UNKNOWN",
        attestedPid: proc.aePid,
        note: "the attested aePid's liveness could not be proven (unexpected probe error) — refusing to declare clean on unknown",
      };
    }
    endRun(dir, runId, "closed");
    return { runId, verdict: "CLEAN", note: "no live AE process for the recorded install" };
  }
  if (candidates.length > 1) {
    return {
      runId, verdict: "REFUSED", reason: "AMBIGUOUS_TARGET",
      candidates: candidates.map((c) => c.pid),
      note: "multiple AE processes match the install; refusing to pick one",
    };
  }
  // Single candidate must be the attested process, with the recorded
  // start stamp when one exists (PID-reuse check).
  const candidate = candidates[0];
  if (candidate.pid !== proc.aePid) {
    return {
      runId, verdict: "REFUSED", reason: "PID_NOT_ATTESTED",
      candidate,
      attestedPid: proc.aePid,
      note: "the only AE under the recorded install is not the attested aePid — it may be another session's process; refusing to quit",
    };
  }
  if (proc.aePidStartStamp && stampFn) {
    let stamp = null;
    try {
      stamp = await stampFn(candidate.pid);
    } catch {
      stamp = null; // unreadable stamp → identity unknown below
    }
    if (stamp === null) {
      // The pid is alive (found by the scan) but its start stamp cannot
      // be read — identity is unproven, which is NOT the same as proven
      // reuse. Both refuse; the reasons stay distinct for forensics.
      return {
        runId, verdict: "REFUSED", reason: "PID_IDENTITY_UNKNOWN",
        candidate,
        attestedPid: proc.aePid,
        note: "the attested pid's start stamp could not be read — process identity unproven, refusing to quit",
      };
    }
    if (stamp !== proc.aePidStartStamp) {
      return {
        runId, verdict: "REFUSED", reason: "PID_REUSED",
        candidate,
        note: "the attested pid's start stamp no longer matches — the recorded process is gone and the number was reused",
      };
    }
  }
  // The marker must carry ae-a8n's launch-provenance record captured at
  // markSession time — markers written before Issue #434 (or by
  // surfaces whose sessionRoot was already gone) have none and cannot
  // delegate; they are refused, never fallen back to a local quit.
  const provenance = marker.session?.launchProvenance ?? null;
  if (provenance === null) {
    return {
      runId, verdict: "REFUSED", reason: "NO_LAUNCH_PROVENANCE",
      candidate: candidates[0],
      note: "marker has no ae-a8n launch-provenance record — the terminate delegate cannot prove which process this run spawned; resolve manually or via ae-a8n rebuild",
    };
  }
  if (provenance.host?.pid !== proc.aePid) {
    return {
      runId, verdict: "REFUSED", reason: "PROVENANCE_PID_MISMATCH",
      candidate: candidates[0],
      attestedPid: proc.aePid,
      provenancePid: provenance.host?.pid ?? null,
      note: "launch provenance names a different pid than the attested aePid — refusing to signal an unproven target",
    };
  }
  if (!confirm) {
    return {
      runId, verdict: "REFUSED", reason: "CONFIRM_REQUIRED",
      candidate: candidates[0],
      note: "pass --confirm to allow a graceful quit of this owned leftover",
    };
  }

  let report;
  try {
    report = await terminateFn({
      provenance,
      aeA8nRoot,
      aeA8nModule,
      deadlineMs: terminateDeadlineMs,
      gracefulTimeoutMs: terminateGracefulMs,
    });
  } catch (e) {
    if (e?.code === "TERMINATE_DELEGATE_UNAVAILABLE") {
      return {
        runId, verdict: "REFUSED", reason: "TERMINATE_DELEGATE_UNAVAILABLE",
        candidate: candidates[0],
        message: String(e?.message ?? e),
        note: "no usable ae-a8n build provides AfterEffects.terminate — nothing was signalled",
      };
    }
    return { runId, verdict: "QUIT_FAILED", candidate: candidates[0], message: String(e?.message ?? e) };
  }

  // The delegate's report is the audit: `terminated`/`already-gone` both
  // mean the recorded host is proven gone; `survived` and `unproven`
  // are honest non-answers, never claimed dead.
  if (report?.outcome === "terminated" || report?.outcome === "already-gone") {
    endRun(dir, runId, "closed");
    return {
      runId, verdict: "REAPED", candidate: candidates[0],
      terminate: {
        outcome: report.outcome,
        method: report.method ?? null,
        disappearanceProven: report.disappearanceProven === true,
        supervision: report.supervision ?? null,
      },
    };
  }
  if (report?.outcome === "survived") {
    return {
      runId, verdict: "QUIT_UNCONFIRMED", candidate: candidates[0],
      terminate: { outcome: "survived", method: report.method ?? null },
      note: "the owned host outlived the bounded graceful wait and was left running — inspect it or terminate explicitly via ae-a8n",
    };
  }
  return {
    runId, verdict: "TERMINATE_UNPROVEN", candidate: candidates[0],
    terminate: { outcome: report?.outcome ?? "unknown" },
    note: "disappearance could not be proven (unreadable census or environment drift) — the marker is kept and nothing is claimed dead",
  };
}
