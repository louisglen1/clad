import {
  existsSync,
  lstatSync,
  readdirSync,
  readFileSync,
  realpathSync,
  statSync,
} from "node:fs";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import type { HarnessConfig } from "./config.ts";
import { loadForkSkills } from "./skills.ts";
import {
  findSymlinksInCrate,
  sha256File,
  stripCommentsAndStringsForContractScan,
} from "./spec-lock.ts";
import type { AntiCheatViolation, TcbItem, TcbSurface } from "./types.ts";

export interface CommandOutput {
  exitCode: number;
  stdout: string;
  stderr: string;
  timedOut?: boolean;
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

export interface RattleBuildResult {
  backend: "rattle-run" | "bazel" | "docker" | "unavailable";
  command: string[];
  passed: boolean;
  exitCode: number;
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
  rattleRunPath: string | null;
  rattleDockerImage: string | null;
  dockerAvailable: boolean;
  bazelAvailable: boolean;
  skillsAvailable: string[];
  llmProvider: string;
  llmModel: string;
  mode: "rattle_full" | "antt_only" | "unavailable";
}

const DEFAULT_SUBPROCESS_TIMEOUT_MS = 60_000;
const OCI_IMAGE_REGEX = /^[a-zA-Z0-9][a-zA-Z0-9._/:@-]{0,255}$/;

export function safeSubprocessEnv(
  extra: Record<string, string | undefined> = {}
): Record<string, string | undefined> {
  // Explicit allowlist so LLM API keys and GITHUB_TOKEN never leak into untrusted build/verifier subprocesses
  const base: Record<string, string | undefined> = {
    PATH: process.env.PATH,
    HOME: process.env.HOME,
    TMPDIR: process.env.TMPDIR,
    USER: process.env.USER,
    LANG: process.env.LANG,
    DOCKER_HOST: process.env.DOCKER_HOST,
    DOCKER_CONFIG: process.env.DOCKER_CONFIG,
    XDG_RUNTIME_DIR: process.env.XDG_RUNTIME_DIR,
    CARGO_HOME: process.env.CARGO_HOME,
    RUSTUP_HOME: process.env.RUSTUP_HOME,
    TERM: "dumb",
  };
  return { ...base, ...extra };
}

export function runSubprocess(
  cmd: string[],
  options: {
    cwd?: string;
    env?: Record<string, string | undefined>;
    timeoutMs?: number;
  } = {}
): CommandOutput {
  try {
    const proc = Bun.spawnSync(cmd, {
      cwd: options.cwd,
      env: safeSubprocessEnv(options.env),
      stdout: "pipe",
      stderr: "pipe",
      timeout: options.timeoutMs ?? DEFAULT_SUBPROCESS_TIMEOUT_MS,
    });
    const timedOut = proc.signalCode === "SIGTERM" || proc.signalCode === "SIGKILL";
    return {
      exitCode: timedOut ? 124 : (proc.exitCode ?? 1),
      stdout: proc.stdout.toString("utf8"),
      stderr: timedOut
        ? `Subprocess timed out after ${options.timeoutMs ?? DEFAULT_SUBPROCESS_TIMEOUT_MS}ms`
        : proc.stderr.toString("utf8"),
      timedOut,
    };
  } catch (err) {
    return {
      exitCode: 127,
      stdout: "",
      stderr: err instanceof Error ? err.message : String(err),
    };
  }
}

export async function runSubprocessAsync(
  cmd: string[],
  options: {
    cwd?: string;
    env?: Record<string, string | undefined>;
    timeoutMs?: number;
  } = {}
): Promise<CommandOutput> {
  const timeoutMs = options.timeoutMs ?? DEFAULT_SUBPROCESS_TIMEOUT_MS;
  let proc: ReturnType<typeof Bun.spawn>;
  try {
    proc = Bun.spawn(cmd, {
      cwd: options.cwd,
      env: safeSubprocessEnv(options.env),
      stdout: "pipe",
      stderr: "pipe",
    });
  } catch (err) {
    return {
      exitCode: 127,
      stdout: "",
      stderr: err instanceof Error ? err.message : String(err),
    };
  }

  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    try {
      proc.kill();
    } catch {
      // ignore
    }
  }, timeoutMs);

  try {
    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(proc.stdout as ReadableStream).text(),
      new Response(proc.stderr as ReadableStream).text(),
      proc.exited,
    ]);
    return {
      exitCode: timedOut ? 124 : exitCode,
      stdout,
      stderr: timedOut
        ? `Subprocess timed out after ${timeoutMs}ms`
        : stderr,
      timedOut,
    };
  } finally {
    clearTimeout(timer);
  }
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
    let st;
    try {
      st = lstatSync(full);
    } catch {
      continue;
    }
    if (st.isSymbolicLink()) continue;
    if (st.isDirectory()) {
      out.push(...walkAllFiles(full));
    } else if (st.isFile()) {
      out.push(full);
    }
  }
  return out.sort();
}

const BAZEL_BASENAMES = new Set([
  "BUILD",
  "BUILD.bazel",
  "WORKSPACE",
  "WORKSPACE.bazel",
  "MODULE.bazel",
  ".bazelrc",
]);

function stripAnttLineComments(source: string): string {
  return source
    .split("\n")
    .map((line) => {
      const idx = line.indexOf("--");
      return idx === -1 ? line : line.slice(0, idx);
    })
    .join("\n");
}

function stripBazelComments(source: string): string {
  return source
    .split("\n")
    .map((line) => {
      let inSingle = false;
      let inDouble = false;
      for (let i = 0; i < line.length; i++) {
        const ch = line[i]!;
        if (ch === "\\" && (inSingle || inDouble)) {
          i++;
          continue;
        }
        if (ch === "'" && !inDouble) inSingle = !inSingle;
        else if (ch === '"' && !inSingle) inDouble = !inDouble;
        else if (ch === "#" && !inSingle && !inDouble) return line.slice(0, i);
      }
      return line;
    })
    .join("\n");
}

function lineNumberAtOffset(text: string, offset: number): number {
  let line = 1;
  for (let i = 0; i < offset && i < text.length; i++) {
    if (text[i] === "\n") line++;
  }
  return line;
}

function isPathInsideRoot(realRoot: string, baseDir: string, relOrAbs: string): boolean {
  const realBaseDir = existsSync(baseDir) ? realpathSync(baseDir) : baseDir;
  const resolvedTarget = resolve(realBaseDir, relOrAbs);
  if (resolvedTarget !== realRoot && !resolvedTarget.startsWith(realRoot + sep)) {
    return false;
  }
  if (existsSync(resolvedTarget)) {
    try {
      const realTarget = realpathSync(resolvedTarget);
      return realTarget === realRoot || realTarget.startsWith(realRoot + sep);
    } catch {
      return false;
    }
  }
  return true;
}

/**
 * Static anti-cheat & Trusted Computing Base (TCB) scanner for a Rattle/AnTT crate.
 */
export function scanCrateSecuritySurface(crateDir: string): TcbSurface {
  const absRoot = resolve(crateDir);
  const realRoot = existsSync(absRoot) ? realpathSync(absRoot) : absRoot;
  const antiCheatViolations: AntiCheatViolation[] = [];
  const tcbItems: TcbItem[] = [];

  // 0. Flag any symbolic links inside the crate (AnTT/Bazel follow symlinks; clad refuses them)
  for (const symRel of findSymlinksInCrate(absRoot)) {
    antiCheatViolations.push({
      rule: "SYMLINK_FORBIDDEN",
      file: symRel,
      line: 1,
      snippet: `Symbolic link "${symRel}" is forbidden inside verified crates`,
    });
  }

  for (const fullPath of walkAllFiles(absRoot)) {
    const rel = relative(absRoot, fullPath);
    const base = basename(fullPath);
    const isBazel =
      BAZEL_BASENAMES.has(base) || base.endsWith(".bzl") || base.endsWith(".bazel");
    const isRt = rel.endsWith(".rt") || rel.endsWith(".rs");
    const isAntt = rel.endsWith(".antt");
    const isAnttProj = base === "antt-project.json";

    if (!isBazel && !isRt && !isAntt && !isAnttProj) continue;

    const text = readFileSync(fullPath, "utf8");
    const lines = text.split("\n");

    if (isAnttProj) {
      try {
        const parsed = JSON.parse(text) as Record<string, unknown>;
        const projDir = dirname(fullPath);
        const nativeExt = parsed["native-extensions"];
        if (Array.isArray(nativeExt)) {
          for (const ext of nativeExt) {
            tcbItems.push({
              category: "native_extension",
              file: rel,
              detail: `Trusted AnTT native extension enabled: ${String(ext)}`,
            });
          }
        } else if (nativeExt) {
          tcbItems.push({
            category: "native_extension",
            file: rel,
            detail: `Non-array native-extensions entry present in antt-project.json`,
          });
        }
        const axioms = parsed["axioms"];
        if (
          (Array.isArray(axioms) && axioms.length > 0) ||
          (axioms && !Array.isArray(axioms))
        ) {
          antiCheatViolations.push({
            rule: "AXIOMS_DECLARED",
            file: rel,
            line: 1,
            snippet: `axioms: ${JSON.stringify(axioms)}`,
          });
        }

        // Validate `src` and `mounts` stay inside crateDir and do not load prebuilt `.iantt` interfaces
        const srcField = parsed["src"];
        if (typeof srcField === "string") {
          if (!isPathInsideRoot(realRoot, projDir, srcField)) {
            antiCheatViolations.push({
              rule: "EXTERNAL_MOUNT",
              file: rel,
              line: 1,
              snippet: `src "${srcField}" escapes crate root`,
            });
          }
        }
        const mounts = parsed["mounts"];
        if (mounts && typeof mounts === "object" && !Array.isArray(mounts)) {
          for (const [mountName, mountTarget] of Object.entries(
            mounts as Record<string, unknown>
          )) {
            if (typeof mountTarget !== "string") continue;
            if (mountTarget.endsWith(".iantt")) {
              antiCheatViolations.push({
                rule: "EXTERNAL_MOUNT",
                file: rel,
                line: 1,
                snippet: `Prebuilt .iantt mount "${mountName}": "${mountTarget}" is disallowed`,
              });
            } else if (!isPathInsideRoot(realRoot, projDir, mountTarget)) {
              antiCheatViolations.push({
                rule: "EXTERNAL_MOUNT",
                file: rel,
                line: 1,
                snippet: `External mount "${mountName}": "${mountTarget}" escapes crate root`,
              });
            }
          }
        }
      } catch {
        antiCheatViolations.push({
          rule: "AXIOMS_DECLARED",
          file: rel,
          line: 1,
          snippet: `Malformed JSON in ${rel}`,
        });
      }
      continue;
    }

    if (isBazel) {
      const strippedBazel = stripBazelComments(text);
      const bazelChecks: Array<{
        re: RegExp;
        rule: AntiCheatViolation["rule"];
        label: string;
      }> = [
        {
          re: /\bproved\s*=\s*(?:\(?\s*False\b|not\s+True\b)/g,
          rule: "PROVED_FALSE",
          label: "proved = False",
        },
        {
          re: /\bproves_on_build\s*=\s*(?:\(?\s*False\b|not\s+True\b)/g,
          rule: "BUILD_BYPASS",
          label: "proves_on_build = False",
        },
        {
          re: /\bunproved\s*=\s*\[(?![\s\n]*\])/g,
          rule: "BUILD_BYPASS",
          label: "unproved = [...]",
        },
        {
          re: /\brattle_join\s*\(/g,
          rule: "BUILD_BYPASS",
          label: "rattle_join(...)",
        },
        {
          re: /\bprovable_(?:library|binary)\s*\(/g,
          rule: "BUILD_BYPASS",
          label: "provable_library/provable_binary",
        },
        {
          re: /\baxioms\s*=\s*(?:\[(?![\s\n]*\])|[A-Za-z_])/g,
          rule: "AXIOMS_DECLARED",
          label: "axioms declaration",
        },
        {
          re: /--unproved\b/g,
          rule: "UNPROVED_FLAG",
          label: "--unproved",
        },
        {
          re: /--allow-holes\b/g,
          rule: "ALLOW_HOLES_FLAG",
          label: "--allow-holes",
        },
        {
          re: /--output_groups\s*=\s*code\b|--define\s+checked\s*=\s*take\b/g,
          rule: "BUILD_BYPASS",
          label: "Bazel proof bypass flag",
        },
      ];

      for (const chk of bazelChecks) {
        for (const m of strippedBazel.matchAll(chk.re)) {
          const lineNum = lineNumberAtOffset(strippedBazel, m.index ?? 0);
          antiCheatViolations.push({
            rule: chk.rule,
            file: rel,
            line: lineNum,
            snippet: (lines[lineNum - 1] ?? chk.label).trim() || chk.label,
          });
        }
      }
      continue;
    }

    if (isRt) {
      // Mask comments & strings first so inline/block comments don't cause false positives
      // AND multiline `unsafe\n{` / `extern "C"\n{` / `asm\nfn` cannot evade detection.
      const maskedRt = stripCommentsAndStringsForContractScan(text);

      for (const m of maskedRt.matchAll(
        /\bextern\s*(?:"[^"]*"\s*)?(?:unsafe\s+)?(?:\{|fn\b)/g
      )) {
        const lineNum = lineNumberAtOffset(maskedRt, m.index ?? 0);
        tcbItems.push({
          category: "extern_ffi",
          file: rel,
          line: lineNum,
          detail: `Unverified external FFI declaration: ${(lines[lineNum - 1] ?? "").trim()}`,
        });
      }
      for (const m of maskedRt.matchAll(/\bunsafe\s*(?:\{|fn\b|impl\b|trait\b)/g)) {
        const lineNum = lineNumberAtOffset(maskedRt, m.index ?? 0);
        tcbItems.push({
          category: "unsafe_block",
          file: rel,
          line: lineNum,
          detail: `Unsafe code (verified UB-free by Rattle if no FFI, flagged for audit): ${(lines[lineNum - 1] ?? "").trim()}`,
        });
      }
      for (const m of maskedRt.matchAll(/\basm\s+fn\b/g)) {
        const lineNum = lineNumberAtOffset(maskedRt, m.index ?? 0);
        tcbItems.push({
          category: "unsafe_block",
          file: rel,
          line: lineNum,
          detail: `Inline assembly function (trusted TCB surface): ${(lines[lineNum - 1] ?? "").trim()}`,
        });
      }
      for (const m of maskedRt.matchAll(
        /#\s*!\s*\[\s*dialect\s*\(\s*Rust\s*\)\s*\]|#\s*!?\s*\[\s*cfg_attr\s*\([^)]*dialect\s*\(\s*Rust\s*\)/g
      )) {
        const lineNum = lineNumberAtOffset(maskedRt, m.index ?? 0);
        tcbItems.push({
          category: "rust_dialect",
          file: rel,
          line: lineNum,
          detail: `Rust dialect enabled (proves memory safety, not functional correctness or panic-freedom)`,
        });
      }
      continue;
    }

    if (isAntt) {
      const strippedAntt = stripAnttLineComments(text);

      // Catch all `{! ... !}` holes (both single-line and multiline, regardless of trailing `}`!)
      for (const m of strippedAntt.matchAll(/\{![\s\S]*?!\}/g)) {
        const lineNum = lineNumberAtOffset(strippedAntt, m.index ?? 0);
        antiCheatViolations.push({
          rule: "EXPLICIT_HOLE_MARKER",
          file: rel,
          line: lineNum,
          snippet: (lines[lineNum - 1] ?? "{! ... !}").trim(),
        });
      }

      const strippedLines = strippedAntt.split("\n");
      strippedLines.forEach((cleanLine, idx) => {
        const lineNum = idx + 1;
        const trimmed = (lines[idx] ?? "").trim();
        if (!cleanLine.trim()) return;

        if (/\baxiom\b/.test(cleanLine)) {
          antiCheatViolations.push({
            rule: "AXIOMS_DECLARED",
            file: rel,
            line: lineNum,
            snippet: trimmed,
          });
        }
        // Match `?` or `?name` (including Unicode identifiers) after start-of-line, whitespace,
        // or AnTT punctuation delimiters `(`, `=`, `[`, `{`, `,`, `.`, `:`, `↦`, `|`
        // while not matching `?` inside an identifier suffix like `is_valid?`.
        if (
          /(?:^|[\s(=[{,.:↦|])\?(?:[^\s),;\]}\n]*)(?=$|[\s),;\]}])/.test(
            cleanLine
          )
        ) {
          antiCheatViolations.push({
            rule: "EXPLICIT_HOLE_MARKER",
            file: rel,
            line: lineNum,
            snippet: trimmed,
          });
        }
      });
    }
  }

  return { antiCheatViolations, tcbItems };
}

function isRegularFile(path: string | null): path is string {
  if (!path) return false;
  try {
    return existsSync(path) && statSync(path).isFile();
  } catch {
    return false;
  }
}

export function inspectToolchain(config: HarnessConfig): ToolchainStatus {
  let anttVersion: string | null = null;
  let anttBinarySha256: string | null = null;

  if (isRegularFile(config.anttBinPath)) {
    const out = runSubprocess([config.anttBinPath, "--version"]);
    if (out.exitCode === 0) {
      anttVersion = out.stdout.trim();
    }
    anttBinarySha256 = sha256File(config.anttBinPath);
  }

  let rattleBinarySha256: string | null = null;
  if (isRegularFile(config.rattleBinPath)) {
    rattleBinarySha256 = sha256File(config.rattleBinPath);
  } else if (isRegularFile(config.rattleRunBinPath)) {
    rattleBinarySha256 = sha256File(config.rattleRunBinPath);
  }

  const bazelAvailable = Boolean(Bun.which("bazel"));
  const dockerAvailable = Boolean(Bun.which("docker"));

  const skills = loadForkSkills(config, 256);
  const skillsAvailable: string[] = [];
  if (skills.rattle) skillsAvailable.push("rattle");
  if (skills.antt) skillsAvailable.push("antt");

  let mode: ToolchainStatus["mode"] = "unavailable";
  if (
    isRegularFile(config.rattleRunBinPath) ||
    isRegularFile(config.rattleBinPath) ||
    (config.rattleDockerImage &&
      OCI_IMAGE_REGEX.test(config.rattleDockerImage) &&
      dockerAvailable)
  ) {
    mode = "rattle_full";
  } else if (isRegularFile(config.anttBinPath)) {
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
    rattleRunPath: config.rattleRunBinPath,
    rattleDockerImage: config.rattleDockerImage,
    dockerAvailable,
    bazelAvailable,
    skillsAvailable,
    llmProvider: config.llmProvider,
    llmModel: config.llmModel,
    mode,
  };
}

/**
 * Resolves the exact command to run a full `.rt` proved build across:
 * 1. `rattle-run --proved` (e.g., prebuilt binary from `irhamuba/rattle-prebuilt` or `rattle-clad`)
 * 2. `bazel build` with `BUILD.bazel` and `rattle` binary
 * 3. `docker run --rm --platform linux/amd64` using `CLAD_DOCKER_IMAGE` (for Apple Silicon Macs)
 */
export function buildRattleProvedCommand(
  config: HarnessConfig,
  crateDir: string,
  options: { threads?: number } = {}
): {
  backend: RattleBuildResult["backend"];
  cmd: string[];
  cwd: string;
} {
  const absCrate = resolve(crateDir);
  const threads = Math.max(1, Math.min(64, Math.floor(options.threads ?? 4)));

  if (isRegularFile(config.rattleRunBinPath)) {
    return {
      backend: "rattle-run",
      cmd: [config.rattleRunBinPath, "--proved", "--threads", String(threads)],
      cwd: absCrate,
    };
  }

  if (
    isRegularFile(config.rattleBinPath) &&
    existsSync(join(absCrate, "BUILD.bazel")) &&
    Bun.which("bazel")
  ) {
    return {
      backend: "bazel",
      cmd: ["bazel", "build", "--nocache_test_results", "//..."],
      cwd: absCrate,
    };
  }

  if (config.rattleDockerImage && Bun.which("docker")) {
    if (!OCI_IMAGE_REGEX.test(config.rattleDockerImage)) {
      throw new Error(
        `Invalid CLAD_DOCKER_IMAGE "${config.rattleDockerImage}": must be a valid OCI image reference not starting with '-'.`
      );
    }
    if (absCrate.includes(",") || absCrate.includes("\0")) {
      throw new Error(
        `Crate path "${absCrate}" contains characters disallowed in Docker --mount specification.`
      );
    }
    return {
      backend: "docker",
      cmd: [
        "docker",
        "run",
        "--rm",
        "--network=none",
        "--cap-drop=ALL",
        "--security-opt=no-new-privileges",
        "--platform",
        "linux/amd64",
        "--mount",
        `type=bind,source=${absCrate},target=/work`,
        "-w",
        "/work",
        config.rattleDockerImage,
        "rattle-run",
        "--proved",
        "--threads",
        String(threads),
      ],
      cwd: absCrate,
    };
  }

  return { backend: "unavailable", cmd: [], cwd: absCrate };
}

/**
 * Executes a full `.rt` proved Rattle build using the configured native binary,
 * Bazel, or Docker bridge.
 */
export function runRattleProvedBuild(
  config: HarnessConfig,
  crateDir: string,
  options: { threads?: number } = {}
): RattleBuildResult {
  let plan;
  try {
    plan = buildRattleProvedCommand(config, crateDir, options);
  } catch (err) {
    return {
      backend: "unavailable",
      command: [],
      passed: false,
      exitCode: 2,
      diagnostics: [err instanceof Error ? err.message : String(err)],
      rawOutput: "",
    };
  }
  if (plan.backend === "unavailable") {
    return {
      backend: "unavailable",
      command: [],
      passed: false,
      exitCode: 127,
      diagnostics: [
        "No full Rattle backend configured. Set CLAD_RATTLE_RUN_BIN, CLAD_RATTLE_BIN (+ bazel), or CLAD_DOCKER_IMAGE.",
      ],
      rawOutput: "",
    };
  }

  const out = runSubprocess(plan.cmd, {
    cwd: plan.cwd,
    env: config.rattleBinPath ? { RATTLE_BIN: config.rattleBinPath } : {},
  });
  const combined = [out.stdout, out.stderr].filter(Boolean).join("\n").trim();
  const diagnostics = combined
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l.length > 0)
    .slice(0, 30);

  return {
    backend: plan.backend,
    command: plan.cmd,
    passed: out.exitCode === 0,
    exitCode: out.exitCode,
    diagnostics,
    rawOutput: combined,
  };
}

export function parseAnttCheckOutput(
  out: CommandOutput,
  allowHoles: boolean
): AnttCheckResult {
  const combined = [out.stdout, out.stderr].filter(Boolean).join("\n").trim();

  let admitted = 0;
  let rejected = 0;
  let holes = 0;

  for (const m of combined.matchAll(
    /(\d+)\s+declaration\(s\)\s+admitted,\s+(\d+)\s+rejected,\s+(\d+)\s+with holes/g
  )) {
    admitted += Number(m[1]);
    rejected += Number(m[2]);
    holes += Number(m[3]);
  }

  // Reject exit-0 axiom-tainted verdicts (`accepted:with-axioms` / `axiom(s)` summary lines)
  const hasAxiomVerdict =
    /\baccepted:with-axioms\b|\bwith\s+\d+\s+axiom/i.test(combined);

  const openGoals = combined
    .split("\n")
    .filter((l) =>
      /(?:^\s*(?:goal|error:|hole|⊢)|:\d+:\d+:\s*(?:goal|error|hole))/i.test(l)
    )
    .map((l) => l.trim());

  const diagnostics = combined
    .split("\n")
    .filter((l) => l.trim().length > 0 && !l.startsWith("antt: cache:"))
    .map((l) => l.trim());

  if (hasAxiomVerdict) {
    diagnostics.push("AnTT reported axioms in checked output (disallowed).");
  }

  const holesOk = allowHoles === true ? true : holes === 0;

  return {
    passed: out.exitCode === 0 && rejected === 0 && holesOk && !hasAxiomVerdict,
    exitCode: out.exitCode,
    admittedDeclarations: admitted,
    rejectedDeclarations: rejected,
    holesCount: holes,
    openGoals,
    diagnostics,
    rawOutput: combined,
  };
}

/**
 * Runs `antt check` against a file or directory.
 * Defaults to `--no-cache` and zero holes so cached/forged artifacts and
 * incomplete proofs are never trusted during verification.
 * Set `allowHoles: true` only for opt-in iterative proof development.
 */
export function runAnttCheck(
  config: HarnessConfig,
  targetPath: string,
  options: { noCache?: boolean; allowHoles?: boolean; cwd?: string } = {}
): AnttCheckResult {
  if (!isRegularFile(config.anttBinPath)) {
    return {
      passed: false,
      exitCode: 127,
      admittedDeclarations: 0,
      rejectedDeclarations: 0,
      holesCount: 0,
      openGoals: [],
      diagnostics: ["antt binary not found; set CLAD_ANTT_BIN or build rattle/antt"],
      rawOutput: "",
    };
  }

  const args = [config.anttBinPath, "check"];
  if (options.noCache !== false) {
    args.push("--no-cache");
  }
  if (options.allowHoles === true) {
    args.push("--allow-holes", "--goals");
  }
  args.push(resolve(targetPath));

  const out = runSubprocess(args, { cwd: options.cwd });
  return parseAnttCheckOutput(out, options.allowHoles === true);
}

export function runAnttInfoJson(
  config: HarnessConfig,
  targetSpec: string,
  options: { cwd?: string } = {}
): { ok: boolean; json: unknown; raw: string } {
  if (!isRegularFile(config.anttBinPath)) {
    return { ok: false, json: null, raw: "antt binary not found" };
  }
  if (!targetSpec || targetSpec.startsWith("-") || /[\r\n\0]/.test(targetSpec)) {
    return {
      ok: false,
      json: null,
      raw: "Invalid targetSpec: must be a non-empty file[:line:col] path not starting with '-'",
    };
  }
  const out = runSubprocess(
    [config.anttBinPath, "info", "--json", "--no-cache", targetSpec],
    { cwd: options.cwd }
  );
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
  if (!existsSync(resolve(dir))) return null;
  const out = runSubprocess(["git", "-C", resolve(dir), "rev-parse", "HEAD"]);
  return out.exitCode === 0 ? out.stdout.trim() : null;
}
