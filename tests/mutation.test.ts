import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig } from "../src/core/config.ts";
import {
  formatMutationMarkdown,
  generateCandidateMutants,
  runSpecMutationSuite,
  runSpecMutationSuiteAsync,
} from "../src/core/mutation.ts";
import {
  formatReceiptMarkdown,
  verifyCrateAndBuildReceipt,
} from "../src/core/receipt.ts";

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "clad-mut-test-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("clad Spec Mutation Testing (Contract Coverage Score)", () => {
  test("never mutates specs/ or .rt requires/ensures clauses; mutates .rt bodies cleanly", () => {
    const dir = makeTempDir();
    mkdirSync(join(dir, "specs"), { recursive: true });
    mkdirSync(join(dir, "src"), { recursive: true });

    writeFileSync(
      join(dir, "specs", "Lib.antt"),
      `data Mode : Type 0 where\n  safe : Mode\n  fast : Mode\n\ndefault_mode : Mode → Mode\ndefault_mode safe = safe\n`,
      "utf8"
    );

    writeFileSync(
      join(dir, "src", "lib.rt"),
      `#[total]
pub fn admit(score: u32, bar: u32) -> bool
    requires { bar > 0 }
    ensures { result ≡ true }
{
    let ok = score >= bar;
    let next = score + 1;
    state.day_best = 0;
    let reason = match ok {
        true => REASON_OK,
        false => REASON_LIMIT,
    };
    let snap = Snapshot {
        day_best: next,
    };
    ok
}
`,
      "utf8"
    );

    const mutants = generateCandidateMutants(dir);
    expect(mutants.length).toBeGreaterThanOrEqual(5);
    // Zero mutants may touch specs/ or requires/ensures lines
    expect(mutants.some((m) => m.relFile.startsWith("specs/"))).toBe(false);
    expect(
      mutants.some(
        (m) =>
          m.originalLine.includes("requires") ||
          m.originalLine.includes("ensures")
      )
    ).toBe(false);
    // Covers all key #369-inspired operators
    expect(mutants.some((m) => m.operator === "comparison_flip")).toBe(true);
    expect(mutants.some((m) => m.operator === "boundary_off_by_one")).toBe(true);
    expect(mutants.some((m) => m.operator === "state_zeroing")).toBe(true);
    expect(mutants.some((m) => m.operator === "statement_deletion")).toBe(true);
    expect(mutants.some((m) => m.operator === "match_arm_swap")).toBe(true);
  });

  const skipLiveAnttInCi = process.env.CI === "true" && !loadConfig().anttBinPath;

  test.skipIf(skipLiveAnttInCi)(
    "LIVE AnTT (parallel): strong contract kills 100% of injected implementation mutants",
    async () => {
      const config = loadConfig();
      const dir = makeTempDir();
      writeFileSync(
        join(dir, "antt-project.json"),
        JSON.stringify({ name: "strong_spec_demo", src: "." }),
        "utf8"
      );
      writeFileSync(
        join(dir, "Lib.antt"),
        `data Bit : Type 0 where
  b0 : Bit
  b1 : Bit

data Eq (A : Type 0) (x : A) : A → Type 0 where
  refl : Eq A x x

flip : Bit → Bit
flip b0 = b1
flip b1 = b0

spec_flip_b0 : Eq Bit (flip b0) b1
unfolding flip
spec_flip_b0 = refl

spec_flip_b1 : Eq Bit (flip b1) b0
unfolding flip
spec_flip_b1 = refl
`,
        "utf8"
      );

      const report = await runSpecMutationSuiteAsync(config, dir, {
        concurrency: 4,
      });
      expect(report.baselinePassed).toBe(true);
      expect(report.totalMutants).toBe(2);
      expect(report.killed).toBe(2);
      expect(report.survived).toBe(0);
      expect(report.mutationScore).toBe(1);
      expect(report.passed).toBe(true);

      const syncReport = runSpecMutationSuite(config, dir);
      expect(syncReport.mutationScore).toBe(1);

      const md = formatMutationMarkdown(report);
      expect(md).toContain("100.0%");
      expect(md).toContain("STRONG_SPEC");
    }
  );

  test.skipIf(skipLiveAnttInCi)(
    "LIVE AnTT: weak contract allows mutants to survive and downgrades receipt to WEAK_SPEC (reproduces #369)",
    () => {
    const config = loadConfig();
    const dir = makeTempDir();
    writeFileSync(
      join(dir, "antt-project.json"),
      JSON.stringify({ name: "weak_spec_demo", src: "." }),
      "utf8"
    );
    writeFileSync(
      join(dir, "Lib.antt"),
      `data Bit : Type 0 where
  b0 : Bit
  b1 : Bit

data Eq (A : Type 0) (x : A) : A → Type 0 where
  refl : Eq A x x

flip : Bit → Bit
flip b0 = b1
flip b1 = b0

-- Weak/vacuous contract: only asserts reflexivity, does NOT pin down flip's behavior!
weak_spec : Eq Bit (flip b0) (flip b0)
weak_spec = refl
`,
      "utf8"
    );

    const receipt = verifyCrateAndBuildReceipt(config, dir, {
      requireSpecLock: false,
      runMutationChecks: true,
    });

    expect(receipt.verification.rejectedDeclarations).toBe(0);
    expect(receipt.mutationCoverage).not.toBeNull();
    expect(receipt.mutationCoverage!.totalMutants).toBe(2);
    expect(receipt.mutationCoverage!.survived).toBe(2);
    expect(receipt.mutationCoverage!.mutationScore).toBe(0);
    expect(receipt.overallVerdict).toBe("WEAK_SPEC");

    const md = formatReceiptMarkdown(receipt);
    expect(md).toContain("WEAK_SPEC");
    expect(md).toContain("WEAK CONTRACT");
    }
  );
});
