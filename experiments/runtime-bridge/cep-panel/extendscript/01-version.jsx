/* oxlint-disable no-var -- ExtendScript ES3 target: let/const do not exist in this engine. */ /*
 * 01-version.jsx — returns app.version as JSON.
 *
 * Status: UNVERIFIED. See ../../EXPERIMENT-LOG.md Probe 01 and
 * docs/architecture/research/07-real-ae-validation.md.
 *
 * This is the simplest probe. It exists to confirm that the
 * CSInterface.evalScript round-trip works end-to-end. Returns:
 *   { ok: true, payload: { version: "<x.y.z>" }, error: null }
 *
 * Per the CEP 12 Cookbook, `app.version` is a string; the exact
 * format ("25.0.0", "25.1.2", etc.) depends on the AE point
 * release. This probe does not assert any particular shape; the
 * Actual / Evidence sections of the EXPERIMENT-LOG entry are where
 * the observed value gets recorded.
 */

/*
 * util.jsx — JSON.stringify helpers that avoid circular refs and
 * projection-only fields for AE Scripting objects.
 *
 * Status: UNVERIFIED. This file has not been executed against a real
 * After Effects instance in the environment that produced this
 * repository (Linux on WSL2, no AE installed). It exists to SUPPORT
 * the verification probes, not to claim any behavior is validated.
 * See ../../EXPERIMENT-LOG.md and
 * docs/architecture/research/07-real-ae-validation.md.
 *
 * ExtendScript engine is ES3-ish. Avoid modern syntax. No arrow
 * functions, no `let`, no `const`, no `Promise`, no `Symbol`.
 * `var`, `function`, `for`, `if`, `try/catch`, `JSON.stringify`
 * (with the second-arg replacer for circular-ref detection).
 */

// jsonWrap(payload) — wraps a payload as `{ ok: <bool>, payload: <obj>, error: <string> }`
// and returns the JSON string. Probes use this so the panel side can
// rely on a uniform envelope.
function jsonWrap(ok, payload, error) {
  return JSON.stringify({
    ok: ok === true,
    payload: payload === undefined ? null : payload,
    error: error === undefined ? null : error
  });
}

// jsonOk(payload) — short form for the success path.
function jsonOk(payload) {
  return jsonWrap(true, payload, null);
}

// jsonErr(message) — short form for the failure path.
function jsonErr(message) {
  return jsonWrap(false, null, String(message));
}

try {
  var v = app.version;
  return jsonOk({ version: String(v) });
} catch (e) {
  return jsonErr("01-version failed: " + String(e));
}
