/* oxlint-disable no-var -- ExtendScript ES3 target: let/const do not exist in this engine. */ // mutateFail.jsx — adds an item, THEN throws: partial mutation
// persists in the fake host even though the script FAILED.
var _it = app.project.items.add({ name: "partial" });
throw new Error("boom after mutation");
