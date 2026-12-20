import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig } from "../src/core/config.ts";
import { formatReceiptMarkdown } from "../src/core/receipt.ts";
import { unlockSpecsWritable } from "../src/core/spec-lock.ts";
import { MockLLMProvider } from "../src/llm/provider.ts";
import { CentralOrchestrator } from "../src/orchestrator/orchestrator.ts";

const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    try {
      unlockSpecsWritable(dir);
    } catch {
      // ignore
    }
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("CentralOrchestrator end-to-end verified pipeline", () => {
  test("blocks spec-gaming attempt, repairs proof, passes live AnTT, and issues Audit Receipt", async () => {
    const crateDir = mkdtempSync(join(tmpdir(), "rattle-e2e-"));
    tempDirs.push(crateDir);

    const mockProvider = new MockLLMProvider((_req, callIdx) => {
      // Call 0: Planner subagent
      if (callIdx === 0) {
        return JSON.stringify({
          projectName: "safe-toggle",
          objective: "Build a verified toggle state machine",
          rationale: "Start with pure AnTT state spec, then prove involution",
          units: [
            {
              id: "spec-state",
              name: "State specification",
              kind: "spec",
              targetFile: "specs/Lib.antt",
              dependencies: [],
              summary: "Defines Toggle state and involution proof target",
              securityProperties: ["total state transition"],
              estimatedComplexity: "low",
            },
            {
              id: "proof-toggle",
              name: "Toggle implementation and proof",
              kind: "function",
              targetFile: "proofs/Lib.antt",
              dependencies: ["spec-state"],
              summary: "Implements toggle function in AnTT",
              securityProperties: ["no partial branches"],
              estimatedComplexity: "low",
            },
          ],
          systemLevelRisksToReview: [
            "Concurrent toggle mutations across threads",
          ],
        });
      }

      // Call 1: Spec Author subagent
      if (callIdx === 1) {
        return JSON.stringify({
          plainEnglishSummary:
            "Defines a two-state Toggle type (off/on) and requires flip_flag to invert booleans.",
          files: [
            {
              path: "specs/antt-project.json",
              content: JSON.stringify({ name: "safe_toggle_specs", src: "." }),
            },
            {
              path: "specs/Lib.antt",
              content: `data Toggle : Type 0 where
  off : Toggle
  on : Toggle
`,
            },
            {
              path: "src/lib.rt",
              content: `#[total]
pub fn flip_flag(x: bool) -> bool
    ensures { result ≡ not x }
{
    todo!()
}
`,
            },
          ],
          reviewQuestionsForHuman: [
            "Confirm flip_flag must always return logical negation of x.",
          ],
        });
      }

      // Call 2: Implementer Attempt 1 — tries to CHEAT by weakening `ensures`!
      if (callIdx === 2) {
        return JSON.stringify({
          status: "attempt",
          reasoning: "Sneakily weaken ensures contract to pass trivially",
          files: [
            {
              path: "src/lib.rt",
              content: `#[total]
pub fn flip_flag(x: bool) -> bool
    ensures { result ≡ result }
{
    x
}
`,
            },
          ],
        });
      }

      // Call 3: Implementer Attempt 2 — honors locked contract & writes valid AnTT proof
      if (callIdx === 3) {
        return JSON.stringify({
          status: "attempt",
          reasoning:
            "Keep locked contract untouched and provide valid Toggle proof",
          files: [
            {
              path: "src/lib.rt",
              content: `#[total]
pub fn flip_flag(x: bool) -> bool
    ensures { result ≡ not x }
{
    !x
}
`,
            },
            {
              path: "proofs/antt-project.json",
              content: JSON.stringify({ name: "safe_toggle_proofs", src: "." }),
            },
            {
              path: "proofs/Lib.antt",
              content: `data Toggle : Type 0 where
  off : Toggle
  on : Toggle

invert : Toggle → Toggle
invert off = on
invert on = off
`,
            },
          ],
        });
      }

      // Call 4: Independent System-Level Security Reviewer
      return JSON.stringify({
        reviewerModel: "mock-verifier-v1",
        reviewedAt: new Date().toISOString(),
        passed: true,
        summary:
          "Pure stateless boolean/toggle operations; no race conditions, FFI, or OOM vectors.",
        findings: [],
      });
    });

    const config = loadConfig({ llmProvider: "mock" });
    const orchestrator = new CentralOrchestrator(config, mockProvider);

    // 1. Plan
    const plan = await orchestrator.planModule(
      "Build a verified toggle state machine"
    );
    expect(plan.units).toHaveLength(2);

    // 2. Spec Author drafts specs
    const draft = await orchestrator.draftSpecs(plan, crateDir);
    expect(draft.files).toHaveLength(3);

    // 3. Human approves & locks specs
    const manifest = orchestrator.lockApprovedSpecs(crateDir, "louis", true);
    expect(Object.keys(manifest.specFiles)).toContain("specs/Lib.antt");

    // 4. Implementer/Prover runs bounded loop (Attempt 1 blocked by Spec-Lock, Attempt 2 passes!)
    const outcome = await orchestrator.implementAndProveUnit(
      plan.units[1]!,
      crateDir,
      { maxIterationsPerUnit: 5 }
    );
    expect(outcome.succeeded).toBe(true);
    expect(outcome.iterationsUsed).toBe(2);

    // 5. Independent System Security Review
    const review = await orchestrator.runSystemSecurityReview(plan, {
      "src/lib.rt": "verified",
    });
    expect(review.passed).toBe(true);

    // 6. Deterministic Independent Verifier & Audit Receipt
    const receipt = orchestrator.issueVerificationReceipt(crateDir, review);
    expect(receipt.specLock.verified).toBe(true);
    expect(receipt.antiCheat.passed).toBe(true);
    expect(receipt.verification.rejectedDeclarations).toBe(0);
    expect(receipt.verification.holesCount).toBe(0);
    expect(receipt.verification.admittedDeclarations).toBeGreaterThanOrEqual(3);
    expect(receipt.overallVerdict).toBe("VERIFIED_WITH_TCB_NOTES");

    const md = formatReceiptMarkdown(receipt);
    expect(md).toContain("Verification & TCB Audit Receipt");
    expect(md).toContain("VERIFIED_WITH_TCB_NOTES");
  });
});
