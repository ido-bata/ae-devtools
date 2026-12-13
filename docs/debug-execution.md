# Debug execution — real-host entry inventory and admission state

Contract source: `skills/debug-execution`（aude-skills v0.17.1、hard-timeout
reference）。Machine-readable route record:
[`packages/ae-devtools-cli/debug-routes.json`](../packages/ae-devtools-cli/debug-routes.json)。
Enforcement: [`core/debug-admission.mjs`](../packages/ae-devtools-cli/core/debug-admission.mjs)
called from [`dev-loop/session-open.mjs`](../packages/ae-devtools-cli/dev-loop/session-open.mjs)
— the single boundary every real-host session open passes through.

## Route record semantics

- `qualified` — admitted; only `devtools-session-fake`（OS process を持たない
  in-process fake host）
- `unqualified` / `unknown` — launch 前に BLOCKED。route record は enforcement
  ではなく宣言であり、実 enforcement は ae-a8n の compiled RouteGate
  （`dist/admission/`）が行う
- admission は ae-a8n へ **委譲** する。この repo は route record と呼び出し
  境界だけを持ち、独自の GUI injection / daemon / timeout 機構を重複実装しない
- 解決される ae-a8n に `dist/admission/` が無い（npm pin 0.7.0 等）場合、
  real-host route は全て `ADMISSION_UNAVAILABLE` で fail-closed

## 実機入口 inventory

| 入口 | session kind / 経路 | route id | 現在の qualification |
|---|---|---|---|
| CLI dev-loop（`core/cli.mjs` → `openSession`） | `a8n` owned launch | `devtools-session-owned-ae` | unqualified |
| 同上 attach 指定 | `a8n-attached`（user 所有の起動済み AE へ read-only attach） | `devtools-session-attached-ae` | unqualified |
| MCP server `ae_*` tools（lazy session open。`stdio.mjs` → `mcp-server/session.mjs`） | `a8n` | `devtools-session-owned-ae` | unqualified |
| `conformance/mcp-real.mjs` / `mcp-server/real-run.mjs`（MCP stdio driver） | spawn した server 内で `a8n` | `devtools-session-owned-ae` | unqualified |
| `a8n-transport/lifecycle/real-run.mjs` | `openRealRunSession` → `openSession("a8n")` | `devtools-session-owned-ae` | unqualified |
| `jsx-toolchain/real-run.mjs` | 同上 | `devtools-session-owned-ae` | unqualified |
| `conformance/real-run.mjs` | 同上 | `devtools-session-owned-ae` | unqualified |
| `eval/run.mjs --backend a8n` | `eval/backends.mjs` → `openRealRunSession` | `devtools-session-owned-ae` | unqualified |
| VSCode extension（`controller.mjs` → `mcp-server/session.mjs`） | `a8n` / `a8n-attached` | 各 session route | unqualified |
| `vscode-debugger` preflight + `ae-devtools.debug.attach` | attach-only、launch なし。real attach は設計上 UNVERIFIED | `devtools-vscode-debug-attach` | unknown |
| `experiments/read-only-probe` | 手動実行の evidence collector（非 shipped）。実 AE への観測接続は過去証跡のみ | route record 対象外 — shipped enforcement point を持たない | unknown（現行資格なし） |
| `experiments/native-sdk` / `runtime-bridge` | build/contract fixture。実機 launch entry なし | route record 対象外 | — |

fake host 系（`agent-loop`、`scripting-adapters` fake、`eval --backend fake`、
MCP/CLI/VSCode の default session）は OS process を持たず
`devtools-session-fake`（qualified）を通る。admission gate は参照しない。

## Qualification の現状（正直な記録）

- **全 real-host route は未資格**。理由は 2 層ある:
  1. ae-devtools 側の launch path に独立 deadline enforcer・非逸脱
     containment が未配線（macOS host-native の setsid/launchd/XPC escape は
     未証明）
  2. 解決される ae-a8n が admission gate を提供するのは release-0-8.0+ のみ。
     npm pin `0.7.0` には `dist/admission/` が無く、`--ae-a8n-root` 無しでは
     `ADMISSION_UNAVAILABLE` で全 real-host route が refuse される
- 過去の real-run 証跡（`docs/evidence/`、capability-catalog の real-host
  conformance 記録等）は**観測事実として保存**するが、現行 route の
  qualification PASS には流用しない
- route を qualified にするには: (a) ae-a8n>=0.8.0（または built checkout）
  の gate 解決、(b) 当該 backend+platform での enforceable containment の
  実証、(c) 独立 enforcer + fault fixtures の通過、(d) zero residual の独立
  確認 — を全て実機で行い、この record の `qualification`/`evidence` を
  実測値で更新する

## Deny / fault fixture（`dev-loop/tests/admission.test.mjs`）

実 AE 無しで検証する refusal 系:

- fake session は gate を参照しない
- refusing gate → `a8n` / `a8n-attached` とも transport import 前に
  `ADMISSION_REFUSED`（routeId・owner の対応を検証）
- admitting stub → admission を通過して transport 層へ進む（ordering 証明）
- ae-a8n gate 不在 → `ADMISSION_UNAVAILABLE`（fail-closed）
- route record の構造的正直性（real-host route は全て
  unqualified/unknown + blockedReason）

独立 timeout / containment の fault fixture は ae-a8n 側
（`test/admission/*.test.ts`、実 process fixture）が正本。この repo は
enforcement を重複実装しない。

## 非 GUI 補足

- 非標準 GUI・生 OS 入力・activation・clipboard・権限付与は、方法・対象・
  時間・scope を限定した**現在の interaction に対する明示認可**が必要。
  過去の認可・idle 判定・委譲・release gate・製品 permit は代替しない
- 実機検証が BLOCKED の場合は証跡を NOT_RUN/BLOCKED として記録し、
  独立作業を継続する。foreground fallback は存在しない
