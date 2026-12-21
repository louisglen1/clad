import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig } from "../src/core/config.ts";
import {
  inspectToolchain,
  runAnttCheck,
  runAnttInfoJson,
  scanCrateSecuritySurface,
} from "../src/core/toolchain.ts";

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "rattle-toolchain-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("Toolchain anti-cheat & live AnTT verification", () => {
  test("detects proof bypasses and surfaces TCB items accurately", () => {
    const dir = makeTempDir();
    mkdirSync(join(dir, "src"), { recursive: true });
    mkdirSync(join(dir, "proofs"), { recursive: true });

    writeFileSync(
      join(dir, "BUILD.bazel"),
      `rattle_library(name = "bad", proved = False)\n`,
      "utf8"
    );
    writeFileSync(
      join(dir, "src", "lib.rt"),
      `#![dialect(Rust)]\nextern "C" { fn raw_c(); }\npub fn f() { unsafe { raw_c(); } }\n`,
      "utf8"
    );
    writeFileSync(
      join(dir, "proofs", "Lib.antt"),
      `axiom cheat : Type 0\n`,
      "utf8"
    );

    const surface = scanCrateSecuritySurface(dir);
    expect(
      surface.antiCheatViolations.some((v) => v.rule === "PROVED_FALSE")
    ).toBe(true);
    expect(
      surface.antiCheatViolations.some((v) => v.rule === "AXIOMS_DECLARED")
    ).toBe(true);
    expect(surface.tcbItems.some((t) => t.category === "extern_ffi")).toBe(
      true
    );
    expect(surface.tcbItems.some((t) => t.category === "unsafe_block")).toBe(
      true
    );
    expect(surface.tcbItems.some((t) => t.category === "rust_dialect")).toBe(
      true
    );
  });

  test("catches multiline proved=False, unsafe fn, named holes, malformed antt-project.json, and info flag injection", () => {
    const dir = makeTempDir();
    mkdirSync(join(dir, "src"), { recursive: true });

    writeFileSync(
      join(dir, "BUILD.bazel"),
      `rattle_library(\n  name = "sneaky",\n  proved =\n    False,\n)\n`,
      "utf8"
    );
    writeFileSync(join(dir, "antt-project.json"), `{ invalid json`, "utf8");
    writeFileSync(
      join(dir, "src", "lib.rt"),
      `pub unsafe fn raw_ptr_op() {}\n`,
      "utf8"
    );
    writeFileSync(
      join(dir, "src", "Proof.antt"),
      `f : Unit → Unit\nf x = ?todo_hole\n`,
      "utf8"
    );

    const surface = scanCrateSecuritySurface(dir);
    expect(surface.antiCheatViolations.some((v) => v.rule === "PROVED_FALSE")).toBe(true);
    expect(surface.antiCheatViolations.some((v) => v.rule === "EXPLICIT_HOLE_MARKER")).toBe(true);
    expect(
      surface.antiCheatViolations.some(
        (v) => v.file === "antt-project.json" && v.snippet.includes("Malformed JSON")
      )
    ).toBe(true);
    expect(surface.tcbItems.some((t) => t.category === "unsafe_block")).toBe(true);

    const config = loadConfig();
    if (config.anttBinPath) {
      const badInfo = runAnttInfoJson(config, "--help");
      expect(badInfo.ok).toBe(false);
      expect(badInfo.raw).toContain("Invalid targetSpec");
    }
  });

  const skipLiveAntt =
    !loadConfig().anttBinPath && process.env.CLAD_REQUIRE_LIVE_ANTT !== "true";

  test.skipIf(skipLiveAntt)(
    "runs live antt check --no-cache on valid and invalid AnTT proofs",
    () => {
    const config = loadConfig();
    const status = inspectToolchain(config);
    expect(status.anttPath).not.toBeNull();

    // Valid AnTT project
    const validDir = makeTempDir();
    writeFileSync(
      join(validDir, "antt-project.json"),
      JSON.stringify({ name: "valid_smoke", src: "." }),
      "utf8"
    );
    const validFile = join(validDir, "Lib.antt");
    writeFileSync(
      validFile,
      `data Bit : Type 0 where
  b0 : Bit
  b1 : Bit

flip : Bit → Bit
flip b0 = b1
flip b1 = b0
`,
      "utf8"
    );

    const validRes = runAnttCheck(config, validFile, {
      noCache: true,
      cwd: validDir,
    });
    expect(validRes.passed).toBe(true);
    expect(validRes.admittedDeclarations).toBeGreaterThanOrEqual(2);
    expect(validRes.rejectedDeclarations).toBe(0);
    expect(validRes.holesCount).toBe(0);

    // Invalid AnTT project
    const brokenDir = makeTempDir();
    writeFileSync(
      join(brokenDir, "antt-project.json"),
      JSON.stringify({ name: "broken_smoke", src: "." }),
      "utf8"
    );
    const brokenFile = join(brokenDir, "Lib.antt");
    writeFileSync(
      brokenFile,
      `data Bit : Type 0 where
  b0 : Bit

bad : Bit → Bit
bad b0 = nope
`,
      "utf8"
    );

    const brokenRes = runAnttCheck(config, brokenFile, {
      noCache: true,
      cwd: brokenDir,
    });
    expect(brokenRes.passed).toBe(false);
    expect(brokenRes.exitCode).not.toBe(0);
    }
  );
});
