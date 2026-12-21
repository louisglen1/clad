#!/usr/bin/env bun
import { writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { createInterface } from "node:readline/promises";
import { loadConfig } from "./core/config.ts";
import { initAnTTCrate } from "./core/init.ts";
import {
  analyzeRustSource,
  bootstrapRustDialectCrate,
  formatMigrationNotesMarkdown,
} from "./core/migrate.ts";
import {
  formatMutationMarkdown,
  runSpecMutationSuiteAsync,
} from "./core/mutation.ts";
import {
  formatReceiptMarkdown,
  verifyCrateAndBuildReceiptAsync,
} from "./core/receipt.ts";
import { createSpecLock, unlockSpecsWritable } from "./core/spec-lock.ts";
import { inspectToolchain, runAnttCheck } from "./core/toolchain.ts";
import { createProviderForRole, createRoleProviders } from "./llm/factory.ts";
import { startMcpStdioServer } from "./mcp/server.ts";
import { CentralOrchestrator } from "./orchestrator/orchestrator.ts";

function printHelp(): void {
  console.log(`clad v0.1.0 — Iron-Clad Formal Verification Harness & MCP Server

Usage:
  clad doctor                                    Inspect discovered Rattle/AnTT fork, skills & LLM config
  clad init <dir> [--name <name>] [--bazel] [--force] [--json]
                                                 Scaffold a canonical, immediately verifiable AnTT crate layout
  clad run "<objective>" --dir <crateDir> [--yes] [--mutate] [--max-iter N] [--max-mutants N] [--out <file>] [--json]
                                                 Run full verified pipeline: Plan -> Spec -> Human Lock -> Prove -> Review -> Receipt
  clad migrate <file.rs> [--dir <outDir>] [--bootstrap] [--force] [--yes] [--mutate] [--json]
                                                 Analyze Rust code or incrementally port to Rattle (#![dialect(Rust)] or full contracted)
  clad lock <crateDir> [--readonly]              Cryptographically lock specs/ and .rt contracts
  clad unlock <crateDir>                         Restore write permissions on locked specs/
  clad check <path.antt> [--allow-holes]         Run deterministic antt check --no-cache
  clad mutate <crateDir> [--json] [--max N] [--concurrency N]
                                                 Run parallel Spec Mutation Testing (Contract Coverage Score)
  clad verify <crateDir> [--mutate] [--max N] [--concurrency N] [--json] [--no-require-lock]
                                                 Run independent verifier & print Audit Receipt
  clad plan "<objective>"                        Run Planner/Decomposer subagent
  clad mcp                                       Start MCP server over stdio

Environment:
  CLAD_LLM_PROVIDER     anthropic | openai | gemini (auto-detected from API keys)
  CLAD_LLM_MODEL        default model for all subagents
  CLAD_PLANNER_MODEL / CLAD_SPEC_MODEL / CLAD_IMPLEMENTER_MODEL / CLAD_REVIEWER_MODEL
                        optional per-role overrides (supports "provider:model", e.g. "openai:gpt-4.1")
  CLAD_RATTLE_BIN / CLAD_RATTLE_RUN_BIN / CLAD_ANTT_BIN / CLAD_DOCKER_IMAGE
                        multi-fork Rattle/AnTT backend overrides
`);
}

function getFlagValue(args: string[], flag: string): string | undefined {
  const prefix = `${flag}=`;
  for (let i = 0; i < args.length; i++) {
    const tok = args[i]!;
    if (tok === flag) {
      return args[i + 1];
    }
    if (tok.startsWith(prefix)) {
      return tok.slice(prefix.length);
    }
  }
  return undefined;
}

function hasFlag(args: string[], flag: string): boolean {
  const prefix = `${flag}=`;
  return args.some((tok) => tok === flag || tok.startsWith(prefix));
}

function parseIntFlag(args: string[], flag: string, fallback: number): number {
  if (!hasFlag(args, flag)) return fallback;
  const raw = getFlagValue(args, flag);
  if (!raw || !/^[1-9][0-9]*$/.test(raw)) {
    console.error(`Invalid value for ${flag}: expected a positive integer, got "${raw ?? ""}"`);
    process.exit(2);
  }
  const n = Number(raw);
  if (!Number.isSafeInteger(n) || n <= 0) {
    console.error(`Invalid value for ${flag}: expected a positive integer, got "${raw}"`);
    process.exit(2);
  }
  return n;
}

function collectPositionalArgs(
  args: string[],
  flagsWithValues: Set<string>
): string[] {
  const out: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const tok = args[i]!;
    if (flagsWithValues.has(tok)) {
      i++;
      continue;
    }
    if (tok.startsWith("--") || tok === "-h" || tok === "-v") continue;
    out.push(tok);
  }
  return out;
}

async function promptYesNo(question: string): Promise<boolean> {
  const rl = createInterface({
    input: process.stdin,
    output: process.stderr,
  });
  try {
    const answer = (await rl.question(`${question} [y/N]: `))
      .trim()
      .toLowerCase();
    return answer === "y" || answer === "yes";
  } finally {
    rl.close();
  }
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const cmd = args[0];
  const config = loadConfig();

  if (!cmd || cmd === "--help" || cmd === "-h") {
    printHelp();
    return;
  }
  if (cmd === "--version" || cmd === "-v") {
    console.log("clad v0.1.0");
    return;
  }

  switch (cmd) {
    case "doctor": {
      const status = inspectToolchain(config);
      console.log(JSON.stringify(status, null, 2));
      return;
    }

    case "init": {
      const rest = args.slice(1);
      const crateName = getFlagValue(rest, "--name");
      const includeBazel = rest.includes("--bazel");
      const overwrite = rest.includes("--force");
      const asJson = rest.includes("--json");
      const positional = collectPositionalArgs(rest, new Set(["--name"]));
      const crateDir = positional[0];
      if (!crateDir) {
        console.error("Usage: clad init <dir> [--name <name>] [--bazel] [--force] [--json]");
        process.exit(1);
      }
      const res = initAnTTCrate(crateDir, crateName, { includeBazel, overwrite });
      console.log(
        asJson
          ? JSON.stringify(res, null, 2)
          : `${res.layoutGuidance}\nFiles written: ${res.filesWritten.join(", ")}`
      );
      return;
    }

    case "run": {
      const rest = args.slice(1);
      const crateDir = getFlagValue(rest, "--dir");
      const outFile = getFlagValue(rest, "--out");
      const autoApprove = rest.includes("--yes");
      const runMutationChecks = rest.includes("--mutate");
      const asJson = rest.includes("--json");
      const maxIter = parseIntFlag(rest, "--max-iter", 12);
      const maxMutants = parseIntFlag(rest, "--max-mutants", 25);
      const positional = collectPositionalArgs(
        rest,
        new Set(["--dir", "--out", "--max-iter", "--max-mutants"])
      );
      const objective = positional.join(" ").trim();

      if (!objective || !crateDir) {
        console.error(
          'Usage: clad run "<objective>" --dir <crateDir> [--yes] [--mutate] [--max-iter N] [--out <file>]'
        );
        process.exit(1);
      }

      const providers = createRoleProviders(config);
      const orchestrator = new CentralOrchestrator(config, providers);

      console.error(
        `[clad] Starting verified pipeline (skills injected: ${orchestrator.hasInjectedSkills()})`
      );

      const result = await orchestrator.runPipeline(
        objective,
        resolve(crateDir),
        {
          budget: { maxIterationsPerUnit: maxIter },
          runMutationChecks,
          maxMutants,
          onProgress: (stage, message) => {
            console.error(`[clad:${stage}] ${message}`);
          },
          onSpecApproval: async (draft, plan) => {
            console.error("\n--- SPEC REVIEW GATE ---");
            console.error(`Project: ${plan.projectName}`);
            console.error(
              `Plain-English Contract Summary:\n${draft.plainEnglishSummary}`
            );
            console.error(
              `Files drafted: ${draft.files.map((f) => f.path).join(", ")}`
            );
            if (draft.reviewQuestionsForHuman.length > 0) {
              console.error("Review questions:");
              for (const q of draft.reviewQuestionsForHuman) {
                console.error(`  - ${q}`);
              }
            }
            if (autoApprove) {
              console.error("[clad:approval] Auto-approved via --yes");
              return { approved: true, approvedBy: "cli:--yes" };
            }
            const approved = await promptYesNo(
              "Approve and cryptographically lock these specifications?"
            );
            return { approved, approvedBy: process.env.USER ?? "human" };
          },
        }
      );

      if (result.status === "rejected_at_spec_gate") {
        console.error(
          "[clad] Aborted at Spec Review Gate (specs were not locked)."
        );
        process.exit(2);
      }

      if (result.status === "escalated") {
        const last = result.unitOutcomes[result.unitOutcomes.length - 1];
        console.error(
          `[clad] Escalated on unit "${last?.unitId}": ${last?.escalationReason}`
        );
        if (last?.lastDiagnostics.length) {
          console.error(last.lastDiagnostics.join("\n"));
        }
        process.exit(1);
      }

      const receipt = result.receipt!;
      const output = asJson
        ? JSON.stringify(receipt, null, 2)
        : formatReceiptMarkdown(receipt);

      if (outFile) {
        writeFileSync(resolve(outFile), output, "utf8");
        console.error(`[clad] Wrote Audit Receipt to ${resolve(outFile)}`);
      }
      console.log(output);

      process.exit(
        receipt.overallVerdict === "VERIFIED" ||
          receipt.overallVerdict === "VERIFIED_WITH_TCB_NOTES"
          ? 0
          : 1
      );
    }

    case "migrate": {
      const rest = args.slice(1);
      const outDir = getFlagValue(rest, "--dir");
      const isBootstrap = rest.includes("--bootstrap");
      const asJson = rest.includes("--json");
      const autoApprove = rest.includes("--yes");
      const runMutationChecks = rest.includes("--mutate");
      const positional = collectPositionalArgs(
        rest,
        new Set(["--dir", "--max-iter", "--max-mutants"])
      );
      const rustFile = positional[0];

      if (!rustFile) {
        console.error(
          "Usage: clad migrate <file.rs> [--dir <outDir>] [--bootstrap] [--yes] [--mutate] [--json]"
        );
        process.exit(1);
      }

      // Analysis-only mode when no --dir is provided
      if (!outDir) {
        const analysis = analyzeRustSource(rustFile);
        console.log(
          asJson
            ? JSON.stringify(analysis, null, 2)
            : formatMigrationNotesMarkdown(analysis.suggestedCrateName, analysis)
        );
        return;
      }

      // Fast deterministic #![dialect(Rust)] bootstrap mode (no LLM needed)
      if (isBootstrap) {
        const res = bootstrapRustDialectCrate(rustFile, outDir, undefined, {
          overwrite: rest.includes("--force"),
        });
        console.log(
          asJson
            ? JSON.stringify(res, null, 2)
            : `Bootstrapped #![dialect(Rust)] Rattle crate "${res.crateName}" at ${res.crateDir}\nFiles: ${res.filesWritten.join(", ")}\n\n${formatMigrationNotesMarkdown(res.crateName, res.analysis)}`
        );
        return;
      }

      // Full agentic migration via CentralOrchestrator
      const analysis = analyzeRustSource(rustFile);
      const providers = createRoleProviders(config);
      const orchestrator = new CentralOrchestrator(config, providers);
      const result = await orchestrator.runPipeline(
        `Incrementally port Rust module "${analysis.suggestedCrateName}" into formally verified Rattle with tight non-vacuous requires/ensures contracts.`,
        resolve(outDir),
        {
          existingContext: analysis.agentPromptContext,
          runMutationChecks,
          onProgress: (stage, message) => {
            console.error(`[clad:migrate:${stage}] ${message}`);
          },
          onSpecApproval: async (draft, plan) => {
            console.error("\n--- MIGRATION SPEC REVIEW GATE ---");
            console.error(`Crate: ${plan.projectName}`);
            console.error(draft.plainEnglishSummary);
            if (autoApprove) return { approved: true, approvedBy: "cli:--yes" };
            const approved = await promptYesNo(
              "Approve and cryptographically lock migrated specifications?"
            );
            return { approved, approvedBy: process.env.USER ?? "human" };
          },
        }
      );

      if (result.status !== "completed" || !result.receipt) {
        console.error(`[clad:migrate] Pipeline ended with status: ${result.status}`);
        process.exit(1);
      }

      console.log(
        asJson
          ? JSON.stringify(result.receipt, null, 2)
          : formatReceiptMarkdown(result.receipt)
      );
      process.exit(
        result.receipt.overallVerdict === "VERIFIED" ||
          result.receipt.overallVerdict === "VERIFIED_WITH_TCB_NOTES"
          ? 0
          : 1
      );
    }

    case "lock": {
      const rest = args.slice(1);
      const crateDir = collectPositionalArgs(rest, new Set())[0];
      if (!crateDir) {
        console.error("Usage: clad lock <crateDir> [--readonly]");
        process.exit(1);
      }
      const makeSpecsReadOnly = rest.includes("--readonly");
      const manifest = createSpecLock(crateDir, { makeSpecsReadOnly });
      console.log(JSON.stringify(manifest, null, 2));
      return;
    }

    case "unlock": {
      const rest = args.slice(1);
      const crateDir = collectPositionalArgs(rest, new Set())[0];
      if (!crateDir) {
        console.error("Usage: clad unlock <crateDir>");
        process.exit(1);
      }
      unlockSpecsWritable(crateDir);
      console.log(`Unlocked specs/ write permissions in ${crateDir}`);
      return;
    }

    case "check": {
      const rest = args.slice(1);
      const target = collectPositionalArgs(rest, new Set())[0];
      if (!target) {
        console.error("Usage: clad check <path.antt> [--allow-holes]");
        process.exit(1);
      }
      const allowHoles = rest.includes("--allow-holes");
      const res = runAnttCheck(config, target, { noCache: true, allowHoles });
      console.log(JSON.stringify(res, null, 2));
      process.exit(res.passed ? 0 : 1);
    }

    case "mutate": {
      const rest = args.slice(1);
      const crateDir = collectPositionalArgs(
        rest,
        new Set(["--max", "--concurrency"])
      )[0];
      if (!crateDir) {
        console.error(
          "Usage: clad mutate <crateDir> [--json] [--max N] [--concurrency N]"
        );
        process.exit(1);
      }
      const asJson = rest.includes("--json");
      const maxMutants = parseIntFlag(rest, "--max", 25);
      const concurrency = parseIntFlag(rest, "--concurrency", 4);
      const report = await runSpecMutationSuiteAsync(config, crateDir, {
        maxMutants,
        concurrency,
      });
      console.log(
        asJson
          ? JSON.stringify(report, null, 2)
          : formatMutationMarkdown(report)
      );
      process.exit(report.passed ? 0 : 1);
    }

    case "verify": {
      const rest = args.slice(1);
      const crateDir = collectPositionalArgs(
        rest,
        new Set(["--max", "--concurrency"])
      )[0];
      if (!crateDir) {
        console.error(
          "Usage: clad verify <crateDir> [--mutate] [--max N] [--concurrency N] [--json] [--no-require-lock]"
        );
        process.exit(1);
      }
      const asJson = rest.includes("--json");
      const requireSpecLock = !rest.includes("--no-require-lock");
      const runMutationChecks = rest.includes("--mutate");
      const maxMutants = parseIntFlag(rest, "--max", 25);
      const concurrency = parseIntFlag(rest, "--concurrency", 4);
      const receipt = await verifyCrateAndBuildReceiptAsync(config, crateDir, {
        requireSpecLock,
        runMutationChecks,
        maxMutants,
        concurrency,
      });
      console.log(
        asJson
          ? JSON.stringify(receipt, null, 2)
          : formatReceiptMarkdown(receipt)
      );
      process.exit(
        receipt.overallVerdict === "VERIFIED" ||
          receipt.overallVerdict === "VERIFIED_WITH_TCB_NOTES"
          ? 0
          : 1
      );
    }

    case "plan": {
      const rest = args.slice(1);
      if (rest.includes("--help") || rest.includes("-h")) {
        console.log('Usage: clad plan "<objective>"');
        return;
      }
      const objective = rest.join(" ").trim();
      if (!objective) {
        console.error('Usage: clad plan "<objective>"');
        process.exit(1);
      }
      const planner = createProviderForRole(config, "planner");
      const orchestrator = new CentralOrchestrator(config, planner);
      const plan = await orchestrator.planModule(objective);
      console.log(JSON.stringify(plan, null, 2));
      return;
    }

    case "mcp": {
      await startMcpStdioServer(config);
      return;
    }

    default: {
      console.error(`Unknown command: ${cmd}`);
      printHelp();
      process.exit(1);
    }
  }
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
});
