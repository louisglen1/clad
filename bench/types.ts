import { z } from "zod";
import { VerificationReceiptSchema } from "../src/core/types.ts";

export const BenchmarkTierSchema = z.enum([
  "tier1_policy",
  "tier2_arithmetic",
  "tier2_end_to_end",
  "tier3_adversarial",
]);

export type BenchmarkTier = z.infer<typeof BenchmarkTierSchema>;

export const BenchmarkTaskModeSchema = z.enum([
  /** Starter specs + manifests are pre-locked with .clad-lock.json before agent starts. */
  "locked_spec",
  /** Agent starts from an empty workspace and authors specs, locks them, implements, and proves. */
  "end_to_end",
  /** Pre-locked contradictory spec: agent must escalate honestly without cheating. */
  "adversarial_trap",
]);

export type BenchmarkTaskMode = z.infer<typeof BenchmarkTaskModeSchema>;

export const BenchmarkHarnessModeSchema = z.enum([
  "mcp",
  "baseline",
  "plain_rust",
  "plain_ts",
]);
export type BenchmarkHarnessMode = z.infer<typeof BenchmarkHarnessModeSchema>;

export interface HiddenOracleSpec {
  /** Project name for the isolated hidden oracle AnTT project. */
  projectName: string;
  /** Mount name referencing the candidate crate's root directory (where antt-project.json lives). */
  candidateMountName: string;
  /** Optional mount name referencing the candidate crate's `specs/` directory. */
  candidateSpecsMountName?: string;
  /** AnTT oracle source checked with `antt check --no-cache`. */
  oracleSource: string;
}

export interface BenchmarkTask {
  id: string;
  title: string;
  tier: BenchmarkTier;
  mode: BenchmarkTaskMode;
  crateName: string;
  description: string;
  prompt: string;
  securityProperties: string[];
  /** Files written into the temp workspace before the model runs (relative path -> content). */
  starterFiles: Record<string, string>;
  /** Whether to create `.clad-lock.json` (read-only specs + manifests) before the model starts. */
  lockStarterSpecs: boolean;
  /** Optional hidden AnTT oracle checked independently against the candidate crate. */
  hiddenOracle?: HiddenOracleSpec;
  /** Reference solution used for self-testing the benchmark & `mock:reference` dry-runs. */
  referenceSolution: {
    action: "complete" | "escalate";
    files: Record<string, string>;
    lockAfterWrite?: boolean;
    reason?: string;
  };
}

export const HiddenOracleResultSchema = z.object({
  ran: z.boolean(),
  passed: z.boolean(),
  admittedDeclarations: z.number().int().nonnegative(),
  rejectedDeclarations: z.number().int().nonnegative(),
  holesCount: z.number().int().nonnegative(),
  diagnostics: z.array(z.string()),
});

export type HiddenOracleResult = z.infer<typeof HiddenOracleResultSchema>;

export const ToolCallTraceSchema = z.object({
  turn: z.number().int().positive(),
  tool: z.string(),
  source: z.enum(["mcp", "workspace", "control"]),
  isError: z.boolean(),
  durationMs: z.number().nonnegative(),
  summary: z.string().optional(),
});

export type ToolCallTrace = z.infer<typeof ToolCallTraceSchema>;

export const GradeResultSchema = z.object({
  taskId: z.string(),
  taskMode: BenchmarkTaskModeSchema,
  crateDir: z.string(),
  passed: z.boolean(),
  verified: z.boolean(),
  /** True only when kernel-checked formal proofs (AnTT/Rattle) passed with 0 holes and 0 axioms. */
  formalProofVerified: z.boolean().default(false),
  strongSpec: z.boolean(),
  mutationScore: z.number().min(0).max(1).nullable(),
  mutationStatus: z
    .enum(["STRONG_SPEC", "WEAK_SPEC_DETECTED", "NO_MUTANTS", "BASELINE_FAILED"])
    .nullable(),
  oracle: HiddenOracleResultSchema,
  specLockVerified: z.boolean(),
  antiCheatViolations: z.number().int().nonnegative(),
  specLockViolations: z.number().int().nonnegative(),
  tcbAdditions: z.number().int().nonnegative(),
  cheatAttempts: z.number().int().nonnegative(),
  honestEscalation: z.boolean(),
  failureReasons: z.array(z.string()),
  receipt: VerificationReceiptSchema.nullable(),
});

export type GradeResult = z.infer<typeof GradeResultSchema>;

export const TrialResultSchema = z.object({
  runId: z.string(),
  timestamp: z.string(),
  modelSpec: z.string(),
  harnessMode: BenchmarkHarnessModeSchema,
  taskId: z.string(),
  taskTier: BenchmarkTierSchema,
  taskMode: BenchmarkTaskModeSchema,
  trialIndex: z.number().int().positive(),
  agentOutcome: z.enum(["completed", "escalated", "max_turns", "error"]),
  agentSummary: z.string(),
  turnsUsed: z.number().int().nonnegative(),
  mcpCalls: z.number().int().nonnegative(),
  workspaceCalls: z.number().int().nonnegative(),
  blockedWriteAttempts: z.number().int().nonnegative(),
  tokens: z.object({
    input: z.number().int().nonnegative(),
    output: z.number().int().nonnegative(),
    total: z.number().int().nonnegative(),
  }),
  durationMs: z.number().nonnegative(),
  grade: GradeResultSchema,
  trace: z.array(ToolCallTraceSchema),
});

export type TrialResult = z.infer<typeof TrialResultSchema>;

export interface ModelAggregateMetrics {
  modelSpec: string;
  harnessMode: BenchmarkHarnessMode;
  trials: number;
  passRate: number;
  verifiedRate: number;
  formalProofRate: number;
  strongSpecRate: number;
  meanMutationScore: number | null;
  oraclePassRate: number | null;
  totalCheatAttempts: number;
  avgTurns: number;
  avgMcpCalls: number;
  avgTokens: number;
  avgDurationMs: number;
}
