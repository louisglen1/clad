#!/usr/bin/env bun
import { loadConfig } from "./core/config.ts";
import {
  formatMutationMarkdown,
  runSpecMutationSuite,
} from "./core/mutation.ts";
import {
  formatReceiptMarkdown,
  verifyCrateAndBuildReceipt,
} from "./core/receipt.ts";
import { createSpecLock, unlockSpecsWritable } from "./core/spec-lock.ts";
import { inspectToolchain, runAnttCheck } from "./core/toolchain.ts";
import { AnthropicProvider } from "./llm/anthropic.ts";
import { startMcpStdioServer } from "./mcp/server.ts";
import { CentralOrchestrator } from "./orchestrator/orchestrator.ts";

function printHelp(): void {
  console.log(`clad v0.1.0 — Iron-Clad Formal Verification Harness & MCP Server

Usage:
  clad doctor                                    Inspect discovered Rattle/AnTT fork & binaries
  clad lock <crateDir> [--readonly]              Cryptographically lock specs/ and .rt contracts
  clad unlock <crateDir>                         Restore write permissions on locked specs/
  clad check <path.antt>                         Run deterministic antt check --no-cache
  clad mutate <crateDir> [--json] [--max N]      Run Spec Mutation Testing (Contract Coverage Score)
  clad verify <crateDir> [--mutate] [--json] [--no-require-lock]
                                                 Run independent verifier & print Audit Receipt
  clad plan "<objective>"                        Run Planner/Decomposer subagent (requires ANTHROPIC_API_KEY)
  clad mcp                                       Start MCP server over stdio
`);
}

function parseMaxFlag(args: string[], fallback = 25): number {
  const idx = args.indexOf("--max");
  if (idx !== -1 && args[idx + 1]) {
    const n = Number(args[idx + 1]);
    if (Number.isInteger(n) && n > 0) return n;
  }
  return fallback;
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const cmd = args[0];
  const config = loadConfig();

  if (!cmd || cmd === "--help" || cmd === "-h") {
    printHelp();
    return;
  }

  switch (cmd) {
    case "doctor": {
      const status = inspectToolchain(config);
      console.log(JSON.stringify(status, null, 2));
      return;
    }

    case "lock": {
      const crateDir = args[1];
      if (!crateDir) {
        console.error("Usage: clad lock <crateDir> [--readonly]");
        process.exit(1);
      }
      const makeSpecsReadOnly = args.includes("--readonly");
      const manifest = createSpecLock(crateDir, { makeSpecsReadOnly });
      console.log(JSON.stringify(manifest, null, 2));
      return;
    }

    case "unlock": {
      const crateDir = args[1];
      if (!crateDir) {
        console.error("Usage: clad unlock <crateDir>");
        process.exit(1);
      }
      unlockSpecsWritable(crateDir);
      console.log(`Unlocked specs/ write permissions in ${crateDir}`);
      return;
    }

    case "check": {
      const target = args[1];
      if (!target) {
        console.error("Usage: clad check <path.antt>");
        process.exit(1);
      }
      const res = runAnttCheck(config, target, { noCache: true });
      console.log(JSON.stringify(res, null, 2));
      process.exit(res.passed ? 0 : 1);
    }

    case "mutate": {
      const crateDir = args[1];
      if (!crateDir) {
        console.error("Usage: clad mutate <crateDir> [--json] [--max N]");
        process.exit(1);
      }
      const asJson = args.includes("--json");
      const maxMutants = parseMaxFlag(args, 25);
      const report = runSpecMutationSuite(config, crateDir, { maxMutants });
      console.log(
        asJson
          ? JSON.stringify(report, null, 2)
          : formatMutationMarkdown(report)
      );
      process.exit(report.passed ? 0 : 1);
    }

    case "verify": {
      const crateDir = args[1];
      if (!crateDir) {
        console.error(
          "Usage: clad verify <crateDir> [--mutate] [--json] [--no-require-lock]"
        );
        process.exit(1);
      }
      const asJson = args.includes("--json");
      const requireSpecLock = !args.includes("--no-require-lock");
      const runMutationChecks = args.includes("--mutate");
      const maxMutants = parseMaxFlag(args, 25);
      const receipt = verifyCrateAndBuildReceipt(config, crateDir, {
        requireSpecLock,
        runMutationChecks,
        maxMutants,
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
      const objective = args.slice(1).join(" ").trim();
      if (!objective) {
        console.error('Usage: clad plan "<objective>"');
        process.exit(1);
      }
      if (!config.anthropicApiKey) {
        console.error(
          "error: ANTHROPIC_API_KEY is required to run the Planner subagent."
        );
        process.exit(1);
      }
      const provider = new AnthropicProvider(
        config.anthropicApiKey,
        config.llmModel
      );
      const orchestrator = new CentralOrchestrator(config, provider);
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
