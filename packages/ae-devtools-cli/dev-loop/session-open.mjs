/**
 * session-open.mjs — the single session-kind dispatch shared by every
 * dev-loop surface (Issue #183).
 *
 * Before this module, `core/cli.mjs` and `mcp-server/session.mjs`
 * each re-implemented the same decision: kind === "fake" → openFakeSession,
 * kind === "a8n" → existence-check a8n-transport/lifecycle/session.mjs, dynamic-import
 * it, call openSliceSession, and map the slice session onto the common
 * {kind, evidenceLevel, runner, pin, close, meta} shape. Two copies meant
 * transport-missing handling and fallback semantics could drift per
 * surface; there is now exactly one.
 *
 * Surfaces that need transport internals (the CLI's recovery attestation
 * reads the raw slice session) receive it as `slice` — the raw
 * openSliceSession result for a8n, null for fake. `slice` is internal:
 * consumers that serialize the session (MCP tool payloads) must strip it.
 *
 * The module deliberately lives in dev-loop/ so CLI, MCP and VSCode (via
 * mcp-server/session.mjs) share it without importing each other.
 */
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { openFakeSession } from "../core/fake-session.mjs";
import { admitSessionRoute, SESSION_ROUTE_BY_KIND } from "../core/debug-admission.mjs";
import { createGuiPanel } from "./gui/panel.mjs";
import { createGuiWorkspace } from "./gui/workspace.mjs";
import { createGuiEvidence } from "./gui/evidence.mjs";
import { createGuiInput } from "./gui/input.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const EXP = join(HERE, "..");

/**
 * @param {"fake"|"a8n"|"a8n-attached"} kind
 * @param {object} options — { aeA8nRoot, installDir, workdir, aeVersion }
 *   forwarded to the a8n openers only; ignored for fake. `workdir` lets
 *   real-run drivers pin the generated host-script directory
 *   (conformance keeps it inside its evidence workdir so close() does
 *   not delete it). `aeVersion` is an a8n-attached-only target pin.
 *   `mutatingOps` is an a8n-attached-only op-level mutation scope
 *   (Issue #366); it is forwarded to no other session kind.
 *   `projectFile` is an a8n-attached-only open-project identity pin —
 *   the session refuses when the attached AE has a different (or no)
 *   project file open.
 *   `admissionGate` is a debug-admission override for tests/embedding
 *   ({admit(routeId, owner)}); production callers never pass it. Real-
 *   host kinds (a8n, a8n-attached) are admitted through the execution
 *   boundary BEFORE any transport import or launch (Issue #471) — an
 *   unqualified route or a missing ae-a8n gate throws
 *   DebugAdmissionError and no AE process is ever started.
 * @returns {Promise<object>} session shaped
 *   { kind, evidenceLevel, runner, pin, close, meta, slice, policy } —
 *   `slice` is the raw slice-session result (a8n kinds) or null (fake);
 *   `policy` carries session-imposed dispatch limits (attached sessions
 *   are read-only, Issue #366). `hostProjectGuard` /
 *   `hostProjectGuardRequired` carry the session-attested project file
 *   identity for the host-side guard (Issue #385); null/false for fake
 *   and owned sessions.
 */
export async function openSession(kind = "fake", options = {}) {
  if (kind === "fake") {
    const s = openFakeSession();
    return {
      ...s, meta: s.meta ?? null, slice: null, policy: null, targetGuard: null,
      panel: null,
      workspace: null,
      evidence: null,
      input: null,
      hostProjectGuard: null, hostProjectGuardRequired: false,
    };
  }
  if (kind === "a8n-attached") {
    await admitSessionRoute(SESSION_ROUTE_BY_KIND[kind], {
      aeA8nRoot: typeof options.aeA8nRoot === "string" ? options.aeA8nRoot : undefined,
      admissionGate: options.admissionGate,
    });
    const tdir = join(EXP, "a8n-transport", "attached-session.mjs");
    if (!existsSync(tdir)) {
      const e = new Error(
        "a8n-attached session requires packages/ae-devtools-cli/a8n-transport/lifecycle/attached-session.mjs (Issue #366)",
      );
      e.code = "A8N_TRANSPORT_MISSING";
      throw e;
    }
    // pathToFileURL: a bare "C:\…" path is not a valid ESM specifier on
    // Windows (ERR_UNSUPPORTED_ESM_URL_SCHEME).
    const { openAttachedSliceSession } = await import(pathToFileURL(tdir).href);
    const s = await openAttachedSliceSession({
      aeA8nRoot: typeof options.aeA8nRoot === "string" ? options.aeA8nRoot : undefined,
      installDir: typeof options.installDir === "string" ? options.installDir : undefined,
      aeVersion: typeof options.aeVersion === "string" ? options.aeVersion : undefined,
      workdir: typeof options.workdir === "string" ? options.workdir : undefined,
      mutatingOps: Array.isArray(options.mutatingOps)
        ? options.mutatingOps.filter((v) => typeof v === "string")
        : undefined,
      projectFile: typeof options.projectFile === "string" ? options.projectFile : undefined,
      callTimeoutMs: Number.isFinite(options.callTimeoutMs) ? options.callTimeoutMs : undefined,
      deadlineMs: Number.isFinite(options.deadlineMs) ? options.deadlineMs : undefined,
    });
    return {
      kind: "a8n-attached",
      evidenceLevel: "verified on real host (attach to a running AE)",
      runner: s.runner,
      pin: s.pin,
      close: () => s.close(),
      // ae-a8n session root — the directory the durable supervision
      // contract (supervision.json) lives in. Read-only consumers use
      // it; it grants no mutation authority (Issue #408/#410).
      sessionRoot: typeof s.sessionRoot === "string" ? s.sessionRoot : null,
      meta: {
        aeVersion: s.info?.version ?? null,
        ownership: s.ownership?.kind ?? null,
        aeA8nHead: s.aeA8nHead ?? null,
        attached: true,
        target: s.target ?? null,
      },
      slice: s,
      policy: s.policy ?? null,
      // Attached-session target re-validation (Issue #366): invoked by
      // runOperation immediately before each mutating dispatch. Null
      // for sessions without an attested target identity.
      targetGuard: typeof s.revalidateTarget === "function" ? s.revalidateTarget : null,
      // ae-a8n panel surface (Issue #436 / ae-a8n#343): identifies /
      // measures / resizes / captures GUI panels directly on the AE
      // host object — never through the JSX registry. `available:false`
      // when the resolved ae-a8n predates the panel API.
      panel: createGuiPanel(s.ae),
      // ae-a8n workspace surface (Issue #438 / ae-a8n#345): observe /
      // listWorkspaces / switchTo / arrange / verifyRestore directly on
      // the AE host object — never through the JSX registry.
      workspace: createGuiWorkspace(s.ae),
      // ae-a8n GUI-evidence surface (Issue #439 / ae-a8n#346): evidence
      // index reads, consumerRefs, same-run join, render discovery and
      // the record lifecycle — never through the JSX registry. The
      // §5.7 authorization grant passes through verbatim.
      evidence: createGuiEvidence(s.ae),
      // ae-a8n OS-input surface (Issue #437 / ae-a8n#344): capabilities /
      // identify / IME+clipboard observe / gated mutations — never
      // through the JSX registry. inputMutationGate/focus proof/cleanup
      // stay host-side.
      input: createGuiInput(s.ae),
      // Host-side project guard (Issue #385): the session-attested
      // app.project.file.fsName forwarded into runOperation, which
      // injects it into the consent-bound source. Required on the
      // attached lane — mutations without an attestable project file
      // refuse before consent.
      hostProjectGuard: typeof s.hostProjectGuard === "string" && s.hostProjectGuard.length > 0
        ? s.hostProjectGuard
        : null,
      hostProjectGuardRequired: s.hostProjectGuardRequired === true,
    };
  }
  if (kind === "a8n") {
    await admitSessionRoute(SESSION_ROUTE_BY_KIND[kind], {
      aeA8nRoot: typeof options.aeA8nRoot === "string" ? options.aeA8nRoot : undefined,
      admissionGate: options.admissionGate,
    });
    const tdir = join(EXP, "a8n-transport", "session.mjs");
    if (!existsSync(tdir)) {
      const e = new Error(
        "a8n session requires packages/ae-devtools-cli/a8n-transport (Issue #49) — not present on this branch",
      );
      e.code = "A8N_TRANSPORT_MISSING";
      throw e;
    }
    const { openSliceSession } = await import(pathToFileURL(tdir).href);
    const s = await openSliceSession({
      aeA8nRoot: typeof options.aeA8nRoot === "string" ? options.aeA8nRoot : undefined,
      installDir: typeof options.installDir === "string" ? options.installDir : undefined,
      workdir: typeof options.workdir === "string" ? options.workdir : undefined,
      // Dispatch budgets apply to owned sessions too (Issue #383) — the
      // openers derive a compatible deadline/callTimeout pair and refuse
      // an explicitly incompatible one.
      callTimeoutMs: Number.isFinite(options.callTimeoutMs) ? options.callTimeoutMs : undefined,
      deadlineMs: Number.isFinite(options.deadlineMs) ? options.deadlineMs : undefined,
    });
    return {
      kind: "a8n",
      evidenceLevel: "verified on real host (macOS)",
      runner: s.runner,
      pin: s.pin,
      close: () => s.close(),
      // ae-a8n session root — see a8n-attached above (Issue #408).
      sessionRoot: typeof s.sessionRoot === "string" ? s.sessionRoot : null,
      meta: {
        aeVersion: s.info?.version ?? null,
        ownership: s.ownership?.kind ?? null,
        aeA8nHead: s.aeA8nHead ?? null,
      },
      slice: s,
      policy: null,
      targetGuard: null,
      // ae-a8n panel surface — see a8n-attached above (Issue #436).
      panel: createGuiPanel(s.ae),
      // ae-a8n workspace surface — see a8n-attached above (Issue #438).
      workspace: createGuiWorkspace(s.ae),
      // ae-a8n GUI-evidence surface — see a8n-attached above (Issue #439).
      evidence: createGuiEvidence(s.ae),
      // ae-a8n OS-input surface (Issue #437 / ae-a8n#344).
      input: createGuiInput(s.ae),
      hostProjectGuard: null,
      hostProjectGuardRequired: false,
    };
  }
  const e = new Error(`unknown session kind '${kind}' (fake|a8n|a8n-attached)`);
  e.code = "USAGE";
  throw e;
}
