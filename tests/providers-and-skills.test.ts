import { describe, expect, test } from "bun:test";
import { loadConfig } from "../src/core/config.ts";
import { formatSkillsForPrompt, loadForkSkills } from "../src/core/skills.ts";
import {
  createRoleProviders,
  parseRoleModelSpec,
} from "../src/llm/factory.ts";

describe("Multi-provider LLM routing and fork skill injection", () => {
  test("parses provider:model role specs and plain model fallbacks", () => {
    expect(parseRoleModelSpec("openai:gpt-4.1", "anthropic", "claude-sonnet-4-5")).toEqual({
      provider: "openai",
      model: "gpt-4.1",
    });
    expect(parseRoleModelSpec("gemini:gemini-2.5-pro", "anthropic", "claude-sonnet-4-5")).toEqual({
      provider: "gemini",
      model: "gemini-2.5-pro",
    });
    expect(parseRoleModelSpec("claude-opus-4-5", "anthropic", "claude-sonnet-4-5")).toEqual({
      provider: "anthropic",
      model: "claude-opus-4-5",
    });
    expect(parseRoleModelSpec(undefined, "gemini", "gemini-2.5-pro")).toEqual({
      provider: "gemini",
      model: "gemini-2.5-pro",
    });
  });

  test("routes different providers/models to each subagent role", () => {
    const config = loadConfig({
      llmProvider: "anthropic",
      llmModel: "claude-sonnet-4-5",
      anthropicApiKey: "test-anth-key",
      openaiApiKey: "test-oai-key",
      geminiApiKey: "test-gem-key",
      roleModels: {
        planner: "gemini:gemini-2.5-pro",
        specAuthor: "anthropic:claude-opus-4-5",
        implementer: "openai:gpt-4.1",
        securityReviewer: "anthropic:claude-sonnet-4-5",
      },
    });

    const roles = createRoleProviders(config);
    expect(roles.planner.name).toBe("gemini");
    expect(roles.planner.model).toBe("gemini-2.5-pro");
    expect(roles.specAuthor.name).toBe("anthropic");
    expect(roles.specAuthor.model).toBe("claude-opus-4-5");
    expect(roles.implementer.name).toBe("openai");
    expect(roles.implementer.model).toBe("gpt-4.1");
    expect(roles.securityReviewer.name).toBe("anthropic");
    expect(roles.securityReviewer.model).toBe("claude-sonnet-4-5");
  });

  const skipLocalForkInCi = process.env.CI === "true" && !loadConfig().rattleRepoPath;

  test.skipIf(skipLocalForkInCi)(
    "loads real Rattle and AnTT SKILL.md files from local fork",
    () => {
    const config = loadConfig();
    const bundle = loadForkSkills(config, 4000);
    expect(bundle.rattle).not.toBeNull();
    expect(bundle.antt).not.toBeNull();
    expect(bundle.rattle!.content).toContain("Rattle");
    expect(bundle.antt!.content.length).toBeGreaterThan(100);

    const formatted = formatSkillsForPrompt(bundle);
    expect(formatted).toContain("REFERENCE SKILL: RATTLE");
    expect(formatted).toContain("REFERENCE SKILL: ANTT");
    }
  );
});
