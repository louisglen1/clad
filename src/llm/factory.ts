import type {
  HarnessConfig,
  LLMProviderName,
  SubagentRole,
} from "../core/config.ts";
import { AnthropicProvider } from "./anthropic.ts";
import { GeminiProvider } from "./gemini.ts";
import { OpenAIProvider } from "./openai.ts";
import { MockLLMProvider, type LLMProvider } from "./provider.ts";

export type RoleProviders = Record<SubagentRole, LLMProvider>;

/**
 * Parses an optional `provider:model` spec (e.g. `openai:gpt-4.1`, `gemini:gemini-2.5-pro`)
 * or a plain model name inheriting `fallbackProvider`.
 */
export function parseRoleModelSpec(
  spec: string | undefined,
  fallbackProvider: LLMProviderName,
  fallbackModel: string
): { provider: LLMProviderName; model: string } {
  if (!spec || !spec.trim()) {
    return { provider: fallbackProvider, model: fallbackModel };
  }
  const trimmed = spec.trim();
  const colonIdx = trimmed.indexOf(":");
  if (colonIdx > 0) {
    const prefix = trimmed.slice(0, colonIdx);
    const rest = trimmed.slice(colonIdx + 1);
    if (
      (prefix === "anthropic" ||
        prefix === "openai" ||
        prefix === "gemini" ||
        prefix === "mock") &&
      rest.length > 0
    ) {
      return { provider: prefix, model: rest };
    }
  }
  return { provider: fallbackProvider, model: trimmed };
}

export function createProvider(
  config: HarnessConfig,
  providerName: LLMProviderName,
  model: string
): LLMProvider {
  switch (providerName) {
    case "anthropic":
      if (!config.anthropicApiKey) {
        throw new Error(
          `ANTHROPIC_API_KEY is not set (required for provider "anthropic", model "${model}").`
        );
      }
      return new AnthropicProvider(config.anthropicApiKey, model);

    case "openai":
      if (!config.openaiApiKey) {
        throw new Error(
          `OPENAI_API_KEY is not set (required for provider "openai", model "${model}").`
        );
      }
      return new OpenAIProvider(
        config.openaiApiKey,
        model,
        config.openaiBaseUrl
      );

    case "gemini":
      if (!config.geminiApiKey) {
        throw new Error(
          `GEMINI_API_KEY is not set (required for provider "gemini", model "${model}").`
        );
      }
      return new GeminiProvider(config.geminiApiKey, model);

    case "mock":
      return new MockLLMProvider(() => "{}");
  }
}

export function hasApiKeyForRole(
  config: HarnessConfig,
  role: SubagentRole
): boolean {
  const { provider } = parseRoleModelSpec(
    config.roleModels[role],
    config.llmProvider,
    config.llmModel
  );
  switch (provider) {
    case "anthropic":
      return Boolean(config.anthropicApiKey);
    case "openai":
      return Boolean(config.openaiApiKey);
    case "gemini":
      return Boolean(config.geminiApiKey);
    case "mock":
      return true;
  }
}

export function createProviderForRole(
  config: HarnessConfig,
  role: SubagentRole
): LLMProvider {
  const { provider, model } = parseRoleModelSpec(
    config.roleModels[role],
    config.llmProvider,
    config.llmModel
  );
  return createProvider(config, provider, model);
}

export function createRoleProviders(config: HarnessConfig): RoleProviders {
  return {
    planner: createProviderForRole(config, "planner"),
    specAuthor: createProviderForRole(config, "specAuthor"),
    implementer: createProviderForRole(config, "implementer"),
    securityReviewer: createProviderForRole(config, "securityReviewer"),
  };
}
