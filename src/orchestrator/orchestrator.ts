import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { z } from "zod";
import type { HarnessConfig } from "../core/config.ts";
import { verifyCrateAndBuildReceipt } from "../core/receipt.ts";
import { formatSkillsForPrompt, loadForkSkills } from "../core/skills.ts";
import {
  createSpecLock,
  loadSpecLock,
  verifySpecLock,
} from "../core/spec-lock.ts";
import {
  buildRattleProvedCommand,
  runAnttCheck,
  runRattleProvedBuild,
  scanCrateSecuritySurface,
} from "../core/toolchain.ts";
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
import type { RoleProviders } from "../llm/factory.ts";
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

export interface PipelineRunOptions {
  existingContext?: string;
  budget?: Partial<ProofBudget>;
  runMutationChecks?: boolean;
  maxMutants?: number;
  onSpecApproval: (
    draft: SpecDraftOutput,
    plan: ModulePlan
  ) => Promise<{ approved: boolean; approvedBy?: string }>;
  onProgress?: (stage: string, message: string) => void;
}

export interface PipelineRunResult {
  status: "completed" | "rejected_at_spec_gate" | "escalated";
  plan: ModulePlan;
  draft: SpecDraftOutput;
  specLock: SpecLockManifest | null;
  unitOutcomes: ProofLoopOutcome[];
  securityReview: SecurityReviewReport | null;
  receipt: VerificationReceipt | null;
  totalTokensSpent: number;
}

export interface OrchestratorOptions {
  injectSkills?: boolean;
  maxCharsPerSkill?: number;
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

/** Collects `.rt`, `.rs`, `.antt`, and `BUILD.bazel` contents for independent security audit. */
function snapshotCrateFiles(crateDir: string): Record<string, string> {
  const absRoot = resolve(crateDir);
  const out: Record<string, string> = {};
  const walk = (dir: string) => {
    if (!existsSync(dir)) return;
    for (const entry of readdirSync(dir)) {
      if (
        entry === ".git" ||
        entry === "node_modules" ||
        entry === ".memorygraph" ||
        entry === "target"
      ) {
        continue;
      }
      const full = join(dir, entry);
      const st = statSync(full);
      if (st.isDirectory()) {
        walk(full);
      } else if (
        st.isFile() &&
        (full.endsWith(".rt") ||
          full.endsWith(".rs") ||
          full.endsWith(".antt") ||
          full.endsWith("BUILD.bazel") ||
          full.endsWith("antt-project.json"))
      ) {
        out[relative(absRoot, full)] = readFileSync(full, "utf8");
      }
    }
  };
  walk(absRoot);
  return out;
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

function isRoleProviders(
  input: LLMProvider | RoleProviders
): input is RoleProviders {
  return "planner" in input && "specAuthor" in input;
}

export class CentralOrchestrator {
  private totalTokensSpent = 0;
  private readonly providers: RoleProviders;
  private readonly skillsPromptSuffix: string;

  constructor(
    private readonly config: HarnessConfig,
    providerOrRoles: LLMProvider | RoleProviders,
    options: OrchestratorOptions = {}
  ) {
    this.providers = isRoleProviders(providerOrRoles)
      ? providerOrRoles
      : {
          planner: providerOrRoles,
          specAuthor: providerOrRoles,
          implementer: providerOrRoles,
          securityReviewer: providerOrRoles,
        };

    if (options.injectSkills !== false) {
      const bundle = loadForkSkills(config, options.maxCharsPerSkill ?? 12_000);
      this.skillsPromptSuffix = formatSkillsForPrompt(bundle);
    } else {
      this.skillsPromptSuffix = "";
    }
  }

  getTokensSpent(): number {
    return this.totalTokensSpent;
  }

  hasInjectedSkills(): boolean {
    return this.skillsPromptSuffix.length > 0;
  }

  private trackUsage(usage: LLMUsage): void {
    this.totalTokensSpent += usage.totalTokens;
  }

  private withSkills(basePrompt: string): string {
    if (!this.skillsPromptSuffix) return basePrompt;
    return `${basePrompt}\n\n${this.skillsPromptSuffix}`;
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
      this.providers.planner,
      {
        system: PLANNER_SYSTEM_PROMPT,
        messages: [{ role: "user", content: userPrompt }],
      },
      ModulePlanSchema
    );
    this.trackUsage(usage);

    const dagErrors = validatePlanDag(data);
    if (dagErrors.length > 0) {
      throw new Error(
        `Invalid bottom-up ModulePlan DAG: ${dagErrors.join("; ")}`
      );
    }
    return data;
  }

  /** Step 2: Spec Author subagent drafts specs & contracts for human review. */
  async draftSpecs(
    plan: ModulePlan,
    crateDir: string
  ): Promise<SpecDraftOutput> {
    const { data, usage } = await completeStructuredJson(
      this.providers.specAuthor,
      {
        system: this.withSkills(SPEC_AUTHOR_SYSTEM_PROMPT),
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
        this.providers.implementer,
        {
          system: this.withSkills(IMPLEMENTER_PROVER_SYSTEM_PROMPT),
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

      // Guardrail 1: Block direct writes to `specs/`, lock files, or locked project manifests
      const lockedConfigPaths = new Set(Object.keys(manifest.configFiles ?? {}));
      const absCrateRoot = resolve(crateDir);
      const forbiddenWrite = data.files.find((f) => {
        const normRel = relative(
          absCrateRoot,
          safeResolveInside(crateDir, f.path)
        );
        return (
          normRel.startsWith("specs/") ||
          normRel === ".clad-lock.json" ||
          normRel === ".rattle-lock.json" ||
          normRel.includes("/specs/") ||
          lockedConfigPaths.has(normRel)
        );
      });
      if (forbiddenWrite) {
        lastDiagnostics = [
          `POLICY VIOLATION: Attempted to modify locked file "${forbiddenWrite.path}". Specs and locked project manifests are immutable.`,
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
          (v) =>
            `ANTI-CHEAT VIOLATION [${v.rule}] ${v.file}:${v.line}: ${v.snippet}`
        );
        continue;
      }

      // Guardrail 4: Deterministic verification (--no-cache AnTT + full Rattle build if configured)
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
        const rattlePlan = buildRattleProvedCommand(this.config, crateDir);
        if (rattlePlan.backend !== "unavailable") {
          const build = runRattleProvedBuild(this.config, crateDir);
          if (build.passed) {
            return {
              unitId: unit.id,
              succeeded: true,
              iterationsUsed: iter,
              tokensUsed: unitTokens,
              escalated: false,
              lastDiagnostics: [],
            };
          }
          lastDiagnostics = build.diagnostics;
        } else {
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
      this.providers.securityReviewer,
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
    securityReview: SecurityReviewReport | null = null,
    options: { runMutationChecks?: boolean; maxMutants?: number } = {}
  ): VerificationReceipt {
    return verifyCrateAndBuildReceipt(this.config, crateDir, {
      requireSpecLock: true,
      runMutationChecks: options.runMutationChecks,
      maxMutants: options.maxMutants,
      securityReview,
    });
  }

  /**
   * Full end-to-end verified pipeline:
   * Plan -> Draft Specs -> Human Approval & Cryptographic Lock -> Bottom-Up Proof Loops
   * -> System-Level Security Review -> Independent Verifier (+ Optional Spec Mutation Checks) & Receipt.
   */
  async runPipeline(
    objective: string,
    crateDir: string,
    options: PipelineRunOptions
  ): Promise<PipelineRunResult> {
    const log = options.onProgress ?? (() => {});
    mkdirSync(resolve(crateDir), { recursive: true });

    log("plan", `Decomposing objective into bottom-up verifiable units...`);
    const plan = await this.planModule(objective, options.existingContext ?? "");

    log("spec", `Drafting formal specifications for ${plan.units.length} unit(s)...`);
    const draft = await this.draftSpecs(plan, crateDir);

    log("approval", `Awaiting human sign-off before locking specifications...`);
    const approval = await options.onSpecApproval(draft, plan);
    if (!approval.approved) {
      return {
        status: "rejected_at_spec_gate",
        plan,
        draft,
        specLock: null,
        unitOutcomes: [],
        securityReview: null,
        receipt: null,
        totalTokensSpent: this.totalTokensSpent,
      };
    }

    log("lock", `Cryptographically locking specs and .rt contracts...`);
    const specLock = this.lockApprovedSpecs(
      crateDir,
      approval.approvedBy ?? "human",
      true
    );

    const implUnits = plan.units.filter((u) => u.kind !== "spec");
    const unitOutcomes: ProofLoopOutcome[] = [];
    for (const unit of implUnits) {
      log("prove", `Implementing & proving unit "${unit.id}" (${unit.targetFile})...`);
      const outcome = await this.implementAndProveUnit(
        unit,
        crateDir,
        options.budget
      );
      unitOutcomes.push(outcome);
      if (!outcome.succeeded) {
        return {
          status: "escalated",
          plan,
          draft,
          specLock,
          unitOutcomes,
          securityReview: null,
          receipt: null,
          totalTokensSpent: this.totalTokensSpent,
        };
      }
    }

    log("security_review", `Running independent System-Level Security Reviewer...`);
    const snapshot = snapshotCrateFiles(crateDir);
    const securityReview = await this.runSystemSecurityReview(plan, snapshot);

    log(
      "verify",
      `Running deterministic --no-cache verification${options.runMutationChecks ? " + Spec Mutation Testing" : ""}...`
    );
    const receipt = this.issueVerificationReceipt(crateDir, securityReview, {
      runMutationChecks: options.runMutationChecks,
      maxMutants: options.maxMutants,
    });

    return {
      status: "completed",
      plan,
      draft,
      specLock,
      unitOutcomes,
      securityReview,
      receipt,
      totalTokensSpent: this.totalTokensSpent,
    };
  }
}
