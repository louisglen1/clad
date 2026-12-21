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
  verifyCrateAndBuildReceiptAsync,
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

  const skipLiveAntt =
    !loadConfig().anttBinPath && process.env.CLAD_REQUIRE_LIVE_ANTT !== "true";

  test.skipIf(skipLiveAntt)(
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

  test.skipIf(skipLiveAntt)(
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

  test("AnTT mutator only mutates RHS (never LHS patterns) and covers - -> + and true <-> false", () => {
    const dir = makeTempDir();
    mkdirSync(join(dir, "src"), { recursive: true });
    writeFileSync(
      join(dir, "src", "Ops.antt"),
      `data Nat : Type 0 where
  zero : Nat
  suc  : Nat → Nat

data Bool : Type 0 where
  true  : Bool
  false : Bool

zero - _ = zero
(suc m) - (suc n) = m - n
cond true x _ = x
cond false _ y = y
is_zero zero = true
is_zero (suc _) = false
`,
      "utf8"
    );

    const mutants = generateCandidateMutants(dir, { maxMutants: 50 });

    // `zero - _ = zero` must mutate ONLY the RHS `zero`, never the LHS `zero`
    const zeroSub = mutants.find((m) => m.originalLine === "zero - _ = zero");
    expect(zeroSub).toBeDefined();
    expect(zeroSub!.operator).toBe("antt_nat_perturb");
    expect(zeroSub!.mutatedLine).toBe("zero - _ = (suc zero)");

    // `(suc m) - (suc n) = m - n` must mutate ONLY the RHS `-` to `+`, leaving LHS `-` intact
    const subOp = mutants.find(
      (m) => m.originalLine === "(suc m) - (suc n) = m - n"
    );
    expect(subOp).toBeDefined();
    expect(subOp!.operator).toBe("antt_op_flip");
    expect(subOp!.mutatedLine).toBe("(suc m) - (suc n) = m + n");

    // `cond true x _ = x` and `cond false _ y = y` have booleans ONLY on LHS -> never mutated
    expect(
      mutants.some((m) => m.originalLine.startsWith("cond "))
    ).toBe(false);

    // `is_zero zero = true` mutates RHS `true` -> `false`, never LHS `zero`
    const isZeroMutants = mutants.filter(
      (m) => m.originalLine === "is_zero zero = true"
    );
    expect(isZeroMutants).toHaveLength(1);
    expect(isZeroMutants[0]!.mutatedLine).toBe("is_zero zero = false");

    // `is_zero (suc _) = false` mutates RHS `false` -> `true`
    const isSucMutant = mutants.find(
      (m) => m.originalLine === "is_zero (suc _) = false"
    );
    expect(isSucMutant).toBeDefined();
    expect(isSucMutant!.mutatedLine).toBe("is_zero (suc _) = true");
  });

  test.skipIf(skipLiveAntt)(
    "LIVE AnTT: cross-file Decision (Allow/Deny) defined in specs/Policy.antt is mutated in src/Checker.antt and killed by proofs",
    async () => {
      const config = loadConfig();
      const dir = makeTempDir();
      mkdirSync(join(dir, "specs"), { recursive: true });
      mkdirSync(join(dir, "src"), { recursive: true });

      writeFileSync(
        join(dir, "antt-project.json"),
        JSON.stringify(
          {
            name: "rbac_demo",
            src: "src",
            mounts: { rbac_demo_specs: "./specs" },
          },
          null,
          2
        ),
        "utf8"
      );
      writeFileSync(
        join(dir, "specs", "antt-project.json"),
        JSON.stringify({ name: "rbac_demo_specs", src: "." }, null, 2),
        "utf8"
      );
      writeFileSync(
        join(dir, "specs", "Lib.antt"),
        `pub mod Policy\npub from Policy use *\n`,
        "utf8"
      );
      writeFileSync(
        join(dir, "specs", "Policy.antt"),
        `pub data Eq (A : Type 0) (x : A) : A → Type 0 where
  refl : Eq A x x

pub data Role : Type 0 where
  Admin  : Role
  Viewer : Role

pub data Decision : Type 0 where
  Allow : Decision
  Deny  : Decision
`,
        "utf8"
      );
      writeFileSync(
        join(dir, "src", "Lib.antt"),
        `pub mod Checker\npub from Checker use *\n`,
        "utf8"
      );
      writeFileSync(
        join(dir, "src", "Checker.antt"),
        `from rbac_demo_specs use Admin, Allow, Decision, Deny, Eq, Role, Viewer, refl

unfoldable pub check_role : Role → Decision
check_role Admin  = Allow
check_role Viewer = Deny

pub spec_admin : Eq Decision (check_role Admin) Allow
unfolding check_role
spec_admin = refl

pub spec_viewer : Eq Decision (check_role Viewer) Deny
unfolding check_role
spec_viewer = refl
`,
        "utf8"
      );

      const report = await runSpecMutationSuiteAsync(config, dir);
      expect(report.baselinePassed).toBe(true);
      expect(report.status).toBe("STRONG_SPEC");
      expect(report.passed).toBe(true);
      expect(report.totalMutants).toBe(2);
      expect(report.killed).toBe(2);
      expect(report.survived).toBe(0);
      expect(report.mutationScore).toBe(1);
      expect(
        report.results.some(
          (r) =>
            r.operator === "antt_constructor_swap" &&
            r.mutatedLine === "check_role Admin  = Deny"
        )
      ).toBe(true);
      expect(
        report.results.some(
          (r) =>
            r.operator === "antt_constructor_swap" &&
            r.mutatedLine === "check_role Viewer = Allow"
        )
      ).toBe(true);
    }
  );

  test.skipIf(skipLiveAntt)(
    "LIVE AnTT: 0-mutant crate returns NO_MUTANTS (passed: false) and marks receipt mutation coverage inconclusive",
    async () => {
      const config = loadConfig();
      const dir = makeTempDir();
      writeFileSync(
        join(dir, "antt-project.json"),
        JSON.stringify({ name: "types_only", src: "." }),
        "utf8"
      );
      writeFileSync(
        join(dir, "Lib.antt"),
        `-- Only data types, zero mutable implementation equations
pub data Unit : Type 0 where
  tt : Unit
`,
        "utf8"
      );

      const syncReport = runSpecMutationSuite(config, dir);
      expect(syncReport.baselinePassed).toBe(true);
      expect(syncReport.totalMutants).toBe(0);
      expect(syncReport.status).toBe("NO_MUTANTS");
      expect(syncReport.passed).toBe(false);
      expect(syncReport.mutationScore).toBeNull();

      const asyncReport = await runSpecMutationSuiteAsync(config, dir);
      expect(asyncReport.status).toBe("NO_MUTANTS");
      expect(asyncReport.passed).toBe(false);

      const md = formatMutationMarkdown(asyncReport);
      expect(md).toContain("`NO_MUTANTS`");
      expect(md).not.toContain("STRONG_SPEC");

      const receiptSync = verifyCrateAndBuildReceipt(config, dir, {
        requireSpecLock: false,
        runMutationChecks: true,
      });
      expect(receiptSync.mutationCoverage?.status).toBe("NO_MUTANTS");
      expect(receiptSync.mutationCoverage?.passed).toBe(false);
      expect(
        receiptSync.tcbSurface.some((t) => t.category === "mutation_inconclusive")
      ).toBe(true);
      expect(receiptSync.overallVerdict).toBe("VERIFIED_WITH_TCB_NOTES");

      const receiptAsync = await verifyCrateAndBuildReceiptAsync(config, dir, {
        requireSpecLock: false,
        runMutationChecks: true,
      });
      expect(receiptAsync.mutationCoverage?.status).toBe("NO_MUTANTS");
      expect(receiptAsync.mutationCoverage?.passed).toBe(false);
      expect(
        receiptAsync.tcbSurface.some(
          (t) => t.category === "mutation_inconclusive"
        )
      ).toBe(true);
      expect(receiptAsync.overallVerdict).toBe("VERIFIED_WITH_TCB_NOTES");

      const receiptMd = formatReceiptMarkdown(receiptAsync);
      expect(receiptMd).toContain("NO_MUTANTS");
      expect(receiptMd).toContain("INCONCLUSIVE");
    }
  );

  test.skipIf(skipLiveAntt)(
    "LIVE AnTT: mutates elim arm (↦) RHS and adjacent nullary arms, killing 100% on strong contracts and catching weak ones",
    async () => {
      const config = loadConfig();
      const dir = makeTempDir();
      mkdirSync(join(dir, "specs"), { recursive: true });
      mkdirSync(join(dir, "src"), { recursive: true });

      writeFileSync(
        join(dir, "antt-project.json"),
        JSON.stringify(
          { name: "elim_demo", src: "src", mounts: { elim_specs: "./specs" } },
          null,
          2
        ),
        "utf8"
      );
      writeFileSync(
        join(dir, "specs", "antt-project.json"),
        JSON.stringify({ name: "elim_specs", src: "." }, null, 2),
        "utf8"
      );
      writeFileSync(
        join(dir, "specs", "Lib.antt"),
        `pub data Eq (A : Type 0) (x : A) : A → Type 0 where
  refl : Eq A x x

pub data Action : Type 0 where
  Read   : Action
  Delete : Action

pub data Decision : Type 0 where
  Allow : Decision
  Deny  : Decision
`,
        "utf8"
      );
      writeFileSync(
        join(dir, "src", "Lib.antt"),
        `from elim_specs use Action, Allow, Decision, Delete, Deny, Eq, Read, refl

unfoldable pub decide : Action → Decision
decide a = elim a [
  | Read   ↦ Allow
  | Delete ↦ Deny
]

pub spec_read : Eq Decision (decide Read) Allow
unfolding decide
spec_read = refl

pub spec_delete : Eq Decision (decide Delete) Deny
unfolding decide
spec_delete = refl
`,
        "utf8"
      );

      const strongReport = await runSpecMutationSuiteAsync(config, dir);
      expect(strongReport.baselinePassed).toBe(true);
      expect(strongReport.status).toBe("STRONG_SPEC");
      expect(strongReport.passed).toBe(true);
      expect(strongReport.totalMutants).toBeGreaterThanOrEqual(2);
      expect(strongReport.killed).toBe(strongReport.totalMutants);
      expect(strongReport.survived).toBe(0);

      // Remove `spec_delete` -> weak contract must let the Delete arm mutation survive!
      writeFileSync(
        join(dir, "src", "Lib.antt"),
        `from elim_specs use Action, Allow, Decision, Delete, Deny, Eq, Read, refl

unfoldable pub decide : Action → Decision
decide a = elim a [
  | Read   ↦ Allow
  | Delete ↦ Deny
]

pub spec_read : Eq Decision (decide Read) Allow
unfolding decide
spec_read = refl
`,
        "utf8"
      );

      const weakReport = await runSpecMutationSuiteAsync(config, dir);
      expect(weakReport.baselinePassed).toBe(true);
      expect(weakReport.status).toBe("WEAK_SPEC_DETECTED");
      expect(weakReport.passed).toBe(false);
      expect(weakReport.survived).toBeGreaterThanOrEqual(1);
    }
  );

  test("never mutates multiline .rt requires/ensures or struct defs, and never swaps elim arms across separate blocks", () => {
    const dir = makeTempDir();
    mkdirSync(join(dir, "src"), { recursive: true });

    writeFileSync(
      join(dir, "src", "contract.rt"),
      `pub struct Ledger {
    pub balance: u32,
}

#[total]
pub fn withdraw(bal: u32, amt: u32) -> u32
    requires {
        amt >= 0 &&
        bal >= amt
    }
    ensures {
        result == bal - amt
    }
{
    if bal >= amt {
        bal - amt
    } else {
        bal
    }
}
`,
      "utf8"
    );

    writeFileSync(
      join(dir, "src", "Blocks.antt"),
      `data Bit : Type 0 where
  b0 : Bit
  b1 : Bit

f : Bit → Bit
f x = elim x [
  | b0 ↦ b1
]

g : Bit → Bit
g x = elim x [
  | b1 ↦ b0
]
`,
      "utf8"
    );

    const mutants = generateCandidateMutants(dir, { maxMutants: 50 });
    const rtMutants = mutants.filter((m) => m.relFile === "src/contract.rt");
    // Must not mutate struct field (line 2) or multiline requires/ensures lines (lines 7-13)
    expect(rtMutants.every((m) => m.line >= 15)).toBe(true);
    expect(rtMutants.length).toBeGreaterThanOrEqual(1);

    // Must not swap single elim arms across two separate elim blocks f and g
    const anttSwaps = mutants.filter(
      (m) => m.relFile === "src/Blocks.antt" && m.operator === "match_arm_swap"
    );
    expect(anttSwaps).toHaveLength(0);
  });
});
