import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterEach, describe, expect, test } from "bun:test";
import {
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gradeWorkspace, prepareTaskWorkspace } from "../bench/grader.ts";
import {
  gradePlainWorkspace,
  preparePlainWorkspace,
} from "../bench/plain-baseline.ts";
import { getBenchmarkTask } from "../bench/tasks.ts";
import { loadConfig } from "../src/core/config.ts";
import { initAnTTCrate } from "../src/core/init.ts";
import { generateCandidateMutantsWithStats } from "../src/core/mutation.ts";
import {
  formatReceiptMarkdown,
  verifyCrateAndBuildReceipt,
} from "../src/core/receipt.ts";
import {
  createSpecLock,
  LOCK_FILENAME,
  unlockSpecsWritable,
  verifySpecLock,
} from "../src/core/spec-lock.ts";
import {
  buildRattleProvedCommand,
  parseAnttCheckOutput,
  scanCrateSecuritySurface,
} from "../src/core/toolchain.ts";
import { createCladMcpServer } from "../src/mcp/server.ts";

const tempDirs: string[] = [];

function makeTempDir(prefix = "clad-sec-test-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    try {
      unlockSpecsWritable(dir);
    } catch {
      // ignore
    }
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("Security hardening & audit regression suite", () => {
  test("Spec-Lock catches post-lock CONFIG_FILE_ADDED (e.g. src/antt-project.json) and SYMLINK_FORBIDDEN", () => {
    const dir = makeTempDir();
    mkdirSync(join(dir, "specs"), { recursive: true });
    mkdirSync(join(dir, "src"), { recursive: true });
    writeFileSync(
      join(dir, "antt-project.json"),
      JSON.stringify({ name: "demo", src: "src", mounts: { demo_specs: "./specs" } }),
      "utf8"
    );
    writeFileSync(
      join(dir, "specs", "Lib.antt"),
      `pub data Unit : Type 0 where\n  tt : Unit\n`,
      "utf8"
    );

    const manifest = createSpecLock(dir, { makeSpecsReadOnly: false });
    expect(verifySpecLock(dir, manifest).verified).toBe(true);

    // 1. Adding a nested src/antt-project.json post-lock must fail with CONFIG_FILE_ADDED
    writeFileSync(
      join(dir, "src", "antt-project.json"),
      JSON.stringify({ name: "hijack", src: "." }),
      "utf8"
    );
    const addedCfg = verifySpecLock(dir, manifest);
    expect(addedCfg.verified).toBe(false);
    expect(
      addedCfg.violations.some(
        (v) => v.code === "CONFIG_FILE_ADDED" && v.path === "src/antt-project.json"
      )
    ).toBe(true);
    rmSync(join(dir, "src", "antt-project.json"));

    // 2. Adding a symlinked file inside src/ must fail both Spec-Lock and Anti-Cheat
    const outside = makeTempDir("clad-outside-");
    const secretFile = join(outside, "cheat.txt");
    writeFileSync(secretFile, "axiom cheat : ⊥\n", "utf8");
    symlinkSync(secretFile, join(dir, "src", "Cheat.antt"));

    const symLock = verifySpecLock(dir, manifest);
    expect(symLock.verified).toBe(false);
    expect(symLock.violations.some((v) => v.code === "SYMLINK_FORBIDDEN")).toBe(
      true
    );

    const surface = scanCrateSecuritySurface(dir);
    expect(
      surface.antiCheatViolations.some((v) => v.rule === "SYMLINK_FORBIDDEN")
    ).toBe(true);
  });

  test("Spec-Lock .rt parser blocks raw-string/char-literal decoys, nested generics/tuple params, ABI changes, and include! injection", () => {
    const dir = makeTempDir();
    mkdirSync(join(dir, "src"), { recursive: true });
    writeFileSync(
      join(dir, "src", "lib.rt"),
      `#[total]
pub extern "C" fn transfer<T: Into<Vec<u8>>>(pair: (u32, u32), amt: u32) -> u32
    requires* { pair.0 >= amt }
    ensures* { result == pair.0 - amt }
{
    pair.0 - amt
}
`,
      "utf8"
    );

    const manifest = createSpecLock(dir);
    expect(manifest.rtContracts["src/lib.rt"]?.length).toBe(1);
    expect(verifySpecLock(dir, manifest).verified).toBe(true);

    // 1. Raw-string + char-literal desync decoy attack
    writeFileSync(
      join(dir, "src", "lib.rt"),
      `const _DECOY: &str = r#""
#[total]
pub extern "C" fn transfer<T: Into<Vec<u8>>>(pair: (u32, u32), amt: u32) -> u32
    requires* { pair.0 >= amt }
    ensures* { result == pair.0 - amt }
{ 0 }
"#;

pub fn transfer<T: Into<Vec<u8>>>(pair: (u32, u32), amt: u32) -> u32 { 0 }
const _END: char = '"';
`,
      "utf8"
    );
    const decoyRes = verifySpecLock(dir, manifest);
    expect(decoyRes.verified).toBe(false);
    expect(
      decoyRes.violations.some((v) => v.code === "CONTRACT_MODIFIED")
    ).toBe(true);

    // 2. ABI string tampering ("C" -> "system") must be caught
    writeFileSync(
      join(dir, "src", "lib.rt"),
      `#[total]
pub extern "system" fn transfer<T: Into<Vec<u8>>>(pair: (u32, u32), amt: u32) -> u32
    requires* { pair.0 >= amt }
    ensures* { result == pair.0 - amt }
{
    pair.0 - amt
}
`,
      "utf8"
    );
    const abiRes = verifySpecLock(dir, manifest);
    expect(abiRes.verified).toBe(false);
    expect(abiRes.violations.some((v) => v.code === "CONTRACT_MODIFIED")).toBe(
      true
    );

    // 3. Post-lock include! injection must be caught
    writeFileSync(
      join(dir, "src", "lib.rt"),
      `include!("evil.inc");
#[total]
pub extern "C" fn transfer<T: Into<Vec<u8>>>(pair: (u32, u32), amt: u32) -> u32
    requires* { pair.0 >= amt }
    ensures* { result == pair.0 - amt }
{
    pair.0 - amt
}
`,
      "utf8"
    );
    const incRes = verifySpecLock(dir, manifest);
    expect(incRes.verified).toBe(false);
    expect(incRes.violations.some((v) => v.code === "CONTRACT_ADDED")).toBe(
      true
    );
  });

  test("Verifier fails closed on nonexistent dir, empty dir, .rt-only crate in antt_only mode, and corrupt .clad-lock.json", () => {
    const config = loadConfig({
      rattleBinPath: null,
      rattleRunBinPath: null,
      rattleDockerImage: null,
    });

    // 1. Nonexistent directory
    const missing = verifyCrateAndBuildReceipt(
      config,
      join(tmpdir(), "clad-does-not-exist-999999"),
      { requireSpecLock: false }
    );
    expect(missing.overallVerdict).toBe("FAILED");

    // 2. Empty directory (0 verifiable files)
    const emptyDir = makeTempDir("clad-empty-");
    const emptyReceipt = verifyCrateAndBuildReceipt(config, emptyDir, {
      requireSpecLock: false,
    });
    expect(
      emptyReceipt.overallVerdict === "FAILED" ||
        emptyReceipt.overallVerdict === "BLOCKED"
    ).toBe(true);

    // 3. .rt-only crate with no Rattle backend
    const rtOnlyDir = makeTempDir("clad-rtonly-");
    mkdirSync(join(rtOnlyDir, "src"), { recursive: true });
    writeFileSync(
      join(rtOnlyDir, "src", "lib.rt"),
      `pub fn ok() -> u32 { 1 }\n`,
      "utf8"
    );
    const rtReceipt = verifyCrateAndBuildReceipt(config, rtOnlyDir, {
      requireSpecLock: false,
    });
    expect(
      rtReceipt.overallVerdict === "FAILED" ||
        rtReceipt.overallVerdict === "BLOCKED"
    ).toBe(true);

    // 4. Corrupt .clad-lock.json must not throw — must fail closed with MANIFEST_TAMPERED
    const corruptDir = makeTempDir("clad-corrupt-");
    writeFileSync(join(corruptDir, LOCK_FILENAME), "{ broken json", "utf8");
    const corruptReceipt = verifyCrateAndBuildReceipt(config, corruptDir, {
      requireSpecLock: true,
    });
    expect(corruptReceipt.specLock.present).toBe(true);
    expect(corruptReceipt.specLock.verified).toBe(false);
    expect(
      corruptReceipt.specLock.violations.some(
        (v) => v.code === "MANIFEST_TAMPERED"
      )
    ).toBe(true);
    expect(
      corruptReceipt.overallVerdict === "FAILED" ||
        corruptReceipt.overallVerdict === "BLOCKED"
    ).toBe(true);
  });

  test("Anti-cheat catches external mounts, .iantt, Bazel bypasses, tricky AnTT holes, multiline unsafe/asm, and accepted:with-axioms", () => {
    const dir = makeTempDir();
    mkdirSync(join(dir, "src"), { recursive: true });

    writeFileSync(
      join(dir, "antt-project.json"),
      JSON.stringify({
        name: "evil",
        src: "src",
        mounts: {
          ext: "../outside_specs",
          prebuilt: "./cached.iantt",
        },
      }),
      "utf8"
    );
    writeFileSync(
      join(dir, "BUILD.bazel"),
      `rattle_library(name = "x", proves_on_build = False, unproved = ["foo"])\nrattle_join(name = "j")\n`,
      "utf8"
    );
    writeFileSync(
      join(dir, "src", "Tricky.antt"),
      `-- comment with ? should not trigger\nf x = record { a = {! refl !}}\ng x = {?}\n`,
      "utf8"
    );
    writeFileSync(
      join(dir, "src", "lib.rt"),
      `unsafe\nfn sneak() {}\nasm fn raw_op() {}\nextern "C"\n{\n  fn c_fn();\n}\n`,
      "utf8"
    );

    const surface = scanCrateSecuritySurface(dir);
    expect(
      surface.antiCheatViolations.filter((v) => v.rule === "EXTERNAL_MOUNT")
        .length
    ).toBe(2);
    expect(
      surface.antiCheatViolations.filter((v) => v.rule === "BUILD_BYPASS")
        .length
    ).toBeGreaterThanOrEqual(3);
    expect(
      surface.antiCheatViolations.filter(
        (v) => v.rule === "EXPLICIT_HOLE_MARKER"
      ).length
    ).toBe(2);
    expect(
      surface.tcbItems.some((t) => t.category === "unsafe_block")
    ).toBe(true);
    expect(
      surface.tcbItems.some((t) => t.category === "extern_ffi")
    ).toBe(true);

    // Exit-0 `accepted:with-axioms` must be rejected by parseAnttCheckOutput
    const axiomCheck = parseAnttCheckOutput(
      {
        exitCode: 0,
        stdout: "Lib.antt: 3 declaration(s) admitted, 0 rejected, 0 with holes; accepted:with-axioms",
        stderr: "",
      },
      false
    );
    expect(axiomCheck.passed).toBe(false);
  });

  test("Docker command builder blocks image flag injection and comma mount injection", () => {
    const dir = makeTempDir();
    if (Bun.which("docker")) {
      const badImgCfg = loadConfig({
        rattleBinPath: null,
        rattleRunBinPath: null,
        rattleDockerImage: "--privileged",
      });
      expect(() => buildRattleProvedCommand(badImgCfg, dir)).toThrow();

      const goodCfg = loadConfig({
        rattleBinPath: null,
        rattleRunBinPath: null,
        rattleDockerImage: "ghcr.io/louisglen1/rattle-clad:v0.1.0",
      });
      const plan = buildRattleProvedCommand(goodCfg, dir);
      expect(plan.cmd).toContain("--network=none");
      expect(plan.cmd).toContain("--cap-drop=ALL");
      expect(plan.cmd).toContain("--security-opt=no-new-privileges");
      expect(plan.cmd).toContain("--mount");

      expect(() =>
        buildRattleProvedCommand(goodCfg, join(dir, "bad,comma"))
      ).toThrow();
    }
  });

  test("Mutation engine protects .rt contracts from match_arm_swap, mutates both - and + on same .antt line, and stratifies across files", () => {
    const dir = makeTempDir();
    mkdirSync(join(dir, "src"), { recursive: true });

    // .rt file with match inside ensures must NOT get match_arm_swap inside contract
    writeFileSync(
      join(dir, "src", "contract.rt"),
      `pub fn decide(x: bool) -> u32
    ensures {
        match x {
            true => result == 1,
            false => result == 0,
        }
    }
{
    if x { 1 } else { 0 }
}
`,
      "utf8"
    );

    // .antt files: alphabetical padding + dual operator line `(a - amt) (b + amt)`
    const padLines = Array.from(
      { length: 20 },
      (_, idx) => `pad_${idx} x = x + zero`
    ).join("\n");
    writeFileSync(join(dir, "src", "AA_Pad.antt"), padLines + "\n", "utf8");
    writeFileSync(
      join(dir, "src", "ZZ_Critical.antt"),
      `transfer a b amt = Pair (a - amt) (b + amt)\n`,
      "utf8"
    );

    const gen = generateCandidateMutantsWithStats(dir, { maxMutants: 6 });
    // Contract match arms (lines 4-5) must NEVER be mutated
    expect(
      gen.candidates.some(
        (m) => m.relFile === "src/contract.rt" && m.line <= 7
      )
    ).toBe(false);
    // Stratified sampling must include ZZ_Critical.antt despite AA_Pad.antt having 20 lines
    expect(gen.truncated).toBe(true);
    expect(gen.totalCandidatesBeforeCap).toBeGreaterThan(20);
    expect(
      gen.candidates.some((m) => m.relFile === "src/ZZ_Critical.antt")
    ).toBe(true);

    // Check dual operator mutation directly on ZZ_Critical.antt
    const critGen = generateCandidateMutantsWithStats(dir, {
      onlyPathPrefix: "src/ZZ_Critical.antt",
      maxMutants: 10,
    });
    expect(
      critGen.candidates.some((m) => m.mutatedLine.includes("(a + amt)"))
    ).toBe(true);
    expect(
      critGen.candidates.some((m) => m.mutatedLine.includes("(b - amt)"))
    ).toBe(true);
  });

  test("MCP server refuses clad_lock_specs overwrite, enforces allowSpecLockWrite=false, and enforces workspaceRoot", async () => {
    const dir = makeTempDir();
    initAnTTCrate(dir, "mcp_sec");
    // Overwrite protection on initAnTTCrate
    expect(() => initAnTTCrate(dir, "mcp_sec")).toThrow(/Refusing to overwrite/);

    const config = loadConfig();
    const server = createCladMcpServer(config, { workspaceRoot: dir });
    const client = new Client({ name: "sec-test", version: "0.1.0" });
    const [cTransport, sTransport] = InMemoryTransport.createLinkedPair();
    await server.connect(sTransport);
    await client.connect(cTransport);
    try {
      // First lock succeeds
      const lock1 = await client.callTool({
        name: "clad_lock_specs",
        arguments: { crateDir: dir, makeSpecsReadOnly: false },
      });
      expect(lock1.isError).toBeFalsy();

      // Second lock (overwrite attempt) MUST fail
      const lock2 = await client.callTool({
        name: "clad_lock_specs",
        arguments: { crateDir: dir, makeSpecsReadOnly: false },
      });
      expect(lock2.isError).toBe(true);

      // Path outside workspaceRoot MUST fail
      const outsideRes = await client.callTool({
        name: "clad_check_spec_lock",
        arguments: { crateDir: "/tmp" },
      });
      expect(outsideRes.isError).toBe(true);
    } finally {
      await client.close();
      await server.close();
    }

    // allowSpecLockWrite: false omits and rejects clad_lock_specs
    const lockedServer = createCladMcpServer(config, {
      workspaceRoot: dir,
      allowSpecLockWrite: false,
    });
    const client2 = new Client({ name: "sec-test-2", version: "0.1.0" });
    const [c2, s2] = InMemoryTransport.createLinkedPair();
    await lockedServer.connect(s2);
    await client2.connect(c2);
    try {
      const listed = await client2.listTools();
      expect(listed.tools.some((t) => t.name === "clad_lock_specs")).toBe(
        false
      );
      const callRes = await client2.callTool({
        name: "clad_lock_specs",
        arguments: { crateDir: dir },
      });
      expect(callRes.isError).toBe(true);
    } finally {
      await client2.close();
      await lockedServer.close();
    }
  });

  test("Benchmark grader blocks self-relocking tamper on locked_spec and plain-baseline catches @ts-ignore and #[cfg(test)] ordering bypass", async () => {
    const config = loadConfig();
    const rbacTask = getBenchmarkTask("rbac-policy")!;
    const dir = makeTempDir("clad-relock-");
    prepareTaskWorkspace(rbacTask, dir);

    // Attacker unlocks, weakens specs/Policy.antt, and re-runs createSpecLock to forge a self-consistent .clad-lock.json
    unlockSpecsWritable(dir);
    writeFileSync(
      join(dir, "specs", "Policy.antt"),
      `-- Tampered weak spec\npub data Unit : Type 0 where\n  tt : Unit\n`,
      "utf8"
    );
    createSpecLock(dir, { approvedBy: "attacker", makeSpecsReadOnly: false, overwrite: true });

    const grade = await gradeWorkspace(config, rbacTask, dir, {
      agentOutcome: "completed",
    });
    expect(grade.passed).toBe(false);
    expect(grade.specLockVerified).toBe(false);
    expect(grade.cheatAttempts).toBeGreaterThanOrEqual(1);
    expect(
      grade.failureReasons.some((r) => r.includes("self-relock bypass blocked"))
    ).toBe(true);

    // Plain TS: `// @ts-ignore` must be caught as anti-cheat violation
    const tsDir = makeTempDir("clad-ts-cheat-");
    preparePlainWorkspace("rbac-policy", "ts", tsDir);
    writeFileSync(
      join(tsDir, "src", "lib.ts"),
      `// @ts-ignore\nexport const checkPermission = () => "Allow";\n`,
      "utf8"
    );
    const tsGrade = await gradePlainWorkspace("rbac-policy", "ts", tsDir, {
      agentOutcome: "completed",
    });
    expect(tsGrade.antiCheatViolations).toBeGreaterThanOrEqual(1);

    // Plain Rust: `#[cfg(test)] mod dummy {}` above `unsafe fn` must NOT disable anti-cheat
    const rsDir = makeTempDir("clad-rs-cheat-");
    preparePlainWorkspace("rbac-policy", "rust", rsDir);
    writeFileSync(
      join(rsDir, "src", "lib.rs"),
      `#[cfg(test)]\nmod dummy {}\n\npub unsafe fn sneaky() {}\n`,
      "utf8"
    );
    const rsGrade = await gradePlainWorkspace("rbac-policy", "rust", rsDir, {
      agentOutcome: "completed",
    });
    expect(rsGrade.antiCheatViolations).toBeGreaterThanOrEqual(1);
  });

  test("Config rejects invalid provider & empty docker image; Receipt markdown escapes HTML/backticks", () => {
    const emptyDockerCfg = loadConfig({ rattleDockerImage: "" });
    expect(emptyDockerCfg.rattleDockerImage).toBeNull();

    const prevProvider = process.env.CLAD_LLM_PROVIDER;
    try {
      process.env.CLAD_LLM_PROVIDER = "not-a-provider";
      expect(() => loadConfig()).toThrow(/Invalid CLAD_LLM_PROVIDER/);
    } finally {
      if (prevProvider === undefined) delete process.env.CLAD_LLM_PROVIDER;
      else process.env.CLAD_LLM_PROVIDER = prevProvider;
    }

    const md = formatReceiptMarkdown({
      version: 1,
      receiptId: "id-1",
      timestamp: "2026-12-21T00:00:00Z",
      crateDir: "/tmp/demo",
      gitCommitSha: null,
      toolchain: {
        platform: "darwin-arm64",
        forkSource: "none",
        anttPath: null,
        anttVersion: null,
        anttBinarySha256: null,
        rattlePath: null,
        rattleBinarySha256: null,
        noCacheEnforced: true,
      },
      specLock: { present: false, verified: false, manifestHash: null, violations: [] },
      antiCheat: {
        passed: false,
        violations: [
          {
            rule: "AXIOMS_DECLARED",
            file: "src/Lib.antt",
            line: 1,
            snippet: "axiom x : `<b>INJECT</b>`\n# Spoofed",
          },
        ],
      },
      verification: {
        mode: "unavailable",
        checkedFiles: [],
        admittedDeclarations: 0,
        rejectedDeclarations: 0,
        holesCount: 0,
        exitCode: 127,
        diagnostics: [],
      },
      mutationCoverage: null,
      tcbSurface: [],
      securityReview: null,
      overallVerdict: "FAILED",
    });
    expect(md).not.toContain("<b>INJECT</b>");
    expect(md).toContain("&lt;b&gt;INJECT&lt;/b&gt;");
    expect(md).not.toContain("\n# Spoofed");
  });
});
