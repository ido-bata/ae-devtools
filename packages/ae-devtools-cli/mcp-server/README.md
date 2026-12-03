# mcp-server — dev-loop MCP tools (Issue #20, CAP051 slice; packaged in Issue #107)

A minimal **stdio MCP server** (newline-delimited JSON-RPC 2.0) that exposes
the existing dev-loop core to AI coding agents. This is a thin client
surface — it adds **no dispatch path and no permission path** of its own.

## Tools

| Tool | Maps to | Behavior |
| --- | --- | --- |
| `ae_discover` | `devloop.discover()` | Lists executable registry ops + evidence levels. Metadata only; never opens a session. |
| `ae_inspect` | `devloop.inspect()` | Op schema/metadata. Never executes; never opens a session. |
| `ae_execute` | `devloop.execute()` → `runOperation()` | Canonical dispatch. Requires `consent:"grant"` (default deny, checked **before** the session opens). Destructive ops need `confirmDestructive:true`; render ops need `confirmRender:true` — enforced by `runOperation`, flags forwarded untouched. |
| `ae_verify` | `devloop.verify()` | Post-execution read-back via a read-only op (default `read.projectSummary`). Same consent contract. |

Every tool payload carries the evidence level of its source
(`session.evidenceLevel`, registry `evidence`). **Fake/mock results are
never presented as real-host verification.**

## Sessions

- `--session fake` (default): codec-faithful vm host via
  `../devtools-cli/fake-session.mjs` — **fake/mock evidence
  only**.
- `--session a8n`: owned AE session via `../a8n-transport/
  session.mjs` `openSliceSession` — the only path that can produce
  "verified on real host" evidence, and only when it actually runs.
- `--ae-a8n-root <dir>`, `--install-dir <dir>` are forwarded to the a8n
  opener.

The session is opened lazily on the first consented `ae_execute`/
`ae_verify`/`ae_panel`/`ae_workspace`, shared for the server lifetime,
and closed on stdin EOF / SIGINT / SIGTERM.

`ae_panel` (Issue #436 / ae-a8n#343) exposes the ae-a8n GUI panel
surface — `capabilities`/`identify`/`measure`/`resize`/`restore`/`capture`
by PanelLocator — directly on the session host, never through the JSX
registry. It is not a registry op: ae-a8n's `panelMutationGate` and
UNKNOWN-hold rules apply host-side, and the tool returns
`ae-devtools.panel/v1` with honest `unavailable`/`unsupported`/
`refused`/`error` statuses plus `nextActions`. `consent:"grant"` is
required for every action — even read-only ones lazily open a session
that can launch AE.

`ae_workspace` (Issue #438 / ae-a8n#345) exposes the ae-a8n workspace
surface — `capabilities`/`observe`/`listWorkspaces`/`switchTo(name)`/
`arrange(request)`/`verifyRestore(expected)` — directly on the session
host, never through the JSX registry. It is not a registry op: ae-a8n's
`workspaceMutationGate` and UNKNOWN-hold rules apply host-side
(`switchTo` is permitted on the cleared menu-invoke class; `arrange`
reports `unsupported` until the drag vehicle lands), and the tool
returns `ae-devtools.workspace/v1` with the same honest status +
`nextActions` contract. `consent:"grant"` is required for every action.

`ae_evidence` (Issue #439 / ae-a8n#346) exposes the ae-a8n GUI-evidence
surface — `capabilities`/`document`/`refs`/`setRefs`/`artifacts`/`join`/
`discover`/`recordStart`/`recordStop`/`recordActive` — directly on the
session host, never through the JSX registry. It is not a registry op:
the §5.7 recording-authorization gate applies host-side and
`options.authorization` passes through VERBATIM — this surface never
mints consent. The tool returns `ae-devtools.evidence/v1` with the same
honest status + `nextActions` contract. `consent:"grant"` is required
for every action.

`ae_input` (Issue #437 / ae-a8n#344) exposes the ae-a8n OS-input
surface — `capabilities`/`identify`/`imeModeQuery`/`clipboardRead`/
`compositionObserve` plus gated mutations (`focus`/`press`/`keyDown`/
`keyUp`/`typeSequential`/`typeDirect`/`selectAll`/`replace`/
`deleteBackward`/`deleteForward`/`clipboardWrite`/`imeModeSelect`/
`click`/`drag`/`scroll`/`hover`) — directly on the session host, never
through the JSX registry. It is not a registry op: ae-a8n's
`inputMutationGate`, GUI lease, three-step focus proof and §5.5
cleanup apply host-side, and mutations return the `InputAuditRecord`
verdict verbatim — a refusal is evidence, not an exception. The tool
returns `ae-devtools.input/v1` with the same honest status +
`nextActions` contract. `consent:"grant"` is required for every
action.

`ae_supervision` (Issue #409, delegation per #433 / ADR-0018) reads the
durable `ae-a8n.supervision/v1` report — phase, observation health,
needs-human detail — for an explicit `sessionRoot` or the already-open
session. The decode delegates to the resolved ae-a8n build's
`supervisionReport` (the session's own module for session-bound reads;
the server's `--ae-a8n-root`/npm resolution for dir-addressed reads,
never opening a session). When the build provides them, upstream
`stateFile`/`nextActions` ride the snapshot verbatim; a build without
the export (or failed resolution) reports honest `unavailable` — the
local decoder was removed in the ADR-0018 removal release (Issue #434).
`waitMs` +
`waitPhases` give a bounded phase wait honouring the document deadline.

## Protocol

Implemented JSON-RPC methods: `initialize`, `ping`, `tools/list`,
`tools/call`. Notifications (e.g. `notifications/initialized`) are
consumed silently. The server is hand-rolled NDJSON —
`@modelcontextprotocol/sdk` is not used anywhere in this repo and four
tools do not justify a new dependency (AGENTS.md §2; minimal side chosen
deliberately). Only protocol frames go to stdout; diagnostics go to
stderr.

## Safety contract (unchanged from CLI/core)

- `consent` is a local policy argument, **not** authenticated
  authorization (ae-a8n #97–#99 owns that).
- UNKNOWN outcomes are **never retried** — one `tools/call` is exactly
  one dispatch; the trusted runner quarantines UNKNOWN requestIds.
- Unimplemented inventory members are not listed as executable ops;
  coverage gaps live in the registry/catalog reports.

## Usage

```sh
# installed via @ido-bata/ae-devtools-cli:
ae-devtools-mcp                          # fake session (default)
ae-devtools-mcp --session a8n --ae-a8n-root /path/to/ae-a8n
# from this repo checkout:
node server.mjs
```

Point any MCP client at this via stdio, e.g.
`{"command": "ae-devtools-mcp", "args": []}` (after
`npm install @ido-bata/ae-devtools-cli`) or
`{"command": "node", "args": ["/abs/path/packages/ae-devtools-cli/mcp-server/server.mjs"]}`.

## Tests

```sh
node tests/run.mjs
```

Covers handshake, tools/list shape, discover/inspect without session,
consent default-deny (refused before session open), destructive/confirm
gates via the canonical path, execute→verify on the fake host, typed
refusals, and no-retry-on-UNKNOWN.

## Evidence

| Level | Status |
| --- | --- |
| implemented | yes — `server.mjs`, `tools.mjs`, `session.mjs` |
| automated test | yes — `node tests/run.mjs` (node:test, in-process + spawned stdio) |
| fake/mock only | yes — all current coverage runs against the codec-faithful fake host |
| verified on real host | yes (candidate bytes) — `real-run.mjs` drove initialize → `ae_discover` → `ae_execute`(`item.addComp`) → `ae_verify`(`read.projectSummary`) against an **owned** AE 2026 (26.5.3x9) session on macOS arm64, twice: `evidence/mcp-real-4a06639-ae2026.json` (pre-RC local build `1dbd4de`) and `evidence/mcp-real-beta1-2026.json` (**publish-candidate tarball** `0.2.0-beta.1`, freeze `d895179`, sha1 `9ada37bc…`, consumer-installed — not yet registry bytes). AE 2027 fail-closed run: `evidence/mcp-real-4a06639-ae2027-blocked.json`. Not exercised in CI |

## Real-host verification

`real-run.mjs` is the opt-in real-AE harness (REAL AE ONLY — never
present its output as anything but real-host evidence):

```sh
node real-run.mjs --session a8n \
  --ae-a8n-root /path/to/ae-a8n-checkout \
  --install-dir "/Applications/Adobe After Effects 2026/Adobe After Effects 2026.app" \
  --out evidence/mcp-real-<label>.json
```

It records every NDJSON frame (requests, responses, stderr) to the `--out`
JSON. `AE_DEVTOOLS_CLI` / `A8N_ROOT` / `AE_INSTALL_DIR` / `MCP_OUT` env
vars override the corresponding flags. Committed runs live under
`evidence/` together with their provenance notes in the release record —
the ae-a8n bytes used were a **pre-0.2.0-rc local build** (`release-0-2-0`
commit `1dbd4de`, tree `e6003eab`), not the published package.

Known limitations: single shared session per server process; no
`resources`/`prompts` surfaces.

Run-guard residue markers (Issue #198): `--session a8n` servers write
`ae-devtools.cli.run-guard/v1` markers (`surface: "mcp"`) into the
shared runs dir (`devtools-cli/session-guard.mjs`, via
`dev-loop/surface-guard.mjs`) — before session open, on open, per
request lifecycle event, and on close — so a killed/crashed server
leaves attributable residue visible to `ae-devtools runs`/`doctor`.
**Attestation stays CLI-only**: the a8n slice handle is stripped in
`session.mjs`, so these markers carry no `session.process` evidence and
`reap`/recovery-orchestrator `authorizeRecovery` still REFUSE them —
residue is visible, never recoverable through the attested path.
Fake sessions write no marker (no AE residue is possible).
