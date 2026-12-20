import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { HarnessConfig } from "./config.ts";

export interface LoadedSkill {
  name: "rattle" | "antt";
  path: string;
  content: string;
  truncated: boolean;
}

export interface LoadedSkillBundle {
  rattle: LoadedSkill | null;
  antt: LoadedSkill | null;
}

/**
 * Loads `skills/rattle/SKILL.md` and `skills/antt/SKILL.md` from the discovered
 * Rattle fork repository (if present) so subagents write idiomatic, valid Rattle
 * and AnTT syntax instead of guessing Rust or Agda conventions.
 */
export function loadForkSkills(
  config: HarnessConfig,
  maxCharsPerSkill = 12_000
): LoadedSkillBundle {
  const loadOne = (name: "rattle" | "antt"): LoadedSkill | null => {
    if (!config.rattleRepoPath) return null;
    const skillPath = join(config.rattleRepoPath, "skills", name, "SKILL.md");
    if (!existsSync(skillPath)) return null;
    const raw = readFileSync(skillPath, "utf8");
    const truncated = raw.length > maxCharsPerSkill;
    const content = truncated
      ? `${raw.slice(0, maxCharsPerSkill)}\n\n[... truncated for prompt budget ...]`
      : raw;
    return { name, path: skillPath, content, truncated };
  };

  return {
    rattle: loadOne("rattle"),
    antt: loadOne("antt"),
  };
}

/**
 * Loads a single fork skill (`rattle` or `antt`), returning the full text
 * unless `maxChars` is explicitly specified.
 */
export function getForkSkill(
  config: HarnessConfig,
  name: "rattle" | "antt",
  maxChars?: number
): LoadedSkill | null {
  const limit = maxChars ?? Number.MAX_SAFE_INTEGER;
  return loadForkSkills(config, limit)[name];
}

export function formatSkillsForPrompt(bundle: LoadedSkillBundle): string {
  const sections: string[] = [];
  if (bundle.rattle) {
    sections.push(
      `=== REFERENCE SKILL: RATTLE (${bundle.rattle.path}) ===\n${bundle.rattle.content}`
    );
  }
  if (bundle.antt) {
    sections.push(
      `=== REFERENCE SKILL: ANTT (${bundle.antt.path}) ===\n${bundle.antt.content}`
    );
  }
  return sections.join("\n\n");
}
