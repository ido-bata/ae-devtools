/**
 * activate.mjs — VSCode activation entry for AE DevTools (Issue #152).
 *
 * Registers the dev-loop commands and delegates ALL behavior to
 * controller.mjs. This file only adapts vscode UI (input boxes,
 * modal confirms, information messages) to the controller's injected
 * `ui` surface — no dispatch or permission logic lives here.
 */
import * as vscode from "vscode";
import { createController } from "./controller.mjs";
import { normalizedOutcome } from "../dev-loop/outcomes.mjs";
import { PANEL_ACTIONS } from "../dev-loop/gui/panel.mjs";
import { WORKSPACE_ACTIONS } from "../dev-loop/gui/workspace.mjs";
import { EVIDENCE_ACTIONS } from "../dev-loop/gui/evidence.mjs";
import { INPUT_ACTIONS } from "../dev-loop/gui/input.mjs";
import { diffPublishPlan } from "./diagnostics.mjs";

const SEVERITY_MAP = {
  error: vscode.DiagnosticSeverity.Error,
  warning: vscode.DiagnosticSeverity.Warning,
  info: vscode.DiagnosticSeverity.Information,
};

let diagnosticCollection = null;
const publishedUris = new Set();

function uriForItem(item) {
  const file = item.range?.file ?? item.file;
  if (typeof file === "string" && file.length > 0) {
    if (file.startsWith("/") || /^[A-Za-z]:[\\/]/.test(file)) {
      return vscode.Uri.file(file);
    }
    const folder = vscode.workspace.workspaceFolders?.[0];
    if (folder) return vscode.Uri.joinPath(folder.uri, file);
  }
  // No usable file — publish on a dedicated scheme rather than
  // inventing a workspace path. Problems panel still lists it.
  return vscode.Uri.parse(`ae-devtools:diagnostics/${item.kind ?? "record"}`);
}

function rangeForItem(item) {
  const r = item.range;
  if (!r) return new vscode.Range(0, 0, 0, 0);
  return new vscode.Range(r.start.line, r.start.character, r.end.line, r.end.character);
}

/**
 * Publish a controller `diagnostics` publish plan (built by
 * diagnostics.mjs) into the Problems panel. Positions come only from
 * resolved maps or the record's own fields — unmapped/no-position
 * records are shown with their mapping status, never a fabricated
 * location.
 */
function publishDiagnostics(plan) {
  if (!diagnosticCollection || !plan || !Array.isArray(plan.items)) return;
  // A present plan is authoritative for the ae-devtools collection:
  // empty plans clear every previously published URI (Issue #302).
  const diff = diffPublishPlan(plan, publishedUris, (item) => uriForItem(item).toString());
  for (const key of diff.clear) {
    diagnosticCollection.delete(vscode.Uri.parse(key));
    publishedUris.delete(key);
  }
  for (const { key, items } of diff.publish) {
    const uri = vscode.Uri.parse(key);
    const diags = items.map((item) => {
      const d = new vscode.Diagnostic(
        rangeForItem(item),
        item.message,
        SEVERITY_MAP[item.severity] ?? vscode.DiagnosticSeverity.Error,
      );
      d.source = `ae-devtools · ${item.kind}`;
      d.code = item.collector;
      // Surface mapping honesty in the Problems panel: an unmapped or
      // absent position is stated, not hidden.
      if (item.mappingStatus && item.mappingStatus !== "mapped" && item.mappingStatus !== "record-position") {
        d.message = `${item.message} [source position: ${item.mappingStatus}]`;
      }
      return d;
    });
    diagnosticCollection.set(uri, diags);
    publishedUris.add(key);
  }
}

function realUi() {
  return {
    async confirm({ title, detail, modal }) {
      const pick = await vscode.window.showWarningMessage(
        title,
        { modal: modal === true, detail },
        "Allow",
      );
      return pick === "Allow";
    },
    async info(message) {
      await vscode.window.showInformationMessage(message);
    },
    async error(message) {
      await vscode.window.showErrorMessage(message);
    },
  };
}

function summarize(payload) {
  // Honest one-line summary; the full payload stays available via
  // "Show Details". Evidence level is always surfaced — fake/mock
  // results are never presented as real-host verification.
  const evidence = payload?.session?.evidenceLevel ?? payload?.evidenceLevel ?? "n/a";
  const outcome = normalizedOutcome(payload) ?? payload?.error ?? "ok";
  return `AE DevTools: ${outcome} (evidence: ${evidence})`;
}

async function showResult(payload) {
  const detail = JSON.stringify(payload, null, 2);
  const pick = await vscode.window.showInformationMessage(
    summarize(payload),
    "Show Details",
  );
  if (pick === "Show Details") {
    const doc = await vscode.workspace.openTextDocument({
      content: detail,
      language: "json",
    });
    await vscode.window.showTextDocument(doc, { preview: true });
  }
}

async function promptOpId() {
  return vscode.window.showInputBox({
    title: "AE operation id",
    prompt: "Registry operation id, e.g. item.addComp (see ae-devtools.discover)",
    ignoreFocusOut: true,
  });
}

async function promptPanelLocator() {
  const raw = await vscode.window.showInputBox({
    title: "Panel locator (JSON, optional for capabilities)",
    prompt: 'e.g. {"titleMatch":"contains","title":"Project"} — PanelLocator fields: title/titleMatch/role/subrole/windowNumber',
    ignoreFocusOut: true,
  });
  if (raw === undefined || raw.trim() === "") return undefined;
  try {
    const v = JSON.parse(raw);
    if (v === null || typeof v !== "object" || Array.isArray(v)) throw new Error("not an object");
    return v;
  } catch {
    await vscode.window.showErrorMessage("Locator must be a JSON object; dispatch cancelled.");
    return null;
  }
}

async function promptPanelSize() {
  const raw = await vscode.window.showInputBox({
    title: "Panel size (JSON, resize only)",
    prompt: 'e.g. {"width":400,"height":300} — points; leave empty for other actions',
    ignoreFocusOut: true,
  });
  if (raw === undefined || raw.trim() === "") return undefined;
  try {
    const v = JSON.parse(raw);
    if (v === null || typeof v !== "object" || Array.isArray(v)) throw new Error("not an object");
    return v;
  } catch {
    await vscode.window.showErrorMessage("Size must be a JSON object; dispatch cancelled.");
    return null;
  }
}

async function promptWorkspaceName() {
  const name = await vscode.window.showInputBox({
    title: "Workspace name (switchTo)",
    prompt: "Target workspace name — pick one from ae_workspace listWorkspaces",
    ignoreFocusOut: true,
  });
  return name === undefined || name.trim() === "" ? undefined : name;
}

async function promptWorkspaceJson(title, prompt) {
  const raw = await vscode.window.showInputBox({ title, prompt, ignoreFocusOut: true });
  if (raw === undefined || raw.trim() === "") return undefined;
  try {
    const v = JSON.parse(raw);
    if (v === null || typeof v !== "object" || Array.isArray(v)) throw new Error("not an object");
    return v;
  } catch {
    await vscode.window.showErrorMessage("Value must be a JSON object; dispatch cancelled.");
    return null;
  }
}

async function promptArgsJson() {
  const raw = await vscode.window.showInputBox({
    title: "Operation arguments (JSON, optional)",
    prompt: 'e.g. {"name":"Comp 1"} — leave empty for {}',
    ignoreFocusOut: true,
  });
  if (raw === undefined || raw.trim() === "") return {};
  try {
    const v = JSON.parse(raw);
    if (v === null || typeof v !== "object" || Array.isArray(v)) throw new Error("not an object");
    return v;
  } catch {
    await vscode.window.showErrorMessage("Arguments must be a JSON object; dispatch cancelled.");
    return null;
  }
}

let controller = null;

export async function activate(context) {
  const config = vscode.workspace["getConfiguration"]("ae-devtools");
  controller = createController({
    session: config.get("session", "fake"),
    aeA8nRoot: config.get("aeA8nRoot"),
    installDir: config.get("installDir"),
    aeVersion: config.get("aeVersion"),
    mutatingOps: Array.isArray(config.get("attachedMutatingOps"))
      ? config.get("attachedMutatingOps").filter((v) => typeof v === "string")
      : undefined,
    projectFile: config.get("attachedProjectFile"),
    ui: realUi(),
  });

  diagnosticCollection = vscode.languages.createDiagnosticCollection("ae-devtools");
  context.subscriptions.push(diagnosticCollection);

  const reg = (id, fn) => context.subscriptions.push(
    vscode.commands.registerCommand(id, async () => {
      try {
        const result = await fn();
        publishDiagnostics(result?.diagnostics);
        await showResult(result);
      } catch (e) {
        await vscode.window.showErrorMessage(`AE DevTools ${id} failed: ${e?.message ?? e}`);
      }
    }),
  );

  reg("ae-devtools.discover", () => controller.discover());
  reg("ae-devtools.sessionStatus", () => controller.sessionStatus());
  reg("ae-devtools.supervision", () => controller.supervision());
  reg("ae-devtools.inspect", async () => {
    const opId = await promptOpId();
    if (!opId) return { schema: "ae-devtools.vscode-extension/v1", status: "cancelled", detail: "no operation id entered" };
    return controller.inspect(opId);
  });
  reg("ae-devtools.execute", async () => {
    const opId = await promptOpId();
    if (!opId) return { schema: "ae-devtools.vscode-extension/v1", status: "cancelled", detail: "no operation id entered" };
    const args = await promptArgsJson();
    if (args === null) return { schema: "ae-devtools.vscode-extension/v1", status: "cancelled", detail: "invalid arguments JSON" };
    return controller.execute({ opId, args });
  });
  reg("ae-devtools.verify", () => controller.verify());
  reg("ae-devtools.panel", async () => {
    const action = await vscode.window.showQuickPick(
      [...PANEL_ACTIONS],
      { title: "Panel action", placeHolder: "ae-a8n GUI panel surface (Issue #436)" },
    );
    if (!action) return { schema: "ae-devtools.vscode-extension/v1", status: "cancelled", detail: "no panel action selected" };
    const needsLocator = action !== "capabilities";
    const locator = needsLocator ? await promptPanelLocator() : undefined;
    if (locator === null) return { schema: "ae-devtools.vscode-extension/v1", status: "cancelled", detail: "invalid locator JSON" };
    if (needsLocator && locator === undefined) {
      return { schema: "ae-devtools.vscode-extension/v1", status: "cancelled", detail: `panel '${action}' requires a locator` };
    }
    const size = action === "resize" ? await promptPanelSize() : undefined;
    if (size === null) return { schema: "ae-devtools.vscode-extension/v1", status: "cancelled", detail: "invalid size JSON" };
    return controller.panel({ action, locator, size });
  });
  reg("ae-devtools.workspace", async () => {
    const action = await vscode.window.showQuickPick(
      [...WORKSPACE_ACTIONS],
      { title: "Workspace action", placeHolder: "ae-a8n workspace surface (Issue #438)" },
    );
    if (!action) return { schema: "ae-devtools.vscode-extension/v1", status: "cancelled", detail: "no workspace action selected" };
    let name;
    let request;
    let expected;
    if (action === "switchTo") {
      name = await promptWorkspaceName();
      if (name === undefined) return { schema: "ae-devtools.vscode-extension/v1", status: "cancelled", detail: `workspace '${action}' requires a name` };
    } else if (action === "arrange") {
      request = await promptWorkspaceJson(
        "Arrange request (JSON)",
        'arrange request object per the ae-a8n contract — see ae_workspace capabilities',
      );
      if (request === null) return { schema: "ae-devtools.vscode-extension/v1", status: "cancelled", detail: "invalid arrange request JSON" };
      if (request === undefined) return { schema: "ae-devtools.vscode-extension/v1", status: "cancelled", detail: `workspace '${action}' requires a request` };
    } else if (action === "verifyRestore") {
      expected = await promptWorkspaceJson(
        "Expected state (JSON)",
        "Expected workspace state — typically a prior ae_workspace observe result",
      );
      if (expected === null) return { schema: "ae-devtools.vscode-extension/v1", status: "cancelled", detail: "invalid expected-state JSON" };
      if (expected === undefined) return { schema: "ae-devtools.vscode-extension/v1", status: "cancelled", detail: `workspace '${action}' requires expected state` };
    }
    return controller.workspace({ action, name, request, expected });
  });
  reg("ae-devtools.evidence", async () => {
    const action = await vscode.window.showQuickPick(
      [...EVIDENCE_ACTIONS],
      { title: "Evidence action", placeHolder: "ae-a8n GUI-evidence surface (Issue #439)" },
    );
    if (!action) return { schema: "ae-devtools.vscode-extension/v1", status: "cancelled", detail: "no evidence action selected" };
    let requestId;
    let refs;
    let scope;
    let options;
    let id;
    if (action === "join") {
      requestId = await vscode.window.showInputBox({
        title: "Join requestId",
        prompt: "Evidence envelope requestId — from ae_evidence document operations[] / artifact operationIds",
        ignoreFocusOut: true,
      });
      if (requestId === undefined || requestId.trim() === "") {
        return { schema: "ae-devtools.vscode-extension/v1", status: "cancelled", detail: `evidence '${action}' requires a requestId` };
      }
    } else if (action === "setRefs") {
      refs = await promptWorkspaceJson(
        "Consumer refs (JSON)",
        'e.g. {"testId":"t-1","runId":"r-1","suite":"s"} — caller-supplied identities echoed verbatim',
      );
      if (refs === null) return { schema: "ae-devtools.vscode-extension/v1", status: "cancelled", detail: "invalid refs JSON" };
      if (refs === undefined) return { schema: "ae-devtools.vscode-extension/v1", status: "cancelled", detail: `evidence '${action}' requires refs` };
    } else if (action === "recordStart") {
      scope = await promptWorkspaceJson(
        "Capture scope (JSON)",
        'e.g. {"kind":"display"} or {"kind":"window","window":<PanelTarget from ae-devtools.panel identify>} — see ae_evidence capabilities',
      );
      if (scope === null) return { schema: "ae-devtools.vscode-extension/v1", status: "cancelled", detail: "invalid scope JSON" };
      if (scope === undefined) return { schema: "ae-devtools.vscode-extension/v1", status: "cancelled", detail: `evidence '${action}' requires a scope` };
      const rawOptions = await vscode.window.showInputBox({
        title: "Record options (JSON, optional)",
        prompt: 'e.g. {"fps":15,"maxDurationMs":60000,"authorization":{"scopes":["display"],"sessionKinds":["console"],"grantedBy":"user"}} — §5.7 grant passes through verbatim; omit for window/region on owned targets',
        ignoreFocusOut: true,
      });
      if (rawOptions !== undefined && rawOptions.trim() !== "") {
        try {
          options = JSON.parse(rawOptions);
          if (options === null || typeof options !== "object" || Array.isArray(options)) throw new Error("not an object");
        } catch {
          await vscode.window.showErrorMessage("Options must be a JSON object; dispatch cancelled.");
          return { schema: "ae-devtools.vscode-extension/v1", status: "cancelled", detail: "invalid options JSON" };
        }
      }
    } else if (action === "recordStop") {
      id = await vscode.window.showInputBox({
        title: "Segment id (recordStop)",
        prompt: "Segment id from ae_evidence recordStart / recordActive",
        ignoreFocusOut: true,
      });
      if (id === undefined || id.trim() === "") {
        return { schema: "ae-devtools.vscode-extension/v1", status: "cancelled", detail: `evidence '${action}' requires a segment id` };
      }
    }
    return controller.evidence({ action, requestId, refs, scope, options, id });
  });
  reg("ae-devtools.input", async () => {
    const action = await vscode.window.showQuickPick(
      [...INPUT_ACTIONS],
      { title: "Input action", placeHolder: "ae-a8n OS-input surface (Issue #437)" },
    );
    if (!action) return { schema: "ae-devtools.vscode-extension/v1", status: "cancelled", detail: "no input action selected" };
    let locator;
    let args;
    if (action !== "capabilities") {
      locator = await promptWorkspaceJson(
        "Panel locator (JSON)",
        'e.g. {"title":"Composition"} or {"role":"AXTextField"} — same vocabulary as ae-devtools.panel identify',
      );
      if (locator === null) return { schema: "ae-devtools.vscode-extension/v1", status: "cancelled", detail: "invalid locator JSON" };
      if (locator === undefined) return { schema: "ae-devtools.vscode-extension/v1", status: "cancelled", detail: `input '${action}' requires a locator` };
      const argHints = {
        press: '{"key":"return","modifiers":["cmd"],"times":1}',
        keyDown: '{"key":"a","modifiers":["cmd"]}',
        keyUp: '{"key":"a","modifiers":["cmd"]}',
        typeSequential: '{"text":"日本語"}',
        typeDirect: '{"text":"hello"}',
        replace: '{"text":"new value","entry":"sequential"}',
        deleteBackward: '{"count":1}',
        deleteForward: '{"count":1}',
        clipboardWrite: '{"text":"clip"}',
        imeModeSelect: '{"mode":"<mode from imeModeQuery>"}',
        click: '{"x":100,"y":200,"button":"left"}',
        drag: '{"from":{"x":10,"y":10},"to":{"x":100,"y":100}}',
        scroll: '{"deltaY":3}',
        hover: '{"x":50,"y":50}',
        compositionObserve: '{"surface":"fixture"}',
      };
      const hint = argHints[action];
      if (hint !== undefined) {
        args = await promptWorkspaceJson(
          `Input args for ${action} (JSON)`,
          `e.g. ${hint} — omit only when the action needs no arguments`,
        );
        if (args === null) return { schema: "ae-devtools.vscode-extension/v1", status: "cancelled", detail: "invalid args JSON" };
      }
    }
    return controller.input({ action, locator, args });
  });
  reg("ae-devtools.debug.setup", () => controller.debugSetup({
    projectDir: vscode.workspace.workspaceFolders?.[0]?.uri.fsPath ?? process.cwd(),
    hostAppSpecifier: config.get("debug.hostAppSpecifier", ""),
  }));
  reg("ae-devtools.debug.attach", () => controller.debugAttach({
    hostAppSpecifier: config.get("debug.hostAppSpecifier", ""),
    ownedPid: config.get("debug.ownedPid", ""),
  }));
}

export async function deactivate() {
  await controller?.close();
  controller = null;
  diagnosticCollection?.dispose();
  diagnosticCollection = null;
  publishedUris.clear();
}
