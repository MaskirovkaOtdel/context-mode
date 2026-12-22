// Security family (PowerShell pipeline): psDumpFiles only inspected the first pipeline stage, so
// `Write-Output x | Get-Content big.log` - a read command ignores its pipeline input - was missed.
// Run: node --test tests/0028-ps-pipeline-stages.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { psDumpFiles } from "../src/core/policy/powershell.ts";

const n = (script) => psDumpFiles(script, "/proj").length;

test("a dump in a later pipeline stage is found; a bounded or filtered one is not", () => {
  assert.equal(n("Get-Content C:\\big.log"), 1); // head form, as before
  assert.equal(n("Write-Output x | Get-Content C:\\big.log"), 1); // the gap
  assert.equal(n("Write-Output x | Get-Content C:\\big.log | Out-String"), 1);
  assert.equal(n("Write-Output x | Get-Content C:\\big.log | Select-Object -First 2"), 0);
  assert.equal(n("Get-Content C:\\big.log -TotalCount 5 | Out-String"), 0); // bounded by its own flag
  assert.equal(n("Get-Content C:\\big.log > out.txt"), 0); // redirected to a file
  assert.equal(n("Write-Output C:\\big.log"), 0); // naming a path is not reading it
});
