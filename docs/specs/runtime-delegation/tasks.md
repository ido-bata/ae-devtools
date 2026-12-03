# Runtime delegation and consumer delivery — 0.9.0

Authority: #425, #426, ADR-0018 and existing session/diagnostics contracts. Parent program ido-bata/ae-a8n#337; upstream capability graph: ido-bata/ae-a8n specs/resilient-operation-control/tasks.md (#617). No change to authorization, public outcome semantics or supported scope by this task projection.

## Tasks

| ID | Ticket | Required delta / local proof | Dependency |
| --- | --- | --- | --- |
| D01 | #434 | In devtools-cli/session-guard.mjs retain run marker lifecycle, record sessionRoot from actual session identity; reapRun delegates via resolved ae-a8n AfterEffects.terminate and its required explicit permit. Preserve marker refusal checks. Remove duplicate AE census/AppleScript quit and any fallback host termination. Fake spy: exactly one delegated call for authorized owned target; zero calls for corrupt, missing root, foreign, attached, unproven ownership, unsupported runtime or missing permit. | published 0.7.0 contract, #460 |
| D02 | #433 | session-open/runOperation propagate upstream runtime fact references and structured nextActions through CLI/MCP/VSCode diagnostics; validate supported runtime API on resolved module including --ae-a8n-root. Never synthesize recovery success or rewrite original FAILED/UNKNOWN. | #460; exact public API |
| D03 | #434 | Pass a single remaining deadline budget across host/dispatch/recovery/suite boundaries; no restart of exhausted deadline and no duplicate side-effect retry. Retain waitForSupervisionPhase only as phase-deadline adapter, no duplicated decoder/health/wait semantics. Sync Skill/help/MCP description/examples to D02. | D01, D02 |
| D04 | #435 | Fake contract matrix: old/new builds, attached read-only, source maps, expired phase, UNKNOWN/late result, unsafe reap, CLI/MCP/VSCode same runtime facts/actions/diagnostics refs. Mechanically assert retired decoder/health/reaper absent; adapter exception only as ADR permits. | D01–D03 |
| D05 | #425 | Fixed 0.9.0 candidate: exact upstream pin, package and declared guarantees, same-bytes release acceptance per existing release spec. | D04 |

D01 and D02 may be implemented concurrently on independent paths, with integration in dependency order; D03/D04 cannot close on partial coverage. A TerminateReport is translated into existing devtools verdicts without upgrading refusal/unknown into success. Do not infer sessionRoot from an arbitrary path or fabricate a permit. Legacy markers that cannot establish required binding fail closed and remain inspectable. Reaping is not rebuilding. Preserve development-specific checkpoint, project guard, crash evidence correlation and diagnostic/source-map handling.

## GUI consumer tasks

| Ticket | Required upstream public contract | Local acceptance |
| --- | --- | --- |
| #436 | #343 panel | target/resize/readback/capture through standard surface; artifact reference and gate refusal |
| #437 | #344 input/IME | focus and real input channel, distinct CDP and OS results; cleanup failure not success |
| #438 | #345 workspace/editing (W1 and W2 independently); #603 for timeline | GUI act and independent readback; no scripting substitute; each operation's capability individually represented |
| #439 | #346 evidence | screen/render distinction, artifact correlation, recording lifecycle |
| #440 | corresponding consumer task | ordinary request through standard CLI/MCP/VSCode; agent evaluation and real-host evidence at fixed candidate |

Each consumer task requires D02's standard control surface and the matching upstream published contract, not all of Plan B. Contract-only implementation and fake tests may precede positive host proof; publication must accurately expose unsupported/gated operations. Exact-pin dependency bump is a separate ticket. No direct host helper, parallel GUI runtime or local build in the published path. Preserve all #426 acceptance requirements.

0.9.0 release scope is the completed D-INTEGRATION contract; GUI slices are included only when their own scope and candidate evidence are established. Unfinished GUI slices remain tracked; do not delay D-INTEGRATION solely for unrelated Plan B. Release merge/publication requires explicit authorization.
