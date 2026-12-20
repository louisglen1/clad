import { existsSync } from "node:fs";
import { basename, join, resolve } from "node:path";

export type LLMProviderName = "anthropic" | "openai" | "gemini" | "mock";

export type SubagentRole =
  | "planner"
  | "specAuthor"
  | "implementer"
  | "securityReviewer";

export interface RoleModelOverrides {
  planner?: string;
  specAuthor?: string;
  implementer?: string;
  securityReviewer?: string;
}

export interface HarnessConfig {
  rattleRepoPath: string | null;
  forkSource: string;
  anttBinPath: string | null;
  anttCoreBinPath: string | null;
  rattleBinPath: string | null;
  rattleRunBinPath: string | null;
  rattleDockerImage: string | null;
  llmProvider: LLMProviderName;
  llmModel: string;
  roleModels: RoleModelOverrides;
  anthropicApiKey: string | null;
  openaiApiKey: string | null;
  openaiBaseUrl: string;
  geminiApiKey: string | null;
}

interface ResolvedBinary {
  path: string | null;
  source: string;
}

function firstExisting(
  candidates: Array<{ path: string | null | undefined; source: string }>
): ResolvedBinary {
  for (const c of candidates) {
    if (c.path && existsSync(c.path)) {
      return { path: resolve(c.path), source: c.source };
    }
  }
  return { path: null, source: "none" };
}

function whichSafe(bin: string): string | null {
  try {
    return Bun.which(bin) ?? null;
  } catch {
    return null;
  }
}

function defaultModelForProvider(provider: LLMProviderName): string {
  switch (provider) {
    case "anthropic":
      return "claude-sonnet-4-5";
    case "openai":
      return "gpt-4.1";
    case "gemini":
      return "gemini-2.5-pro";
    case "mock":
      return "mock-verifier-v1";
  }
}

/**
 * Multi-fork backend discovery & multi-provider LLM config:
 * - Explicit env overrides (`CLAD_RATTLE_BIN`, `CLAD_RATTLE_RUN_BIN`, `CLAD_ANTT_BIN`, `CLAD_DOCKER_IMAGE`)
 * - Local forks (`CLAD_RATTLE_REPO`, `~/Projects/rattle-clad`, `~/Projects/rattle`)
 * - Prebuilt binaries on PATH (`rattle`, `rattle-run`, `antt`, `antt-core`)
 * - Multi-provider LLM keys (`ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, `GEMINI_API_KEY`) + per-role models
 */
export function loadConfig(overrides: Partial<HarnessConfig> = {}): HarnessConfig {
  const home = process.env.HOME ?? "";
  const repoCandidates = [
    overrides.rattleRepoPath,
    process.env.CLAD_RATTLE_REPO,
    process.env.RATTLE_REPO_PATH,
    resolve(home, "Projects", "rattle-clad"),
    resolve(home, "Projects", "rattle"),
  ].filter((p): p is string => Boolean(p));

  const discoveredRepo =
    repoCandidates.find((p) => existsSync(p)) ?? repoCandidates[0] ?? null;
  const repoLabel = discoveredRepo
    ? `local-fork:${basename(discoveredRepo)}`
    : "none";

  const anttResolved =
    overrides.anttBinPath !== undefined
      ? {
          path: overrides.anttBinPath,
          source: overrides.anttBinPath ? "override" : "none",
        }
      : firstExisting([
          { path: process.env.CLAD_ANTT_BIN, source: "env:CLAD_ANTT_BIN" },
          { path: process.env.ANTT_BIN, source: "env:ANTT_BIN" },
          ...(discoveredRepo
            ? [
                {
                  path: join(discoveredRepo, "antt", "target", "release", "antt"),
                  source: repoLabel,
                },
                {
                  path: join(discoveredRepo, "antt", "target", "debug", "antt"),
                  source: repoLabel,
                },
              ]
            : []),
          { path: whichSafe("antt"), source: "path-prebuilt" },
        ]);

  const anttCoreResolved =
    overrides.anttCoreBinPath !== undefined
      ? {
          path: overrides.anttCoreBinPath,
          source: overrides.anttCoreBinPath ? "override" : "none",
        }
      : firstExisting([
          {
            path: process.env.CLAD_ANTT_CORE_BIN,
            source: "env:CLAD_ANTT_CORE_BIN",
          },
          { path: process.env.ANTT_CORE_BIN, source: "env:ANTT_CORE_BIN" },
          ...(discoveredRepo
            ? [
                {
                  path: join(
                    discoveredRepo,
                    "antt",
                    "target",
                    "release",
                    "antt-core"
                  ),
                  source: repoLabel,
                },
                {
                  path: join(
                    discoveredRepo,
                    "antt",
                    "target",
                    "debug",
                    "antt-core"
                  ),
                  source: repoLabel,
                },
              ]
            : []),
          { path: whichSafe("antt-core"), source: "path-prebuilt" },
        ]);

  const rattleResolved =
    overrides.rattleBinPath !== undefined
      ? {
          path: overrides.rattleBinPath,
          source: overrides.rattleBinPath ? "override" : "none",
        }
      : firstExisting([
          { path: process.env.CLAD_RATTLE_BIN, source: "env:CLAD_RATTLE_BIN" },
          { path: process.env.RATTLE_BIN, source: "env:RATTLE_BIN" },
          ...(discoveredRepo
            ? [
                {
                  path: join(discoveredRepo, "rattle", "build", "rattle"),
                  source: repoLabel,
                },
              ]
            : []),
          { path: whichSafe("rattle"), source: "path-prebuilt" },
        ]);

  const rattleRunResolved =
    overrides.rattleRunBinPath !== undefined
      ? {
          path: overrides.rattleRunBinPath,
          source: overrides.rattleRunBinPath ? "override" : "none",
        }
      : firstExisting([
          {
            path: process.env.CLAD_RATTLE_RUN_BIN,
            source: "env:CLAD_RATTLE_RUN_BIN",
          },
          { path: whichSafe("rattle-run"), source: "path-prebuilt" },
        ]);

  const dockerImage =
    overrides.rattleDockerImage ??
    process.env.CLAD_DOCKER_IMAGE ??
    process.env.RATTLE_DOCKER_IMAGE ??
    null;

  const forkSource =
    overrides.forkSource ??
    (rattleRunResolved.path
      ? rattleRunResolved.source
      : rattleResolved.path
        ? rattleResolved.source
        : dockerImage
          ? `docker:${dockerImage}`
          : anttResolved.path
            ? anttResolved.source
            : "none");

  const llmProvider: LLMProviderName =
    overrides.llmProvider ??
    (process.env.CLAD_LLM_PROVIDER as LLMProviderName | undefined) ??
    (process.env.RATTLE_HARNESS_PROVIDER as LLMProviderName | undefined) ??
    (process.env.ANTHROPIC_API_KEY
      ? "anthropic"
      : process.env.OPENAI_API_KEY
        ? "openai"
        : process.env.GEMINI_API_KEY
          ? "gemini"
          : "anthropic");

  const llmModel =
    overrides.llmModel ??
    process.env.CLAD_LLM_MODEL ??
    process.env.RATTLE_HARNESS_MODEL ??
    defaultModelForProvider(llmProvider);

  const roleModels: RoleModelOverrides = {
    planner: overrides.roleModels?.planner ?? process.env.CLAD_PLANNER_MODEL,
    specAuthor: overrides.roleModels?.specAuthor ?? process.env.CLAD_SPEC_MODEL,
    implementer:
      overrides.roleModels?.implementer ?? process.env.CLAD_IMPLEMENTER_MODEL,
    securityReviewer:
      overrides.roleModels?.securityReviewer ?? process.env.CLAD_REVIEWER_MODEL,
  };

  return {
    rattleRepoPath: discoveredRepo,
    forkSource,
    anttBinPath: anttResolved.path,
    anttCoreBinPath: anttCoreResolved.path,
    rattleBinPath: rattleResolved.path,
    rattleRunBinPath: rattleRunResolved.path,
    rattleDockerImage: dockerImage,
    llmProvider,
    llmModel,
    roleModels,
    anthropicApiKey:
      overrides.anthropicApiKey !== undefined
        ? overrides.anthropicApiKey
        : process.env.ANTHROPIC_API_KEY ?? null,
    openaiApiKey:
      overrides.openaiApiKey !== undefined
        ? overrides.openaiApiKey
        : process.env.OPENAI_API_KEY ?? null,
    openaiBaseUrl:
      overrides.openaiBaseUrl ??
      process.env.OPENAI_BASE_URL ??
      "https://api.openai.com/v1",
    geminiApiKey:
      overrides.geminiApiKey !== undefined
        ? overrides.geminiApiKey
        : process.env.GEMINI_API_KEY ?? null,
  };
}
