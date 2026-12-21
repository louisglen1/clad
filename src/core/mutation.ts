import {
  cpSync,
  existsSync,
  lstatSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, join, relative, resolve } from "node:path";
import type { HarnessConfig } from "./config.ts";
import { stripCommentsAndStringsForContractScan } from "./spec-lock.ts";
import {
  buildRattleProvedCommand,
  parseAnttCheckOutput,
  runAnttCheck,
  runRattleProvedBuild,
  runSubprocessAsync,
} from "./toolchain.ts";
import type {
  MutantOperator,
  MutantResult,
  MutationReport,
  MutationStatus,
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
  /** Number of parallel sandbox workers for async mutation execution (default: 4). */
  concurrency?: number;
  /** Optional relative file filter (only mutate files matching this prefix). */
  onlyPathPrefix?: string;
}

export interface CandidateGenerationResult {
  candidates: CandidateMutant[];
  totalCandidatesBeforeCap: number;
  truncated: boolean;
}

const HARD_CANDIDATE_CEILING = 5000;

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
    let st;
    try {
      st = lstatSync(full);
    } catch {
      continue;
    }
    if (st.isSymbolicLink()) continue;
    if (st.isDirectory()) {
      out.push(...walkFiles(full));
    } else if (st.isFile()) {
      out.push(full);
    }
  }
  return out.sort();
}

function countTopLevelArrows(typeExpr: string): number {
  let depth = 0;
  let count = 0;
  for (let i = 0; i < typeExpr.length; i++) {
    const ch = typeExpr[i]!;
    if (ch === "(" || ch === "{" || ch === "[") {
      depth++;
    } else if (ch === ")" || ch === "}" || ch === "]") {
      depth = Math.max(0, depth - 1);
    } else if (depth === 0) {
      if (ch === "→") {
        count++;
      } else if (ch === "-" && typeExpr[i + 1] === ">") {
        count++;
        i++;
      }
    }
  }
  return count;
}

function parseAnttDataConstructors(source: string): Map<string, string[]> {
  const byTypeAndArity = new Map<string, Set<string>>();
  const lines = source.split("\n");
  let currentType: string | null = null;

  for (const line of lines) {
    const dataHeader = line.match(
      /^(?:pub(?:\([^)]*\))?\s+)?data\s+(\S+)(?:\s+.*)?\bwhere\b/
    );
    if (dataHeader) {
      currentType = dataHeader[1]!;
      continue;
    }
    if (currentType) {
      if (line.trim() === "" || /^\S/.test(line)) {
        currentType = null;
        continue;
      }
      const ctorMatch = line.match(
        /^\s+(?:pub(?:\([^)]*\))?\s+)?([A-Za-z_][A-Za-z0-9_-]*)\s*:(.*)$/
      );
      if (ctorMatch) {
        const ctorName = ctorMatch[1]!;
        const arity = countTopLevelArrows(ctorMatch[2]!.trim());
        const key = `${currentType}#${arity}`;
        let group = byTypeAndArity.get(key);
        if (!group) {
          group = new Set<string>();
          byTypeAndArity.set(key, group);
        }
        group.add(ctorName);
      }
    }
  }

  const out = new Map<string, string[]>();
  for (const [key, set] of byTypeAndArity.entries()) {
    out.set(key, Array.from(set));
  }
  return out;
}

function collectCrateRecordNames(allFiles: string[]): Set<string> {
  const records = new Set<string>();
  for (const fullPath of allFiles) {
    if (!fullPath.endsWith(".antt")) continue;
    const source = readFileSync(fullPath, "utf8");
    for (const m of source.matchAll(
      /^(?:pub(?:\([^)]*\))?\s+)?record\s+([A-Za-z_][A-Za-z0-9_-]*)\b/gm
    )) {
      records.add(m[1]!);
    }
  }
  return records;
}

function buildCrateAnttSiblingMap(allFiles: string[]): Map<string, string> {
  const merged = new Map<string, Set<string>>();
  for (const fullPath of allFiles) {
    if (!fullPath.endsWith(".antt")) continue;
    const source = readFileSync(fullPath, "utf8");
    const groups = parseAnttDataConstructors(source);
    for (const [key, ctors] of groups.entries()) {
      let set = merged.get(key);
      if (!set) {
        set = new Set<string>();
        merged.set(key, set);
      }
      for (const ctor of ctors) {
        set.add(ctor);
      }
    }
  }

  const siblingMap = new Map<string, string>();
  for (const set of merged.values()) {
    const ctors = Array.from(set);
    if (ctors.length >= 2) {
      for (let i = 0; i < ctors.length; i++) {
        siblingMap.set(ctors[i]!, ctors[(i + 1) % ctors.length]!);
      }
    }
  }
  return siblingMap;
}

function collectAnttProofSymbols(
  lines: string[],
  crateRecordNames: Set<string>
): Set<string> {
  const proofSymbols = new Set<string>();
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    const sig = line.match(
      /^(?:(?:unfoldable|abbrev|pub(?:\([^)]*\))?)\s+)*([A-Za-z_][A-Za-z0-9_-]*)\s*(?:\{[^}]*\}\s*)*:(.*)$/
    );
    if (!sig) continue;
    const sym = sig[1]!;
    let fullType = sig[2]!;
    let j = i + 1;
    while (j < lines.length) {
      const next = lines[j]!;
      if (/^\s+\S/.test(next) && !/^\s*--/.test(next)) {
        fullType += " " + next.trim();
        j++;
      } else {
        break;
      }
    }
    const isContractRecordProof = Array.from(crateRecordNames).some((rec) =>
      new RegExp(`\\b${escapeRegExp(rec)}\\b`).test(fullType)
    );
    if (
      fullType.includes("≡") ||
      fullType.includes("≢") ||
      fullType.includes("⊥") ||
      /\bEq\b/.test(fullType) ||
      isContractRecordProof
    ) {
      proofSymbols.add(sym);
    }
  }
  return proofSymbols;
}

function splitAnttEquation(
  line: string
): { fnName: string; lhsPrefix: string; rhs: string } | null {
  if (!line || /^\s/.test(line)) return null;
  const trimmed = line.trim();
  if (
    !trimmed ||
    trimmed.startsWith("--") ||
    /^(?:from|use|pub|data|record|abbrev|unfoldable|mod|infix[lr]?|unfolding|axiom)\b/.test(
      trimmed
    )
  ) {
    return null;
  }

  let depth = 0;
  let eqIdx = -1;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i]!;
    if (ch === "(" || ch === "{" || ch === "[") {
      depth++;
    } else if (ch === ")" || ch === "}" || ch === "]") {
      depth = Math.max(0, depth - 1);
    } else if (depth === 0) {
      if (ch === ":") {
        return null;
      }
      if (ch === "=") {
        const prev = i > 0 ? line[i - 1] : "";
        const next = i + 1 < line.length ? line[i + 1] : "";
        if (
          prev !== ":" &&
          prev !== "!" &&
          prev !== "<" &&
          prev !== ">" &&
          next !== "=" &&
          next !== ">"
        ) {
          eqIdx = i;
          break;
        }
      }
    }
  }

  if (eqIdx <= 0) return null;
  const lhs = line.slice(0, eqIdx).trim();
  const rhs = line.slice(eqIdx + 1);
  if (!lhs || !rhs.trim()) return null;

  const firstTok = lhs.split(/\s+/)[0] ?? "";
  return {
    fnName: firstTok,
    lhsPrefix: line.slice(0, eqIdx + 1),
    rhs,
  };
}

interface AnttElimArm {
  lineIdx: number;
  blockId: number;
  pattern: string;
  lhsPrefix: string;
  rhs: string;
  isNullaryLeaf: boolean;
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Parses a single-line AnTT `elim` branch such as:
 *   `[ Deposit ↦ Ok Funded`
 *   `| Approve ↦ Rejected`
 * Rejects cubical partial faces (`[ i = 0 ↦ a ]`) and multi-line nested `elim` headers.
 */
function splitAnttElimArm(
  line: string,
  lineIdx: number,
  blockId: number
): AnttElimArm | null {
  const trimmed = line.trim();
  if (!trimmed || trimmed.startsWith("--")) return null;

  const m = line.match(/^(\s*(?:\[\s*|\|\s*)([^↦\n=[\]]+?)\s*↦)(\s+.+)$/);
  if (!m) return null;

  const lhsPrefix = m[1]!;
  const pattern = m[2]!.trim();
  const rhs = m[3]!;
  const rhsTrim = rhs.trim();

  if (!pattern || !rhsTrim) return null;
  // Skip non-leaf arms that open another elim/record block
  if (
    /^(?:elim|record)\b/.test(rhsTrim) ||
    rhsTrim.endsWith("[") ||
    rhsTrim.endsWith("{")
  ) {
    return null;
  }

  const isNullaryPattern = /^[A-Za-z_][A-Za-z0-9_-]*$/.test(pattern);
  const hasBalancedLeafRhs =
    !rhsTrim.includes("[") &&
    !rhsTrim.includes("]") &&
    !rhsTrim.includes("{") &&
    !rhsTrim.includes("}") &&
    !rhsTrim.includes("|") &&
    !/\belim\b/.test(rhsTrim) &&
    rhsTrim !== "refl";

  return {
    lineIdx,
    blockId,
    pattern,
    lhsPrefix,
    rhs,
    isNullaryLeaf: isNullaryPattern && hasBalancedLeafRhs,
  };
}

function selectStratifiedCandidates(
  allCandidates: CandidateMutant[],
  maxMutants: number
): CandidateMutant[] {
  if (allCandidates.length <= maxMutants) return allCandidates;
  // Round-robin across files so alphabetical padding in one file cannot starve later files
  const byFile = new Map<string, CandidateMutant[]>();
  for (const c of allCandidates) {
    const arr = byFile.get(c.relFile) ?? [];
    arr.push(c);
    byFile.set(c.relFile, arr);
  }
  const buckets = Array.from(byFile.values());
  const selected: CandidateMutant[] = [];
  let round = 0;
  while (selected.length < maxMutants) {
    let added = false;
    for (const bucket of buckets) {
      if (round < bucket.length && selected.length < maxMutants) {
        selected.push(bucket[round]!);
        added = true;
      }
    }
    if (!added) break;
    round++;
  }
  return selected.map((m, idx) => ({ ...m, id: `M${idx + 1}` }));
}

/**
 * Generates surgical single-line implementation mutations for `.antt` and `.rt`/`.rs`
 * files while strictly NEVER mutating `specs/`/`lemmas/` files or `requires`/`ensures`/`ghost`
 * contracts, and tracks total candidate counts before capping.
 */
export function generateCandidateMutantsWithStats(
  crateDir: string,
  options: MutationOptions = {}
): CandidateGenerationResult {
  const absRoot = resolve(crateDir);
  const maxMutants = options.maxMutants ?? 25;
  const candidates: CandidateMutant[] = [];
  let seq = 1;

  const allFiles = walkFiles(absRoot);
  // Scan ALL .antt files in the crate (including specs/) for cross-file data constructors & contract records
  const siblingMap = buildCrateAnttSiblingMap(allFiles);
  const crateRecordNames = collectCrateRecordNames(allFiles);

  for (const fullPath of allFiles) {
    if (candidates.length >= HARD_CANDIDATE_CEILING) break;
    const rel = relative(absRoot, fullPath);
    if (options.onlyPathPrefix && !rel.startsWith(options.onlyPathPrefix)) {
      continue;
    }

    // NEVER mutate specifications, lemmas, or lock files!
    if (
      rel.startsWith("specs/") ||
      rel.includes("/specs/") ||
      rel.startsWith("lemmas/") ||
      rel.includes("/lemmas/") ||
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
      const proofSymbols = collectAnttProofSymbols(lines, crateRecordNames);
      const nullaryLeafArms: AnttElimArm[] = [];
      let currentDeclSym: string | null = null;

      // Helper to apply RHS-only AnTT mutations to either a top-level equation or an elim arm
      const seenByLine = new Map<number, Set<string>>();
      const pushAnttMutantOnLine = (
        lineIdx: number,
        origLine: string,
        lhsPrefix: string,
        operator: MutantOperator,
        mutatedRhs: string
      ) => {
        if (candidates.length >= HARD_CANDIDATE_CEILING) return;
        const mutatedLine = `${lhsPrefix}${mutatedRhs}`;
        let seen = seenByLine.get(lineIdx);
        if (!seen) {
          seen = new Set<string>();
          seenByLine.set(lineIdx, seen);
        }
        if (mutatedLine !== origLine && !seen.has(mutatedLine)) {
          seen.add(mutatedLine);
          candidates.push({
            id: `M${seq++}`,
            relFile: rel,
            line: lineIdx + 1,
            operator,
            originalLine: origLine,
            mutatedLine,
          });
        }
      };

      const applyAnttRhsMutations = (
        lineIdx: number,
        origLine: string,
        lhsPrefix: string,
        rhs: string
      ) => {
        for (const [ctor, alt] of siblingMap.entries()) {
          const re = new RegExp(`\\b${escapeRegExp(ctor)}\\b`);
          if (re.test(rhs)) {
            pushAnttMutantOnLine(
              lineIdx,
              origLine,
              lhsPrefix,
              "antt_constructor_swap",
              rhs.replace(re, alt)
            );
            break;
          }
        }

        // Independent `if` checks so lines containing BOTH `+` and `-` (e.g. `(a - amt) (b + amt)`)
        // generate mutants for BOTH operators!
        if (rhs.includes(" + ")) {
          pushAnttMutantOnLine(
            lineIdx,
            origLine,
            lhsPrefix,
            "antt_op_flip",
            rhs.replace(" + ", " - ")
          );
        }
        if (rhs.includes(" - ")) {
          pushAnttMutantOnLine(
            lineIdx,
            origLine,
            lhsPrefix,
            "antt_op_flip",
            rhs.replace(" - ", " + ")
          );
        }
        if (rhs.includes(" * ")) {
          pushAnttMutantOnLine(
            lineIdx,
            origLine,
            lhsPrefix,
            "antt_op_flip",
            rhs.replace(" * ", " + ")
          );
        }

        if (/\btrue\b/.test(rhs)) {
          pushAnttMutantOnLine(
            lineIdx,
            origLine,
            lhsPrefix,
            "boolean_flip",
            rhs.replace(/\btrue\b/, "false")
          );
        }
        if (/\bfalse\b/.test(rhs)) {
          pushAnttMutantOnLine(
            lineIdx,
            origLine,
            lhsPrefix,
            "boolean_flip",
            rhs.replace(/\bfalse\b/, "true")
          );
        }

        if (/\bzero\b/.test(rhs)) {
          pushAnttMutantOnLine(
            lineIdx,
            origLine,
            lhsPrefix,
            "antt_nat_perturb",
            rhs.replace(/\bzero\b/, "(suc zero)")
          );
        }
      };

      let currentBlockId = 0;
      for (let i = 0; i < lines.length; i++) {
        if (candidates.length >= HARD_CANDIDATE_CEILING) break;
        const line = lines[i]!;

        // Track enclosing top-level declaration symbol so elim arms inside proof terms are skipped
        if (line.length > 0 && !/^\s/.test(line)) {
          currentBlockId++;
          const declSig = line.match(
            /^(?:(?:unfoldable|abbrev|pub(?:\([^)]*\))?)\s+)*([A-Za-z_][A-Za-z0-9_-]*)\s*(?:\{[^}]*\}\s*)*:/
          );
          if (declSig) {
            currentDeclSym = declSig[1]!;
          } else if (/^(?:pub(?:\([^)]*\))?\s+)?(?:data|record)\b/.test(line)) {
            currentDeclSym = null;
          }
        }

        const eq = splitAnttEquation(line);
        if (eq) {
          currentDeclSym = eq.fnName;
          currentBlockId++;
          if (!proofSymbols.has(eq.fnName) && eq.rhs.trim() !== "refl") {
            applyAnttRhsMutations(i, line, eq.lhsPrefix, eq.rhs);
          }
          continue;
        }

        // Mutate indented `elim` branch RHS expressions (`[ Pat ↦ expr` / `| Pat ↦ expr`)
        if (currentDeclSym && proofSymbols.has(currentDeclSym)) continue;
        if (/\belim\b/.test(line) || line.trim() === "]" || line.trim() === "") {
          currentBlockId++;
        }
        const arm = splitAnttElimArm(line, i, currentBlockId);
        if (!arm || arm.rhs.trim() === "refl") continue;

        if (arm.isNullaryLeaf) {
          nullaryLeafArms.push(arm);
        }
        applyAnttRhsMutations(i, line, arm.lhsPrefix, arm.rhs);
      }

      // Swap adjacent nullary leaf `elim` arms within the SAME elim block
      for (let k = 0; k + 1 < nullaryLeafArms.length; k++) {
        if (candidates.length >= HARD_CANDIDATE_CEILING) break;
        const a = nullaryLeafArms[k]!;
        const b = nullaryLeafArms[k + 1]!;
        if (
          a.blockId === b.blockId &&
          b.lineIdx - a.lineIdx <= 2 &&
          a.rhs.trim() !== b.rhs.trim()
        ) {
          const origA = lines[a.lineIdx]!;
          const leadingSpaceA = a.rhs.match(/^\s*/)?.[0] ?? " ";
          pushAnttMutantOnLine(
            a.lineIdx,
            origA,
            a.lhsPrefix,
            "match_arm_swap",
            `${leadingSpaceA}${b.rhs.trim()}`
          );
          const origB = lines[b.lineIdx]!;
          const leadingSpaceB = b.rhs.match(/^\s*/)?.[0] ?? " ";
          pushAnttMutantOnLine(
            b.lineIdx,
            origB,
            b.lhsPrefix,
            "match_arm_swap",
            `${leadingSpaceB}${a.rhs.trim()}`
          );
        }
      }
    }

    if (isRt) {
      // Mask comments/strings first so contract/type brace tracking and match-arm scanning
      // NEVER touch comments, strings, or `requires`/`ensures`/`ghost` blocks!
      const maskedLines = stripCommentsAndStringsForContractScan(source).split("\n");
      const mutableLineIndices: number[] = [];
      let contractBraceDepth = 0;
      let typeDefBraceDepth = 0;

      for (let i = 0; i < lines.length; i++) {
        const maskedLine = maskedLines[i] ?? "";
        const maskedTrim = maskedLine.trim();
        const openBraces = (maskedLine.match(/\{/g) ?? []).length;
        const closeBraces = (maskedLine.match(/\}/g) ?? []).length;

        // Track multi-line requires/ensures/ghost contract blocks so inner lines are NEVER mutated
        if (contractBraceDepth > 0) {
          contractBraceDepth = Math.max(
            0,
            contractBraceDepth + openBraces - closeBraces
          );
          continue;
        }
        if (
          /\b(?:requires\*?|ensures\*?|always|limited_to|total_if|panics_only_if|spec|ghost)\b/.test(
            maskedTrim
          )
        ) {
          if (openBraces > closeBraces) {
            contractBraceDepth = openBraces - closeBraces;
          }
          continue;
        }

        // Track struct/enum/trait type definitions so field type annotations are never mutated
        if (typeDefBraceDepth > 0) {
          typeDefBraceDepth = Math.max(
            0,
            typeDefBraceDepth + openBraces - closeBraces
          );
          continue;
        }
        if (
          /^\s*(?:pub(?:\([^)]*\))?\s+)?(?:struct|enum|trait)\b/.test(maskedLine)
        ) {
          if (openBraces > closeBraces) {
            typeDefBraceDepth = openBraces - closeBraces;
          }
          continue;
        }

        if (
          !maskedTrim ||
          maskedTrim.startsWith("#[") ||
          maskedTrim.startsWith("#![") ||
          /^\s*(?:pub(?:\([^)]*\))?\s+)?(?:const\s+)?(?:async\s+)?(?:unsafe\s+)?(?:asm\s+)?fn\b/.test(
            maskedLine
          )
        ) {
          continue;
        }

        mutableLineIndices.push(i);
      }

      // Collect match arms ONLY from verified mutable body lines (never inside contracts/comments!)
      const matchArms: Array<{ lineIdx: number; lhs: string; rhs: string }> = [];
      for (const i of mutableLineIndices) {
        const m = lines[i]!.match(/^(\s*[^/\n]+?=>\s*)([^,\n{}]+)(,\s*)$/);
        if (m && (maskedLines[i] ?? "").includes("=>")) {
          matchArms.push({ lineIdx: i, lhs: m[1]!, rhs: m[2]!.trim() });
        }
      }
      const swappedArmLines = new Set<number>();
      for (let k = 0; k + 1 < matchArms.length; k++) {
        if (candidates.length >= HARD_CANDIDATE_CEILING) break;
        const a = matchArms[k]!;
        const b = matchArms[k + 1]!;
        if (
          b.lineIdx - a.lineIdx <= 2 &&
          a.rhs !== b.rhs &&
          !swappedArmLines.has(a.lineIdx)
        ) {
          swappedArmLines.add(a.lineIdx);
          const orig = lines[a.lineIdx]!;
          const mutated = `${a.lhs}${b.rhs},`;
          if (mutated !== orig) {
            candidates.push({
              id: `M${seq++}`,
              relFile: rel,
              line: a.lineIdx + 1,
              operator: "match_arm_swap",
              originalLine: orig,
              mutatedLine: mutated,
            });
          }
        }
      }

      for (const i of mutableLineIndices) {
        if (candidates.length >= HARD_CANDIDATE_CEILING) break;
        const line = lines[i]!;
        const maskedLine = maskedLines[i] ?? "";
        const trimmed = maskedLine.trim();

        const pushIfChanged = (
          operator: MutantOperator,
          mutatedLine: string
        ) => {
          if (
            mutatedLine !== line &&
            candidates.length < HARD_CANDIDATE_CEILING
          ) {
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

        // Comparison flips (matched on maskedLine to avoid mutating comments/strings)
        if (maskedLine.includes("<=")) {
          pushIfChanged("comparison_flip", line.replace("<=", "<"));
        } else if (maskedLine.includes(" < ")) {
          pushIfChanged("comparison_flip", line.replace(" < ", " <= "));
        } else if (maskedLine.includes(">=")) {
          pushIfChanged("comparison_flip", line.replace(">=", ">"));
        } else if (maskedLine.includes(" > ")) {
          pushIfChanged("comparison_flip", line.replace(" > ", " >= "));
        } else if (maskedLine.includes("==")) {
          pushIfChanged("comparison_flip", line.replace("==", "!="));
        } else if (maskedLine.includes("!=")) {
          pushIfChanged("comparison_flip", line.replace("!=", "=="));
        }

        // Boolean flips
        if (/\btrue\b/.test(maskedLine)) {
          pushIfChanged("boolean_flip", line.replace(/\btrue\b/, "false"));
        } else if (/\bfalse\b/.test(maskedLine)) {
          pushIfChanged("boolean_flip", line.replace(/\bfalse\b/, "true"));
        }

        // Boundary off-by-one (`+ 1` / `- 1`) & arithmetic flips
        if (/\s*\+\s*1\b/.test(maskedLine)) {
          pushIfChanged("boundary_off_by_one", line.replace(/\s*\+\s*1\b/, ""));
        } else if (/\s*-\s*1\b/.test(maskedLine)) {
          pushIfChanged("boundary_off_by_one", line.replace(/\s*-\s*1\b/, ""));
        } else if (maskedLine.includes(" + ")) {
          pushIfChanged("arithmetic_flip", line.replace(" + ", " - "));
        } else if (maskedLine.includes(" - ")) {
          pushIfChanged("arithmetic_flip", line.replace(" - ", " + "));
        }

        // State-field zeroing (mirrors anthropics/rattle#369 mutation #2!)
        const fieldInit = line.match(
          /^(\s*[a-z_][a-z0-9_]*\s*:\s*)(?!0\b)([^,{}\n]+)(,\s*)$/
        );
        if (
          fieldInit &&
          !fieldInit[2]!.includes("fn ") &&
          !/^(?:u8|u16|u32|u64|u128|usize|i8|i16|i32|i64|i128|isize|bool|str|String|Vec|Option|Result)\b/.test(
            fieldInit[2]!.trim()
          )
        ) {
          pushIfChanged("state_zeroing", `${fieldInit[1]}0${fieldInit[3]}`);
        }

        // State-mutation statement deletion (mirrors anthropics/rattle#369 mutation #3: dropped reset!)
        const stateAssign = line.match(
          /^(\s*)([a-z_][a-z0-9_.]*\s*(?:=|\+=|-=)\s*[^=;\n]+;)\s*$/
        );
        if (stateAssign && !trimmed.startsWith("let ")) {
          pushIfChanged(
            "statement_deletion",
            `${stateAssign[1]}/* clad-mutant: deleted state update */`
          );
        }
      }
    }
  }

  const totalCandidatesBeforeCap = candidates.length;
  const truncated = totalCandidatesBeforeCap > maxMutants;
  const selected = selectStratifiedCandidates(candidates, maxMutants);

  return {
    candidates: selected,
    totalCandidatesBeforeCap,
    truncated,
  };
}

export function generateCandidateMutants(
  crateDir: string,
  options: MutationOptions = {}
): CandidateMutant[] {
  return generateCandidateMutantsWithStats(crateDir, options).candidates;
}

function collectAnttTargets(dir: string): string[] {
  return walkFiles(dir).filter((f) => f.endsWith(".antt"));
}

function collectRtTargets(dir: string): string[] {
  return walkFiles(dir).filter((f) => f.endsWith(".rt") || f.endsWith(".rs"));
}

interface SnapshotVerifyResult {
  passed: boolean;
  isInfraError?: boolean;
  diagnostic?: string;
}

function verifySnapshotDir(
  config: HarnessConfig,
  sandboxDir: string
): SnapshotVerifyResult {
  const rtFiles = collectRtTargets(sandboxDir);
  const anttFiles = collectAnttTargets(sandboxDir);
  let ranAny = false;

  if (rtFiles.length > 0) {
    let rattlePlan;
    try {
      rattlePlan = buildRattleProvedCommand(config, sandboxDir);
    } catch (err) {
      return {
        passed: false,
        isInfraError: true,
        diagnostic: err instanceof Error ? err.message : String(err),
      };
    }
    if (rattlePlan.backend !== "unavailable") {
      ranAny = true;
      const build = runRattleProvedBuild(config, sandboxDir);
      if (!build.passed) {
        return {
          passed: false,
          isInfraError: build.exitCode === 124 || build.exitCode === 127,
          diagnostic: build.diagnostics.slice(0, 3).join(" | "),
        };
      }
    }
  }

  if (anttFiles.length > 0) {
    ranAny = true;
    for (const file of anttFiles) {
      const res = runAnttCheck(config, file, { noCache: true, cwd: sandboxDir });
      if (!res.passed) {
        const isInfraError =
          res.exitCode === 124 ||
          res.exitCode === 127 ||
          (res.exitCode === 3 && res.rejectedDeclarations === 0);
        return {
          passed: false,
          isInfraError,
          diagnostic: res.diagnostics.slice(0, 3).join(" | "),
        };
      }
    }
  }

  if (!ranAny) {
    return {
      passed: false,
      isInfraError: true,
      diagnostic: "No .antt verification targets found in crate",
    };
  }

  return { passed: true };
}

async function verifySnapshotDirAsync(
  config: HarnessConfig,
  sandboxDir: string
): Promise<SnapshotVerifyResult> {
  const rtFiles = collectRtTargets(sandboxDir);
  const anttFiles = collectAnttTargets(sandboxDir);
  let ranAny = false;

  if (rtFiles.length > 0) {
    let rattlePlan;
    try {
      rattlePlan = buildRattleProvedCommand(config, sandboxDir);
    } catch (err) {
      return {
        passed: false,
        isInfraError: true,
        diagnostic: err instanceof Error ? err.message : String(err),
      };
    }
    if (rattlePlan.backend !== "unavailable") {
      ranAny = true;
      const out = await runSubprocessAsync(rattlePlan.cmd, {
        cwd: rattlePlan.cwd,
        env: config.rattleBinPath ? { RATTLE_BIN: config.rattleBinPath } : {},
      });
      if (out.exitCode !== 0) {
        const combined = [out.stdout, out.stderr].filter(Boolean).join("\n");
        return {
          passed: false,
          isInfraError: out.timedOut || out.exitCode === 124 || out.exitCode === 127,
          diagnostic: combined
            .split("\n")
            .map((l) => l.trim())
            .filter(Boolean)
            .slice(0, 3)
            .join(" | "),
        };
      }
    }
  }

  if (anttFiles.length > 0) {
    if (!config.anttBinPath || !existsSync(config.anttBinPath)) {
      return {
        passed: false,
        isInfraError: true,
        diagnostic: "antt binary not found",
      };
    }
    ranAny = true;
    for (const file of anttFiles) {
      const out = await runSubprocessAsync(
        [config.anttBinPath, "check", "--no-cache", resolve(file)],
        { cwd: sandboxDir }
      );
      const parsed = parseAnttCheckOutput(out, false);
      if (!parsed.passed) {
        const isInfraError =
          out.timedOut ||
          out.exitCode === 124 ||
          out.exitCode === 127 ||
          (out.exitCode === 3 && parsed.rejectedDeclarations === 0);
        return {
          passed: false,
          isInfraError,
          diagnostic: parsed.diagnostics.slice(0, 3).join(" | "),
        };
      }
    }
  }

  if (!ranAny) {
    return {
      passed: false,
      isInfraError: true,
      diagnostic: "No .antt verification targets found in crate",
    };
  }

  return { passed: true };
}

function prepareMutantSandbox(absRoot: string, mutant: CandidateMutant): string {
  const realRoot = realpathSync(absRoot);
  const sandbox = mkdtempSync(join(tmpdir(), "clad-mutant-"));
  try {
    cpSync(realRoot, sandbox, {
      recursive: true,
      filter: (src) => {
        if (src === realRoot) return true;
        const base = basename(src);
        if (
          base === ".git" ||
          base === "node_modules" ||
          base === ".memorygraph" ||
          base === "target" ||
          base.startsWith("bazel-")
        ) {
          return false;
        }
        try {
          return !lstatSync(src).isSymbolicLink();
        } catch {
          return false;
        }
      },
    });
    const targetPath = join(sandbox, mutant.relFile);
    if (lstatSync(targetPath).isSymbolicLink()) {
      throw new Error(`Refusing to mutate symbolic link "${mutant.relFile}"`);
    }
    const lines = readFileSync(targetPath, "utf8").split("\n");
    lines[mutant.line - 1] = mutant.mutatedLine;
    writeFileSync(targetPath, lines.join("\n"), "utf8");
    return sandbox;
  } catch (err) {
    rmSync(sandbox, { recursive: true, force: true });
    throw err;
  }
}

function summarizeReport(
  absRoot: string,
  results: MutantResult[],
  stats: { totalCandidatesBeforeCap: number; truncated: boolean }
): MutationReport {
  const killed = results.filter((r) => r.status === "killed").length;
  const survived = results.filter((r) => r.status === "survived").length;
  const errors = results.filter((r) => r.status === "error").length;
  const totalMutants = results.length;
  const mutationScore = totalMutants > 0 ? killed / totalMutants : null;

  let status: MutationStatus;
  let passed: boolean;
  if (totalMutants === 0) {
    status = "NO_MUTANTS";
    passed = false;
  } else if (survived > 0) {
    status = "WEAK_SPEC_DETECTED";
    passed = false;
  } else if (errors > 0) {
    status = "BASELINE_FAILED";
    passed = false;
  } else {
    status = "STRONG_SPEC";
    passed = true;
  }

  return {
    crateDir: absRoot,
    baselinePassed: true,
    status,
    totalMutants,
    totalCandidatesBeforeCap: stats.totalCandidatesBeforeCap,
    truncated: stats.truncated,
    killed,
    survived,
    errors,
    mutationScore,
    passed,
    results,
  };
}

/** Synchronous Spec Mutation Testing runner. */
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
      baselineDiagnostic: baseline.diagnostic ?? null,
      status: "BASELINE_FAILED",
      totalMutants: 0,
      totalCandidatesBeforeCap: 0,
      truncated: false,
      killed: 0,
      survived: 0,
      errors: 1,
      mutationScore: null,
      passed: false,
      results: [],
    };
  }

  const gen = generateCandidateMutantsWithStats(absRoot, options);
  const candidates = gen.candidates;
  const results: MutantResult[] = [];

  for (const mutant of candidates) {
    const start = Date.now();
    let sandbox: string | null = null;
    try {
      sandbox = prepareMutantSandbox(absRoot, mutant);
      const check = verifySnapshotDir(config, sandbox);
      results.push({
        id: mutant.id,
        file: mutant.relFile,
        line: mutant.line,
        operator: mutant.operator,
        originalLine: mutant.originalLine.trim(),
        mutatedLine: mutant.mutatedLine.trim(),
        status: check.passed
          ? "survived"
          : check.isInfraError
            ? "error"
            : "killed",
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
      if (sandbox) rmSync(sandbox, { recursive: true, force: true });
    }
  }

  return summarizeReport(absRoot, results, gen);
}

/**
 * Parallel async Spec Mutation Testing runner using a bounded worker pool
 * (`concurrency` default: 4) so large mutant suites finish rapidly.
 */
export async function runSpecMutationSuiteAsync(
  config: HarnessConfig,
  crateDir: string,
  options: MutationOptions = {}
): Promise<MutationReport> {
  const absRoot = resolve(crateDir);
  const baseline = await verifySnapshotDirAsync(config, absRoot);

  if (!baseline.passed) {
    return {
      crateDir: absRoot,
      baselinePassed: false,
      baselineDiagnostic: baseline.diagnostic ?? null,
      status: "BASELINE_FAILED",
      totalMutants: 0,
      totalCandidatesBeforeCap: 0,
      truncated: false,
      killed: 0,
      survived: 0,
      errors: 1,
      mutationScore: null,
      passed: false,
      results: [],
    };
  }

  const gen = generateCandidateMutantsWithStats(absRoot, options);
  const candidates = gen.candidates;
  const concurrency = Math.max(1, options.concurrency ?? 4);
  const results = new Array<MutantResult>(candidates.length);
  let nextIdx = 0;

  const worker = async () => {
    while (true) {
      const idx = nextIdx++;
      if (idx >= candidates.length) return;
      const mutant = candidates[idx]!;
      const start = Date.now();
      let sandbox: string | null = null;
      try {
        sandbox = prepareMutantSandbox(absRoot, mutant);
        const check = await verifySnapshotDirAsync(config, sandbox);
        results[idx] = {
          id: mutant.id,
          file: mutant.relFile,
          line: mutant.line,
          operator: mutant.operator,
          originalLine: mutant.originalLine.trim(),
          mutatedLine: mutant.mutatedLine.trim(),
          status: check.passed
            ? "survived"
            : check.isInfraError
              ? "error"
              : "killed",
          durationMs: Date.now() - start,
          diagnostic: check.diagnostic,
        };
      } catch (err) {
        results[idx] = {
          id: mutant.id,
          file: mutant.relFile,
          line: mutant.line,
          operator: mutant.operator,
          originalLine: mutant.originalLine.trim(),
          mutatedLine: mutant.mutatedLine.trim(),
          status: "error",
          durationMs: Date.now() - start,
          diagnostic: err instanceof Error ? err.message : String(err),
        };
      } finally {
        if (sandbox) rmSync(sandbox, { recursive: true, force: true });
      }
    }
  };

  await Promise.all(
    Array.from(
      { length: Math.min(concurrency, Math.max(1, candidates.length)) },
      () => worker()
    )
  );

  return summarizeReport(absRoot, results, gen);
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
    `- **Status:** \`${report.status}\``,
  ];

  if (report.truncated) {
    lines.push(
      `- **Truncated:** Capped at ${report.totalMutants} of ${report.totalCandidatesBeforeCap} candidate mutants (stratified across files).`
    );
  }

  if (report.status === "NO_MUTANTS") {
    lines.push(
      ``,
      `> **INCONCLUSIVE:** 0 candidate implementation mutants were generated; contract strength was not measured.`
    );
  } else if (report.status === "BASELINE_FAILED") {
    lines.push(
      ``,
      `> **BASELINE FAILED:** ${report.baselineDiagnostic ?? "Crate failed verification or mutant sandbox execution errored."}`
    );
  }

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
