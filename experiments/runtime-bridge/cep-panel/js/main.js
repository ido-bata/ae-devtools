/*
 * main.js — minimal event wiring for the ae-devtools bridge panel.
 *
 * Status: UNVERIFIED. This file has not been executed against a real
 * After Effects instance in the environment that produced this
 * repository (Linux on WSL2, no AE installed). See
 * ../../EXPERIMENT-LOG.md and
 * docs/architecture/research/07-real-ae-validation.md.
 *
 * Wiring:
 *   - Each button calls csWrap.evalScriptFile(<probe .jsx path>, cb).
 *   - The callback writes its (err, value) pair into #result as JSON.
 *   - The "getCurrentApiVersion()" button writes into #api-version.
 *
 * The probes are bundled under ./extendscript/ inside this extension
 * (pre-inlined copies of the probes in ../extendscript/ with
 * util.jsx expanded, because evalScript strings do not process
 * #include).
 * CEP restricts file reads to the extension directory, so probes must
 * live inside the bundle.
 */
(function () {
  "use strict";

  // Resolve the probes directory once. The panel's install root is
  // its own folder; the extendscript probes sit alongside it.
  const PROBES = {
    "01": "./extendscript/01-version.jsx",
    "02": "./extendscript/02-activeItem.jsx",
    "03": "./extendscript/03-mutateInspect.jsx",
    "04": "./extendscript/04-exception.jsx",
    "05": "./extendscript/05-concurrent.jsx",
    "06": "./extendscript/06-concurrent.jsx",
    "07": "./extendscript/07-snapshot.jsx",
    "08": "./extendscript/08-identity.jsx"
  };

  function setResult(label, err, value) {
    const el = document.getElementById("result");
    const payload = {
      probe: label,
      err: err || null,
      value: value !== undefined ? value : null
    };
    el.textContent = JSON.stringify(payload, null, 2);
  }

  function setApiVersion(v) {
    const el = document.getElementById("api-version");
    el.textContent = JSON.stringify(v);
  }

  function runProbe(probeKey) {
    if (!window.csWrap) {
      setResult(probeKey, { kind: "no_csinterface" }, null);
      return;
    }
    const path = PROBES[probeKey];
    if (!path) {
      setResult(probeKey, { kind: "unknown_probe" }, null);
      return;
    }
    csWrap.evalScriptFile(path, function (err, value) {
      setResult(probeKey, err, value);
    });
  }

  function runApiVersion() {
    if (!window.csWrap) {
      setApiVersion({ error: "no_csinterface" });
      return;
    }
    setApiVersion(csWrap.getCurrentApiVersion());
  }

  function wire() {
    const ids = ["01", "02", "03", "04", "05", "06", "07", "08"];
    ids.forEach(function (k) {
      const btn = document.getElementById("btn-" + k);
      if (btn) btn.addEventListener("click", function () { runProbe(k); });
    });
    const apiBtn = document.getElementById("btn-api-version");
    if (apiBtn) apiBtn.addEventListener("click", runApiVersion);
    const clearBtn = document.getElementById("btn-clear");
    if (clearBtn) {
      clearBtn.addEventListener("click", function () {
        document.getElementById("result").textContent = "(cleared)";
      });
    }
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", wire);
  } else {
    wire();
  }
})();
