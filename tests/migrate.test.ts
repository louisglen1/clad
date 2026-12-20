import { afterEach, describe, expect, test } from "bun:test";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig } from "../src/core/config.ts";
import {
  analyzeRustSource,
  bootstrapRustDialectCrate,
} from "../src/core/migrate.ts";
import { runAnttCheck } from "../src/core/toolchain.ts";

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "clad-migrate-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("Incremental Rust -> Rattle migration engine", () => {
  test("analyzes Rust source for functions, structs, unsafe, floats, panics, and concurrency", () => {
    const dir = makeTempDir();
    const rsPath = join(dir, "risk_gate.rs");
    writeFileSync(
      rsPath,
      `use std::sync::Mutex;

pub struct RiskState {
    pub day_best: f64,
    pub trades: u32,
}

pub enum Decision {
    Admit,
    Reject,
}

pub fn check_limit(state: &mut RiskState, score: f64) -> Decision {
    let _lock = Mutex::new(0);
    let _x = Some(1).unwrap();
    unsafe {
        state.trades += 1;
    }
    if score >= state.day_best { Decision::Admit } else { Decision::Reject }
}
`,
      "utf8"
    );

    const analysis = analyzeRustSource(rsPath);
    expect(analysis.suggestedCrateName).toBe("risk_gate");
    expect(analysis.structs).toEqual(["RiskState"]);
    expect(analysis.enums).toEqual(["Decision"]);
    expect(analysis.functions).toHaveLength(1);
    expect(analysis.functions[0]!.name).toBe("check_limit");
    expect(analysis.unsafeBlockCount).toBe(1);
    expect(analysis.recommendedStrategy).toBe("rust_dialect_first");

    const categories = new Set(analysis.challenges.map((c) => c.category));
    expect(categories.has("floating_point")).toBe(true);
    expect(categories.has("panicking_call")).toBe(true);
    expect(categories.has("unsafe_code")).toBe(true);
    expect(categories.has("concurrency")).toBe(true);
  });

  test("bootstraps a valid #![dialect(Rust)] Rattle crate with verifiable AnTT specs/proofs", () => {
    const dir = makeTempDir();
    const rsPath = join(dir, "token_bucket.rs");
    const outDir = join(dir, "out_crate");

    writeFileSync(
      rsPath,
      `pub fn clamp_tokens(tokens: u32, cap: u32) -> u32 {
    if tokens > cap { cap } else { tokens }
}
`,
      "utf8"
    );

    const res = bootstrapRustDialectCrate(rsPath, outDir);
    expect(res.crateName).toBe("token_bucket");
    expect(existsSync(join(outDir, "BUILD.bazel"))).toBe(true);
    expect(existsSync(join(outDir, "src", "lib.rt"))).toBe(true);
    expect(existsSync(join(outDir, "MIGRATION_NOTES.md"))).toBe(true);

    const rtContent = readFileSync(join(outDir, "src", "lib.rt"), "utf8");
    expect(rtContent).toContain('#![targets("x86_64-linux")]');
    expect(rtContent).toContain("#![dialect(Rust)]");
    expect(rtContent).toContain("pub fn clamp_tokens");

    // Verify scaffolded AnTT specs and proofs pass live `antt check --no-cache` when antt is present
    const config = loadConfig();
    if (config.anttBinPath) {
      const specCheck = runAnttCheck(config, join(outDir, "specs", "Lib.antt"), {
        noCache: true,
        cwd: join(outDir, "specs"),
      });
      expect(specCheck.passed).toBe(true);

      const proofCheck = runAnttCheck(
        config,
        join(outDir, "proofs", "Lib.antt"),
        { noCache: true, cwd: join(outDir, "proofs") }
      );
      expect(proofCheck.passed).toBe(true);
    }
  });
});
