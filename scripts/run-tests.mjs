import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";

const testsDir = path.resolve("dist-test", "tests");
const files = fs
  .readdirSync(testsDir)
  .filter((f) => f.endsWith(".test.js"))
  .sort()
  .map((f) => path.join(testsDir, f));

if (files.length === 0) {
  console.error(`No .test.js files found in ${testsDir}`);
  process.exit(1);
}

const res = spawnSync(process.execPath, ["--test", ...files], {
  stdio: "inherit",
});

process.exit(res.status ?? 1);
