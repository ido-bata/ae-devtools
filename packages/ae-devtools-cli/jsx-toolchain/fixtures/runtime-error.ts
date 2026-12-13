// Deliberate runtime fault for real-host sourcemap verification.
function boom(): void {
  const missing = __toolchainUndeclaredId;
  $.global.__toolchainBoom = missing;
}
boom();
