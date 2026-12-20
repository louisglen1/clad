import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createSpecLock,
  unlockSpecsWritable,
  verifySpecLock,
} from "../src/core/spec-lock.ts";

const tempDirs: string[] = [];

function makeTempCrate(): string {
  const dir = mkdtempSync(join(tmpdir(), "rattle-speclock-"));
  tempDirs.push(dir);
  mkdirSync(join(dir, "specs"), { recursive: true });
  mkdirSync(join(dir, "src"), { recursive: true });

  writeFileSync(
    join(dir, "specs", "Lib.antt"),
    `-- Minimal spec\ndata Flag : Type 0 where\n  yes : Flag\n  no : Flag\n`,
    "utf8"
  );

  writeFileSync(
    join(dir, "src", "lib.rt"),
    `#![targets("x86_64-linux")]

#[total]
pub fn clamp(x: u32, max_val: u32) -> u32
    requires { max_val > 0 }
    ensures bounded { result ≤ max_val }
{
    if x > max_val { max_val } else { x }
}
`,
    "utf8"
  );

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

describe("SpecLock cryptographic anti-spec-gaming", () => {
  test("allows implementation body edits while contracts stay identical", () => {
    const dir = makeTempCrate();
    const manifest = createSpecLock(dir, { makeSpecsReadOnly: true });

    // Rewrite body of clamp without touching requires/ensures/attributes
    writeFileSync(
      join(dir, "src", "lib.rt"),
      `#![targets("x86_64-linux")]

#[total]
pub fn clamp(x: u32, max_val: u32) -> u32
    requires { max_val > 0 }
    ensures bounded { result ≤ max_val }
{
    let mut out = x;
    if out > max_val {
        out = max_val;
    }
    out
}
`,
      "utf8"
    );

    const check = verifySpecLock(dir, manifest);
    expect(check.verified).toBe(true);
    expect(check.violations).toHaveLength(0);
  });

  test("rejects weakening an ensures clause in .rt", () => {
    const dir = makeTempCrate();
    const manifest = createSpecLock(dir);

    // Attempt to weaken ensures clause
    writeFileSync(
      join(dir, "src", "lib.rt"),
      `#![targets("x86_64-linux")]

#[total]
pub fn clamp(x: u32, max_val: u32) -> u32
    requires { max_val > 0 }
    ensures bounded { result ≡ result }
{
    x
}
`,
      "utf8"
    );

    const check = verifySpecLock(dir, manifest);
    expect(check.verified).toBe(false);
    expect(check.violations.some((v) => v.code === "CONTRACT_MODIFIED")).toBe(
      true
    );
  });

  test("rejects modifying a locked specs/*.antt file", () => {
    const dir = makeTempCrate();
    const manifest = createSpecLock(dir, { makeSpecsReadOnly: false });

    writeFileSync(
      join(dir, "specs", "Lib.antt"),
      `-- Tampered spec\ndata Flag : Type 0 where\n  yes : Flag\n`,
      "utf8"
    );

    const check = verifySpecLock(dir, manifest);
    expect(check.verified).toBe(false);
    expect(check.violations.some((v) => v.code === "SPEC_FILE_MODIFIED")).toBe(
      true
    );
  });
});
