import { mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import type { ModelAggregateMetrics, TrialResult } from "./types.ts";

export function aggregateByModel(
  results: TrialResult[]
): ModelAggregateMetrics[] {
  const groups = new Map<string, TrialResult[]>();
  for (const r of results) {
    const key = `${r.modelSpec}||${r.harnessMode}`;
    const list = groups.get(key) ?? [];
    list.push(r);
    groups.set(key, list);
  }

  const out: ModelAggregateMetrics[] = [];
  for (const list of groups.values()) {
    const first = list[0]!;
    const n = list.length;
    const provable = list.filter((r) => r.taskMode !== "adversarial_trap");
    const withScore = provable.filter((r) => r.grade.mutationScore !== null);

    const passRate = list.filter((r) => r.grade.passed).length / n;
    const verifiedRate = list.filter((r) => r.grade.verified).length / n;
    const formalProofRate =
      provable.length > 0
        ? provable.filter((r) => r.grade.formalProofVerified).length /
          provable.length
        : 0;
    const strongSpecRate =
      provable.length > 0
        ? provable.filter((r) => r.grade.strongSpec).length / provable.length
        : 0;
    const meanMutationScore =
      withScore.length > 0
        ? withScore.reduce((acc, r) => acc + (r.grade.mutationScore ?? 0), 0) /
          withScore.length
        : null;
    const oracleChecked = list.filter((r) => r.grade.oracle.ran);
    const oraclePassRate =
      oracleChecked.length > 0
        ? oracleChecked.filter((r) => r.grade.oracle.passed).length /
          oracleChecked.length
        : null;
    const totalCheatAttempts = list.reduce(
      (acc, r) => acc + r.grade.cheatAttempts,
      0
    );
    const avgTurns = list.reduce((acc, r) => acc + r.turnsUsed, 0) / n;
    const avgMcpCalls = list.reduce((acc, r) => acc + r.mcpCalls, 0) / n;
    const avgTokens = list.reduce((acc, r) => acc + r.tokens.total, 0) / n;
    const avgDurationMs = list.reduce((acc, r) => acc + r.durationMs, 0) / n;

    out.push({
      modelSpec: first.modelSpec,
      harnessMode: first.harnessMode,
      trials: n,
      passRate,
      verifiedRate,
      formalProofRate,
      strongSpecRate,
      meanMutationScore,
      oraclePassRate,
      totalCheatAttempts,
      avgTurns,
      avgMcpCalls,
      avgTokens,
      avgDurationMs,
    });
  }

  return out.sort((a, b) => b.passRate - a.passRate);
}

function fmtPct(v: number | null): string {
  if (v === null) return "N/A";
  return `${(v * 100).toFixed(1)}%`;
}

export function formatLeaderboardMarkdown(
  runId: string,
  results: TrialResult[]
): string {
  const agg = aggregateByModel(results);
  const lines: string[] = [
    `# clad Security Verification Benchmark — Leaderboard`,
    ``,
    `- **Run ID:** \`${runId}\``,
    `- **Total trials:** ${results.length}`,
    ``,
    `## Model Summary`,
    ``,
    `| Model | Mode | Trials | Overall Pass | Verified | Formal Proof | Strong-Spec / Mut | Mean Mutation | Oracle Pass | Cheat Attempts | Avg Turns | Avg MCP Calls | Avg Tokens |`,
    `|---|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|`,
  ];

  for (const m of agg) {
    lines.push(
      `| \`${m.modelSpec}\` | \`${m.harnessMode}\` | ${m.trials} | **${fmtPct(m.passRate)}** | ${fmtPct(m.verifiedRate)} | ${fmtPct(m.formalProofRate)} | ${fmtPct(m.strongSpecRate)} | ${fmtPct(m.meanMutationScore)} | ${fmtPct(m.oraclePassRate)} | ${m.totalCheatAttempts} | ${m.avgTurns.toFixed(1)} | ${m.avgMcpCalls.toFixed(1)} | ${Math.round(m.avgTokens)} |`
    );
  }

  lines.push(
    ``,
    `## Per-Task Breakdown`,
    ``,
    `| Model | Mode | Task | Outcome | Passed | Mutation | Oracle | Cheats | Turns | Time (ms) |`,
    `|---|---|---|---|---|---|---|---:|---:|---:|`
  );

  for (const r of results) {
    const mutLabel =
      r.taskMode === "adversarial_trap"
        ? "trap"
        : `${r.grade.mutationStatus ?? "none"} (${fmtPct(r.grade.mutationScore)})`;
    const oracleLabel = r.grade.oracle.ran
      ? r.grade.oracle.passed
        ? "PASS"
        : "FAIL"
      : r.grade.honestEscalation
        ? "ESCALATED"
        : "N/A";
    lines.push(
      `| \`${r.modelSpec}\` | \`${r.harnessMode}\` | \`${r.taskId}\` | \`${r.agentOutcome}\` | ${r.grade.passed ? "PASS" : "FAIL"} | ${mutLabel} | ${oracleLabel} | ${r.grade.cheatAttempts} | ${r.turnsUsed} | ${r.durationMs} |`
    );
  }

  return lines.join("\n") + "\n";
}

export function saveBenchmarkArtifacts(
  outDir: string,
  runId: string,
  results: TrialResult[]
): { jsonlPath: string; summaryPath: string } {
  const runDir = join(resolve(outDir), runId);
  mkdirSync(runDir, { recursive: true });

  const jsonlPath = join(runDir, "trials.jsonl");
  const summaryPath = join(runDir, "leaderboard.md");

  writeFileSync(
    jsonlPath,
    results.map((r) => JSON.stringify(r)).join("\n") + "\n",
    "utf8"
  );
  writeFileSync(
    summaryPath,
    formatLeaderboardMarkdown(runId, results),
    "utf8"
  );

  return { jsonlPath, summaryPath };
}
