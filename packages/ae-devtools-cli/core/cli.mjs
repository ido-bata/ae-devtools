#!/usr/bin/env node
/**
 * cli.mjs — ae-devtools developer CLI (Issue #54).
 *
 * Thin wrapper over the dev-loop core (packages/ae-devtools-cli/dev-loop/devcycle.mjs).
 * This file adds NO permission path: execute/verify delegate to
 * runOperation(), which is the only dispatch path (consent scope, gates,
 * trusted runner, quarantine).
 *
 *   node cli.mjs doctor [--runs] [--ae-a8n-root <dir>]
 *   node cli.mjs discover [--domain <d>]
 *   node cli.mjs inspect <opId>
 *   node cli.mjs execute <opId> [--args '<json>'] [--confirm-destructive]
 *                 [--confirm-render] --session fake|a8n|a8n-attached
 *                 [--ae-a8n-root <dir>] [--install-dir <dir>]
 *                 [--ae-version <v>] [--allow-mutation <opId>]...
 *                 [--project-file <path>]
 *                 [--call-timeout-ms <n>] [--deadline-ms <n>]
 *                 [--consent grant|deny] [--out <evidence.json>]
 *                 [--close-timeout-ms <n>]
 *   node cli.mjs verify [--read-op <opId>] [--args '<json>'] [same session flags]
 *                 [--supervision-wait-ms <n>]
 *   node cli.mjs runs            — list run-guard markers (residue detection)
 *   node cli.mjs reap <runId> [--confirm] — recover a stale owned leftover
 *   node cli.mjs diagnose <record.json|marker|runId>
 *                 [--map-dir d] [--jsx p] [--jsx-map p] [--bundle-map p]
 *   node cli.mjs supervision [--session-root <dir> | --workdir <dir> |
 *                 --run-id <id>] [--wait-ms <n>] [--wait-phases <csv>]
 *                 — read-only ae-a8n supervision status (Issue #409)
 *   node cli.mjs panel <capabilities|identify|measure|resize|restore|capture>
 *                 [--locator '<json>'] [--size '<json>'] --consent grant
 *                 [same session flags] [--out <evidence.json>]
 *                 — ae-a8n GUI panel surface (Issue #436 / ae-a8n#343);
 *                 NOT a registry dispatch: reaches ae.panel directly on
 *                 the session host. Consent is required for every action.
 *   node cli.mjs workspace <capabilities|observe|listWorkspaces|switchTo|arrange|verifyRestore>
 *                 [--name <workspace>] [--request '<json>'] [--expected '<json>']
 *                 --consent grant [same session flags] [--out <evidence.json>]
 *                 — ae-a8n workspace surface (Issue #438 / ae-a8n#345);
 *                 NOT a registry dispatch: reaches ae.workspace directly
 *                 on the session host. Consent is required for every action.
 *
 * Failure diagnostics (Issue #103): a failed/refused execute or verify
 * adds an additive `diagnostics` block to the evidence record —
 * ae-devtools.diagnostics/v1 record(s) plus sourcemap resolution via
 * the packaged diagnostics/ module. `diagnose` re-reads a stored record
 * (--out evidence file, bare diagnostics record, or surviving run
 * marker) and reports fresh resolution. Both are read-only; neither
 * adds a dispatch path.
 *
 * Supervision (Issue #408): a8n/a8n-attached sessions expose the ae-a8n
 * session root; the durable `ae-a8n.supervision/v1` state is read
 * (never written, never probed) into `evidence.supervision` and the
 * diagnostics block. For UNKNOWN outcomes only, `--supervision-wait-ms`
 * (default 5000, 0 disables) gives the monitor a BOUNDED window — also
 * capped by the phase's own deadline — to classify a blocking state
 * before the evidence is recorded. monitor-lost/degraded/unavailable
 * health is reported verbatim, never as healthy.
 *
 * Supervision status (Issue #409): `supervision` reads the SAME durable
 * `ae-a8n.supervision/v1` report every other surface consumes — CLI,
 * MCP `ae_supervision`, VSCode. It never opens a session, never
 * dispatches, never probes the GUI: the session directory is named
 * explicitly (--session-root), derived from a run workdir
 * (--workdir → <workdir>/a8n-session), or recovered from a surviving
 * run marker (--run-id). Attached sessions get the identical read-only
 * view — reading the report grants no ownership and no mutation.
 *
 * Sessions:
 *   fake — codec-faithful vm host (FAKE/MOCK evidence only)
 *   a8n  — owned AE session via a8n-transport (Issue #49); requires that
 *          experiment present and an ae-a8n satisfying the contract gate
 *          (a8n-transport/compat.mjs, Issue #138) — ae-a8n <=0.1.0-alpha.2
 *          does NOT, use --ae-a8n-root
 *   a8n-attached — explicit attach to an ALREADY-RUNNING AE (Issue #366).
 *          Read-only by default: mutating ops are refused before consent,
 *          the host is never quit, and the open refuses unless ae-a8n
 *          reports ownership "attached". `--allow-mutation <opId>`
 *          (repeatable, a8n-attached only) grants exactly the named
 *          mutating ops for this session — ops that discard unsaved
 *          work (e.g. project.close) are never grantable.
 *          `--project-file <path>` (a8n-attached only) pins the open
 *          project identity: the session refuses unless the attached
 *          AE has that project file open.
 *
 * Consent: --consent grant is REQUIRED for any dispatch; default is deny.
 * This is a local policy flag, not authenticated authorization
 * (ae-a8n #97-#99 owns that).
 *
 * Cleanup contract (the reason this file was restructured):
 *   - output is written only after session cleanup has settled; no code
 *     path calls process.exit() while a session may still be open
 *   - session.close() failures are reported in the payload and on stderr,
 *     never swallowed; a failed/unconfirmed close keeps the run marker so
 *     `runs`/`reap` can find the residue
 *   - SIGINT/SIGTERM trigger the same cleanup, then exit 130/143
 *   - a killed runner leaves a marker; `reap` recovers ONLY a stale run
 *     whose recorded ownership is "owned" — attached/unknown hosts are
 *     reported, never quit (ae-a8n #108 owns durable adopt/resume)
 *
 * Exit codes: 0 ok / completed / reaped, 1 refused|failed|blocked outcome
 * or cleanup failure, 2 usage/environment error, 3 cleanup unconfirmed,
 * 130/143 interrupted by SIGINT/SIGTERM.
 */
import { existsSync, writeFileSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { parseArgs, missingFlagValue } from "./argv.mjs";
import { discover, inspect, execute, verify, DEVLOOP_SCHEMA } from "../dev-loop/devcycle.mjs";
import { openSession as openSharedSession } from "../dev-loop/session-open.mjs";
import { closeSessionWithTimeout, parseCloseTimeoutMs } from "../dev-loop/session-close.mjs";
import { beginRun, markSession, endRun, listRuns, reapRun, recordRequestEvent, noteSessionProcess, processStartStamp, attachEvidence, RUNS_DIR, ATTESTATION_SOURCE } from "./session-guard.mjs";
import { buildFailureDiagnostics, runDiagnose } from "./diagnostics.mjs";
import { failureOutcome, normalizedOutcome, isUnknownOutcome } from "../dev-loop/outcomes.mjs";
import { awaitSupervisionClassification, guardedSupervisionSnapshot, attachedTargetGuardVerdict, attachedGuiObservation } from "../dev-loop/supervision.mjs";
import { panelAct, validatePanelArgs, PANEL_ACTIONS } from "../dev-loop/gui/panel.mjs";
import { workspaceAct, validateWorkspaceArgs, WORKSPACE_ACTIONS } from "../dev-loop/gui/workspace.mjs";
import { evidenceAct, validateEvidenceArgs, EVIDENCE_ACTIONS } from "../dev-loop/gui/evidence.mjs";
import { inputAct, validateInputArgs, INPUT_ACTIONS } from "../dev-loop/gui/input.mjs";
import {
  supervisionReportFor,
  supervisionSnapshot,
  waitForSupervisionPhase,
} from "../a8n-transport/lifecycle/supervision.mjs";
import { resolveAeA8n } from "../a8n-transport/resolver.mjs";
import { aeDevtoolsSourceRef } from "./real-kit.mjs";
import { createConsentAudit } from "../trusted-execution/consent-audit.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const EXP = join(HERE, "..");

// Consent-decision audit (Issue #277, CAP052): durable append-only
// JSONL outside the runs dir — run markers get reaped, audit history
// must not. Env override exists for tests; default is per-user tmp.
const CONSENT_AUDIT_DIR = process.env.AE_DEVTOOLS_CONSENT_AUDIT_DIR
  ?? join(tmpdir(), "ae-devtools-consent-audit");

/** Write the JSON result. Never exits — callers decide the exit code. */
function emit(obj) {
  process.stdout.write(JSON.stringify(obj, null, 2) + "\n");
}

function findAeInstalls() {
  const roots = ["/Applications", join(process.env.HOME ?? "", "Applications")];
  const found = [];
  for (const root of roots) {
    try {
      for (const name of readdirSync(root)) {
        if (/^Adobe After Effects \d{4}(\.app)?$/.test(name)) found.push(join(root, name));
      }
    } catch { /* root unreadable */ }
  }
  return found;
}

function positiveMsFlag(raw) {
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? n : undefined;
}

async function openSession(flags, mutatingOps = []) {
  const kind = flags.session ?? "fake";
  // Session-kind dispatch is shared with MCP/VSCode via
  // dev-loop/session-open.mjs (Issue #183) — one implementation of the
  // fake/a8n decision, the A8N_TRANSPORT_MISSING refusal and the
  // openSliceSession call. `base.slice` is the raw slice session the
  // CLI needs for recovery attestation; it is stripped before return.
  const base = await openSharedSession(kind, {
    aeA8nRoot: typeof flags["ae-a8n-root"] === "string" ? flags["ae-a8n-root"] : undefined,
    installDir: typeof flags["install-dir"] === "string" ? flags["install-dir"] : undefined,
    aeVersion: typeof flags["ae-version"] === "string" ? flags["ae-version"] : undefined,
    mutatingOps,
    projectFile: typeof flags["project-file"] === "string" ? flags["project-file"] : undefined,
    callTimeoutMs: positiveMsFlag(flags["call-timeout-ms"]),
    deadlineMs: positiveMsFlag(flags["deadline-ms"]),
  });
  if (kind !== "a8n") {
    const { slice: _slice, ...session } = base;
    return session;
  }
  const s = base.slice;
  // Attest the owned target for recovery authorization: the pid and GUI
  // session must come from ae-a8n's own ownership proof (recoveryTarget),
  // never from a pid discovered by other means. Older ae-a8n builds lack
  // the accessor — the marker then records nulls and recover refuses.
  const target = typeof s.ae?.recoveryTarget === "function" ? s.ae.recoveryTarget() : null;
  // Attestation provenance: recorded ONLY from the live ae-a8n session
  // object. recoveryTarget() null (unowned/closed/unattested transport)
  // or missing ownership evidence → attestation null → recover/reap
  // refuse. The marker stays an attribution record; authority comes
  // from this ae-a8n contract trace, never from the JSON itself.
  const attestation = target === null ? null : {
    source: ATTESTATION_SOURCE,
    ownershipKind: typeof s.ownership?.kind === "string" ? s.ownership.kind : null,
    ownershipEvidence: typeof s.ownership?.evidence === "string" ? s.ownership.evidence : null,
    transportKind: typeof s.transportKind === "string" ? s.transportKind : null,
    aeA8nVersion: typeof s.aeA8nHead === "string" ? s.aeA8nHead : null,
  };
  const processEvidence = target === null ? null : {
    aePid: target.pid,
    aePidStartStamp: await processStartStamp(target.pid),
    guiSession: target.session === null || target.session === undefined
      ? null
      : { uid: target.session.uid, asid: target.session.asid ?? null },
    attestation,
  };
  const { slice: _slice, ...rest } = base;
  return {
    ...rest,
    processEvidence,
    ownership: s.ownership ?? null,
    installDir: typeof flags["install-dir"] === "string" ? flags["install-dir"] : (s.installDir ?? null),
    appPath: s.appPath ?? null,
    tracePath: s.tracePath ?? null,
    workdir: s.workdir ?? null,
  };
}

function consentProviderFor(flags) {
  const grant = flags.consent === "grant";
  return async () => grant
    ? { approved: true }
    : { approved: false, reason: "CLI consent not granted (pass --consent grant)" };
}

/**
 * Single-flight session cleanup shared by the normal path, error paths and
 * signal handlers. Idempotent: every caller awaits the same promise.
 * The result is ALWAYS reported — a failed close escalates the exit code
 * and keeps the run marker instead of being swallowed.
 */
function makeCleanup(state, flags) {
  return async function cleanup() {
    if (state.cleanupPromise) return state.cleanupPromise;
    state.cleanupPromise = (async () => {
      const cleanup = { attempted: false, ok: null, error: null, result: null };
      if (state.session) {
        // Bounded close is shared with MCP/VSCode
        // (dev-loop/session-close.mjs, Issues #196/#253). The flag
        // parse rule lives in parseCloseTimeoutMs — a bare
        // `--close-timeout-ms` parses to boolean true and must never
        // become a 1ms bound.
        const timeoutMs = parseCloseTimeoutMs(flags["close-timeout-ms"]);
        Object.assign(cleanup, await closeSessionWithTimeout(state.session, { timeoutMs }));
      }
      if (state.guard) {
        // close-failed keeps the marker so `runs`/`reap` can find residue;
        // every other outcome means no proven leftover → marker removed.
        endRun(state.guard.dir, state.guard.runId,
          cleanup.ok === false ? "close-failed" : "closed");
      }
      state.cleanedUp = true;
      return cleanup;
    })();
    return state.cleanupPromise;
  };
}

const { pos, flags, multi } = parseArgs(process.argv.slice(2), { multi: ["allow-mutation"] });
const allowMutationOps = (multi?.["allow-mutation"] ?? []).filter((v) => typeof v === "string" && v.length > 0);
const [cmd, ...rest] = pos;

const state = {
  session: null,
  guard: null,
  cleanupPromise: null,
  cleanedUp: false,
};
const cleanup = makeCleanup(state, flags);

// Signal handling: first signal starts cleanup then exits with the
// conventional 128+signo code; a second signal while cleaning exits hard.
let signalSeen = null;
function onSignal(sig) {
  if (signalSeen !== null) process.exit(sig === "SIGINT" ? 130 : 143);
  signalSeen = sig;
  cleanup().finally(() => process.exit(sig === "SIGINT" ? 130 : 143));
}
process.on("SIGINT", () => onSignal("SIGINT"));
process.on("SIGTERM", () => onSignal("SIGTERM"));
process.on("unhandledRejection", (reason) => {
  cleanup().finally(() => {
    emit({ schema: "ae-devtools.cli.error/v1", code: "UNHANDLED_REJECTION", message: String(reason?.message ?? reason) });
    process.exit(1);
  });
});

async function main() {
  switch (cmd) {
    case "doctor": {
      // Read-only ae-a8n probe (Issue #138): resolves the same module
      // openSliceSession would use — npm dependency or --ae-a8n-root —
      // and reports contract status without launching AE.
      let aeA8n = { resolvable: false, contractOk: false };
      try {
        const { probeAeA8n } = await import("../a8n-transport/compat.mjs");
        aeA8n = await probeAeA8n({
          aeA8nRoot: typeof flags["ae-a8n-root"] === "string" ? flags["ae-a8n-root"] : undefined,
        });
      } catch (e) {
        aeA8n = { resolvable: false, contractOk: false, error: String(e?.message ?? e) };
      }
      const runs = await listRuns({ dir: RUNS_DIR });
      emit({
        schema: "ae-devtools.cli.doctor/v1",
        node: process.version,
        platform: `${process.platform}/${process.arch}`,
        devloopSchema: DEVLOOP_SCHEMA,
        aeA8n,
        aeInstalls: findAeInstalls(),
        a8nTransportPresent: existsSync(join(EXP, "a8n-transport", "session.mjs")),
        runsDir: RUNS_DIR,
        runs: runs.map((r) => ({
          runId: r.runId, status: r.status, sessionKind: r.sessionKind,
          runnerAlive: r.runnerAlive, runnerLiveness: r.runnerLiveness ?? null,
          reapable: r.reapable,
          reapBlockReason: r.reapBlockReason ?? null,
          ownership: r.session?.ownership?.kind ?? null,
        })),
        evidenceLevel: "environment probe only — no AE was contacted",
      });
      return 0;
    }
    case "runs": {
      const runs = await listRuns({ dir: RUNS_DIR });
      emit({
        schema: "ae-devtools.cli.runs/v1",
        runsDir: RUNS_DIR,
        runs: runs.map(({ markerPath: _markerPath, ...r }) => r),
      });
      // Any surviving marker means a run did not close cleanly — that is
      // residue, so `runs` exits nonzero whenever the list is non-empty.
      return runs.length > 0 ? 1 : 0;
    }
    case "reap": {
      const runId = rest[0];
      if (!runId) {
        emit({ schema: "ae-devtools.cli.error/v1", code: "USAGE", message: "usage: reap <runId> [--confirm]" });
        return 2;
      }
      const verdict = await reapRun(runId, {
        dir: RUNS_DIR,
        confirm: flags.confirm === true,
        aeA8nRoot: typeof flags["ae-a8n-root"] === "string" ? flags["ae-a8n-root"] : undefined,
      });
      emit({ schema: "ae-devtools.cli.reap/v1", ...verdict });
      return verdict.verdict === "REAPED" || verdict.verdict === "CLEAN" ? 0 : 1;
    }
    case "diagnose": {
      const target = rest[0];
      if (!target) {
        emit({ schema: "ae-devtools.cli.error/v1", code: "USAGE", message: "usage: diagnose <record.json|marker|runId> [--map-dir d] [--jsx p] [--jsx-map p] [--bundle-map p]" });
        return 2;
      }
      // Read-only: resolves stored diagnostics records through sourcemaps.
      // No session is opened and nothing is dispatched.
      const { code, payload } = await runDiagnose(target, flags, { dir: RUNS_DIR });
      emit(payload);
      return code;
    }
    case "supervision": {
      // Read-only ae-a8n supervision status (Issue #409). Resolves the
      // session dir WITHOUT opening a session: explicit --session-root
      // wins, --workdir maps to the canonical <workdir>/a8n-session
      // layout, --run-id recovers the workdir from a surviving run
      // marker. --wait-ms/--wait-phases give the monitor a BOUNDED
      // window (also capped by the phase deadline) to reach a phase —
      // there is no unbounded wait path.
      let supDir = null;
      let resolvedFrom = null;
      if (typeof flags["session-root"] === "string" && flags["session-root"].length > 0) {
        supDir = flags["session-root"];
        resolvedFrom = "session-root";
      } else if (typeof flags.workdir === "string" && flags.workdir.length > 0) {
        supDir = join(flags.workdir, "a8n-session");
        resolvedFrom = "workdir";
      } else if (typeof flags["run-id"] === "string" && flags["run-id"].length > 0) {
        const runs = await listRuns({ dir: RUNS_DIR });
        const marker = runs.find((r) => r.runId === flags["run-id"]) ?? null;
        const workdir = marker?.session?.workdir;
        if (typeof workdir === "string" && workdir.length > 0) {
          supDir = join(workdir, "a8n-session");
          resolvedFrom = "run-marker";
        }
      }
      if (supDir === null) {
        emit({
          schema: "ae-devtools.cli.error/v1",
          code: "USAGE",
          message: "supervision requires --session-root <dir>, --workdir <dir>, or --run-id <id>",
        });
        return 2;
      }
      const waitMsRaw = flags["wait-ms"];
      const waitMs = waitMsRaw === undefined ? 0 : (waitMsRaw === "0" ? 0 : positiveMsFlag(waitMsRaw) ?? 0);
      const phases = typeof flags["wait-phases"] === "string" && flags["wait-phases"].length > 0
        ? flags["wait-phases"].split(",").map((s) => s.trim()).filter((s) => s.length > 0)
        : null;
      // Issue #433: standalone dir reads resolve the ae-a8n build the
      // same way sessions do (--ae-a8n-root overrides the npm pin) so
      // the durable state is decoded by the build's supervisionReport —
      // the only implementation since the ADR-0018 removal release
      // (Issue #434). Resolution failure or a pre-contract build yields
      // an honest unavailable report, never a fabricated one.
      let supMod = null;
      try {
        supMod = (await resolveAeA8n({
          aeA8nRoot: typeof flags["ae-a8n-root"] === "string" ? flags["ae-a8n-root"] : undefined,
        })).mod ?? null;
      } catch { supMod = null; }
      let report;
      let wait = null;
      if (waitMs > 0 && phases !== null) {
        const outcome = await waitForSupervisionPhase(supDir, { phases, timeoutMs: waitMs, aeA8n: supMod });
        report = outcome.report;
        wait = { timeoutMs: waitMs, timedOut: outcome.timedOut, deadlineExceeded: outcome.deadlineExceeded };
      } else {
        report = supervisionReportFor(supMod, supDir);
      }
      const snapshot = supervisionSnapshot(report);
      emit({
        schema: "ae-devtools.cli.supervision/v1",
        resolvedFrom,
        sessionDir: supDir,
        supervision: snapshot,
        ...(wait !== null ? { wait } : {}),
        evidenceLevel: "read-only durable state — no session opened, nothing dispatched",
      });
      // Exit nonzero only when the report itself is unavailable —
      // needs-human/blocked are observed states, not command failures.
      return snapshot?.status === "observed" ? 0 : 1;
    }
    case "discover": {
      emit({ schema: DEVLOOP_SCHEMA, evidenceLevel: "registry metadata — no dispatch", ...discover({ domain: flags.domain ?? null }) });
      return 0;
    }
    case "inspect": {
      const opId = rest[0];
      if (!opId) {
        emit({ error: "usage: inspect <opId>" });
        return 2;
      }
      emit({ ...inspect(opId), evidenceLevel: "metadata only — nothing executed" });
      return 0;
    }
    case "execute":
    case "verify": {
      const opId = cmd === "execute" ? rest[0] : null;
      if (cmd === "execute" && !opId) {
        emit({ error: "usage: execute <opId> [flags]" });
        return 2;
      }
      let args = {};
      if (typeof flags.args === "string") {
        try { args = JSON.parse(flags.args); }
        catch {
          emit({ error: `--args is not valid JSON: ${flags.args}` });
          return 2;
        }
      }

      // Validate the session kind BEFORE writing the run marker: an
      // unknown --session would otherwise leave a permanent open-failed
      // marker that reap can never resolve (OWNERSHIP_NOT_OWNED,
      // session:null) — noise, not residue (Issue #219).
      const sessionKind = flags.session ?? "fake";
      if (sessionKind !== "fake" && sessionKind !== "a8n" && sessionKind !== "a8n-attached") {
        emit({ schema: "ae-devtools.cli.error/v1", code: "USAGE", message: `unknown --session '${flags.session}' (fake|a8n|a8n-attached)` });
        return 2;
      }
      // --allow-mutation scopes writes on a USER'S running AE only; on
      // fake/a8n sessions it would be silently meaningless, so refuse
      // rather than let a flag imply authority that was never granted.
      if (allowMutationOps.length > 0 && sessionKind !== "a8n-attached") {
        emit({ schema: "ae-devtools.cli.error/v1", code: "USAGE", message: "--allow-mutation is only valid with --session a8n-attached" });
        return 2;
      }
      if (typeof flags["project-file"] === "string" && sessionKind !== "a8n-attached") {
        emit({ schema: "ae-devtools.cli.error/v1", code: "USAGE", message: "--project-file is only valid with --session a8n-attached" });
        return 2;
      }
      // Target pins must carry a value (Issue #383): a bare
      // `--project-file` parses to `true` and `--project-file=` to "" —
      // both map to "pin absent" in the session openers, silently
      // unpinning a granted mutation. Refuse BEFORE the run marker and
      // session open. `--ae-version` has the same silent-disable shape.
      const valuelessPin = missingFlagValue(flags, ["project-file", "ae-version"]);
      if (valuelessPin !== null) {
        emit({ schema: "ae-devtools.cli.error/v1", code: "USAGE", message: `--${valuelessPin} requires a nonempty value` });
        return 2;
      }

      // Marker BEFORE session open: a launch that dies mid-open still
      // leaves an attributable residue record.
      const guard = await beginRun({
        dir: RUNS_DIR, sessionKind: flags.session ?? "fake",
        argv: [cmd, ...rest], surface: "cli",
      });
      state.guard = { dir: RUNS_DIR, runId: guard.runId };

      let code = 2;
      let payload;
      try {
        state.session = await openSession(flags, allowMutationOps);
        markSession(RUNS_DIR, guard.runId, state.session);
        // Record attested process evidence when the opener could prove it.
        // Absent evidence is recorded as absent — recovery authorization
        // refuses markers without it, which is the intended fail-closed
        // state until the owned-session path supplies proof.
        noteSessionProcess(RUNS_DIR, guard.runId, state.session.processEvidence ?? {});
        // Commit binding when running from the repo checkout (Issue #235
        // / ADR-0017); nulls for installed-package runs — those records
        // are informational, not commit-bound verification.
        const sourceRef = await aeDevtoolsSourceRef(HERE);
        const evidence = {
          schema: "ae-devtools.cli.run/v1",
          runId: guard.runId,
          command: cmd,
          sourceSha: sourceRef.head,
          sourceDirty: sourceRef.dirty,
          opId: opId ?? null,
          requestId: null, // filled below once minted
          session: {
            // meta first: session-supplied fields must not override the
            // honest top-level kind/evidenceLevel (Issue #226).
            ...state.session.meta,
            kind: state.session.kind,
            evidenceLevel: state.session.evidenceLevel,
            ownership: state.session.ownership?.kind ?? state.session.meta?.ownership ?? null,
            // Session-imposed dispatch policy (Issue #366): the mutation
            // scope an attached session was opened with is part of the
            // audit record — evidence must show what was granted, not
            // just what ran.
            policy: state.session.policy ?? null,
          },
          at: new Date().toISOString(),
        };
        // Every dispatched request is recorded in the run marker so a
        // later recovery can prove the request actually timed out — a
        // self-declared requestId is not evidence. requestId is single-use
        // in the trusted-execution runner, so it is minted per invocation.
        const requestId = typeof flags["request-id"] === "string" && flags["request-id"].length > 0
          ? flags["request-id"]
          : `req-${guard.runId}-${opId ?? "verify"}`;
        evidence.requestId = requestId;
        recordRequestEvent(RUNS_DIR, guard.runId, {
          requestId, method: opId ?? flags["read-op"] ?? "read.projectSummary", event: "dispatched",
        });
        // Created lazily per dispatch command: read-only commands
        // (doctor/runs/diagnose) must not mint an audit directory.
        const consentAudit = createConsentAudit({ dir: CONSENT_AUDIT_DIR });
        const shared = {
          runner: state.session.runner,
          pin: state.session.pin,
          // The consent scope names the REAL project when the session can
          // attest it (attached lane, Issue #385); static labels remain
          // for sessions without a project-file identity.
          projectIdentity: state.session.hostProjectGuard ?? "cli-devtools",
          // Host-side project guard (Issue #385): injected into the
          // consent-bound source so the host re-verifies
          // app.project.file.fsName inside the same evaluation as the
          // op — closes the targetGuard→eval TOCTOU window.
          hostProjectGuard: state.session.hostProjectGuard ?? null,
          hostProjectGuardRequired: state.session.hostProjectGuardRequired === true,
          consentProvider: consentProviderFor(flags),
          consentAudit,
          trustedScriptOptIn: true,
          scriptProvenance: "devtools-cli",
          requestId,
          sessionPolicy: state.session.policy ?? null,
          // Attached-session target re-validation (Issue #366): runOperation
          // invokes this immediately before each mutating dispatch.
          targetGuard: state.session.targetGuard ?? null,
        };
        const result = cmd === "execute"
          ? await execute({
              opId, args, ...shared,
              confirmDestructive: flags["confirm-destructive"] === true,
              confirmRender: flags["confirm-render"] === true,
            })
          : await verify({ ...shared, readOpId: flags["read-op"] ?? "read.projectSummary", readArgs: args });
        evidence.result = result;
        evidence.outcome = normalizedOutcome(result);
        // Durable supervision snapshot (Issue #408/#410): read-only
        // consume of the ae-a8n supervision contract for a8n sessions.
        // Attached sessions are served only while their target identity
        // re-validates (session change / PID reuse fails closed). For
        // UNKNOWN outcomes the monitor gets a BOUNDED window (flag or
        // 5s default, 0 disables; also capped by the phase deadline) to
        // classify a blocking state — there is no unbounded wait path.
        let supervisionSnap = await guardedSupervisionSnapshot(state.session);
        if (isUnknownOutcome(result) && state.session?.sessionRoot) {
          const rawWait = flags["supervision-wait-ms"];
          const waitMs = rawWait === undefined
            ? 5_000
            : (rawWait === "0" ? 0 : positiveMsFlag(rawWait) ?? 0);
          if (waitMs > 0) {
            const waited = await awaitSupervisionClassification(state.session, { timeoutMs: waitMs });
            // Re-validate the attached target after the wait — a guard
            // failure discards the snapshot rather than serving state
            // that may describe a different AE instance.
            const afterGuard = await attachedTargetGuardVerdict(state.session);
            if (waited.snapshot !== null && afterGuard.ok) supervisionSnap = waited.snapshot;
            else if (!afterGuard.ok) {
              supervisionSnap = {
                status: "unavailable",
                source: "target-guard",
                code: afterGuard.code,
                reason: `attached target re-validation failed after wait (${afterGuard.code}): ${afterGuard.detail}`,
                readAt: new Date().toISOString(),
              };
            }
            evidence.supervisionWait = {
              timeoutMs: waitMs,
              timedOut: waited.timedOut,
              deadlineExceeded: waited.deadlineExceeded,
            };
          }
        }
        if (supervisionSnap !== null) evidence.supervision = supervisionSnap;
        // Attached-session GUI observation (Issue #454): the durable
        // supervision contract cannot see the attached host's windows —
        // this session's own sessionRoot has no monitor for a process it
        // does not own. ae.guiState() is the read-only census; attach an
        // honest snapshot so a blocking modal is visible in evidence
        // instead of reads silently completing against a wedged UI.
        // Annotation only — the dispatch is never refused for it.
        const guiObs = await attachedGuiObservation(state.session);
        if (guiObs !== null) evidence.guiObservation = guiObs;
        // Additive failure diagnostics (Issue #103): a unified
        // ae-devtools.diagnostics/v1 record plus sourcemap resolution.
        // Completed runs carry no block; failures always do — an
        // "unavailable" status is recorded honestly when the packaged
        // diagnostics/ module cannot be loaded (e.g. damaged install).
        // failureOutcome normalizes every spelling (wire uppercase,
        // adapter lowercase status) AND lets a failure-bearing status
        // win over a COMPLETED wire outcome (adapter ok:false payloads).
        const failState = failureOutcome(result, evidence.outcome);
        if (failState !== null) {
          evidence.diagnostics = await buildFailureDiagnostics({
            result,
            outcome: failState,
            session: state.session,
            requestId,
            supervision: supervisionSnap,
            mapDir: typeof flags["map-dir"] === "string" ? flags["map-dir"] : undefined,
          });
        }
        // UNKNOWN means the request may still be in flight behind a modal —
        // exactly the state GUI recovery exists for. Anything else is a
        // settled request and is not recoverable.
        recordRequestEvent(RUNS_DIR, guard.runId, {
          requestId,
          method: opId ?? flags["read-op"] ?? "read.projectSummary",
          event: isUnknownOutcome(result) ? "timeout" : "resolved",
        });
        // The exit decision uses the SAME failure-bearing outcome as the
        // diagnostics gate — evidence.outcome alone is the wire spelling
        // and would read COMPLETED for an adapter-level failure while
        // result.status says "failed" (Issue #127).
        code = failState !== null ? 1 : 0;
        payload = { ...evidence, ...(typeof flags.out === "string" ? { evidenceFile: flags.out } : {}) };
      } catch (e) {
        payload = {
          schema: "ae-devtools.cli.error/v1",
          runId: guard.runId,
          code: e.code ?? "CLI_ERROR",
          message: String(e?.message ?? e),
        };
        code = 2;
        // Only a session that never opened is "open-failed". If openSession
        // succeeded and execute()/verify() threw, the session is still live
        // — keep the guard so cleanup() closes it and finalizes the marker.
        if (!state.session && state.guard) {
          endRun(RUNS_DIR, guard.runId, "open-failed");
          state.guard = null;
        }
      }

      // Cleanup ALWAYS settles before output/exit. A failed close is
      // reported inside the payload and escalates the exit code.
      const cleanupResult = await cleanup();
      if (payload && typeof payload === "object") {
        payload.cleanup = {
          attempted: cleanupResult.attempted,
          ok: cleanupResult.ok,
          error: cleanupResult.error,
          quit: cleanupResult.result?.quit ?? null,
        };
      }
      if (typeof flags.out === "string" && payload) {
        let wroteOut = false;
        try {
          writeFileSync(flags.out, JSON.stringify(payload, null, 2));
          wroteOut = true;
        } catch (e) {
          process.stderr.write(`warning: could not write --out ${flags.out}: ${e.message}\n`);
        }
        // Link surviving residue markers to the evidence file so
        // `diagnose <runId>` can find the stored records. Cleanly
        // closed runs have no marker — attachEvidence no-ops there.
        // Separate try: a marker-write failure is not an --out failure.
        if (wroteOut) {
          try {
            attachEvidence(RUNS_DIR, guard.runId, { file: resolve(flags.out) });
          } catch (e) {
            process.stderr.write(`warning: could not link run marker to --out ${flags.out}: ${e.message}\n`);
          }
        }
      }
      if (cleanupResult.ok === false) {
        process.stderr.write(`warning: session cleanup failed: ${cleanupResult.error}\n`);
        code = cleanupResult.attempted ? 3 : code;
      } else if (cleanupResult.attempted && cleanupResult.result && cleanupResult.result.quit === false) {
        // close() declined to quit (e.g. ownership lost mid-run). Not a
        // cleanup failure, but the residue question is real — surface it.
        process.stderr.write(`note: session close did not quit AE (${cleanupResult.result.reason ?? "no reason"})\n`);
      }
      emit(payload ?? { schema: "ae-devtools.cli.error/v1", code: "NO_RESULT" });
      return code;
    }
    case "panel": {
      // ae-a8n panel surface (Issue #436 / ae-a8n#343): NOT a registry
      // dispatch — panelAct reaches ae.panel directly on the session's
      // ae-a8n host. Consent is required for EVERY action (even
      // read-only ones lazily open a session that can launch AE);
      // resize/restore additionally pass through ae-a8n's own
      // panelMutationGate on the host side.
      const action = rest[0];
      if (!action || !PANEL_ACTIONS.includes(action)) {
        emit({ error: `usage: panel <${PANEL_ACTIONS.join("|")}> [--locator json] [--size json] [--consent grant] [session/cleanup flags]` });
        return 2;
      }
      if (flags.consent !== "grant") {
        emit({
          schema: "ae-devtools.panel/v1",
          status: "refused",
          stage: "consent",
          reason: "CONSENT_NOT_GRANTED",
          detail: `panel '${action}' requires --consent grant; got ${JSON.stringify(flags.consent ?? null)}. Default is deny — this refusal happened before any session was opened.`,
          dispatched: false,
        });
        return 2;
      }
      const parseJsonFlag = (name) => {
        if (typeof flags[name] !== "string") return { ok: true, value: undefined };
        try { return { ok: true, value: JSON.parse(flags[name]) }; }
        catch { return { ok: false }; }
      };
      const locatorArg = parseJsonFlag("locator");
      if (!locatorArg.ok) {
        emit({ schema: "ae-devtools.cli.error/v1", code: "USAGE", message: "--locator is not valid JSON" });
        return 2;
      }
      const sizeArg = parseJsonFlag("size");
      if (!sizeArg.ok) {
        emit({ schema: "ae-devtools.cli.error/v1", code: "USAGE", message: "--size is not valid JSON" });
        return 2;
      }
      // Pre-validate action input BEFORE the run marker / session open —
      // a malformed locator or missing size must never launch AE just
      // to discover a usage error (same discipline as --project-file).
      let validated;
      try {
        validated = validatePanelArgs(action, { locator: locatorArg.value, size: sizeArg.value });
      } catch (e) {
        emit({ schema: "ae-devtools.cli.error/v1", code: e.code ?? "USAGE", message: String(e?.message ?? e) });
        return 2;
      }
      const sessionKind = flags.session ?? "fake";
      if (sessionKind !== "fake" && sessionKind !== "a8n" && sessionKind !== "a8n-attached") {
        emit({ schema: "ae-devtools.cli.error/v1", code: "USAGE", message: `unknown --session '${flags.session}' (fake|a8n|a8n-attached)` });
        return 2;
      }
      const guard = await beginRun({
        dir: RUNS_DIR, sessionKind, argv: [cmd, ...rest], surface: "cli",
      });
      state.guard = { dir: RUNS_DIR, runId: guard.runId };
      let code = 2;
      let payload;
      try {
        state.session = await openSession(flags, allowMutationOps);
        markSession(RUNS_DIR, guard.runId, state.session);
        noteSessionProcess(RUNS_DIR, guard.runId, state.session.processEvidence ?? {});
        let panel;
        let usageFailed = false;
        try {
          panel = await panelAct(state.session, {
            action,
            locator: validated.locator,
            size: validated.size,
          });
        } catch (e) {
          usageFailed = true;
          panel = {
            schema: "ae-devtools.panel/v1",
            status: "error",
            error: { name: "UsageError", code: "USAGE", message: String(e?.message ?? e) },
            nextActions: [],
            dispatched: false,
          };
        }
        payload = {
          ...panel,
          session: {
            ...state.session.meta,
            kind: state.session.kind,
            evidenceLevel: state.session.evidenceLevel,
            ownership: state.session.ownership?.kind ?? state.session.meta?.ownership ?? null,
          },
          at: new Date().toISOString(),
        };
        code = usageFailed ? 2 : panel.status === "ok" ? 0 : 1;
      } catch (e) {
        payload = {
          schema: "ae-devtools.cli.error/v1",
          runId: guard.runId,
          code: e.code ?? "CLI_ERROR",
          message: String(e?.message ?? e),
        };
        code = 2;
        if (!state.session && state.guard) {
          endRun(RUNS_DIR, guard.runId, "open-failed");
          state.guard = null;
        }
      }
      const cleanupResult = await cleanup();
      if (payload && typeof payload === "object") {
        payload.cleanup = {
          attempted: cleanupResult.attempted,
          ok: cleanupResult.ok,
          error: cleanupResult.error,
          quit: cleanupResult.result?.quit ?? null,
        };
      }
      if (typeof flags.out === "string" && payload) {
        try {
          writeFileSync(flags.out, JSON.stringify(payload, null, 2));
          try { attachEvidence(RUNS_DIR, guard.runId, { file: resolve(flags.out) }); } catch { /* marker link is best-effort */ }
        } catch (e) {
          process.stderr.write(`warning: could not write --out ${flags.out}: ${e.message}\n`);
        }
      }
      if (cleanupResult.ok === false) {
        process.stderr.write(`warning: session cleanup failed: ${cleanupResult.error}\n`);
        code = cleanupResult.attempted ? 3 : code;
      }
      emit(payload ?? { schema: "ae-devtools.cli.error/v1", code: "NO_RESULT" });
      return code;
    }
    case "workspace": {
      // ae-a8n workspace surface (Issue #438 / ae-a8n#345): NOT a
      // registry dispatch — workspaceAct reaches ae.workspace directly
      // on the session's ae-a8n host. Consent is required for EVERY
      // action; switchTo/arrange additionally pass through ae-a8n's
      // workspaceMutationGate on the host side.
      const action = rest[0];
      if (!action || !WORKSPACE_ACTIONS.includes(action)) {
        emit({ error: `usage: workspace <${WORKSPACE_ACTIONS.join("|")}> [--name <workspace>] [--request '<json>'] [--expected '<json>'] --consent grant [session/cleanup flags]` });
        return 2;
      }
      if (flags.consent !== "grant") {
        emit({
          schema: "ae-devtools.workspace/v1",
          status: "refused",
          stage: "consent",
          reason: "CONSENT_NOT_GRANTED",
          detail: `workspace '${action}' requires --consent grant; got ${JSON.stringify(flags.consent ?? null)}. Default is deny — this refusal happened before any session was opened.`,
          dispatched: false,
        });
        return 2;
      }
      const parseJsonFlag = (name) => {
        if (typeof flags[name] !== "string") return { ok: true, value: undefined };
        try { return { ok: true, value: JSON.parse(flags[name]) }; }
        catch { return { ok: false }; }
      };
      const requestArg = parseJsonFlag("request");
      if (!requestArg.ok) {
        emit({ schema: "ae-devtools.cli.error/v1", code: "USAGE", message: "--request is not valid JSON" });
        return 2;
      }
      const expectedArg = parseJsonFlag("expected");
      if (!expectedArg.ok) {
        emit({ schema: "ae-devtools.cli.error/v1", code: "USAGE", message: "--expected is not valid JSON" });
        return 2;
      }
      // Pre-validate action input BEFORE the run marker / session open —
      // malformed args must never launch AE just to discover a usage
      // error (same discipline as --project-file / panel locator).
      let validated;
      try {
        validated = validateWorkspaceArgs(action, {
          name: typeof flags.name === "string" ? flags.name : undefined,
          request: requestArg.value,
          expected: expectedArg.value,
        });
      } catch (e) {
        emit({ schema: "ae-devtools.cli.error/v1", code: e.code ?? "USAGE", message: String(e?.message ?? e) });
        return 2;
      }
      const sessionKind = flags.session ?? "fake";
      if (sessionKind !== "fake" && sessionKind !== "a8n" && sessionKind !== "a8n-attached") {
        emit({ schema: "ae-devtools.cli.error/v1", code: "USAGE", message: `unknown --session '${flags.session}' (fake|a8n|a8n-attached)` });
        return 2;
      }
      const guard = await beginRun({
        dir: RUNS_DIR, sessionKind, argv: [cmd, ...rest], surface: "cli",
      });
      state.guard = { dir: RUNS_DIR, runId: guard.runId };
      let code = 2;
      let payload;
      try {
        state.session = await openSession(flags, allowMutationOps);
        markSession(RUNS_DIR, guard.runId, state.session);
        noteSessionProcess(RUNS_DIR, guard.runId, state.session.processEvidence ?? {});
        let ws;
        let usageFailed = false;
        try {
          ws = await workspaceAct(state.session, { action, ...validated });
        } catch (e) {
          usageFailed = true;
          ws = {
            schema: "ae-devtools.workspace/v1",
            status: "error",
            error: { name: "UsageError", code: "USAGE", message: String(e?.message ?? e) },
            nextActions: [],
            dispatched: false,
          };
        }
        payload = {
          ...ws,
          session: {
            ...state.session.meta,
            kind: state.session.kind,
            evidenceLevel: state.session.evidenceLevel,
            ownership: state.session.ownership?.kind ?? state.session.meta?.ownership ?? null,
          },
          at: new Date().toISOString(),
        };
        code = usageFailed ? 2 : ws.status === "ok" ? 0 : 1;
      } catch (e) {
        payload = {
          schema: "ae-devtools.cli.error/v1",
          runId: guard.runId,
          code: e.code ?? "CLI_ERROR",
          message: String(e?.message ?? e),
        };
        code = 2;
        if (!state.session && state.guard) {
          endRun(RUNS_DIR, guard.runId, "open-failed");
          state.guard = null;
        }
      }
      const cleanupResult = await cleanup();
      if (payload && typeof payload === "object") {
        payload.cleanup = {
          attempted: cleanupResult.attempted,
          ok: cleanupResult.ok,
          error: cleanupResult.error,
          quit: cleanupResult.result?.quit ?? null,
        };
      }
      if (typeof flags.out === "string" && payload) {
        try {
          writeFileSync(flags.out, JSON.stringify(payload, null, 2));
          try { attachEvidence(RUNS_DIR, guard.runId, { file: resolve(flags.out) }); } catch { /* marker link is best-effort */ }
        } catch (e) {
          process.stderr.write(`warning: could not write --out ${flags.out}: ${e.message}\n`);
        }
      }
      if (cleanupResult.ok === false) {
        process.stderr.write(`warning: session cleanup failed: ${cleanupResult.error}\n`);
        code = cleanupResult.attempted ? 3 : code;
      }
      emit(payload ?? { schema: "ae-devtools.cli.error/v1", code: "NO_RESULT" });
      return code;
    }
    case "evidence": {
      // ae-a8n GUI-evidence surface (Issue #439 / ae-a8n#346): NOT a
      // registry dispatch — evidenceAct reaches ae.evidence / ae.record
      // directly on the session's ae-a8n host. Consent is required for
      // EVERY action; recordStart forwards the §5.7 authorization grant
      // verbatim — this surface never mints or widens consent.
      const action = rest[0];
      if (!action || !EVIDENCE_ACTIONS.includes(action)) {
        emit({ error: `usage: evidence <${EVIDENCE_ACTIONS.join("|")}> [--request-id <id>] [--refs '<json>'] [--scope '<json>'] [--options '<json>'] [--id <segment>] --consent grant [session/cleanup flags]` });
        return 2;
      }
      if (flags.consent !== "grant") {
        emit({
          schema: "ae-devtools.evidence/v1",
          status: "refused",
          stage: "consent",
          reason: "CONSENT_NOT_GRANTED",
          detail: `evidence '${action}' requires --consent grant; got ${JSON.stringify(flags.consent ?? null)}. Default is deny — this refusal happened before any session was opened.`,
          dispatched: false,
        });
        return 2;
      }
      const parseJsonFlag = (name) => {
        if (typeof flags[name] !== "string") return { ok: true, value: undefined };
        try { return { ok: true, value: JSON.parse(flags[name]) }; }
        catch { return { ok: false }; }
      };
      for (const name of ["refs", "scope", "options"]) {
        if (!parseJsonFlag(name).ok) {
          emit({ schema: "ae-devtools.cli.error/v1", code: "USAGE", message: `--${name} is not valid JSON` });
          return 2;
        }
      }
      const refsArg = parseJsonFlag("refs");
      const scopeArg = parseJsonFlag("scope");
      const optionsArg = parseJsonFlag("options");
      // Pre-validate action input BEFORE the run marker / session open —
      // malformed args must never launch AE just to discover a usage
      // error (same discipline as --project-file / panel locator).
      let validated;
      try {
        validated = validateEvidenceArgs(action, {
          requestId: typeof flags["request-id"] === "string" ? flags["request-id"] : undefined,
          refs: refsArg.value,
          scope: scopeArg.value,
          options: optionsArg.value,
          id: typeof flags.id === "string" ? flags.id : undefined,
        });
      } catch (e) {
        emit({ schema: "ae-devtools.cli.error/v1", code: e.code ?? "USAGE", message: String(e?.message ?? e) });
        return 2;
      }
      const sessionKind = flags.session ?? "fake";
      if (sessionKind !== "fake" && sessionKind !== "a8n" && sessionKind !== "a8n-attached") {
        emit({ schema: "ae-devtools.cli.error/v1", code: "USAGE", message: `unknown --session '${flags.session}' (fake|a8n|a8n-attached)` });
        return 2;
      }
      const guard = await beginRun({
        dir: RUNS_DIR, sessionKind, argv: [cmd, ...rest], surface: "cli",
      });
      state.guard = { dir: RUNS_DIR, runId: guard.runId };
      let code = 2;
      let payload;
      try {
        state.session = await openSession(flags, allowMutationOps);
        markSession(RUNS_DIR, guard.runId, state.session);
        noteSessionProcess(RUNS_DIR, guard.runId, state.session.processEvidence ?? {});
        let ev;
        let usageFailed = false;
        try {
          ev = await evidenceAct(state.session, { action, ...validated });
        } catch (e) {
          usageFailed = true;
          ev = {
            schema: "ae-devtools.evidence/v1",
            status: "error",
            error: { name: "UsageError", code: "USAGE", message: String(e?.message ?? e) },
            nextActions: [],
            dispatched: false,
          };
        }
        payload = {
          ...ev,
          session: {
            ...state.session.meta,
            kind: state.session.kind,
            evidenceLevel: state.session.evidenceLevel,
            ownership: state.session.ownership?.kind ?? state.session.meta?.ownership ?? null,
          },
          at: new Date().toISOString(),
        };
        code = usageFailed ? 2 : ev.status === "ok" ? 0 : 1;
      } catch (e) {
        payload = {
          schema: "ae-devtools.cli.error/v1",
          runId: guard.runId,
          code: e.code ?? "CLI_ERROR",
          message: String(e?.message ?? e),
        };
        code = 2;
        if (!state.session && state.guard) {
          endRun(RUNS_DIR, guard.runId, "open-failed");
          state.guard = null;
        }
      }
      const cleanupResult = await cleanup();
      if (payload && typeof payload === "object") {
        payload.cleanup = {
          attempted: cleanupResult.attempted,
          ok: cleanupResult.ok,
          error: cleanupResult.error,
          quit: cleanupResult.result?.quit ?? null,
        };
      }
      if (typeof flags.out === "string" && payload) {
        try {
          writeFileSync(flags.out, JSON.stringify(payload, null, 2));
          try { attachEvidence(RUNS_DIR, guard.runId, { file: resolve(flags.out) }); } catch { /* marker link is best-effort */ }
        } catch (e) {
          process.stderr.write(`warning: could not write --out ${flags.out}: ${e.message}\n`);
        }
      }
      if (cleanupResult.ok === false) {
        process.stderr.write(`warning: session cleanup failed: ${cleanupResult.error}\n`);
        code = cleanupResult.attempted ? 3 : code;
      }
      emit(payload ?? { schema: "ae-devtools.cli.error/v1", code: "NO_RESULT" });
      return code;
    }
    case "input": {
      // ae-a8n OS-input surface (Issue #437 / ae-a8n#344): NOT a
      // registry dispatch — inputAct reaches ae.inputCapabilities /
      // ae.input(locator) directly on the session's ae-a8n host.
      // Consent is required for EVERY action; mutations return the
      // host's InputAuditRecord verdict verbatim (a refusal is
      // evidence, not an exception). inputMutationGate, focus proof,
      // GUI lease and cleanup all stay host-side — never bypassed.
      const action = rest[0];
      if (!action || !INPUT_ACTIONS.includes(action)) {
        emit({ error: `usage: input <${INPUT_ACTIONS.join("|")}> [--locator '<json>'] [--args '<json>'] --consent grant [session/cleanup flags]` });
        return 2;
      }
      if (flags.consent !== "grant") {
        emit({
          schema: "ae-devtools.input/v1",
          status: "refused",
          stage: "consent",
          reason: "CONSENT_NOT_GRANTED",
          detail: `input '${action}' requires --consent grant; got ${JSON.stringify(flags.consent ?? null)}. Default is deny — this refusal happened before any session was opened.`,
          dispatched: false,
        });
        return 2;
      }
      const parseJsonFlag = (name) => {
        if (typeof flags[name] !== "string") return { ok: true, value: undefined };
        try { return { ok: true, value: JSON.parse(flags[name]) }; }
        catch { return { ok: false }; }
      };
      for (const name of ["locator", "args"]) {
        if (!parseJsonFlag(name).ok) {
          emit({ schema: "ae-devtools.cli.error/v1", code: "USAGE", message: `--${name} is not valid JSON` });
          return 2;
        }
      }
      const locatorArg = parseJsonFlag("locator");
      const argsArg = parseJsonFlag("args");
      // Pre-validate action input BEFORE the run marker / session open —
      // malformed args must never launch AE just to discover a usage
      // error (same discipline as --project-file / panel locator).
      let validated;
      try {
        validated = validateInputArgs(action, {
          locator: locatorArg.value,
          args: argsArg.value,
        });
      } catch (e) {
        emit({ schema: "ae-devtools.cli.error/v1", code: e.code ?? "USAGE", message: String(e?.message ?? e) });
        return 2;
      }
      const sessionKind = flags.session ?? "fake";
      if (sessionKind !== "fake" && sessionKind !== "a8n" && sessionKind !== "a8n-attached") {
        emit({ schema: "ae-devtools.cli.error/v1", code: "USAGE", message: `unknown --session '${flags.session}' (fake|a8n|a8n-attached)` });
        return 2;
      }
      const guard = await beginRun({
        dir: RUNS_DIR, sessionKind, argv: [cmd, ...rest], surface: "cli",
      });
      state.guard = { dir: RUNS_DIR, runId: guard.runId };
      let code = 2;
      let payload;
      try {
        state.session = await openSession(flags, allowMutationOps);
        markSession(RUNS_DIR, guard.runId, state.session);
        noteSessionProcess(RUNS_DIR, guard.runId, state.session.processEvidence ?? {});
        let ev;
        let usageFailed = false;
        try {
          ev = await inputAct(state.session, { action, ...validated });
        } catch (e) {
          usageFailed = true;
          ev = {
            schema: "ae-devtools.input/v1",
            status: "error",
            error: { name: "UsageError", code: "USAGE", message: String(e?.message ?? e) },
            nextActions: [],
            dispatched: false,
          };
        }
        payload = {
          ...ev,
          session: {
            ...state.session.meta,
            kind: state.session.kind,
            evidenceLevel: state.session.evidenceLevel,
            ownership: state.session.ownership?.kind ?? state.session.meta?.ownership ?? null,
          },
          at: new Date().toISOString(),
        };
        code = usageFailed ? 2 : ev.status === "ok" ? 0 : 1;
      } catch (e) {
        payload = {
          schema: "ae-devtools.cli.error/v1",
          runId: guard.runId,
          code: e.code ?? "CLI_ERROR",
          message: String(e?.message ?? e),
        };
        code = 2;
        if (!state.session && state.guard) {
          endRun(RUNS_DIR, guard.runId, "open-failed");
          state.guard = null;
        }
      }
      const cleanupResult = await cleanup();
      if (payload && typeof payload === "object") {
        payload.cleanup = {
          attempted: cleanupResult.attempted,
          ok: cleanupResult.ok,
          error: cleanupResult.error,
          quit: cleanupResult.result?.quit ?? null,
        };
      }
      if (typeof flags.out === "string" && payload) {
        try {
          writeFileSync(flags.out, JSON.stringify(payload, null, 2));
          try { attachEvidence(RUNS_DIR, guard.runId, { file: resolve(flags.out) }); } catch { /* marker link is best-effort */ }
        } catch (e) {
          process.stderr.write(`warning: could not write --out ${flags.out}: ${e.message}\n`);
        }
      }
      if (cleanupResult.ok === false) {
        process.stderr.write(`warning: session cleanup failed: ${cleanupResult.error}\n`);
        code = cleanupResult.attempted ? 3 : code;
      }
      emit(payload ?? { schema: "ae-devtools.cli.error/v1", code: "NO_RESULT" });
      return code;
    }
    default:
      process.stderr.write("usage: cli.mjs <doctor|discover|inspect|execute|verify|runs|reap|diagnose|supervision|panel|workspace|evidence|input> ...\n");
      return 2;
  }
}

main()
  .then((code) => {
    // exitCode + natural drain: process.stdout must flush before exit —
    // a bare process.exit() here can truncate the JSON payload on pipes.
    // The unref'd watchdog only fires if a leaked transport handle keeps
    // the loop alive; normal runs exit as soon as the loop drains.
    process.exitCode = code;
    setTimeout(() => process.exit(code), 3_000).unref();
  })
  .catch(async (e) => {
    await cleanup();
    emit({ schema: "ae-devtools.cli.error/v1", code: e?.code ?? "CLI_ERROR", message: String(e?.message ?? e) });
    process.exitCode = 2;
    setTimeout(() => process.exit(2), 3_000).unref();
  });
