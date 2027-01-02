#!/usr/bin/env bun
//
// Download one claude CLI version's npm packages into a folder, checked against the registry's sha512
// (src/infrastructure/system/cliPackages.ts). For bin/container-build.sh; installs and runs nothing.
//
//   fetch-cli-packages.ts <x.y.z> <arm64|x64> <folder>
//
// Exit: 0 both files are there, 1 they are not usable, 2 usage, 75 the registry cannot be reached.
import { fetchCliPackages } from "../src/infrastructure/system/cliPackages.ts";

const [version, arch, dir, ...rest] = process.argv.slice(2);
if (!version || !arch || !dir || rest.length > 0) {
  console.error("usage: bin/fetch-cli-packages.ts <x.y.z> <arm64|x64> <folder>");
  process.exit(2);
}
const r = await fetchCliPackages({ version, arch, dir });
if (r.kind !== "ok") console.error(`fetch-cli-packages: ${r.why}`);
process.exit(r.kind === "ok" ? 0 : r.kind === "blocked" ? 75 : 1);
