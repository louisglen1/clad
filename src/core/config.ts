import { existsSync } from "node:fs";
import { basename, join, resolve } from "node:path";

export interface HarnessConfig {
  rattleRepoPath: string | null;
  forkSource: string;
  anttBinPath: string | null;
  anttCoreBinPath: string | null;
  rattleBinPath: string | null;
  rattleDockerImage: string | null;
  llmProvider: "anthropic" | "mock";
  llmModel: string;
  anthropicApiKey: string | null;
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

/**
 * Multi-fork backend discovery supporting any Rattle/AnTT fork or prebuilt binary:
 * - Explicit env overrides (`CLAD_RATTLE_BIN`, `CLAD_ANTT_BIN`, `CLAD_DOCKER_IMAGE`, etc.)
 * - Local forks (`CLAD_RATTLE_REPO`, `~/Projects/rattle-clad`, `~/Projects/rattle`, etc.)
 * - Prebuilt binaries on PATH (`rattle`, `rattle-run`, `antt`, `antt-core`)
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
          { path: whichSafe("rattle-run"), source: "path-prebuilt" },
        ]);

  const dockerImage =
    overrides.rattleDockerImage ??
    process.env.CLAD_DOCKER_IMAGE ??
    process.env.RATTLE_DOCKER_IMAGE ??
    null;

  const forkSource =
    overrides.forkSource ??
    (rattleResolved.path
      ? rattleResolved.source
      : anttResolved.path
        ? anttResolved.source
        : dockerImage
          ? `docker:${dockerImage}`
          : "none");

  const rawProvider =
    overrides.llmProvider ??
    (process.env.CLAD_LLM_PROVIDER as "anthropic" | "mock" | undefined) ??
    (process.env.RATTLE_HARNESS_PROVIDER as "anthropic" | "mock" | undefined) ??
    "anthropic";

  return {
    rattleRepoPath: discoveredRepo,
    forkSource,
    anttBinPath: anttResolved.path,
    anttCoreBinPath: anttCoreResolved.path,
    rattleBinPath: rattleResolved.path,
    rattleDockerImage: dockerImage,
    llmProvider: rawProvider,
    llmModel:
      overrides.llmModel ??
      process.env.CLAD_LLM_MODEL ??
      process.env.RATTLE_HARNESS_MODEL ??
      "claude-sonnet-4-5",
    anthropicApiKey:
      overrides.anthropicApiKey !== undefined
        ? overrides.anthropicApiKey
        : process.env.ANTHROPIC_API_KEY ?? null,
  };
}
