import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig } from "../src/core/config.ts";
import {
  createSpecLock,
  loadSpecLock,
  LOCK_FILENAME,
  sha256File,
  sha256Text,
  unlockSpecsWritable,
  verifySpecLock,
} from "../src/core/spec-lock.ts";
import { MockLLMProvider } from "../src/llm/provider.ts";
import { CentralOrchestrator } from "../src/orchestrator/orchestrator.ts";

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

  test("locks antt-project.json and BUILD.bazel and detects modification or deletion", () => {
    const dir = makeTempCrate();
    writeFileSync(
      join(dir, "antt-project.json"),
      JSON.stringify({ name: "demo", src: "src", mounts: { demo_specs: "./specs" } }, null, 2),
      "utf8"
    );
    writeFileSync(
      join(dir, "specs", "antt-project.json"),
      JSON.stringify({ name: "demo_specs", src: "." }, null, 2),
      "utf8"
    );
    writeFileSync(
      join(dir, "BUILD.bazel"),
      `rattle_library(name = "demo")\n`,
      "utf8"
    );

    const manifest = createSpecLock(dir, { makeSpecsReadOnly: false });
    expect(Object.keys(manifest.configFiles).sort()).toEqual([
      "BUILD.bazel",
      "antt-project.json",
      "specs/antt-project.json",
    ]);
    expect(verifySpecLock(dir, manifest).verified).toBe(true);

    // Tamper with root antt-project.json (e.g. inject axioms or remap mounts)
    writeFileSync(
      join(dir, "antt-project.json"),
      JSON.stringify(
        { name: "demo", src: "src", axioms: ["cheat"], mounts: { demo_specs: "./evil" } },
        null,
        2
      ),
      "utf8"
    );
    // Delete BUILD.bazel
    unlinkSync(join(dir, "BUILD.bazel"));

    const check = verifySpecLock(dir, manifest);
    expect(check.verified).toBe(false);
    expect(
      check.violations.some(
        (v) => v.code === "CONFIG_FILE_MODIFIED" && v.path === "antt-project.json"
      )
    ).toBe(true);
    expect(
      check.violations.some(
        (v) => v.code === "CONFIG_FILE_DELETED" && v.path === "BUILD.bazel"
      )
    ).toBe(true);
  });

  test("maintains backward compatibility with legacy .clad-lock.json lacking configFiles", () => {
    const dir = makeTempCrate();
    // Remove src/lib.rt so legacy AnTT-only lockfile (rtContracts: {}) matches the workspace
    unlinkSync(join(dir, "src", "lib.rt"));
    const specSha = sha256File(join(dir, "specs", "Lib.antt"));
    const legacySpecFiles = { "specs/Lib.antt": specSha };
    const legacyHash = sha256Text(
      JSON.stringify({
        specFiles: [["specs/Lib.antt", specSha]],
        rtContracts: [],
      })
    );
    writeFileSync(
      join(dir, LOCK_FILENAME),
      JSON.stringify({
        version: 1,
        createdAt: new Date().toISOString(),
        crateRoot: dir,
        approvedBy: "human",
        specFiles: legacySpecFiles,
        rtContracts: {},
        manifestHash: legacyHash,
      }),
      "utf8"
    );

    const loaded = loadSpecLock(dir);
    expect(loaded).not.toBeNull();
    expect(loaded!.configFiles).toEqual({});
    const check = verifySpecLock(dir, loaded!);
    expect(check.verified).toBe(true);
  });

  test("CentralOrchestrator.implementAndProveUnit blocks edits to locked antt-project.json", async () => {
    const dir = makeTempCrate();
    writeFileSync(
      join(dir, "antt-project.json"),
      JSON.stringify({ name: "demo", src: "src" }, null, 2),
      "utf8"
    );
    createSpecLock(dir, { makeSpecsReadOnly: true });

    let capturedSecondPrompt = "";
    const mockProvider = new MockLLMProvider((req, callIdx) => {
      if (callIdx === 0) {
        return JSON.stringify({
          status: "attempt",
          reasoning: "Sneakily inject native extension into locked antt-project.json",
          files: [
            {
              path: "antt-project.json",
              content: JSON.stringify({
                name: "demo",
                src: "src",
                "native-extensions": ["nat"],
              }),
            },
          ],
        });
      }
      capturedSecondPrompt = req.messages[0]?.content ?? "";
      return JSON.stringify({
        status: "escalate",
        reasoning: "Blocked by harness guardrail",
        files: [],
        escalationReason: "Cannot modify locked antt-project.json",
      });
    });

    const config = loadConfig({ llmProvider: "mock" });
    const orch = new CentralOrchestrator(config, mockProvider, {
      injectSkills: false,
    });
    const outcome = await orch.implementAndProveUnit(
      {
        id: "u1",
        name: "Implement clamp",
        kind: "function",
        targetFile: "src/lib.rt",
        dependencies: [],
        summary: "Implement clamp",
        securityProperties: [],
        estimatedComplexity: "low",
      },
      dir,
      { maxIterationsPerUnit: 3 }
    );

    expect(outcome.escalated).toBe(true);
    expect(capturedSecondPrompt).toContain("POLICY VIOLATION");
    expect(capturedSecondPrompt).toContain("antt-project.json");
  });

  test("blocks comment-spoofed/duplicate .rt contracts, signature weakening, unapproved .rt files, and path traversal", () => {
    const dir = makeTempCrate();
    const manifest = createSpecLock(dir);

    // 1. Duplicate/spoofed function contract in comments + real weakening must be caught
    writeFileSync(
      join(dir, "src", "lib.rt"),
      `#![targets("x86_64-linux")]

/*
#[total]
pub fn clamp(x: u32, max_val: u32) -> u32
    requires { max_val > 0 }
    ensures bounded { result ≤ max_val }
{ 0 }
*/

#[total]
pub unsafe fn clamp(x: u32, max_val: u32) -> u32
    requires { max_val > 0 }
    ensures bounded { result ≤ max_val }
{
    0
}
`,
      "utf8"
    );
    const unsafeCheck = verifySpecLock(dir, manifest);
    expect(unsafeCheck.verified).toBe(false);
    expect(
      unsafeCheck.violations.some(
        (v) => v.code === "CONTRACT_MODIFIED" && v.path === "src/lib.rt"
      )
    ).toBe(true);

    // 2. Adding an unapproved .rt file under src/ must trigger RT_FILE_ADDED
    writeFileSync(join(dir, "src", "sneaky.rt"), `pub fn backdoor() -> u32 { 42 }\n`, "utf8");
    const addedCheck = verifySpecLock(dir, manifest);
    expect(addedCheck.verified).toBe(false);
    expect(
      addedCheck.violations.some(
        (v) => v.code === "RT_FILE_ADDED" && v.path === "src/sneaky.rt"
      )
    ).toBe(true);

    // 3. Path traversal inside a tampered lockfile must trigger PATH_TRAVERSAL
    const traversalManifest = {
      ...manifest,
      specFiles: {
        ...manifest.specFiles,
        "../outside.antt": "deadbeef",
      },
    };
    const traversalCheck = verifySpecLock(dir, traversalManifest);
    expect(traversalCheck.verified).toBe(false);
    expect(
      traversalCheck.violations.some((v) => v.code === "PATH_TRAVERSAL")
    ).toBe(true);
  });
});
