import { randomUUID } from "node:crypto";
import { existsSync, lstatSync, readdirSync, statSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import type { HarnessConfig } from "./config.ts";
import {
  runSpecMutationSuite,
  runSpecMutationSuiteAsync,
} from "./mutation.ts";
import {
  LOCK_FILENAME,
  loadSpecLockSafe,
  verifySpecLock,
} from "./spec-lock.ts";
import {
  buildRattleProvedCommand,
  getGitCommitSha,
  inspectToolchain,
  runAnttCheck,
  runRattleProvedBuild,
  scanCrateSecuritySurface,
} from "./toolchain.ts";
import type {
  MutationReport,
  SecurityReviewReport,
  TcbItem,
  VerificationReceipt,
} from "./types.ts";

function collectByExt(crateDir: string, exts: string[]): string[] {
  const absRoot = resolve(crateDir);
  const found: string[] = [];
  const walk = (dir: string) => {
    if (!existsSync(dir)) return;
    let entries: string[];
    try {
      entries = readdirSync(dir);
    } catch {
      return;
    }
    for (const entry of entries) {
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
      if (st.isDirectory()) walk(full);
      else if (st.isFile() && exts.some((e) => full.endsWith(e))) {
        found.push(full);
      }
    }
  };
  walk(absRoot);
  return found.sort();
}

export interface VerifyCrateOptions {
  requireSpecLock?: boolean;
  runMutationChecks?: boolean;
  maxMutants?: number;
  concurrency?: number;
  securityReview?: SecurityReviewReport | null;
}

function sanitizeMdInline(input: string): string {
  return input
    .replace(/[\r\n]+/g, " ")
    .replace(/[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/g, "")
    .replace(/`/g, "'")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

/**
 * Independent deterministic verifier:
 * 1. Verifies crate directory exists and checks cryptographic Spec-Lock (if present or required)
 * 2. Runs static anti-cheat + TCB surface scan
 * 3. Runs `antt check --no-cache` on all `.antt` specs/proofs (and full Rattle build when available)
 * 4. Optionally runs Spec Mutation Testing to measure Contract Coverage
 * 5. Emits an auditable VerificationReceipt with honest TCB disclosure
 */
export function verifyCrateAndBuildReceipt(
  config: HarnessConfig,
  crateDir: string,
  options: VerifyCrateOptions = {}
): VerificationReceipt {
  const absRoot = resolve(crateDir);
  const toolchain = inspectToolchain(config);
  const crateExists =
    existsSync(absRoot) &&
    (() => {
      try {
        return statSync(absRoot).isDirectory();
      } catch {
        return false;
      }
    })();

  if (!crateExists) {
    return {
      version: 1,
      receiptId: randomUUID(),
      timestamp: new Date().toISOString(),
      crateDir: absRoot,
      gitCommitSha: null,
      toolchain: {
        platform: toolchain.platform,
        forkSource: toolchain.forkSource,
        anttPath: toolchain.anttPath,
        anttVersion: toolchain.anttVersion,
        anttBinarySha256: toolchain.anttBinarySha256,
        rattlePath: toolchain.rattleRunPath ?? toolchain.rattlePath,
        rattleBinarySha256: toolchain.rattleBinarySha256,
        noCacheEnforced: true,
      },
      specLock: {
        present: false,
        verified: false,
        manifestHash: null,
        violations: [],
      },
      antiCheat: {
        passed: false,
        violations: [],
      },
      verification: {
        mode: toolchain.mode,
        checkedFiles: [],
        admittedDeclarations: 0,
        rejectedDeclarations: 0,
        holesCount: 0,
        exitCode: 2,
        diagnostics: [`Crate directory does not exist or is not a directory: ${absRoot}`],
      },
      mutationCoverage: null,
      tcbSurface: [],
      securityReview: options.securityReview ?? null,
      overallVerdict: "FAILED",
    };
  }

  const gitCommitSha = getGitCommitSha(absRoot);

  // 1. Spec-lock verification (fail closed on corrupt/tampered .clad-lock.json)
  const loadedLock = loadSpecLockSafe(absRoot);
  const manifest = loadedLock.manifest;
  let specLockPresent = loadedLock.present;
  let specLockVerified = false;
  let specLockViolations: VerificationReceipt["specLock"]["violations"] = [];

  if (manifest) {
    const res = verifySpecLock(absRoot, manifest);
    specLockVerified = res.verified;
    specLockViolations = res.violations;
  } else if (loadedLock.present) {
    specLockVerified = false;
    specLockViolations = [
      {
        code: "MANIFEST_TAMPERED",
        path: LOCK_FILENAME,
        detail: loadedLock.error ?? "Corrupt or invalid .clad-lock.json",
      },
    ];
  } else if (!options.requireSpecLock) {
    specLockVerified = true;
  }

  // 2. Anti-cheat + TCB surface scan
  const surface = scanCrateSecuritySurface(absRoot);
  const antiCheatPassed = surface.antiCheatViolations.length === 0;

  const tcbItems: TcbItem[] = [...surface.tcbItems];
  tcbItems.push({
    category: "unverified_frontend",
    detail:
      "Upstream Rattle source-to-MIR frontend and AnTT kernel are part of the trusted computing base (not yet independently audited).",
  });

  // 3. Deterministic verification with --no-cache (full Rattle build when available + AnTT check)
  const anttFiles = collectByExt(absRoot, [".antt"]);
  const rtFiles = collectByExt(absRoot, [".rt", ".rs"]);
  let totalAdmitted = 0;
  let totalRejected = 0;
  let totalHoles = 0;
  let worstExitCode = 0;
  const allDiagnostics: string[] = [];
  const checkedFiles: string[] = [];

  if (toolchain.mode !== "unavailable") {
    for (const file of anttFiles) {
      const check = runAnttCheck(config, file, {
        noCache: true,
        cwd: absRoot,
      });
      checkedFiles.push(relative(absRoot, file));
      totalAdmitted += check.admittedDeclarations;
      totalRejected += check.rejectedDeclarations;
      totalHoles += check.holesCount;
      if (check.exitCode !== 0 && worstExitCode === 0) {
        worstExitCode = check.exitCode;
      }
      if (!check.passed) {
        if (worstExitCode === 0) worstExitCode = 1;
        allDiagnostics.push(
          `${relative(absRoot, file)}: ${check.diagnostics.join(" | ")}`
        );
      }
    }

    if (rtFiles.length > 0) {
      let rattleBackend: string = "unavailable";
      try {
        rattleBackend = buildRattleProvedCommand(config, absRoot).backend;
      } catch (err) {
        if (worstExitCode === 0) worstExitCode = 2;
        allDiagnostics.push(err instanceof Error ? err.message : String(err));
      }
      if (rattleBackend !== "unavailable") {
        const build = runRattleProvedBuild(config, absRoot);
        checkedFiles.push(...rtFiles.map((f) => relative(absRoot, f)));
        if (!build.passed) {
          if (worstExitCode === 0) worstExitCode = build.exitCode;
          allDiagnostics.push(
            `rattle (${build.backend}): ${build.diagnostics.join(" | ")}`
          );
        }
      } else {
        tcbItems.push({
          category: "unverified_frontend",
          detail: `${rtFiles.length} .rt/.rs source file(s) present, verified in antt_only mode. Configure CLAD_RATTLE_RUN_BIN, CLAD_RATTLE_BIN (+ bazel), or CLAD_DOCKER_IMAGE for full proved compilation.`,
        });
      }
    }

    if (checkedFiles.length === 0) {
      if (worstExitCode === 0) worstExitCode = 1;
      allDiagnostics.push(
        rtFiles.length > 0
          ? `Crate contains ${rtFiles.length} .rt/.rs file(s) and 0 .antt files, and no full Rattle backend is configured (nothing was verified).`
          : "No verifiable .antt or .rt/.rs targets found in crate."
      );
    } else if (anttFiles.length > 0 && rtFiles.length === 0 && totalAdmitted === 0 && worstExitCode === 0) {
      worstExitCode = 1;
      allDiagnostics.push(
        "0 AnTT declarations were admitted (empty or unverified .antt files)."
      );
    }
  } else {
    worstExitCode = 127;
    allDiagnostics.push("No AnTT or Rattle toolchain available.");
  }

  // 4. Optional Spec Mutation Testing (Contract Coverage Score)
  let mutationCoverage: MutationReport | null = null;
  if (
    options.runMutationChecks &&
    toolchain.mode !== "unavailable" &&
    worstExitCode === 0 &&
    totalRejected === 0 &&
    totalHoles === 0
  ) {
    mutationCoverage = runSpecMutationSuite(config, absRoot, {
      maxMutants: options.maxMutants,
    });
    if (mutationCoverage.status === "NO_MUTANTS") {
      tcbItems.push({
        category: "mutation_inconclusive",
        detail:
          "Spec Mutation Testing generated 0 candidate implementation mutants (NO_MUTANTS / INCONCLUSIVE); contract strength was not measured.",
      });
    } else if (mutationCoverage.truncated) {
      tcbItems.push({
        category: "mutation_inconclusive",
        detail: `Spec Mutation Testing capped at ${mutationCoverage.totalMutants} of ${mutationCoverage.totalCandidatesBeforeCap} candidate mutants; increase --max for full coverage.`,
      });
    }
  }

  const securityReview = options.securityReview ?? null;

  // 5. Compute overall verdict (fail closed on BASELINE_FAILED or mutation runner errors)
  const mutationFailed =
    mutationCoverage !== null &&
    (mutationCoverage.status === "BASELINE_FAILED" ||
      (mutationCoverage.errors > 0 && mutationCoverage.survived === 0));

  let overallVerdict: VerificationReceipt["overallVerdict"];
  if (toolchain.mode === "unavailable") {
    overallVerdict = "BLOCKED";
  } else if (
    (options.requireSpecLock && !specLockPresent) ||
    !specLockVerified ||
    !antiCheatPassed ||
    worstExitCode !== 0 ||
    totalRejected > 0 ||
    totalHoles > 0 ||
    mutationFailed ||
    (securityReview !== null && !securityReview.passed)
  ) {
    overallVerdict = "FAILED";
  } else if (
    mutationCoverage !== null &&
    (mutationCoverage.survived > 0 ||
      mutationCoverage.status === "WEAK_SPEC_DETECTED")
  ) {
    overallVerdict = "WEAK_SPEC";
  } else if (tcbItems.length > 0) {
    overallVerdict = "VERIFIED_WITH_TCB_NOTES";
  } else {
    overallVerdict = "VERIFIED";
  }

  return {
    version: 1,
    receiptId: randomUUID(),
    timestamp: new Date().toISOString(),
    crateDir: absRoot,
    gitCommitSha,
    toolchain: {
      platform: toolchain.platform,
      forkSource: toolchain.forkSource,
      anttPath: toolchain.anttPath,
      anttVersion: toolchain.anttVersion,
      anttBinarySha256: toolchain.anttBinarySha256,
      rattlePath: toolchain.rattleRunPath ?? toolchain.rattlePath,
      rattleBinarySha256: toolchain.rattleBinarySha256,
      noCacheEnforced: true,
    },
    specLock: {
      present: specLockPresent,
      verified: specLockVerified,
      manifestHash: manifest?.manifestHash ?? null,
      violations: specLockViolations,
    },
    antiCheat: {
      passed: antiCheatPassed,
      violations: surface.antiCheatViolations,
    },
    verification: {
      mode: toolchain.mode,
      checkedFiles,
      admittedDeclarations: totalAdmitted,
      rejectedDeclarations: totalRejected,
      holesCount: totalHoles,
      exitCode: worstExitCode,
      diagnostics: allDiagnostics,
    },
    mutationCoverage,
    tcbSurface: tcbItems,
    securityReview,
    overallVerdict,
  };
}

/**
 * Async variant of `verifyCrateAndBuildReceipt` that executes Spec Mutation Testing
 * in parallel across worker sandboxes (`concurrency`, default 4).
 */
export async function verifyCrateAndBuildReceiptAsync(
  config: HarnessConfig,
  crateDir: string,
  options: VerifyCrateOptions = {}
): Promise<VerificationReceipt> {
  const base = verifyCrateAndBuildReceipt(config, crateDir, {
    ...options,
    runMutationChecks: false,
  });

  if (
    !options.runMutationChecks ||
    base.verification.mode === "unavailable" ||
    base.verification.exitCode !== 0 ||
    base.verification.rejectedDeclarations > 0 ||
    base.verification.holesCount > 0 ||
    base.overallVerdict === "FAILED" ||
    base.overallVerdict === "BLOCKED"
  ) {
    return base;
  }

  const mutationCoverage = await runSpecMutationSuiteAsync(config, crateDir, {
    maxMutants: options.maxMutants,
    concurrency: options.concurrency,
  });

  const tcbSurface = [...base.tcbSurface];
  if (mutationCoverage.status === "NO_MUTANTS") {
    tcbSurface.push({
      category: "mutation_inconclusive",
      detail:
        "Spec Mutation Testing generated 0 candidate implementation mutants (NO_MUTANTS / INCONCLUSIVE); contract strength was not measured.",
    });
  } else if (mutationCoverage.truncated) {
    tcbSurface.push({
      category: "mutation_inconclusive",
      detail: `Spec Mutation Testing capped at ${mutationCoverage.totalMutants} of ${mutationCoverage.totalCandidatesBeforeCap} candidate mutants; increase --max for full coverage.`,
    });
  }

  let overallVerdict: VerificationReceipt["overallVerdict"] = base.overallVerdict;
  if (
    mutationCoverage.status === "BASELINE_FAILED" ||
    (mutationCoverage.errors > 0 && mutationCoverage.survived === 0)
  ) {
    overallVerdict = "FAILED";
  } else if (
    mutationCoverage.survived > 0 ||
    mutationCoverage.status === "WEAK_SPEC_DETECTED"
  ) {
    overallVerdict = "WEAK_SPEC";
  } else if (overallVerdict === "VERIFIED" && tcbSurface.length > 0) {
    overallVerdict = "VERIFIED_WITH_TCB_NOTES";
  }

  return {
    ...base,
    tcbSurface,
    mutationCoverage,
    overallVerdict,
  };
}

export function formatReceiptMarkdown(receipt: VerificationReceipt): string {
  const s = sanitizeMdInline;
  const lines: string[] = [
    `# clad — Verification & TCB Audit Receipt`,
    ``,
    `- **Verdict:** \`${s(receipt.overallVerdict)}\``,
    `- **Receipt ID:** \`${s(receipt.receiptId)}\``,
    `- **Timestamp:** ${s(receipt.timestamp)}`,
    `- **Crate:** \`${s(receipt.crateDir)}\``,
    `- **Git Commit:** \`${s(receipt.gitCommitSha ?? "uncommitted")}\``,
    `- **Backend Source:** \`${s(receipt.toolchain.forkSource)}\` (\`${s(receipt.verification.mode)}\`, \`--no-cache\` enforced: ${receipt.toolchain.noCacheEnforced})`,
    ``,
    `## 1. Proof Verification`,
    `- **Checked files:** ${receipt.verification.checkedFiles.length}`,
    `- **Admitted declarations:** ${receipt.verification.admittedDeclarations}`,
    `- **Rejected declarations:** ${receipt.verification.rejectedDeclarations}`,
    `- **Open holes:** ${receipt.verification.holesCount}`,
  ];

  if (receipt.verification.diagnostics.length > 0) {
    lines.push(``, `### Diagnostics`);
    for (const d of receipt.verification.diagnostics) {
      lines.push(`- ${s(d)}`);
    }
  }

  lines.push(
    ``,
    `## 2. Spec-Lock & Anti-Cheat Integrity`,
    `- **Spec-Lock present:** ${receipt.specLock.present}`,
    `- **Spec-Lock verified:** ${receipt.specLock.verified}`,
    `- **Manifest SHA-256:** \`${s(receipt.specLock.manifestHash ?? "none")}\``,
    `- **Anti-cheat passed:** ${receipt.antiCheat.passed}`
  );

  for (const v of receipt.specLock.violations) {
    lines.push(
      `- **Spec-Lock Violation [${s(v.code)}]** \`${s(v.path)}\`: ${s(v.detail)}`
    );
  }
  for (const v of receipt.antiCheat.violations) {
    lines.push(
      `- **Anti-Cheat Violation [${s(v.rule)}]** \`${s(v.file)}:${v.line}\`: \`${s(v.snippet)}\``
    );
  }

  if (receipt.mutationCoverage) {
    const mc = receipt.mutationCoverage;
    const pct =
      mc.mutationScore === null
        ? "N/A"
        : `${(mc.mutationScore * 100).toFixed(1)}%`;
    lines.push(
      ``,
      `## 3. Spec Mutation Coverage (Contract Strength)`,
      `- **Status:** \`${s(mc.status)}\``,
      `- **Mutation Score:** **${pct}** (${mc.killed} killed / ${mc.totalMutants} total, ${mc.survived} survived, ${mc.errors} errors)`,
      `- **Passed:** ${mc.passed}`
    );
    if (mc.status === "NO_MUTANTS") {
      lines.push(
        `- **INCONCLUSIVE:** 0 candidate implementation mutants were generated; contract strength was not measured.`
      );
    }
    for (const m of mc.results.filter((r) => r.status === "survived")) {
      lines.push(
        `- **WEAK CONTRACT [${s(m.id)} / ${s(m.operator)}]** \`${s(m.file)}:${m.line}\`: \`${s(m.originalLine)}\` → \`${s(m.mutatedLine)}\` still passed verification!`
      );
    }
  }

  lines.push(``, `## 4. Trusted Computing Base (TCB) Surface`);
  for (const item of receipt.tcbSurface) {
    const loc = item.file
      ? ` (\`${s(item.file)}${item.line ? `:${item.line}` : ""}\`)`
      : "";
    lines.push(`- **[${s(item.category)}]**${loc}: ${s(item.detail)}`);
  }

  if (receipt.securityReview) {
    lines.push(
      ``,
      `## 5. System-Level Security Review`,
      `- **Reviewer:** \`${s(receipt.securityReview.reviewerModel)}\``,
      `- **Passed:** ${receipt.securityReview.passed}`,
      `- **Summary:** ${s(receipt.securityReview.summary)}`
    );
    for (const f of receipt.securityReview.findings) {
      lines.push(
        `- **[${s(f.severity.toUpperCase())} / ${s(f.category)}]** \`${s(f.location)}\`: ${s(f.summary)} — *Fix:* ${s(f.recommendation)}`
      );
    }
  }

  return lines.join("\n") + "\n";
}
