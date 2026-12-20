import { afterEach, describe, expect, test } from "bun:test";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig } from "../src/core/config.ts";
import { runSpecMutationSuite } from "../src/core/mutation.ts";
import { verifyCrateAndBuildReceipt } from "../src/core/receipt.ts";
import { createSpecLock } from "../src/core/spec-lock.ts";
import { buildRattleProvedCommand } from "../src/core/toolchain.ts";

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "clad-bridge-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("Full Rattle / Docker execution bridge", () => {
  test("builds linux/amd64 docker command when CLAD_DOCKER_IMAGE is configured", () => {
    const dir = makeTempDir();
    const config = loadConfig({
      rattleBinPath: null,
      rattleRunBinPath: null,
      rattleDockerImage: "ghcr.io/louisglen1/rattle-clad:v0.1.0",
    });
    const plan = buildRattleProvedCommand(config, dir, { threads: 4 });
    if (Bun.which("docker")) {
      expect(plan.backend).toBe("docker");
      expect(plan.cmd).toContain("--platform");
      expect(plan.cmd).toContain("linux/amd64");
      expect(plan.cmd).toContain("ghcr.io/louisglen1/rattle-clad:v0.1.0");
    } else {
      expect(plan.backend).toBe("unavailable");
    }
  });

  test("runs full .rt proved verification and kills .rt mutants via rattle-run bridge", () => {
    const binDir = makeTempDir();
    const crateDir = makeTempDir();
    mkdirSync(join(crateDir, "src"), { recursive: true });

    // Create a deterministic executable `rattle-run` shim that simulates a strict prover:
    // accepts `score >= bar` and rejects mutated `score > bar`.
    const fakeRattleRun = join(binDir, "rattle-run");
    writeFileSync(
      fakeRattleRun,
      `#!/usr/bin/env bash
set -euo pipefail
if grep -q "score >= bar" src/lib.rt; then
  echo "proved: ok"
  exit 0
else
  echo "error: postcondition failed for admit" >&2
  exit 1
fi
`,
      "utf8"
    );
    chmodSync(fakeRattleRun, 0o755);

    writeFileSync(
      join(crateDir, "src", "lib.rt"),
      `#[total]
pub fn admit(score: u32, bar: u32) -> bool
    ensures { result ≡ ge score bar }
{
    score >= bar
}
`,
      "utf8"
    );

    createSpecLock(crateDir);

    const config = loadConfig({
      rattleRunBinPath: fakeRattleRun,
      rattleBinPath: null,
    });

    const mutReport = runSpecMutationSuite(config, crateDir);
    expect(mutReport.baselinePassed).toBe(true);
    expect(mutReport.totalMutants).toBe(1);
    expect(mutReport.killed).toBe(1);
    expect(mutReport.survived).toBe(0);
    expect(mutReport.mutationScore).toBe(1);

    const receipt = verifyCrateAndBuildReceipt(config, crateDir, {
      requireSpecLock: true,
      runMutationChecks: true,
    });
    expect(receipt.verification.mode).toBe("rattle_full");
    expect(receipt.verification.checkedFiles).toContain("src/lib.rt");
    expect(receipt.mutationCoverage?.mutationScore).toBe(1);
    expect(receipt.overallVerdict).toBe("VERIFIED_WITH_TCB_NOTES");
  });
});
