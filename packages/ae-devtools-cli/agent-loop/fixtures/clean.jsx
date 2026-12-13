/* oxlint-disable no-var -- ExtendScript ES3 target: let/const do not exist in this engine. */ // clean.jsx — regression fixture: must complete on first dispatch.
var f = app.project.items.add({ name: "take" });
f.name = "final";
return f.name;
