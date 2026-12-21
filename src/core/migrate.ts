import { existsSync, lstatSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, join, resolve } from "node:path";

export interface RustFunctionSummary {
  name: string;
  line: number;
  isPub: boolean;
  isUnsafe: boolean;
  isAsync: boolean;
  signature: string;
}

export interface MigrationChallenge {
  category:
    | "floating_point"
    | "unsafe_code"
    | "extern_ffi"
    | "panicking_call"
    | "external_collection"
    | "concurrency";
  line: number;
  snippet: string;
  guidance: string;
}

export interface RustMigrationAnalysis {
  sourcePath: string;
  suggestedCrateName: string;
  structs: string[];
  enums: string[];
  functions: RustFunctionSummary[];
  unsafeBlockCount: number;
  externFfiCount: number;
  challenges: MigrationChallenge[];
  recommendedStrategy: "rust_dialect_first" | "direct_contracted_rattle";
  agentPromptContext: string;
}

export interface BootstrapCrateResult {
  crateDir: string;
  crateName: string;
  filesWritten: string[];
  analysis: RustMigrationAnalysis;
}

function sanitizeCrateName(filePath: string): string {
  const base = basename(filePath, ".rs")
    .toLowerCase()
    .replace(/[^a-z0-9_]/g, "_")
    .replace(/^_+/, "");
  if (!base || base === "lib" || base === "main" || base === "mod") {
    return "migrated_crate";
  }
  return /^[a-z]/.test(base) ? base : `crate_${base}`;
}

/**
 * Analyzes an existing Rust `.rs` file for incremental migration into Rattle.
 * Extracts functions, structs/enums, unsafe/FFI surface, and Rattle-specific
 * porting challenges (floats, panics, external collections, concurrency).
 */
export function analyzeRustSource(rustFilePath: string): RustMigrationAnalysis {
  const absPath = resolve(rustFilePath);
  if (!absPath.endsWith(".rs")) {
    throw new Error(`Expected a Rust .rs source file, got "${rustFilePath}"`);
  }
  if (!existsSync(absPath) || lstatSync(absPath).isSymbolicLink() || !lstatSync(absPath).isFile()) {
    throw new Error(`Rust source file does not exist or is not a regular file: "${rustFilePath}"`);
  }
  const source = readFileSync(absPath, "utf8");
  const lines = source.split("\n");

  const structs: string[] = [];
  const enums: string[] = [];
  const functions: RustFunctionSummary[] = [];
  const challenges: MigrationChallenge[] = [];

  let unsafeBlockCount = 0;
  let externFfiCount = 0;

  lines.forEach((line, idx) => {
    const lineNum = idx + 1;
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("//")) return;

    const structMatch = line.match(
      /^\s*(?:pub(?:\([^)]*\))?\s+)?struct\s+([A-Za-z_][A-Za-z0-9_]*)/
    );
    if (structMatch) structs.push(structMatch[1]!);

    const enumMatch = line.match(
      /^\s*(?:pub(?:\([^)]*\))?\s+)?enum\s+([A-Za-z_][A-Za-z0-9_]*)/
    );
    if (enumMatch) enums.push(enumMatch[1]!);

    const fnMatch = line.match(
      /^\s*(pub(?:\([^)]*\))?\s+)?(async\s+)?(unsafe\s+)?fn\s+([A-Za-z_][A-Za-z0-9_]*)\s*(?:<[^>]*>)?\s*\([^)]*\)(?:\s*->\s*[^{;]+)?/
    );
    if (fnMatch) {
      functions.push({
        name: fnMatch[4]!,
        line: lineNum,
        isPub: Boolean(fnMatch[1]),
        isAsync: Boolean(fnMatch[2]),
        isUnsafe: Boolean(fnMatch[3]),
        signature: fnMatch[0].trim(),
      });
    }

    if (/\bunsafe\s*\{/.test(line)) {
      unsafeBlockCount++;
      challenges.push({
        category: "unsafe_code",
        line: lineNum,
        snippet: trimmed,
        guidance:
          "Rattle verifies `unsafe` blocks for UB-freedom directly, but requires explicit invariants/proof obligations for raw pointer dereferences.",
      });
    }

    if (/\bextern\s*(?:"[^"]*"\s*)?(?:\{|fn\b)/.test(line)) {
      externFfiCount++;
      challenges.push({
        category: "extern_ffi",
        line: lineNum,
        snippet: trimmed,
        guidance:
          "External C FFI calls are trusted axioms in Rattle's TCB; isolate them behind a narrow audited boundary.",
      });
    }

    if (/\b(f32|f64)\b/.test(line)) {
      challenges.push({
        category: "floating_point",
        line: lineNum,
        snippet: trimmed,
        guidance:
          "Rattle's default AnTT tactic does not automate Float arithmetic; consider integer/fixed-point representation (basis points / scaled integers) for crisp proofs.",
      });
    }

    if (/\.(unwrap|expect)\s*\(|\b(panic!|todo!|unreachable!)\s*\(/.test(line)) {
      challenges.push({
        category: "panicking_call",
        line: lineNum,
        snippet: trimmed,
        guidance:
          "Replace panicking calls with explicit Result/Option or prove preconditions via `requires { ... }` to earn `#[never_panics]` / `#[total]`.",
      });
    }

    if (/\b(HashMap|HashSet|BTreeMap|BTreeSet)\b/.test(line)) {
      challenges.push({
        category: "external_collection",
        line: lineNum,
        snippet: trimmed,
        guidance:
          "Prefer fixed-size arrays, slices, or `Vec` with explicit AnTT `List` models for fast verification.",
      });
    }

    if (/\b(Mutex|RwLock|Arc|thread::spawn|tokio)\b/.test(line)) {
      challenges.push({
        category: "concurrency",
        line: lineNum,
        snippet: trimmed,
        guidance:
          "Single-function Rattle proofs do not automatically eliminate cross-module race conditions; flag for System-Level Security Reviewer.",
      });
    }
  });

  const suggestedCrateName = sanitizeCrateName(absPath);
  const recommendedStrategy: RustMigrationAnalysis["recommendedStrategy"] =
    challenges.length > 0 || functions.length > 3
      ? "rust_dialect_first"
      : "direct_contracted_rattle";

  const agentPromptContext = [
    `Source Rust file: ${absPath}`,
    `Suggested crate name: ${suggestedCrateName}`,
    `Structs: ${structs.join(", ") || "none"}`,
    `Enums: ${enums.join(", ") || "none"}`,
    `Functions (${functions.length}):`,
    ...functions.map((f) => `  - L${f.line}: ${f.signature}`),
    challenges.length > 0
      ? `Porting challenges (${challenges.length}):\n${challenges
          .map((c) => `  - [${c.category}] L${c.line}: ${c.guidance}`)
          .join("\n")}`
      : `Porting challenges: none detected`,
    `\nOriginal Rust source:\n\`\`\`rust\n${source}\n\`\`\``,
  ].join("\n");

  return {
    sourcePath: absPath,
    suggestedCrateName,
    structs,
    enums,
    functions,
    unsafeBlockCount,
    externFfiCount,
    challenges,
    recommendedStrategy,
    agentPromptContext,
  };
}

/**
 * Bootstraps an existing Rust file into a valid `#![dialect(Rust)]` Rattle crate
 * directory so teams immediately get memory-safety verification and a structured
 * workspace (`specs/`, `proofs/`, `BUILD.bazel`, `MIGRATION_NOTES.md`) ready for
 * tightening into contracted `.rt` modules + Spec Mutation Testing.
 */
export function bootstrapRustDialectCrate(
  rustFilePath: string,
  outDir: string,
  crateNameOverride?: string,
  options: { overwrite?: boolean } = {}
): BootstrapCrateResult {
  const analysis = analyzeRustSource(rustFilePath);
  const crateName = crateNameOverride
    ? sanitizeCrateName(crateNameOverride)
    : analysis.suggestedCrateName;
  const absOut = resolve(outDir);
  const originalSource = readFileSync(analysis.sourcePath, "utf8");

  mkdirSync(join(absOut, "src"), { recursive: true });
  mkdirSync(join(absOut, "specs"), { recursive: true });
  mkdirSync(join(absOut, "proofs"), { recursive: true });

  const hasTargets = /#!\[targets\(/.test(originalSource);
  const hasDialect = /#!\[dialect\(/.test(originalSource);
  const headerLines: string[] = [];
  if (!hasTargets) headerLines.push(`#![targets("x86_64-linux")]`);
  if (!hasDialect) headerLines.push(`#![dialect(Rust)]`);

  const rtSource =
    headerLines.length > 0
      ? `${headerLines.join("\n")}\n\n${originalSource}`
      : originalSource;

  const files: Array<{ rel: string; content: string }> = [
    {
      rel: "BUILD.bazel",
      content: `load("@rattle//bazel:rules.bzl", "rattle_library")

rattle_library(
    name = "${crateName}",
    deps = ["@rattle//library/std"],
)
`,
    },
    {
      rel: "src/lib.rt",
      content: rtSource,
    },
    {
      rel: "specs/antt-project.json",
      content: JSON.stringify({ name: `${crateName}_specs`, src: "." }, null, 2) + "\n",
    },
    {
      rel: "specs/Lib.antt",
      content: `-- Formal specification vocabulary for ${crateName}
-- Add domain models and functional contracts here before removing #![dialect(Rust)].

data MigrationStage : Type 0 where
  rust_dialect_bootstrap : MigrationStage
  contracted_verified : MigrationStage
`,
    },
    {
      rel: "proofs/antt-project.json",
      content: JSON.stringify({ name: `${crateName}_proofs`, src: "." }, null, 2) + "\n",
    },
    {
      rel: "proofs/Lib.antt",
      content: `-- Proof obligations for ${crateName}
-- Once contracts are added to src/lib.rt and locked via \`clad lock\`, place lemmas here.

data ProofStatus : Type 0 where
  bootstrapped : ProofStatus
`,
    },
    {
      rel: "MIGRATION_NOTES.md",
      content: formatMigrationNotesMarkdown(crateName, analysis),
    },
  ];

  for (const f of files) {
    const dest = join(absOut, f.rel);
    if (existsSync(dest)) {
      if (lstatSync(dest).isSymbolicLink()) {
        throw new Error(`Refusing to write to symbolic link "${f.rel}"`);
      }
      if (!options.overwrite) {
        throw new Error(
          `Refusing to overwrite existing file "${f.rel}" in ${absOut}. Pass overwrite/force to replace existing files.`
        );
      }
    }
  }

  const filesWritten: string[] = [];
  for (const f of files) {
    const dest = join(absOut, f.rel);
    writeFileSync(dest, f.content, "utf8");
    filesWritten.push(f.rel);
  }

  return {
    crateDir: absOut,
    crateName,
    filesWritten,
    analysis,
  };
}

export function formatMigrationNotesMarkdown(
  crateName: string,
  analysis: RustMigrationAnalysis
): string {
  const lines: string[] = [
    `# Rust → Rattle Migration Plan: \`${crateName}\``,
    ``,
    `- **Source file:** \`${analysis.sourcePath}\``,
    `- **Recommended strategy:** \`${analysis.recommendedStrategy}\``,
    `- **Functions discovered:** ${analysis.functions.length}`,
    `- **Structs / Enums:** ${analysis.structs.length} / ${analysis.enums.length}`,
    `- **Unsafe blocks:** ${analysis.unsafeBlockCount}`,
    `- **External FFI declarations:** ${analysis.externFfiCount}`,
    ``,
    `## Functions to Contract & Verify (Bottom-Up)`,
  ];

  if (analysis.functions.length === 0) {
    lines.push(`- *(No top-level functions detected)*`);
  } else {
    for (const fn of analysis.functions) {
      const flags = [
        fn.isPub ? "pub" : "private",
        fn.isUnsafe ? "unsafe" : null,
        fn.isAsync ? "async" : null,
      ]
        .filter(Boolean)
        .join(", ");
      lines.push(`- [ ] \`${fn.name}\` (line ${fn.line}, ${flags}) — add \`requires\`/\`ensures\` and run \`clad mutate\``);
    }
  }

  lines.push(``, `## Porting Challenges & Guidance`);
  if (analysis.challenges.length === 0) {
    lines.push(`- No major porting blockers detected—ready to move straight to contracted \`.rt\`!`);
  } else {
    for (const c of analysis.challenges) {
      lines.push(
        `- **[${c.category}]** line ${c.line} (\`${c.snippet}\`): ${c.guidance}`
      );
    }
  }

  lines.push(
    ``,
    `## Next Steps with \`clad\``,
    `1. Tighten contracts in \`src/lib.rt\` and \`specs/Lib.antt\` (remove \`#![dialect(Rust)]\` once contracted).`,
    `2. Lock approved specs: \`clad lock . --readonly\`.`,
    `3. Verify & measure contract strength: \`clad verify . --mutate\`.`
  );

  return lines.join("\n") + "\n";
}
