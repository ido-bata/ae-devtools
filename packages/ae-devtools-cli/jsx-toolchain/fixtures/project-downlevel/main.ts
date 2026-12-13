import { makeReporter } from "./lib";

const r = makeReporter("helpers");
$.global.__toolchainHelpers = r.describe();
