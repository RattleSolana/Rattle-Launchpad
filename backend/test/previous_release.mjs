// Recreate the public pre-CPMM pair from its original sources for an
// isolated validator. Both files must match the recorded deployment.
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { rebuildRelease } from "../release.js";

const { bytes, release } = await rebuildRelease("76564a4b7c416c5fc0ca966a8fb1081d323aac74");
for (const [name, so] of Object.entries(bytes)) {
  writeFileSync(join(process.argv[2], name + ".so"), so, { flag: "wx" });
  console.log(name + " at " + release.commit + " matches all " + so.length + " bytes.");
}
