/* oxlint-disable no-var -- ExtendScript ES3 target: let/const do not exist in this engine. */ // Deliberate runtime fault for real-host sourcemap verification.
function boom() {
    var missing = __toolchainUndeclaredId;
    $.global.__toolchainBoom = missing;
}
boom();
//# sourceMappingURL=runtime-error.js.map