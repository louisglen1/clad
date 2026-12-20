import {
  cpSync,
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, relative, resolve } from "node:path";
import type { HarnessConfig } from "./config.ts";
import {
  buildRattleProvedCommand,
  runAnttCheck,
  runRattleProvedBuild,
} from "./toolchain.ts";
import type {
  MutantOperator,
  MutantResult,
  MutationReport,
} from "./types.ts";

export interface CandidateMutant {
  id: string;
  relFile: string;
  line: number;
  operator: MutantOperator;
  originalLine: string;
  mutatedLine: string;
}

export interface MutationOptions {
  maxMutants?: number;
  /** Optional relative file filter (only mutate files matching this prefix). */
  onlyPathPrefix?: string;
}

function walkFiles(dir: string): string[] {
  if (!existsSync(dir)) return [];
  const out: string[] = [];
  for (const entry of readdirSync(dir)) {
    if (
      entry === ".git" ||
      entry === "node_modules" ||
      entry === ".memorygraph" ||
      entry === "target" ||
      entry.startsWith("bazel-")
    ) {
      continue;
    }
    const full = join(dir, entry);
    const st = statSync(full);
    if (st.isDirectory()) {
      out.push(...walkFiles(full));
    } else if (st.isFile()) {
      out.push(full);
    }
  }
  return out.sort();
}

/**
 * Parses `data TypeName ... where` blocks in an AnTT file to learn sibling
 * constructors (e.g. `b0`/`b1`, `off`/`on`, `yes`/`no`) for constructor-swap
 * mutation testing.
 */
function parseAnttDataConstructors(source: string): Map<string, string[]> {
  const byType = new Map<string, string[]>();
  const lines = source.split("\n");
  let currentType: string | null = null;

  for (const line of lines) {
    const dataHeader = line.match(/^data\s+([A-Za-z_][A-Za-z0-9_]*)\b.*\bwhere\b/);
    if (dataHeader) {
      currentType = dataHeader[1]!;
      byType.set(currentType, []);
      continue;
    }
    if (currentType) {
      if (line.trim() === "" || /^\S/.test(line)) {
        currentType = null;
        continue;
      }
      const ctorMatch = line.match(/^\s+([A-Za-z_][A-Za-z0-9_-]*)\s*:/);
      if (ctorMatch) {
        byType.get(currentType)!.push(ctorMatch[1]!);
      }
    }
  }

  return byType;
}

/**
 * Generates surgical single-line implementation mutations for `.antt` and `.rt`
 * files while strictly NEVER mutating `specs/` files or `requires`/`ensures`
 * contracts.
 */
export function generateCandidateMutants(
  crateDir: string,
  options: MutationOptions = {}
): CandidateMutant[] {
  const absRoot = resolve(crateDir);
  const maxMutants = options.maxMutants ?? 25;
  const candidates: CandidateMutant[] = [];
  let seq = 1;

  for (const fullPath of walkFiles(absRoot)) {
    const rel = relative(absRoot, fullPath);
    if (options.onlyPathPrefix && !rel.startsWith(options.onlyPathPrefix)) {
      continue;
    }

    // NEVER mutate specifications or lock files!
    if (
      rel.startsWith("specs/") ||
      rel.includes("/specs/") ||
      rel === ".clad-lock.json" ||
      rel === ".rattle-lock.json"
    ) {
      continue;
    }

    const isRt = rel.endsWith(".rt") || rel.endsWith(".rs");
    const isAntt = rel.endsWith(".antt");
    if (!isRt && !isAntt) continue;

    const source = readFileSync(fullPath, "utf8");
    const lines = source.split("\n");

    if (isAntt) {
      const ctorGroups = parseAnttDataConstructors(source);
      const siblingMap = new Map<string, string>();
      for (const ctors of ctorGroups.values()) {
        if (ctors.length >= 2) {
          for (let i = 0; i < ctors.length; i++) {
            siblingMap.set(ctors[i]!, ctors[(i + 1) % ctors.length]!);
          }
        }
      }

      // Track which symbols are theorem/proof declarations (type contains `≡`)
      // so we mutate computational functions, not theorem proofs.
      const proofSymbols = new Set<string>();
      for (const line of lines) {
        const sig = line.match(/^([A-Za-z_][A-Za-z0-9_-]*)\s*:(.*)$/);
        if (sig && (sig[2]!.includes("≡") || sig[2]!.includes("⊥"))) {
          proofSymbols.add(sig[1]!);
        }
      }

      for (let i = 0; i < lines.length; i++) {
        if (candidates.length >= maxMutants) break;
        const line = lines[i]!;
        const trimmed = line.trim();
        if (!trimmed || trimmed.startsWith("--") || trimmed.startsWith("from ") || trimmed.startsWith("use ")) {
          continue;
        }
        // Only mutate equation lines (`fn pat = rhs`) of non-proof computational defs
        const eqMatch = line.match(/^([A-Za-z_][A-Za-z0-9_-]*)\s+([^=:]+)=\s*(.+)$/);
        if (!eqMatch) continue;
        const fnName = eqMatch[1]!;
        const rhs = eqMatch[3]!.trim();
        if (proofSymbols.has(fnName) || rhs === "refl") continue;

        // Operator 1: constructor swap on RHS
        for (const [ctor, alt] of siblingMap.entries()) {
          const re = new RegExp(`\\b${ctor}\\b`);
          if (re.test(rhs)) {
            const mutatedRhs = rhs.replace(re, alt);
            const mutatedLine = line.replace(rhs, mutatedRhs);
            if (mutatedLine !== line) {
              candidates.push({
                id: `M${seq++}`,
                relFile: rel,
                line: i + 1,
                operator: "antt_constructor_swap",
                originalLine: line,
                mutatedLine,
              });
              break;
            }
          }
        }

        // Operator 2: arithmetic op flip on RHS
        if (candidates.length < maxMutants) {
          if (rhs.includes(" + ")) {
            candidates.push({
              id: `M${seq++}`,
              relFile: rel,
              line: i + 1,
              operator: "antt_op_flip",
              originalLine: line,
              mutatedLine: line.replace(" + ", " - "),
            });
          } else if (rhs.includes(" * ")) {
            candidates.push({
              id: `M${seq++}`,
              relFile: rel,
              line: i + 1,
              operator: "antt_op_flip",
              originalLine: line,
              mutatedLine: line.replace(" * ", " + "),
            });
          }
        }

        // Operator 3: Nat literal perturbation
        if (candidates.length < maxMutants && /\bzero\b/.test(rhs)) {
          candidates.push({
            id: `M${seq++}`,
            relFile: rel,
            line: i + 1,
            operator: "antt_nat_perturb",
            originalLine: line,
            mutatedLine: line.replace(/\bzero\b/, "(suc zero)"),
          });
        }
      }
    }

    if (isRt) {
      // Skip contract lines (requires / ensures / attributes / ghost / comments)
      for (let i = 0; i < lines.length; i++) {
        if (candidates.length >= maxMutants) break;
        const line = lines[i]!;
        const trimmed = line.trim();
        if (
          !trimmed ||
          trimmed.startsWith("//") ||
          trimmed.startsWith("#[") ||
          trimmed.startsWith("#![") ||
          /\b(requires|ensures|ghost)\b/.test(trimmed) ||
          /^\s*(pub\s+)?fn\b/.test(line)
        ) {
          continue;
        }

        const pushIfChanged = (
          operator: MutantOperator,
          mutatedLine: string
        ) => {
          if (mutatedLine !== line && candidates.length < maxMutants) {
            candidates.push({
              id: `M${seq++}`,
              relFile: rel,
              line: i + 1,
              operator,
              originalLine: line,
              mutatedLine,
            });
          }
        };

        // Comparison flips
        if (line.includes(" <= ")) {
          pushIfChanged("comparison_flip", line.replace(" <= ", " < "));
        } else if (line.includes(" < ")) {
          pushIfChanged("comparison_flip", line.replace(" < ", " <= "));
        } else if (line.includes(" >= ")) {
          pushIfChanged("comparison_flip", line.replace(" >= ", " > "));
        } else if (line.includes(" > ")) {
          pushIfChanged("comparison_flip", line.replace(" > ", " >= "));
        } else if (line.includes(" == ")) {
          pushIfChanged("comparison_flip", line.replace(" == ", " != "));
        } else if (line.includes(" != ")) {
          pushIfChanged("comparison_flip", line.replace(" != ", " == "));
        }

        // Boolean flips
        if (/\btrue\b/.test(line)) {
          pushIfChanged("boolean_flip", line.replace(/\btrue\b/, "false"));
        } else if (/\bfalse\b/.test(line)) {
          pushIfChanged("boolean_flip", line.replace(/\bfalse\b/, "true"));
        }

        // Arithmetic flips
        if (line.includes(" + ")) {
          pushIfChanged("arithmetic_flip", line.replace(" + ", " - "));
        } else if (line.includes(" - ")) {
          pushIfChanged("arithmetic_flip", line.replace(" - ", " + "));
        }

        // State-field zeroing (mirrors anthropics/rattle#369 snapshot corruption!)
        const fieldInit = line.match(/^(\s*[a-z_][a-z0-9_]*\s*:\s*)(?!0\b)([^,{}\n]+)(,\s*)$/);
        if (fieldInit && !fieldInit[2]!.includes("fn ")) {
          pushIfChanged(
            "state_zeroing",
            `${fieldInit[1]}0${fieldInit[3]}`
          );
        }
      }
    }
  }

  return candidates.slice(0, maxMutants);
}

function collectAnttTargets(dir: string): string[] {
  return walkFiles(dir).filter((f) => f.endsWith(".antt"));
}

function collectRtTargets(dir: string): string[] {
  return walkFiles(dir).filter((f) => f.endsWith(".rt") || f.endsWith(".rs"));
}

function verifySnapshotDir(
  config: HarnessConfig,
  sandboxDir: string
): { passed: boolean; diagnostic?: string } {
  const rtFiles = collectRtTargets(sandboxDir);
  const rattlePlan = buildRattleProvedCommand(config, sandboxDir);

  // If `.rt` files exist and a full Rattle backend (rattle-run / bazel / docker) is configured,
  // run the real proved Rattle build on this mutant!
  if (rtFiles.length > 0 && rattlePlan.backend !== "unavailable") {
    const build = runRattleProvedBuild(config, sandboxDir);
    if (!build.passed) {
      return {
        passed: false,
        diagnostic: build.diagnostics.slice(0, 3).join(" | "),
      };
    }
    return { passed: true };
  }

  const anttFiles = collectAnttTargets(sandboxDir);
  if (anttFiles.length === 0) {
    return {
      passed: false,
      diagnostic: "No .antt verification targets found in crate",
    };
  }
  for (const file of anttFiles) {
    const res = runAnttCheck(config, file, { noCache: true, cwd: sandboxDir });
    if (!res.passed) {
      return {
        passed: false,
        diagnostic: res.diagnostics.slice(0, 3).join(" | "),
      };
    }
  }
  return { passed: true };
}

/**
 * Runs Spec Mutation Testing ("Contract Coverage Score") on a crate:
 * - Confirms the unmutated crate passes `--no-cache` verification first.
 * - Injects each surgical mutation into an isolated temporary copy of the crate.
 * - Re-runs clean verification:
 *     - Rejected by prover -> KILLED (contract caught the bug!)
 *     - Accepted by prover -> SURVIVED (weak/underspecified contract!)
 */
export function runSpecMutationSuite(
  config: HarnessConfig,
  crateDir: string,
  options: MutationOptions = {}
): MutationReport {
  const absRoot = resolve(crateDir);
  const baseline = verifySnapshotDir(config, absRoot);

  if (!baseline.passed) {
    return {
      crateDir: absRoot,
      baselinePassed: false,
      totalMutants: 0,
      killed: 0,
      survived: 0,
      errors: 1,
      mutationScore: null,
      passed: false,
      results: [],
    };
  }

  const candidates = generateCandidateMutants(absRoot, options);
  const results: MutantResult[] = [];

  for (const mutant of candidates) {
    const start = Date.now();
    const sandbox = mkdtempSync(join(tmpdir(), "clad-mutant-"));
    try {
      cpSync(absRoot, sandbox, {
        recursive: true,
        filter: (src) => {
          const base = src.split("/").pop() ?? "";
          return (
            base !== ".git" &&
            base !== "node_modules" &&
            base !== ".memorygraph" &&
            base !== "target"
          );
        },
      });

      const targetPath = join(sandbox, mutant.relFile);
      const lines = readFileSync(targetPath, "utf8").split("\n");
      lines[mutant.line - 1] = mutant.mutatedLine;
      writeFileSync(targetPath, lines.join("\n"), "utf8");

      const check = verifySnapshotDir(config, sandbox);
      results.push({
        id: mutant.id,
        file: mutant.relFile,
        line: mutant.line,
        operator: mutant.operator,
        originalLine: mutant.originalLine.trim(),
        mutatedLine: mutant.mutatedLine.trim(),
        status: check.passed ? "survived" : "killed",
        durationMs: Date.now() - start,
        diagnostic: check.diagnostic,
      });
    } catch (err) {
      results.push({
        id: mutant.id,
        file: mutant.relFile,
        line: mutant.line,
        operator: mutant.operator,
        originalLine: mutant.originalLine.trim(),
        mutatedLine: mutant.mutatedLine.trim(),
        status: "error",
        durationMs: Date.now() - start,
        diagnostic: err instanceof Error ? err.message : String(err),
      });
    } finally {
      rmSync(sandbox, { recursive: true, force: true });
    }
  }

  const killed = results.filter((r) => r.status === "killed").length;
  const survived = results.filter((r) => r.status === "survived").length;
  const errors = results.filter((r) => r.status === "error").length;
  const totalMutants = results.length;
  const mutationScore = totalMutants > 0 ? killed / totalMutants : null;

  return {
    crateDir: absRoot,
    baselinePassed: true,
    totalMutants,
    killed,
    survived,
    errors,
    mutationScore,
    passed: survived === 0 && errors === 0,
    results,
  };
}

export function formatMutationMarkdown(report: MutationReport): string {
  const pct =
    report.mutationScore === null
      ? "N/A"
      : `${(report.mutationScore * 100).toFixed(1)}%`;

  const lines: string[] = [
    `# Spec Mutation Coverage Report`,
    ``,
    `- **Crate:** \`${report.crateDir}\``,
    `- **Baseline verified:** ${report.baselinePassed}`,
    `- **Contract Coverage (Mutation Score):** **${pct}** (${report.killed} killed / ${report.totalMutants} total, ${report.survived} survived, ${report.errors} errors)`,
    `- **Status:** \`${report.passed ? "STRONG_SPEC" : "WEAK_SPEC_DETECTED"}\``,
  ];

  const survivors = report.results.filter((r) => r.status === "survived");
  if (survivors.length > 0) {
    lines.push(``, `## Surviving Mutants (Weak Contracts!)`);
    for (const m of survivors) {
      lines.push(
        `- **${m.id} [${m.operator}]** \`${m.file}:${m.line}\`: \`${m.originalLine}\` → \`${m.mutatedLine}\` *(still passed proof!)*`
      );
    }
  }

  const killed = report.results.filter((r) => r.status === "killed");
  if (killed.length > 0) {
    lines.push(``, `## Killed Mutants (Caught by Formal Proofs)`);
    for (const m of killed) {
      lines.push(
        `- **${m.id} [${m.operator}]** \`${m.file}:${m.line}\`: \`${m.originalLine}\` → \`${m.mutatedLine}\` *(caught in ${m.durationMs}ms)*`
      );
    }
  }

  return lines.join("\n") + "\n";
}
