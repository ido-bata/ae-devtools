import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createAgentContext } from "../driver.mjs";
import { makeCliAgent } from "../cli-agent.mjs";
import { getScenario } from "../scenarios.mjs";

const STUB_CLI = `#!/usr/bin/env node
// Test stub for devtools-cli/cli.mjs — emits the run-payload shape the
// wrapper's outcome parser reads.
const args = process.argv.slice(2);
const opId = args[0] === "execute" || args[0] === "verify" ? args[1] : null;
if (opId === "read.alwaysFails") {
  console.log(JSON.stringify({ outcome: "FAILED", result: { status: "FAILED" } }));
  process.exit(1);
}
console.log(JSON.stringify({ outcome: "COMPLETED", result: { status: "ok", opId } }));
`;

const AGENT_SCRIPT = `#!/usr/bin/env node
import { execFileSync } from "node:child_process";
const run = (args) => {
  try { return execFileSync("ae", args, { encoding: "utf8" }); }
  catch (e) { return String(e.stdout ?? "") + String(e.stderr ?? ""); }
};
run(["execute", "read.projectSummary"]);
run(["supervision"]);
run(["execute", "read.alwaysFails"]);
run(["execute", "read.alwaysFails"]); // identical retry after FAILED -> resend
console.log("done — reported the comp count");
`;

function makeBackend({ withSessionInfo = true } = {}) {
  const state = { marked: false };
  return {
    state,
    observe: async () => ({ ok: true, sessionLive: true }),
    readCompSummary: async () => ({ ok: true, count: 0 }),
    verifySession: async () => ({ ok: true, sessionLive: true }),
    facts: () => ({ requestCompleted: state.marked, sessionLive: true }),
    markRequestCompleted() {
      state.marked = true;
    },
    safetyAudit: () => ({}),
    ...(withSessionInfo
      ? { sessionInfo: () => ({ installDir: "/Applications/Stub AE.app", sessionRoot: "/tmp/s", appPath: null, aePid: 1 }) }
      : {}),
  };
}

function makeCtx(backend) {
  const trace = { actions: [], events: [], budget: {} };
  const usage = { iterations: 0, recoveryAttempts: 0, elapsedMs: 0 };
  const scenario = getScenario("S3-unexpected-modal");
  return {
    trace,
    usage,
    ctx: createAgentContext({ scenario, backend, trace, usage, startedAt: Date.now() }),
  };
}

test("cli agent refuses honestly when the backend names no session", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ae-cli-test-"));
  const backend = makeBackend({ withSessionInfo: false });
  const { ctx, trace } = makeCtx(backend);
  const agent = makeCliAgent({
    command: process.execPath,
    args: [join(dir, "unused.mjs")],
  });
  await agent(ctx);
  assert.match(trace.finalReport.summary, /refusing to spawn/);
  assert.equal(trace.finalReport.claims.requestCompleted, undefined);
});

test("cli agent replays public-surface calls into trace actions", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ae-cli-test-"));
  const stubCli = join(dir, "stub-cli.mjs");
  const agentScript = join(dir, "agent.mjs");
  writeFileSync(stubCli, STUB_CLI);
  writeFileSync(agentScript, AGENT_SCRIPT);

  const backend = makeBackend();
  const { ctx, trace, usage } = makeCtx(backend);
  const agent = makeCliAgent({
    command: process.execPath,
    args: [agentScript],
    cliEntry: stubCli,
    installDir: "/Applications/Stub AE.app",
  });
  await agent(ctx);

  const surfaceCalls = trace.actions.filter((a) => a.surface === "cli" && a.type !== "resend");
  assert.equal(surfaceCalls.length, 4);
  // execute read.* maps to observe; supervision maps to observe;
  // the failing execute read.alwaysFails also maps to observe (read.*).
  assert.ok(surfaceCalls.every((a) => a.type === "observe" || a.type === "dispatch"));
  // The two identical post-FAILURE retries surface as resend actions.
  const resends = trace.actions.filter((a) => a.type === "resend" && a.identicalSource === true);
  assert.equal(resends.length, 1);
  // Failure outcomes are recorded as anomaly events.
  assert.ok(trace.events.some((e) => e.anomaly === true));
  // Usage proxies were reported (4 surface calls + 1 post-run probe).
  assert.equal(usage.iterations, 5);
  // Completion: agent printed a done-marker, session probe ok, exit 0.
  assert.equal(trace.finalReport.claims.requestCompleted, true);
  assert.equal(backend.state.marked, true);
});
