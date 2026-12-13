/* oxlint-disable no-var -- Fixture is ExtendScript ES3 style; var is the declaration form the target supports. */ // Minimal valid ExtendScript-bound script.
function greet(): string {
  return "hello ae " + app.version;
}
var msg: string = greet();
$.global.__toolchainProbe = msg;
