import { existsSync, lstatSync, mkdirSync, writeFileSync } from "node:fs";
import { basename, join, resolve } from "node:path";

export interface InitCrateOptions {
  /** Include a minimal `BUILD.bazel` for Rattle builds (default: false). */
  includeBazel?: boolean;
  /** Allow overwriting existing scaffold files (default: false). */
  overwrite?: boolean;
}

export interface InitCrateResult {
  crateDir: string;
  crateName: string;
  specsMountName: string;
  filesWritten: string[];
  layoutGuidance: string;
}

function sanitizeCrateName(rawName: string): string {
  const cleaned = rawName
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_]/g, "_")
    .replace(/^_+/, "");
  if (!cleaned) return "clad_crate";
  return /^[a-z]/.test(cleaned) ? cleaned : `crate_${cleaned}`;
}

/**
 * Scaffolds a canonical, immediately verifiable AnTT crate layout:
 * - `antt-project.json` (root, `src: "src"`, mounting `./specs` as `<name>_specs`)
 * - `specs/antt-project.json` (`src: "."`)
 * - `specs/Lib.antt` (locked specification vocabulary)
 * - `src/Lib.antt` (implementation & proofs importing `<name>_specs`)
 * - optional `BUILD.bazel` (when `includeBazel: true`)
 */
export function initAnTTCrate(
  crateDir: string,
  crateName?: string,
  options: InitCrateOptions = {}
): InitCrateResult {
  const absDir = resolve(crateDir);
  const resolvedName = sanitizeCrateName(crateName || basename(absDir));
  const specsMountName = `${resolvedName}_specs`;

  mkdirSync(join(absDir, "specs"), { recursive: true });
  mkdirSync(join(absDir, "src"), { recursive: true });

  const files: Array<{ rel: string; content: string }> = [
    {
      rel: "antt-project.json",
      content:
        JSON.stringify(
          {
            name: resolvedName,
            src: "src",
            mounts: {
              [specsMountName]: "./specs",
            },
          },
          null,
          2
        ) + "\n",
    },
    {
      rel: "specs/antt-project.json",
      content:
        JSON.stringify(
          {
            name: specsMountName,
            src: ".",
          },
          null,
          2
        ) + "\n",
    },
    {
      rel: "specs/Lib.antt",
      content: `-- Formal specification vocabulary for ${resolvedName}
-- Define domain types and contracts here, then lock with \`clad lock\` / \`clad_lock_specs\`.

pub data Eq (A : Type 0) (x : A) : A → Type 0 where
  refl : Eq A x x

pub data Bit : Type 0 where
  b0 : Bit
  b1 : Bit
`,
    },
    {
      rel: "src/Lib.antt",
      content: `-- Implementation and proofs for ${resolvedName}
-- Imports locked specifications from \`${specsMountName}\` (mounted at \`./specs\`).
from ${specsMountName} use Bit, Eq, b0, b1, refl

unfoldable pub flip : Bit → Bit
flip b0 = b1
flip b1 = b0

pub spec_flip_b0 : Eq Bit (flip b0) b1
unfolding flip
spec_flip_b0 = refl

pub spec_flip_b1 : Eq Bit (flip b1) b0
unfolding flip
spec_flip_b1 = refl
`,
    },
  ];

  if (options.includeBazel) {
    files.push({
      rel: "BUILD.bazel",
      content: `load("@rattle//bazel:rules.bzl", "rattle_library")

rattle_library(
    name = "${resolvedName}",
    deps = ["@rattle//library/std"],
)
`,
    });
  }

  // Check for existing files or symlinks before writing to prevent accidental overwrite
  for (const f of files) {
    const dest = join(absDir, f.rel);
    if (existsSync(dest)) {
      if (lstatSync(dest).isSymbolicLink()) {
        throw new Error(`Refusing to write to symbolic link "${f.rel}"`);
      }
      if (!options.overwrite) {
        throw new Error(
          `Refusing to overwrite existing file "${f.rel}" in ${absDir}. Pass overwrite/force to replace existing files.`
        );
      }
    }
  }

  const filesWritten: string[] = [];
  for (const f of files) {
    writeFileSync(join(absDir, f.rel), f.content, "utf8");
    filesWritten.push(f.rel);
  }

  const layoutGuidance = [
    `Canonical clad AnTT crate layout created at ${absDir}:`,
    `- Root \`antt-project.json\` sets \`"src": "src"\` and mounts \`"./specs"\` as \`"${specsMountName}"\`.`,
    `- Place immutable specifications & domain types in \`specs/\` (entry: \`specs/Lib.antt\`, project: \`specs/antt-project.json\`).`,
    `- Place implementations & proofs in \`src/\` (entry: \`src/Lib.antt\`), importing specs via \`from ${specsMountName} use ...\`.`,
    `- Workflow: 1) author specs in \`specs/\`, 2) lock with \`clad_lock_specs\` / \`clad lock\`, 3) iterate with \`clad_check_antt({ allowHoles: true })\` & \`clad_antt_info\`, 4) verify strictly with \`clad_verify_and_receipt({ runMutationChecks: true })\`.`,
  ].join("\n");

  return {
    crateDir: absDir,
    crateName: resolvedName,
    specsMountName,
    filesWritten,
    layoutGuidance,
  };
}
