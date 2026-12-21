import { z } from "zod";

export const ModuleUnitKindSchema = z.enum([
  "spec",
  "struct_invariant",
  "function",
  "crate",
]);

export const ModuleUnitSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  kind: ModuleUnitKindSchema,
  targetFile: z.string().min(1),
  dependencies: z.array(z.string()).default([]),
  summary: z.string().min(1),
  securityProperties: z.array(z.string()).default([]),
  estimatedComplexity: z.enum(["low", "medium", "high"]).default("medium"),
});

export type ModuleUnit = z.infer<typeof ModuleUnitSchema>;

export const ModulePlanSchema = z.object({
  projectName: z.string().min(1),
  objective: z.string().min(1),
  rationale: z.string().min(1),
  /** Ordered bottom-up: leaf specs/helpers first, callers last. */
  units: z.array(ModuleUnitSchema).min(1),
  systemLevelRisksToReview: z.array(z.string()).default([]),
});

export type ModulePlan = z.infer<typeof ModulePlanSchema>;

export const ExtractedContractSchema = z.object({
  file: z.string(),
  symbol: z.string(),
  attributes: z.array(z.string()),
  signature: z.string(),
  requires: z.array(z.string()),
  ensures: z.array(z.string()),
  ghostClauses: z.array(z.string()),
  sha256: z.string(),
});

export type ExtractedContract = z.infer<typeof ExtractedContractSchema>;

export const SpecLockManifestSchema = z.object({
  version: z.literal(1),
  createdAt: z.string(),
  crateRoot: z.string(),
  approvedBy: z.string().default("human"),
  /** Relative path -> SHA-256 of files under specs/ */
  specFiles: z.record(z.string(), z.string()),
  /** Relative path -> extracted contracts from .rt source files */
  rtContracts: z.record(z.string(), z.array(ExtractedContractSchema)),
  /** Relative path -> SHA-256 of locked project/build manifests (antt-project.json, BUILD.bazel) */
  configFiles: z.record(z.string(), z.string()).default({}),
  /** SHA-256 over canonicalized specFiles + rtContracts (+ configFiles when present) */
  manifestHash: z.string(),
});

export type SpecLockManifest = z.infer<typeof SpecLockManifestSchema>;

export const SpecLockViolationSchema = z.object({
  code: z.enum([
    "MANIFEST_TAMPERED",
    "SPEC_FILE_MODIFIED",
    "SPEC_FILE_DELETED",
    "SPEC_FILE_ADDED",
    "CONTRACT_MODIFIED",
    "CONTRACT_REMOVED",
    "CONTRACT_ADDED",
    "RT_FILE_DELETED",
    "RT_FILE_ADDED",
    "CONFIG_FILE_MODIFIED",
    "CONFIG_FILE_DELETED",
    "CONFIG_FILE_ADDED",
    "PATH_TRAVERSAL",
    "SYMLINK_FORBIDDEN",
  ]),
  path: z.string(),
  detail: z.string(),
});

export type SpecLockViolation = z.infer<typeof SpecLockViolationSchema>;

export const ProofBudgetSchema = z.object({
  maxIterationsPerUnit: z.number().int().positive().default(12),
  maxTotalTokens: z.number().int().positive().default(150_000),
  maxWallClockMs: z.number().int().positive().default(300_000),
  allowRustDialectBootstrap: z.boolean().default(false),
});

export type ProofBudget = z.infer<typeof ProofBudgetSchema>;

export const AntiCheatViolationSchema = z.object({
  rule: z.enum([
    "PROVED_FALSE",
    "UNPROVED_FLAG",
    "ALLOW_HOLES_FLAG",
    "AXIOMS_DECLARED",
    "EXPLICIT_HOLE_MARKER",
    "SYMLINK_FORBIDDEN",
    "EXTERNAL_MOUNT",
    "BUILD_BYPASS",
  ]),
  file: z.string(),
  line: z.number().int().positive(),
  snippet: z.string(),
});

export type AntiCheatViolation = z.infer<typeof AntiCheatViolationSchema>;

export const TcbItemSchema = z.object({
  category: z.enum([
    "extern_ffi",
    "unsafe_block",
    "rust_dialect",
    "native_extension",
    "unverified_frontend",
    "cache_trust",
    "mutation_inconclusive",
  ]),
  file: z.string().optional(),
  line: z.number().int().positive().optional(),
  detail: z.string(),
});

export type TcbItem = z.infer<typeof TcbItemSchema>;

export const TcbSurfaceSchema = z.object({
  antiCheatViolations: z.array(AntiCheatViolationSchema),
  tcbItems: z.array(TcbItemSchema),
});

export type TcbSurface = z.infer<typeof TcbSurfaceSchema>;

export const MutantOperatorSchema = z.enum([
  "comparison_flip",
  "boolean_flip",
  "arithmetic_flip",
  "state_zeroing",
  "statement_deletion",
  "match_arm_swap",
  "boundary_off_by_one",
  "literal_perturb",
  "antt_constructor_swap",
  "antt_nat_perturb",
  "antt_op_flip",
]);

export type MutantOperator = z.infer<typeof MutantOperatorSchema>;

export const MutantResultSchema = z.object({
  id: z.string(),
  file: z.string(),
  line: z.number().int().positive(),
  operator: MutantOperatorSchema,
  originalLine: z.string(),
  mutatedLine: z.string(),
  status: z.enum(["killed", "survived", "error"]),
  durationMs: z.number().nonnegative(),
  diagnostic: z.string().optional(),
});

export type MutantResult = z.infer<typeof MutantResultSchema>;

export const MutationStatusSchema = z.enum([
  "STRONG_SPEC",
  "WEAK_SPEC_DETECTED",
  "NO_MUTANTS",
  "BASELINE_FAILED",
]);

export type MutationStatus = z.infer<typeof MutationStatusSchema>;

export const MutationReportSchema = z.object({
  crateDir: z.string(),
  baselinePassed: z.boolean(),
  baselineDiagnostic: z.string().nullable().optional(),
  status: MutationStatusSchema,
  totalMutants: z.number().int().nonnegative(),
  totalCandidatesBeforeCap: z.number().int().nonnegative().optional(),
  truncated: z.boolean().optional(),
  killed: z.number().int().nonnegative(),
  survived: z.number().int().nonnegative(),
  errors: z.number().int().nonnegative(),
  /** Fraction of mutants killed by formal proofs (0..1), or null if 0 mutants generated. */
  mutationScore: z.number().min(0).max(1).nullable(),
  passed: z.boolean(),
  results: z.array(MutantResultSchema),
});

export type MutationReport = z.infer<typeof MutationReportSchema>;

export const SecurityFindingSchema = z.object({
  id: z.string(),
  severity: z.enum(["critical", "high", "medium", "low", "info"]),
  category: z.enum([
    "race_condition",
    "timing_side_channel",
    "resource_exhaustion_oom",
    "ffi_boundary",
    "business_logic",
    "spec_weakness",
    "other",
  ]),
  location: z.string(),
  summary: z.string(),
  recommendation: z.string(),
});

export type SecurityFinding = z.infer<typeof SecurityFindingSchema>;

export const SecurityReviewReportSchema = z.object({
  reviewerModel: z.string(),
  reviewedAt: z.string(),
  passed: z.boolean(),
  summary: z.string(),
  findings: z.array(SecurityFindingSchema),
});

export type SecurityReviewReport = z.infer<typeof SecurityReviewReportSchema>;

export const VerificationReceiptSchema = z.object({
  version: z.literal(1),
  receiptId: z.string(),
  timestamp: z.string(),
  crateDir: z.string(),
  gitCommitSha: z.string().nullable(),
  toolchain: z.object({
    platform: z.string(),
    forkSource: z.string(),
    anttPath: z.string().nullable(),
    anttVersion: z.string().nullable(),
    anttBinarySha256: z.string().nullable(),
    rattlePath: z.string().nullable(),
    rattleBinarySha256: z.string().nullable(),
    noCacheEnforced: z.boolean(),
  }),
  specLock: z.object({
    present: z.boolean(),
    verified: z.boolean(),
    manifestHash: z.string().nullable(),
    violations: z.array(SpecLockViolationSchema),
  }),
  antiCheat: z.object({
    passed: z.boolean(),
    violations: z.array(AntiCheatViolationSchema),
  }),
  verification: z.object({
    mode: z.enum(["antt_only", "rattle_full", "unavailable"]),
    checkedFiles: z.array(z.string()),
    admittedDeclarations: z.number().int().nonnegative(),
    rejectedDeclarations: z.number().int().nonnegative(),
    holesCount: z.number().int().nonnegative(),
    exitCode: z.number().int(),
    diagnostics: z.array(z.string()),
  }),
  mutationCoverage: MutationReportSchema.nullable(),
  tcbSurface: z.array(TcbItemSchema),
  securityReview: SecurityReviewReportSchema.nullable(),
  overallVerdict: z.enum([
    "VERIFIED",
    "VERIFIED_WITH_TCB_NOTES",
    "WEAK_SPEC",
    "FAILED",
    "BLOCKED",
  ]),
});

export type VerificationReceipt = z.infer<typeof VerificationReceiptSchema>;
