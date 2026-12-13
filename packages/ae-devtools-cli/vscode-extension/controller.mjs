/**
 * controller.mjs — VSCode-command-facing controller for the dev-loop
 * core (Issue #152, CAP050 slice 1).
 *
 * Thin wrapper: every operation delegates to the SAME surface the MCP
 * server uses — `callTool` over `dev-loop`/`runOperation` with a lazily
 * opened session from `mcp-server/session.mjs`. This module adds NO
 * dispatch path and NO permission path of its own:
 *
 *   discover / inspect — registry metadata, never open a session
 *   execute            — UI consent confirmations are collected HERE,
 *                        then forwarded as consent:"grant" +
 *                        confirmDestructive/confirmRender to the
 *                        canonical gates in runOperation. A declined
 *                        confirmation is a structured refusal and the
 *                        session is never opened.
 *   verify             — same consent contract as execute.
 *
 * The controller is vscode-free: the extension entry injects the real
 * `vscode` UI, tests inject a fake. `ui.confirm` must resolve true only
 * on an explicit affirmative user action.
 */
import { tmpdir } from "node:os";
import { join } from "node:path";
import { callTool } from "../mcp-server/tools.mjs";
import { openSession } from "../mcp-server/session.mjs";
import { closeSessionWithTimeout } from "../dev-loop/session-close.mjs";
import { createSurfaceGuard } from "../dev-loop/surface-guard.mjs";
import { lazyConsentAudit } from "../trusted-execution/consent-audit.mjs";
import { recordsFromExecuteResult, buildPublishPlan } from "./diagnostics.mjs";
import { resolveAeA8n } from "../a8n-transport/resolver.mjs";
import { PANEL_MUTATING_ACTIONS } from "../dev-loop/gui/panel.mjs";
import { WORKSPACE_MUTATING_ACTIONS } from "../dev-loop/gui/workspace.mjs";
import { EVIDENCE_MUTATING_ACTIONS } from "../dev-loop/gui/evidence.mjs";
import { INPUT_MUTATING_ACTIONS } from "../dev-loop/gui/input.mjs";
import { buildAttachConfig, writeLaunchJson } from "../vscode-debugger/src/gen.mjs";
import { validateLaunchJson, hasErrors } from "../vscode-debugger/src/schema.mjs";
import { runPreflight } from "../vscode-debugger/src/preflight.mjs";

export const EXTENSION_SCHEMA = "ae-devtools.vscode-extension/v1";

const DENY_ALL_UI = {
  async confirm() { return false; },
  async info() {},
  async error() {},
};

function uiDeclined(detail) {
  return {
    schema: EXTENSION_SCHEMA,
    status: "refused",
    stage: "ui-confirm",
    reason: "DECLINED_BY_USER",
    detail,
    dispatched: false,
    evidenceLevel: "no dispatch — UI confirmation gate",
  };
}

/**
 * @param {object} options
 * @param {"fake"|"a8n"|"a8n-attached"} [options.session="fake"]
 * @param {string} [options.aeA8nRoot]
 * @param {string} [options.installDir]
 * @param {string[]} [options.mutatingOps] — a8n-attached only: the
 *   explicit op-level mutation scope granted at session open (Issue
 *   #366); forwarded to the shared session opener, ignored elsewhere
 * @param {string} [options.projectFile] — a8n-attached only: expected
 *   open-project file path; the session refuses on mismatch (Issue #366)
 * @param {{confirm:Function, info?:Function, error?:Function}} [options.ui]
 * @param {Function} [options.sessionFactory] — (kind, opts) => session;
 *   defaults to mcp-server/session.mjs openSession. Injected by tests.
 * @param {number} [options.closeTimeoutMs] — bound for session.close()
 *   (default: the shared dev-loop close timeout, Issue #196)
 * @param {string} [options.runsDir] — run-guard marker dir for a8n
 *   sessions (default: devtools-cli RUNS_DIR; Issue #198 residue
 *   markers — surface "vscode", no attestation, reap/recover refuse)
 * @param {object} [options.consentAudit] — consent-decision audit sink
 *   (Issue #277); default lazy store in the shared tmpdir location
 */
export function createController(options = {}) {
  const {
    session: sessionKind = "fake",
    aeA8nRoot,
    installDir,
    aeVersion,
    mutatingOps,
    projectFile,
    ui = DENY_ALL_UI,
    sessionFactory = openSession,
    closeTimeoutMs,
    runsDir,
    consentAudit: consentAuditOpt,
  } = options;

  // Run-guard residue markers for a8n sessions only (Issue #198, 案 C)
  // — same contract as the MCP server: marker on session open, request
  // lifecycle events per dispatch, NO session.process attestation, so
  // reap/recover keep refusing (fail-closed). Fake sessions get none.
  const guard = createSurfaceGuard({
    surface: "vscode", sessionKind, dir: runsDir,
  });

  // Consent-decision audit (Issue #277): lazy so constructing a
  // controller never mints the directory; shares the CLI/MCP default
  // location so decisions correlate across surfaces.
  const consentAudit = consentAuditOpt !== undefined
    ? consentAuditOpt
    : lazyConsentAudit(
        process.env.AE_DEVTOOLS_CONSENT_AUDIT_DIR
          ?? join(tmpdir(), "ae-devtools-consent-audit"),
      );

  let sessionPromise = null;
  let resolvedSession = null;
  let sessionFailed = false;
  const getSession = () => {
    sessionPromise ??= (async () => {
      // Marker BEFORE open: a launch that dies mid-open still leaves
      // an attributable residue record.
      await guard.begin();
      try {
        const s = await sessionFactory(sessionKind, {
          aeA8nRoot,
          installDir,
          aeVersion: typeof aeVersion === "string" && aeVersion.length > 0 ? aeVersion : undefined,
          mutatingOps: Array.isArray(mutatingOps) ? mutatingOps : undefined,
          projectFile: typeof projectFile === "string" && projectFile.length > 0 ? projectFile : undefined,
        });
        guard.mark(s);
        resolvedSession = s;
        return s;
      } catch (e) {
        guard.failOpen();
        throw e;
      }
    })();
    sessionPromise.catch(() => { sessionFailed = true; });
    return sessionPromise;
  };

  // Dir-addressed supervision reads (ae_supervision sessionRoot/wait
  // paths that never opened a session) resolve the ae-a8n build the
  // same way the MCP server does — lazy + memoized, --ae-a8n-root
  // overrides the npm pin, failure degrades to an honest unavailable
  // report (Issue #434: no local decoder remains).
  let supervisionModulePromise = null;
  const resolveSupervisionModule = () => {
    if (!supervisionModulePromise) {
      supervisionModulePromise = resolveAeA8n({ aeA8nRoot })
        .then((r) => r?.mod ?? null)
        .catch(() => null);
    }
    return supervisionModulePromise;
  };

  async function tool(name, args) {
    const res = await callTool(name, args ?? {}, {
      getSession,
      sessionKind,
      resolveSupervisionModule,
      peekSession: () => ({
        session: resolvedSession,
        opening: sessionPromise !== null && resolvedSession === null && !sessionFailed,
        failed: sessionFailed,
      }),
      onRequestEvent: (ev) => guard.request(ev),
      consentAudit,
    });
    // callTool wraps the payload as MCP text content; unwrap it so
    // commands/tests see the honest payload (session.evidenceLevel
    // included) directly instead of a JSON string inside content[].
    const text = res?.content?.[0]?.text;
    let payload = {};
    try { payload = typeof text === "string" ? JSON.parse(text) : {}; } catch { payload = {}; }
    const { schema: sourceSchema = null, ...rest } = payload;
    return {
      schema: EXTENSION_SCHEMA,
      command: name,
      isError: res?.isError === true,
      sourceSchema,
      ...rest,
    };
  }

  /**
   * Attach a diagnostics publish plan (ae-devtools.diagnostics/v1
   * records → Problems-panel items) to execute/verify payloads.
   * Collection is read-only observation of the outcome — it never
   * changes dispatch, consent, or retry behavior.
   */
  async function withDiagnostics(payload) {
    const inner = payload?.result;
    if (!inner || typeof inner !== "object") return payload;
    // payload.session is the serialized sessionBlock (kind/evidenceLevel/
    // meta) — it carries no pin. The live session object does; without it
    // the diagnostics record loses the sessionId/dispatchId binding that
    // CLI and MCP records have (Issue #219).
    const live = await getSession().catch(() => null);
    const records = recordsFromExecuteResult(inner, {
      session: live !== null && typeof live === "object" && "pin" in live
        ? { kind: live.kind, pin: live.pin }
        : payload.session,
      requestId: inner.requestId,
    });
    // Always attach the publish plan — including an empty one — so the
    // Problems panel can clear stale ae-devtools entries after a clean
    // execute/verify instead of preserving the previous failure (Issue #302).
    return { ...payload, diagnostics: buildPublishPlan(records) };
  }

  return {
    /** Registry metadata only — never opens a session. */
    discover(args = {}) {
      return tool("ae_discover", args);
    },

    /** Session/API metadata — reports open-session state; never opens one. */
    sessionStatus() {
      return tool("ae_session", {});
    },

    /**
     * ae-a8n GUI-supervision status (Issue #409): the same durable
     * ae-a8n.supervision/v1 report the CLI `supervision` command and
     * MCP `ae_supervision` return — phase, observation health, and the
     * structured needs-human request. Read-only: never opens a session,
     * never dispatches, never probes the GUI; attached sessions get the
     * identical view with no ownership or mutation grant.
     */
    supervision(args = {}) {
      return tool("ae_supervision", args);
    },

    /** Op schema/metadata — never executes, never opens a session. */
    inspect(opId) {
      return tool("ae_inspect", { opId });
    },

    /**
     * Dispatch through the canonical path after explicit UI confirms.
     * Order: inspect (metadata gates) → destructive confirm → render
     * confirm → consent confirm → ae_execute. Any decline stops before
     * the session opens.
     */
    async execute({ opId, args = {} } = {}) {
      if (typeof opId !== "string" || opId.length === 0) {
        return {
          schema: EXTENSION_SCHEMA,
          status: "refused",
          stage: "adapter",
          reason: "USAGE",
          detail: "ae-devtools.execute requires an operation id",
          dispatched: false,
        };
      }
      const meta = await callTool("ae_inspect", { opId }, {});
      const metaText = meta?.content?.[0]?.text;
      let op = null;
      try { op = metaText ? (JSON.parse(metaText).op ?? null) : null; } catch { op = null; }
      if (!op) {
        return {
          schema: EXTENSION_SCHEMA,
          command: "ae_execute",
          status: "refused",
          stage: "adapter",
          reason: "UNKNOWN_OPERATION",
          detail: `no registered operation '${opId}'`,
          dispatched: false,
        };
      }

      let confirmDestructive = false;
      let confirmRender = false;
      if (op.destructive === true) {
        confirmDestructive = await ui.confirm({
          title: `Destructive operation: ${opId}`,
          detail: `'${opId}' changes or removes project/AE state and may not be undoable. Members: ${(op.members ?? []).join(", ") || "n/a"}.`,
          modal: true,
        });
        if (!confirmDestructive) {
          return uiDeclined(`destructive confirmation declined for '${opId}'`);
        }
      }
      if (op.requiresConfirm === "render") {
        confirmRender = await ui.confirm({
          title: `Render operation: ${opId}`,
          detail: `'${opId}' starts a real render (files written, long-running, UNKNOWN-unsafe). Verify queue contents and output ownership first.`,
          modal: true,
        });
        if (!confirmRender) {
          return uiDeclined(`render confirmation declined for '${opId}'`);
        }
      }
      const consent = await ui.confirm({
        title: `Dispatch ${opId} on ${sessionKind} session?`,
        detail: `Session kind '${sessionKind}' — evidence level is NOT upgraded by this command. consent:"grant" is forwarded to the canonical consent gate; the core still enforces scope/confirm rules.`,
        modal: true,
      });
      if (!consent) {
        return uiDeclined(`consent declined for '${opId}'`);
      }

      const res = await tool("ae_execute", {
        opId,
        args,
        consent: "grant",
        confirmDestructive,
        confirmRender,
      });
      return withDiagnostics(res);
    },

    /** Post-execution read-back; same consent contract as execute. */
    async verify() {
      const consent = await ui.confirm({
        title: "Verify observable AE state?",
        detail: "Runs a read-only registry op (default read.projectSummary) through the canonical dispatch path with consent:\"grant\".",
        modal: true,
      });
      if (!consent) {
        return uiDeclined("verify consent declined");
      }
      return withDiagnostics(await tool("ae_verify", { consent: "grant" }));
    },

    /**
     * ae-a8n GUI panel surface (Issue #436 / ae-a8n#343): identify /
     * measure / resize / restore / capture / capabilities via the
     * ae_panel MCP tool — the same dev-loop/gui/panel.mjs adapter the
     * CLI uses, so runtime facts are identical across surfaces. NOT a
     * registry dispatch: it never crosses runOperation; ae-a8n's own
     * panelMutationGate and UNKNOWN-hold rules apply host-side.
     * One UI consent confirm gates every action (even read-only ones
     * lazily open a session that can launch AE); mutating actions are
     * modal and named as GUI mutations.
     */
    async panel({ action, locator, size } = {}) {
      if (typeof action !== "string" || action.length === 0) {
        return {
          schema: EXTENSION_SCHEMA,
          status: "refused",
          stage: "adapter",
          reason: "USAGE",
          detail: "ae-devtools.panel requires an action (capabilities|identify|measure|resize|restore|capture)",
          dispatched: false,
        };
      }
      const mutating = PANEL_MUTATING_ACTIONS.includes(action);
      const consent = await ui.confirm({
        title: `Panel ${action} on ${sessionKind} session?`,
        detail: mutating
          ? `'${action}' MUTATES After Effects GUI panel state (ae-a8n panelMutationGate applies host-side). Evidence level is NOT upgraded by this command.`
          : `'${action}' observes the ae-a8n GUI panel surface. Opening the session can launch AE; evidence level is NOT upgraded by this command.`,
        modal: true,
      });
      if (!consent) {
        return uiDeclined(`panel '${action}' consent declined`);
      }
      return tool("ae_panel", { action, locator, size, consent: "grant" });
    },

    /**
     * ae-a8n workspace surface (Issue #438 / ae-a8n#345): observe /
     * listWorkspaces / switchTo / arrange / verifyRestore / capabilities
     * via the ae_workspace MCP tool — the same dev-loop/gui/workspace.mjs
     * adapter the CLI uses. NOT a registry dispatch: it never crosses
     * runOperation; ae-a8n's workspaceMutationGate and UNKNOWN-hold
     * rules apply host-side (switchTo is permitted on the cleared
     * menu-invoke class; arrange reports unsupported until the drag
     * vehicle lands). One UI consent confirm gates every action —
     * even read-only ones lazily open a session that can launch AE;
     * mutating actions are modal and named as GUI mutations.
     */
    async workspace({ action, name, request, expected } = {}) {
      if (typeof action !== "string" || action.length === 0) {
        return {
          schema: EXTENSION_SCHEMA,
          status: "refused",
          stage: "adapter",
          reason: "USAGE",
          detail: "ae-devtools.workspace requires an action (capabilities|observe|listWorkspaces|switchTo|arrange|verifyRestore)",
          dispatched: false,
        };
      }
      const mutating = WORKSPACE_MUTATING_ACTIONS.includes(action);
      const consent = await ui.confirm({
        title: `Workspace ${action} on ${sessionKind} session?`,
        detail: mutating
          ? `'${action}' MUTATES After Effects GUI workspace state (ae-a8n workspaceMutationGate applies host-side). Evidence level is NOT upgraded by this command.`
          : `'${action}' observes the ae-a8n workspace surface. Opening the session can launch AE; evidence level is NOT upgraded by this command.`,
        modal: true,
      });
      if (!consent) {
        return uiDeclined(`workspace '${action}' consent declined`);
      }
      return tool("ae_workspace", { action, name, request, expected, consent: "grant" });
    },

    /**
     * ae-a8n GUI-evidence surface (Issue #439 / ae-a8n#346): document /
     * refs / setRefs / artifacts / join / discover / recordStart /
     * recordStop / recordActive / capabilities via the ae_evidence MCP
     * tool — the same dev-loop/gui/evidence.mjs adapter the CLI uses.
     * NOT a registry dispatch: it never crosses runOperation; ae-a8n's
     * §5.7 recording-authorization gate applies host-side and
     * options.authorization passes through VERBATIM. One UI consent
     * confirm gates every action — even read-only ones lazily open a
     * session that can launch AE; state-changing actions are modal.
     */
    async evidence({ action, requestId, refs, scope, options, id } = {}) {
      if (typeof action !== "string" || action.length === 0) {
        return {
          schema: EXTENSION_SCHEMA,
          status: "refused",
          stage: "adapter",
          reason: "USAGE",
          detail: "ae-devtools.evidence requires an action (capabilities|document|refs|setRefs|artifacts|join|discover|recordStart|recordStop|recordActive)",
          dispatched: false,
        };
      }
      const mutating = EVIDENCE_MUTATING_ACTIONS.includes(action);
      const consent = await ui.confirm({
        title: `Evidence ${action} on ${sessionKind} session?`,
        detail: mutating
          ? `'${action}' CHANGES evidence/recording state (recording lifecycle, consumerRefs, or render discovery). The §5.7 authorization grant is forwarded verbatim — this command never mints consent.`
          : `'${action}' reads the ae-a8n GUI-evidence index. Opening the session can launch AE; evidence level is NOT upgraded by this command.`,
        modal: true,
      });
      if (!consent) {
        return uiDeclined(`evidence '${action}' consent declined`);
      }
      return tool("ae_evidence", { action, requestId, refs, scope, options, id, consent: "grant" });
    },

    /**
     * ae-a8n OS-input surface (Issue #437 / ae-a8n#344): capabilities /
     * identify / IME+clipboard observe / gated mutations via the
     * ae_input MCP tool — the same dev-loop/gui/input.mjs adapter the
     * CLI uses. NOT a registry dispatch: ae-a8n's inputMutationGate,
     * GUI lease, focus proof and cleanup apply host-side, and mutation
     * verdicts pass through verbatim (a refusal is evidence, not an
     * exception). One UI consent confirm gates every action — even
     * read-only ones lazily open a session that can launch AE;
     * state-changing actions are modal.
     */
    async input({ action, locator, args } = {}) {
      if (typeof action !== "string" || action.length === 0) {
        return {
          schema: EXTENSION_SCHEMA,
          status: "refused",
          stage: "adapter",
          reason: "USAGE",
          detail: "ae-devtools.input requires an action (capabilities|identify|imeModeQuery|clipboardRead|compositionObserve|focus|press|keyDown|keyUp|typeSequential|typeDirect|selectAll|replace|deleteBackward|deleteForward|clipboardWrite|imeModeSelect|click|drag|scroll|hover)",
          dispatched: false,
        };
      }
      const mutating = INPUT_MUTATING_ACTIONS.includes(action);
      const consent = await ui.confirm({
        title: `Input ${action} on ${sessionKind} session?`,
        detail: mutating
          ? `'${action}' POSTS OS-level input to the After Effects GUI (keys/clicks/text/clipboard). ae-a8n's inputMutationGate, focus proof and cleanup apply host-side — the verdict passes through verbatim; this command never bypasses a gate.`
          : `'${action}' reads input/IME/clipboard state on the ae-a8n input surface. Opening the session can launch AE; evidence level is NOT upgraded by this command.`,
        modal: true,
      });
      if (!consent) {
        return uiDeclined(`input '${action}' consent declined`);
      }
      return tool("ae_input", { action, locator, args, consent: "grant" });
    },

    /**
     * ae-devtools.debug.setup (Issue #154): generate/merge the
     * attach-only launch.json via the packaged vscode-debugger (#53)
     * and re-validate the document. Attach-only by contract — launch
     * requests bypass the owned-session dispatch path and are never
     * emitted.
     */
    debugSetup({ projectDir, hostAppSpecifier, engineName = "main" } = {}) {
      if (typeof hostAppSpecifier !== "string" || hostAppSpecifier.length === 0) {
        return {
          schema: EXTENSION_SCHEMA,
          command: "ae-devtools.debug.setup",
          status: "refused",
          stage: "usage",
          reason: "USAGE",
          detail: "debug.setup requires hostAppSpecifier (set ae-devtools.debug.hostAppSpecifier — the authoritative string is shown by the Adobe.extendscript-debug app picker)",
          dispatched: false,
        };
      }
      try {
        const config = buildAttachConfig({ hostAppSpecifier, engineName });
        const written = writeLaunchJson(projectDir ?? process.cwd(), config);
        // writeLaunchJson already contract-validated the merged doc
        // (fail-closed on our config); re-check the emitted config here
        // so the command result carries the diagnostics explicitly.
        const diagnostics = validateLaunchJson({
          version: "0.2.0",
          "configurations": [written.config],
        });
        return {
          schema: EXTENSION_SCHEMA,
          command: "ae-devtools.debug.setup",
          status: hasErrors(diagnostics) ? "failed" : "ok",
          path: written.path,
          merged: written.merged,
          preservedComments: written.preservedComments,
          config: written.config,
          diagnostics,
          note: "attach-only configuration; dispatch of the debugged script stays on the owned-session transport — the debugger attaches to breakpoints/errors in what the session evaluates",
        };
      } catch (e) {
        return {
          schema: EXTENSION_SCHEMA,
          command: "ae-devtools.debug.setup",
          status: "refused",
          stage: "adapter",
          reason: "WRITE_FAILED",
          detail: e?.message ?? String(e),
          dispatched: false,
        };
      }
    },

    /**
     * ae-devtools.debug.attach (Issue #154): attach preflight via the
     * packaged vscode-debugger. Fail closed — only
     * `ready-owned-session` is attachable; every other verdict returns
     * guidance, never an attach claim. `debugCompletionClaimed` is
     * always false upstream.
     */
    debugAttach({ hostAppSpecifier, ownedPid, preflightDeps } = {}) {
      const pid = ownedPid === null || ownedPid === undefined || ownedPid === ""
        ? null
        : Number(ownedPid);
      if (pid !== null && !Number.isInteger(pid)) {
        return {
          schema: EXTENSION_SCHEMA,
          command: "ae-devtools.debug.attach",
          status: "refused",
          stage: "usage",
          reason: "USAGE",
          detail: "ownedPid must be an integer pid or empty",
          dispatched: false,
        };
      }
      const preflight = runPreflight({
        specifier: typeof hostAppSpecifier === "string" && hostAppSpecifier.length > 0 ? hostAppSpecifier : null,
        ownedPid: pid,
        deps: preflightDeps ?? {},
      });
      return {
        schema: EXTENSION_SCHEMA,
        command: "ae-devtools.debug.attach",
        status: preflight.attachAttemptable ? "ok" : "blocked",
        preflight,
        guidance: preflight.attachAttemptable
          ? "Preflight attests a single owned AE instance (attestation-grade). Start the Adobe.extendscript-debug attach session from the generated launch.json; real attach remains UNVERIFIED until observed."
          : "Attach is not claimed. Resolve the preflight reasons (owned AE session via ae-a8n, single unambiguous instance, correct hostAppSpecifier), then re-run. Debugger attach never bypasses the owned-session dispatch path.",
      };
    },

    /** Close the shared session if one was opened. Safe to call always.
     *  Bounded by the shared dev-loop close timeout (Issue #196) — a
     *  hung close reports {closed:false, error} instead of pinning
     *  deactivate() forever. Finalizes the a8n run-guard marker:
     *  "closed" removes it, "close-failed" keeps it as residue
     *  (Issue #198). */
    async close() {
      if (sessionPromise === null) return { closed: false };
      let closeFailed = false;
      try {
        const s = await sessionPromise;
        const r = await closeSessionWithTimeout(s, { timeoutMs: closeTimeoutMs });
        if (r.ok === false) {
          closeFailed = true;
          return { closed: false, error: r.error };
        }
        return { closed: true };
      } catch {
        closeFailed = true;
        return { closed: false, error: "session close failed" };
      } finally {
        guard.end(closeFailed ? "close-failed" : "closed");
        sessionPromise = null;
      }
    },
  };
}
