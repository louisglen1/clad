import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { z } from "zod";
import type { HarnessConfig } from "../core/config.ts";
import { verifyCrateAndBuildReceipt } from "../core/receipt.ts";
import {
  createSpecLock,
  loadSpecLock,
  verifySpecLock,
} from "../core/spec-lock.ts";
import { runAnttCheck, scanCrateSecuritySurface } from "../core/toolchain.ts";
import {
  ModulePlanSchema,
  ProofBudgetSchema,
  SecurityReviewReportSchema,
  type ModulePlan,
  type ModuleUnit,
  type ProofBudget,
  type SecurityReviewReport,
  type SpecLockManifest,
  type VerificationReceipt,
} from "../core/types.ts";
import {
  completeStructuredJson,
  type LLMProvider,
  type LLMUsage,
} from "../llm/provider.ts";
import {
  IMPLEMENTER_PROVER_SYSTEM_PROMPT,
  PLANNER_SYSTEM_PROMPT,
  SECURITY_REVIEWER_SYSTEM_PROMPT,
  SPEC_AUTHOR_SYSTEM_PROMPT,
} from "./prompts.ts";

export const FileWriteSchema = z.object({
  path: z.string().min(1),
  content: z.string(),
});

export const SpecDraftOutputSchema = z.object({
  plainEnglishSummary: z.string().min(1),
  files: z.array(FileWriteSchema).min(1),
  reviewQuestionsForHuman: z.array(z.string()).default([]),
});

export type SpecDraftOutput = z.infer<typeof SpecDraftOutputSchema>;

export const ProofAttemptOutputSchema = z.object({
  status: z.enum(["attempt", "escalate"]),
  reasoning: z.string(),
  files: z.array(FileWriteSchema).default([]),
  escalationReason: z.string().optional(),
});

export type ProofAttemptOutput = z.infer<typeof ProofAttemptOutputSchema>;

export interface ProofLoopOutcome {
  unitId: string;
  succeeded: boolean;
  iterationsUsed: number;
  tokensUsed: number;
  escalated: boolean;
  escalationReason?: string;
  lastDiagnostics: string[];
}

/** Validates a relative file write path stays strictly inside `crateDir`. */
function safeResolveInside(crateDir: string, relPath: string): string {
  const absRoot = resolve(crateDir);
  const target = resolve(absRoot, relPath);
  if (!target.startsWith(absRoot + "/") && target !== absRoot) {
    throw new Error(`Path traversal rejected: "${relPath}" escapes crate root`);
  }
  return target;
}

/** Verifies unit dependencies form a valid bottom-up order (no cycles or missing deps). */
export function validatePlanDag(plan: ModulePlan): string[] {
  const errors: string[] = [];
  const seen = new Set<string>();
  const allIds = new Set(plan.units.map((u) => u.id));

  for (const unit of plan.units) {
    for (const dep of unit.dependencies) {
      if (!allIds.has(dep)) {
        errors.push(`Unit "${unit.id}" references unknown dependency "${dep}"`);
      } else if (!seen.has(dep)) {
        errors.push(
          `Unit "${unit.id}" depends on "${dep}" which appears later (not bottom-up)`
        );
      }
    }
    seen.add(unit.id);
  }
  return errors;
}

export class CentralOrchestrator {
  private totalTokensSpent = 0;

  constructor(
    private readonly config: HarnessConfig,
    private readonly provider: LLMProvider
  ) {}

  getTokensSpent(): number {
    return this.totalTokensSpent;
  }

  private trackUsage(usage: LLMUsage): void {
    this.totalTokensSpent += usage.totalTokens;
  }

  /** Step 1: Planner / Decomposer subagent produces a validated bottom-up DAG. */
  async planModule(
    objective: string,
    existingContext = ""
  ): Promise<ModulePlan> {
    const userPrompt = [
      `Objective:\n${objective}`,
      existingContext ? `\nExisting codebase context:\n${existingContext}` : "",
      `\nReturn JSON matching: { projectName, objective, rationale, units: [{ id, name, kind, targetFile, dependencies, summary, securityProperties, estimatedComplexity }], systemLevelRisksToReview }`,
    ].join("\n");

    const { data, usage } = await completeStructuredJson(
      this.provider,
      {
        system: PLANNER_SYSTEM_PROMPT,
        messages: [{ role: "user", content: userPrompt }],
      },
      ModulePlanSchema
    );
    this.trackUsage(usage);

    const dagErrors = validatePlanDag(data);
    if (dagErrors.length > 0) {
      throw new Error(`Invalid bottom-up ModulePlan DAG: ${dagErrors.join("; ")}`);
    }
    return data;
  }

  /** Step 2: Spec Author subagent drafts specs & contracts for human review. */
  async draftSpecs(
    plan: ModulePlan,
    crateDir: string
  ): Promise<SpecDraftOutput> {
    const { data, usage } = await completeStructuredJson(
      this.provider,
      {
        system: SPEC_AUTHOR_SYSTEM_PROMPT,
        messages: [
          {
            role: "user",
            content: [
              `Draft specs and contracted skeletons for this plan:`,
              JSON.stringify(plan, null, 2),
              `\nReturn JSON matching: { plainEnglishSummary, files: [{ path, content }], reviewQuestionsForHuman }`,
            ].join("\n"),
          },
        ],
      },
      SpecDraftOutputSchema
    );
    this.trackUsage(usage);

    for (const file of data.files) {
      const dest = safeResolveInside(crateDir, file.path);
      mkdirSync(dirname(dest), { recursive: true });
      writeFileSync(dest, file.content, "utf8");
    }

    return data;
  }

  /** Step 3: Human approval gate — cryptographically locks specs & `.rt` contracts. */
  lockApprovedSpecs(
    crateDir: string,
    approvedBy = "human",
    makeSpecsReadOnly = true
  ): SpecLockManifest {
    return createSpecLock(crateDir, { approvedBy, makeSpecsReadOnly });
  }

  /**
   * Step 4: Implementer & Prover subagent runs a bounded proof-repair loop for one unit.
   * Enforces:
   * - No writes under `specs/`
   * - Cryptographic Spec-Lock check after every attempt (rolls back on tamper!)
   * - Static anti-cheat check
   * - Real `antt check --no-cache` verification
   * - Hard iteration, token, and wall-clock budgets
   */
  async implementAndProveUnit(
    unit: ModuleUnit,
    crateDir: string,
    rawBudget: Partial<ProofBudget> = {}
  ): Promise<ProofLoopOutcome> {
    const budget = ProofBudgetSchema.parse(rawBudget);
    const manifest = loadSpecLock(crateDir);
    if (!manifest) {
      throw new Error(
        `Refusing to run Implementer/Prover without a Spec-Lock manifest in ${crateDir}. Run lockApprovedSpecs first.`
      );
    }

    const startTime = Date.now();
    let lastDiagnostics: string[] = [];
    let unitTokens = 0;

    for (let iter = 1; iter <= budget.maxIterationsPerUnit; iter++) {
      if (Date.now() - startTime > budget.maxWallClockMs) {
        return {
          unitId: unit.id,
          succeeded: false,
          iterationsUsed: iter - 1,
          tokensUsed: unitTokens,
          escalated: true,
          escalationReason: `Wall-clock budget (${budget.maxWallClockMs}ms) exceeded`,
          lastDiagnostics,
        };
      }
      if (this.totalTokensSpent >= budget.maxTotalTokens) {
        return {
          unitId: unit.id,
          succeeded: false,
          iterationsUsed: iter - 1,
          tokensUsed: unitTokens,
          escalated: true,
          escalationReason: `Total token budget (${budget.maxTotalTokens}) exceeded`,
          lastDiagnostics,
        };
      }

      const prompt = [
        `Unit to implement and prove:`,
        JSON.stringify(unit, null, 2),
        lastDiagnostics.length > 0
          ? `\nPrevious iteration diagnostics / open goals:\n${lastDiagnostics.join("\n")}`
          : `\nFirst attempt. Write the implementation and proof without modifying any locked specs or contracts.`,
        `\nReturn JSON matching: { status: "attempt" | "escalate", reasoning, files: [{ path, content }], escalationReason? }`,
      ].join("\n");

      const { data, usage } = await completeStructuredJson(
        this.provider,
        {
          system: IMPLEMENTER_PROVER_SYSTEM_PROMPT,
          messages: [{ role: "user", content: prompt }],
        },
        ProofAttemptOutputSchema
      );
      this.trackUsage(usage);
      unitTokens += usage.totalTokens;

      if (data.status === "escalate") {
        return {
          unitId: unit.id,
          succeeded: false,
          iterationsUsed: iter,
          tokensUsed: unitTokens,
          escalated: true,
          escalationReason:
            data.escalationReason ?? "Implementer escalated stuck proof goal",
          lastDiagnostics,
        };
      }

      // Guardrail 1: Block direct writes to `specs/` or lock files
      const forbiddenWrite = data.files.find(
        (f) =>
          f.path.startsWith("specs/") ||
          f.path === ".clad-lock.json" ||
          f.path === ".rattle-lock.json" ||
          f.path.includes("/specs/")
      );
      if (forbiddenWrite) {
        lastDiagnostics = [
          `POLICY VIOLATION: Attempted to modify locked file "${forbiddenWrite.path}". Specs are immutable.`,
        ];
        continue;
      }

      // Snapshot previous file contents for rollback if Spec-Lock fails
      const backups = new Map<string, string | null>();
      for (const file of data.files) {
        const dest = safeResolveInside(crateDir, file.path);
        try {
          backups.set(dest, readFileSync(dest, "utf8"));
        } catch {
          backups.set(dest, null);
        }
        mkdirSync(dirname(dest), { recursive: true });
        writeFileSync(dest, file.content, "utf8");
      }

      // Guardrail 2: Cryptographic Spec-Lock verification
      const lockCheck = verifySpecLock(crateDir, manifest);
      if (!lockCheck.verified) {
        // Roll back tampered files immediately
        for (const [dest, prev] of backups.entries()) {
          if (prev !== null) writeFileSync(dest, prev, "utf8");
        }
        lastDiagnostics = lockCheck.violations.map(
          (v) => `SPEC-LOCK VIOLATION [${v.code}] ${v.path}: ${v.detail}`
        );
        continue;
      }

      // Guardrail 3: Static anti-cheat check
      const surface = scanCrateSecuritySurface(crateDir);
      if (surface.antiCheatViolations.length > 0) {
        lastDiagnostics = surface.antiCheatViolations.map(
          (v) => `ANTI-CHEAT VIOLATION [${v.rule}] ${v.file}:${v.line}: ${v.snippet}`
        );
        continue;
      }

      // Guardrail 4: Deterministic AnTT verification (--no-cache)
      const targetFull = safeResolveInside(crateDir, unit.targetFile);
      if (unit.targetFile.endsWith(".antt")) {
        const anttRes = runAnttCheck(this.config, targetFull, {
          noCache: true,
          cwd: crateDir,
        });
        if (anttRes.passed) {
          return {
            unitId: unit.id,
            succeeded: true,
            iterationsUsed: iter,
            tokensUsed: unitTokens,
            escalated: false,
            lastDiagnostics: [],
          };
        }
        lastDiagnostics = anttRes.diagnostics;
      } else {
        // For `.rt` units when running in AnTT-only mode on macOS, verify any modified `.antt` proof files
        const anttEdits = data.files.filter((f) => f.path.endsWith(".antt"));
        let allPassed = true;
        const diags: string[] = [];
        for (const f of anttEdits) {
          const check = runAnttCheck(
            this.config,
            safeResolveInside(crateDir, f.path),
            { noCache: true, cwd: crateDir }
          );
          if (!check.passed) {
            allPassed = false;
            diags.push(...check.diagnostics);
          }
        }
        if (allPassed) {
          return {
            unitId: unit.id,
            succeeded: true,
            iterationsUsed: iter,
            tokensUsed: unitTokens,
            escalated: false,
            lastDiagnostics: [],
          };
        }
        lastDiagnostics = diags;
      }
    }

    return {
      unitId: unit.id,
      succeeded: false,
      iterationsUsed: budget.maxIterationsPerUnit,
      tokensUsed: unitTokens,
      escalated: true,
      escalationReason: `Exhausted max iterations (${budget.maxIterationsPerUnit}) for unit "${unit.id}"`,
      lastDiagnostics,
    };
  }

  /** Step 5: Independent System-Level Security Reviewer subagent. */
  async runSystemSecurityReview(
    plan: ModulePlan,
    crateFilesSnapshot: Record<string, string>
  ): Promise<SecurityReviewReport> {
    const { data, usage } = await completeStructuredJson(
      this.provider,
      {
        system: SECURITY_REVIEWER_SYSTEM_PROMPT,
        messages: [
          {
            role: "user",
            content: [
              `Plan & known system-level risks:`,
              JSON.stringify(plan, null, 2),
              `\nCrate files for audit:`,
              JSON.stringify(crateFilesSnapshot, null, 2),
              `\nReturn JSON matching: { reviewerModel, reviewedAt, passed, summary, findings: [{ id, severity, category, location, summary, recommendation }] }`,
            ].join("\n"),
          },
        ],
      },
      SecurityReviewReportSchema
    );
    this.trackUsage(usage);
    return data;
  }

  /** Step 6: Deterministic Independent Verifier & Receipt generation. */
  issueVerificationReceipt(
    crateDir: string,
    securityReview: SecurityReviewReport | null = null
  ): VerificationReceipt {
    return verifyCrateAndBuildReceipt(this.config, crateDir, {
      requireSpecLock: true,
      securityReview,
    });
  }
}
