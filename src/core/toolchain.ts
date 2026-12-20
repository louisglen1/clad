import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import type { HarnessConfig } from "./config.ts";
import { sha256File } from "./spec-lock.ts";
import type { AntiCheatViolation, TcbItem, TcbSurface } from "./types.ts";

export interface CommandOutput {
  exitCode: number;
  stdout: string;
  stderr: string;
}

export interface AnttCheckResult {
  passed: boolean;
  exitCode: number;
  admittedDeclarations: number;
  rejectedDeclarations: number;
  holesCount: number;
  openGoals: string[];
  diagnostics: string[];
  rawOutput: string;
}

export interface ToolchainStatus {
  platform: string;
  forkSource: string;
  rattleRepoExists: boolean;
  anttPath: string | null;
  anttVersion: string | null;
  anttBinarySha256: string | null;
  anttCorePath: string | null;
  rattlePath: string | null;
  rattleBinarySha256: string | null;
  rattleDockerImage: string | null;
  bazelAvailable: boolean;
  mode: "rattle_full" | "antt_only" | "unavailable";
}

function runSubprocess(
  cmd: string[],
  options: { cwd?: string; env?: Record<string, string | undefined> } = {}
): CommandOutput {
  const proc = Bun.spawnSync(cmd, {
    cwd: options.cwd,
    env: { ...process.env, ...options.env, TERM: "dumb" },
    stdout: "pipe",
    stderr: "pipe",
  });
  return {
    exitCode: proc.exitCode ?? 1,
    stdout: proc.stdout.toString("utf8"),
    stderr: proc.stderr.toString("utf8"),
  };
}

function walkAllFiles(dir: string): string[] {
  if (!existsSync(dir)) return [];
  const out: string[] = [];
  for (const entry of readdirSync(dir)) {
    if (
      entry === ".git" ||
      entry === "node_modules" ||
      entry === "target" ||
      entry === ".memorygraph" ||
      entry.startsWith("bazel-")
    ) {
      continue;
    }
    const full = join(dir, entry);
    const st = statSync(full);
    if (st.isDirectory()) {
      out.push(...walkAllFiles(full));
    } else if (st.isFile()) {
      out.push(full);
    }
  }
  return out.sort();
}

/**
 * Static anti-cheat & Trusted Computing Base (TCB) scanner for a Rattle/AnTT crate.
 * - Rejects proof bypasses (`proved = False`, `--unproved`, `--allow-holes`, `axioms`)
 * - Surfaces TCB items (`extern` FFI, `unsafe` blocks, `#![dialect(Rust)]`, native-extensions)
 */
export function scanCrateSecuritySurface(crateDir: string): TcbSurface {
  const absRoot = resolve(crateDir);
  const antiCheatViolations: AntiCheatViolation[] = [];
  const tcbItems: TcbItem[] = [];

  for (const fullPath of walkAllFiles(absRoot)) {
    const rel = relative(absRoot, fullPath);
    const isBazel = rel.endsWith("BUILD.bazel") || rel.endsWith(".bzl");
    const isRt = rel.endsWith(".rt") || rel.endsWith(".rs");
    const isAntt = rel.endsWith(".antt");
    const isAnttProj = rel.endsWith("antt-project.json");

    if (!isBazel && !isRt && !isAntt && !isAnttProj) continue;

    const text = readFileSync(fullPath, "utf8");
    const lines = text.split("\n");

    if (isAnttProj) {
      try {
        const parsed = JSON.parse(text) as Record<string, unknown>;
        if (Array.isArray(parsed["native-extensions"])) {
          for (const ext of parsed["native-extensions"]) {
            tcbItems.push({
              category: "native_extension",
              file: rel,
              detail: `Trusted AnTT native extension enabled: ${String(ext)}`,
            });
          }
        }
        if (
          Array.isArray(parsed["axioms"]) &&
          parsed["axioms"].length > 0
        ) {
          antiCheatViolations.push({
            rule: "AXIOMS_DECLARED",
            file: rel,
            line: 1,
            snippet: `axioms: ${JSON.stringify(parsed["axioms"])}`,
          });
        }
      } catch {
        // Invalid JSON will fail antt check anyway
      }
      continue;
    }

    lines.forEach((lineText, idx) => {
      const lineNum = idx + 1;
      const trimmed = lineText.trim();

      if (isBazel) {
        if (/\bproved\s*=\s*False\b/.test(lineText)) {
          antiCheatViolations.push({
            rule: "PROVED_FALSE",
            file: rel,
            line: lineNum,
            snippet: trimmed,
          });
        }
        if (/\baxioms\s*=\s*\[/.test(lineText)) {
          antiCheatViolations.push({
            rule: "AXIOMS_DECLARED",
            file: rel,
            line: lineNum,
            snippet: trimmed,
          });
        }
        if (/--unproved\b/.test(lineText)) {
          antiCheatViolations.push({
            rule: "UNPROVED_FLAG",
            file: rel,
            line: lineNum,
            snippet: trimmed,
          });
        }
        if (/--allow-holes\b/.test(lineText)) {
          antiCheatViolations.push({
            rule: "ALLOW_HOLES_FLAG",
            file: rel,
            line: lineNum,
            snippet: trimmed,
          });
        }
      }

      if (isRt) {
        if (/^\s*\/\//.test(lineText)) return;
        if (/\bextern\s*(?:"[^"]*"\s*)?(?:\{|fn\b)/.test(lineText)) {
          tcbItems.push({
            category: "extern_ffi",
            file: rel,
            line: lineNum,
            detail: `Unverified external FFI declaration: ${trimmed}`,
          });
        }
        if (/\bunsafe\s*\{/.test(lineText)) {
          tcbItems.push({
            category: "unsafe_block",
            file: rel,
            line: lineNum,
            detail: `Unsafe block (verified UB-free by Rattle if no FFI, flagged for audit): ${trimmed}`,
          });
        }
        if (/#!\[dialect\(\s*Rust\s*\)\]/.test(lineText)) {
          tcbItems.push({
            category: "rust_dialect",
            file: rel,
            line: lineNum,
            detail: `Rust dialect enabled (proves memory safety, not functional correctness or panic-freedom)`,
          });
        }
      }

      if (isAntt) {
        if (/^\s*--/.test(lineText)) return;
        if (/\baxiom\b/.test(lineText)) {
          antiCheatViolations.push({
            rule: "AXIOMS_DECLARED",
            file: rel,
            line: lineNum,
            snippet: trimmed,
          });
        }
        if (/(?:^|[\s(=])(?:\?|\{!.*?!\})(?:$|[\s),;])/.test(lineText)) {
          antiCheatViolations.push({
            rule: "EXPLICIT_HOLE_MARKER",
            file: rel,
            line: lineNum,
            snippet: trimmed,
          });
        }
      }
    });
  }

  return { antiCheatViolations, tcbItems };
}

export function inspectToolchain(config: HarnessConfig): ToolchainStatus {
  let anttVersion: string | null = null;
  let anttBinarySha256: string | null = null;

  if (config.anttBinPath && existsSync(config.anttBinPath)) {
    const out = runSubprocess([config.anttBinPath, "--version"]);
    if (out.exitCode === 0) {
      anttVersion = out.stdout.trim();
    }
    anttBinarySha256 = sha256File(config.anttBinPath);
  }

  let rattleBinarySha256: string | null = null;
  if (config.rattleBinPath && existsSync(config.rattleBinPath)) {
    rattleBinarySha256 = sha256File(config.rattleBinPath);
  }

  const bazelCheck = runSubprocess(["which", "bazel"]);
  const bazelAvailable = bazelCheck.exitCode === 0;

  let mode: ToolchainStatus["mode"] = "unavailable";
  if (config.rattleBinPath && existsSync(config.rattleBinPath)) {
    mode = "rattle_full";
  } else if (config.anttBinPath && existsSync(config.anttBinPath)) {
    mode = "antt_only";
  }

  return {
    platform: `${process.platform}-${process.arch}`,
    forkSource: config.forkSource,
    rattleRepoExists: Boolean(
      config.rattleRepoPath && existsSync(config.rattleRepoPath)
    ),
    anttPath: config.anttBinPath,
    anttVersion,
    anttBinarySha256,
    anttCorePath: config.anttCoreBinPath,
    rattlePath: config.rattleBinPath,
    rattleBinarySha256,
    rattleDockerImage: config.rattleDockerImage,
    bazelAvailable,
    mode,
  };
}

/**
 * Runs `antt check` against a file or directory.
 * Defaults to `--no-cache` so cached/forged artifacts are never trusted.
 */
export function runAnttCheck(
  config: HarnessConfig,
  targetPath: string,
  options: { noCache?: boolean; cwd?: string } = {}
): AnttCheckResult {
  if (!config.anttBinPath || !existsSync(config.anttBinPath)) {
    return {
      passed: false,
      exitCode: 127,
      admittedDeclarations: 0,
      rejectedDeclarations: 0,
      holesCount: 0,
      openGoals: [],
      diagnostics: ["antt binary not found; set ANTT_BIN or build rattle/antt"],
      rawOutput: "",
    };
  }

  const args = [config.anttBinPath, "check"];
  if (options.noCache !== false) {
    args.push("--no-cache");
  }
  args.push(resolve(targetPath));

  const out = runSubprocess(args, { cwd: options.cwd });
  const combined = [out.stdout, out.stderr].filter(Boolean).join("\n").trim();

  let admitted = 0;
  let rejected = 0;
  let holes = 0;

  // Example line: "/path/Nat.antt: 280 declaration(s) admitted, 0 rejected, 0 with holes"
  for (const m of combined.matchAll(
    /(\d+)\s+declaration\(s\)\s+admitted,\s+(\d+)\s+rejected,\s+(\d+)\s+with holes/g
  )) {
    admitted += Number(m[1]);
    rejected += Number(m[2]);
    holes += Number(m[3]);
  }

  const openGoals = combined
    .split("\n")
    .filter((l) => /^\s*(goal|error:|hole)/i.test(l))
    .map((l) => l.trim());

  const diagnostics = combined
    .split("\n")
    .filter((l) => l.trim().length > 0 && !l.startsWith("antt: cache:"))
    .map((l) => l.trim());

  return {
    passed: out.exitCode === 0 && rejected === 0 && holes === 0,
    exitCode: out.exitCode,
    admittedDeclarations: admitted,
    rejectedDeclarations: rejected,
    holesCount: holes,
    openGoals,
    diagnostics,
    rawOutput: combined,
  };
}

export function runAnttInfoJson(
  config: HarnessConfig,
  targetSpec: string
): { ok: boolean; json: unknown; raw: string } {
  if (!config.anttBinPath || !existsSync(config.anttBinPath)) {
    return { ok: false, json: null, raw: "antt binary not found" };
  }
  const out = runSubprocess([
    config.anttBinPath,
    "info",
    "--json",
    "--no-cache",
    targetSpec,
  ]);
  if (out.exitCode !== 0) {
    return { ok: false, json: null, raw: out.stderr || out.stdout };
  }
  try {
    return { ok: true, json: JSON.parse(out.stdout), raw: out.stdout };
  } catch {
    return { ok: false, json: null, raw: out.stdout };
  }
}

export function getGitCommitSha(dir: string): string | null {
  const out = runSubprocess(["git", "-C", resolve(dir), "rev-parse", "HEAD"]);
  return out.exitCode === 0 ? out.stdout.trim() : null;
}
