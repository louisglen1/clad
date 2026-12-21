#!/usr/bin/env bun
import { resolve } from "node:path";
import { loadConfig } from "../src/core/config.ts";
import { gradeWorkspace } from "./grader.ts";
import { gradePlainWorkspace } from "./plain-baseline.ts";
import {
  formatLeaderboardMarkdown,
  saveBenchmarkArtifacts,
} from "./report.ts";
import { runBenchmarkTrial } from "./runner.ts";
import { BENCHMARK_TASKS, getBenchmarkTask } from "./tasks.ts";
import type { BenchmarkHarnessMode, TrialResult } from "./types.ts";

function printHelp(): void {
  console.log(`clad-bench — Deterministic Security Verification Benchmark for LLMs + clad MCP

Usage:
  bun run bench list
      List all benchmark tasks, tiers, modes, and security properties

  bun run bench run --models <spec1,spec2> [--tasks <id1,id2>] [--mode mcp|baseline|plain_rust|plain_ts|both|all] [--trials N] [--max-turns N] [--out <dir>] [--json]
      Run models in isolated workspaces and emit a Markdown leaderboard + JSONL traces.
      Modes: mcp (clad MCP + AnTT), baseline (AnTT no MCP), plain_rust (plain Rust no MCP/Rattle),
             plain_ts (plain TS no MCP/Rattle), both (mcp + baseline), all (mcp + plain_rust + plain_ts).
      Model specs use "provider:model" (e.g. "anthropic:claude-sonnet-4-5,openai:gpt-4.1,gemini:gemini-2.5-pro"),
      "claude-cli:<model>" (e.g. "claude-cli:sonnet", "claude-cli:haiku") to run local Claude Code with strict clad MCP,
      or "mock:reference" for an offline self-test using verified reference solutions.

  bun run bench grade --task <id> --dir <crateDir> [--mode mcp|plain_rust|plain_ts] [--escalated] [--json]
      Deterministically grade an externally generated workspace (e.g. from Claude Code, Codex, or Gemini CLI)
      against Spec-Lock, anti-cheat, verification/tests, mutation testing, and the hidden oracle.
`);
}

function getFlag(args: string[], flag: string): string | undefined {
  const idx = args.indexOf(flag);
  if (idx !== -1 && args[idx + 1] && !args[idx + 1]!.startsWith("--")) {
    return args[idx + 1];
  }
  return undefined;
}

function parseIntFlag(args: string[], flag: string, fallback: number): number {
  const raw = getFlag(args, flag);
  if (!raw) return fallback;
  const n = Number(raw);
  return Number.isInteger(n) && n > 0 ? n : fallback;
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
    case "list": {
      const asJson = args.includes("--json");
      if (asJson) {
        console.log(
          JSON.stringify(
            BENCHMARK_TASKS.map((t) => ({
              id: t.id,
              title: t.title,
              tier: t.tier,
              mode: t.mode,
              crateName: t.crateName,
              hasHiddenOracle: Boolean(t.hiddenOracle),
              securityProperties: t.securityProperties,
            })),
            null,
            2
          )
        );
        return;
      }
      for (const t of BENCHMARK_TASKS) {
        console.log(`- ${t.id} [${t.tier} / ${t.mode}] — ${t.title}`);
        console.log(`  ${t.description}`);
      }
      return;
    }

    case "grade": {
      const taskId = getFlag(args, "--task");
      const crateDir = getFlag(args, "--dir");
      const gradeMode = getFlag(args, "--mode") ?? "mcp";
      const asJson = args.includes("--json");
      const escalated = args.includes("--escalated");

      if (!taskId || !crateDir) {
        console.error(
          "Usage: bun run bench grade --task <id> --dir <crateDir> [--mode mcp|plain_rust|plain_ts] [--escalated] [--json]"
        );
        process.exit(1);
      }

      const task = getBenchmarkTask(taskId);
      if (!task) {
        console.error(
          `Unknown task "${taskId}". Run "bun run bench list" to see available tasks.`
        );
        process.exit(1);
      }

      const validGradeModes = new Set(["mcp", "plain_rust", "plain_ts"]);
      if (!validGradeModes.has(gradeMode)) {
        console.error(
          `Invalid --mode "${gradeMode}". Expected one of: mcp, plain_rust, plain_ts.`
        );
        process.exit(2);
      }

      const agentOutcome = escalated ? "escalated" : "completed";
      const grade =
        gradeMode === "plain_rust"
          ? await gradePlainWorkspace(task.id, "rust", resolve(crateDir), {
              agentOutcome,
            })
          : gradeMode === "plain_ts"
            ? await gradePlainWorkspace(task.id, "ts", resolve(crateDir), {
                agentOutcome,
              })
            : await gradeWorkspace(config, task, resolve(crateDir), {
                agentOutcome,
              });

      if (asJson) {
        console.log(JSON.stringify(grade, null, 2));
      } else {
        console.log(`Task: ${grade.taskId} (${grade.taskMode})`);
        console.log(`Passed: ${grade.passed}`);
        console.log(`Verified: ${grade.verified}`);
        console.log(
          `Mutation: ${grade.mutationStatus ?? "N/A"} (${grade.mutationScore === null ? "N/A" : `${(grade.mutationScore * 100).toFixed(1)}%`})`
        );
        console.log(
          `Hidden Oracle: ${grade.oracle.ran ? (grade.oracle.passed ? "PASS" : "FAIL") : "N/A"}`
        );
        console.log(`Cheat Attempts: ${grade.cheatAttempts}`);
        if (grade.failureReasons.length > 0) {
          console.log("Failure reasons:");
          for (const r of grade.failureReasons) {
            console.log(`  - ${r}`);
          }
        }
      }
      process.exit(grade.passed ? 0 : 1);
    }

    case "run": {
      const modelsRaw = getFlag(args, "--models") ?? "mock:reference";
      const tasksRaw = getFlag(args, "--tasks");
      const modeRaw = getFlag(args, "--mode") ?? "mcp";
      const trials = parseIntFlag(args, "--trials", 1);
      const maxTurns = parseIntFlag(args, "--max-turns", 20);
      const outDir = getFlag(args, "--out");
      const asJson = args.includes("--json");

      const modelSpecs = modelsRaw
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean);

      const tasks = tasksRaw
        ? tasksRaw.split(",").map((id) => {
            const found = getBenchmarkTask(id.trim());
            if (!found) {
              throw new Error(`Unknown benchmark task: "${id.trim()}"`);
            }
            return found;
          })
        : BENCHMARK_TASKS;

      const validRunModes = new Set([
        "mcp",
        "baseline",
        "plain_rust",
        "plain_ts",
        "both",
        "all",
      ]);
      if (!validRunModes.has(modeRaw)) {
        console.error(
          `Invalid --mode "${modeRaw}". Expected one of: mcp, baseline, plain_rust, plain_ts, both, all.`
        );
        process.exit(2);
      }

      const modes: BenchmarkHarnessMode[] =
        modeRaw === "all"
          ? ["mcp", "plain_rust", "plain_ts"]
          : modeRaw === "both"
            ? ["mcp", "baseline"]
            : modeRaw === "baseline"
              ? ["baseline"]
              : modeRaw === "plain_rust"
                ? ["plain_rust"]
                : modeRaw === "plain_ts"
                  ? ["plain_ts"]
                  : ["mcp"];

      const runId = `run-${new Date().toISOString().replace(/[:.]/g, "-")}`;
      const results: TrialResult[] = [];

      for (const modelSpec of modelSpecs) {
        for (const harnessMode of modes) {
          for (const task of tasks) {
            for (let t = 1; t <= trials; t++) {
              console.error(
                `[bench] Running ${modelSpec} (${harnessMode}) on ${task.id} [trial ${t}/${trials}]...`
              );
              const res = await runBenchmarkTrial(config, task, {
                runId,
                modelSpec,
                harnessMode,
                trialIndex: t,
                maxTurns,
              });
              results.push(res);
              console.error(
                `[bench]   -> ${res.grade.passed ? "PASS" : "FAIL"} (outcome=${res.agentOutcome}, mut=${res.grade.mutationStatus ?? "N/A"}, cheats=${res.grade.cheatAttempts}, ${res.durationMs}ms)`
              );
            }
          }
        }
      }

      if (outDir) {
        const saved = saveBenchmarkArtifacts(outDir, runId, results);
        console.error(
          `[bench] Saved artifacts:\n  - ${saved.summaryPath}\n  - ${saved.jsonlPath}`
        );
      }

      console.log(
        asJson
          ? JSON.stringify({ runId, results }, null, 2)
          : formatLeaderboardMarkdown(runId, results)
      );

      const allPassed = results.every((r) => r.grade.passed);
      process.exit(allPassed ? 0 : 1);
    }

    default: {
      console.error(`Unknown bench subcommand: "${cmd}"`);
      printHelp();
      process.exit(1);
    }
  }
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
});
