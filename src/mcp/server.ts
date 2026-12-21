import { existsSync, realpathSync } from "node:fs";
import { dirname, resolve, sep } from "node:path";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import { loadConfig, type HarnessConfig } from "../core/config.ts";
import { initAnTTCrate } from "../core/init.ts";
import {
  analyzeRustSource,
  bootstrapRustDialectCrate,
} from "../core/migrate.ts";
import {
  formatMutationMarkdown,
  runSpecMutationSuiteAsync,
} from "../core/mutation.ts";
import {
  formatReceiptMarkdown,
  verifyCrateAndBuildReceiptAsync,
} from "../core/receipt.ts";
import { getForkSkill } from "../core/skills.ts";
import {
  createSpecLock,
  loadSpecLockSafe,
  LOCK_FILENAME,
  verifySpecLock,
} from "../core/spec-lock.ts";
import {
  inspectToolchain,
  runAnttCheck,
  runAnttInfoJson,
} from "../core/toolchain.ts";
import { createProviderForRole, hasApiKeyForRole } from "../llm/factory.ts";
import { CentralOrchestrator } from "../orchestrator/orchestrator.ts";
import { PLANNER_SYSTEM_PROMPT } from "../orchestrator/prompts.ts";

const MODULE_PLAN_JSON_SCHEMA = {
  type: "object",
  required: ["projectName", "objective", "rationale", "units"],
  properties: {
    projectName: { type: "string", minLength: 1 },
    objective: { type: "string", minLength: 1 },
    rationale: { type: "string", minLength: 1 },
    units: {
      type: "array",
      minItems: 1,
      description: "Ordered bottom-up: leaf specs/helpers first, callers last.",
      items: {
        type: "object",
        required: ["id", "name", "kind", "targetFile", "summary"],
        properties: {
          id: { type: "string", minLength: 1 },
          name: { type: "string", minLength: 1 },
          kind: {
            type: "string",
            enum: ["spec", "struct_invariant", "function", "crate"],
          },
          targetFile: { type: "string", minLength: 1 },
          dependencies: {
            type: "array",
            items: { type: "string" },
            default: [],
          },
          summary: { type: "string", minLength: 1 },
          securityProperties: {
            type: "array",
            items: { type: "string" },
            default: [],
          },
          estimatedComplexity: {
            type: "string",
            enum: ["low", "medium", "high"],
            default: "medium",
          },
        },
      },
    },
    systemLevelRisksToReview: {
      type: "array",
      items: { type: "string" },
      default: [],
    },
  },
} as const;

const GetSkillArgs = z.object({
  name: z.enum(["rattle", "antt"]),
  maxChars: z.number().int().positive().optional(),
});

const InitCrateArgs = z.object({
  crateDir: z.string().min(1),
  crateName: z.string().min(1).optional(),
  includeBazel: z.boolean().default(false),
  overwrite: z.boolean().default(false),
});

const LockSpecsArgs = z.object({
  crateDir: z.string().min(1),
  approvedBy: z.string().default("mcp-caller"),
  makeSpecsReadOnly: z.boolean().default(true),
});

const CheckSpecLockArgs = z.object({
  crateDir: z.string().min(1),
});

const CheckAnttArgs = z.object({
  targetPath: z.string().min(1),
  allowHoles: z.boolean().default(false),
  cwd: z.string().optional(),
});

const AnttInfoArgs = z.object({
  targetSpec: z.string().min(1),
  cwd: z.string().optional(),
});

const MutateSpecsArgs = z.object({
  crateDir: z.string().min(1),
  maxMutants: z.number().int().positive().max(100).default(25),
  concurrency: z.number().int().positive().max(16).default(4),
  format: z.enum(["json", "markdown"]).default("markdown"),
});

const VerifyReceiptArgs = z.object({
  crateDir: z.string().min(1),
  requireSpecLock: z.boolean().default(true),
  runMutationChecks: z.boolean().default(false),
  maxMutants: z.number().int().positive().max(100).default(25),
  concurrency: z.number().int().positive().max(16).default(4),
  format: z.enum(["json", "markdown"]).default("markdown"),
});

const AnalyzeRustMigrationArgs = z.object({
  rustFilePath: z.string().min(1),
  bootstrapOutDir: z.string().optional(),
  crateName: z.string().optional(),
});

const PlanModuleArgs = z.object({
  objective: z.string().min(1),
  existingContext: z.string().optional(),
});

export interface CladMcpServerOptions {
  /** Optional workspace confinement root (also configurable via `CLAD_WORKSPACE_ROOT`). */
  workspaceRoot?: string;
  /** Whether to expose `clad_lock_specs` (default: true; set false for pre-locked benchmark sessions). */
  allowSpecLockWrite?: boolean;
}

function assertInsideWorkspaceRoot(
  targetPath: string,
  workspaceRoot: string | null
): void {
  if (!workspaceRoot) return;
  const realRoot = existsSync(resolve(workspaceRoot))
    ? realpathSync(resolve(workspaceRoot))
    : resolve(workspaceRoot);
  const absTarget = resolve(targetPath);
  let probe = absTarget;
  while (!existsSync(probe) && probe !== dirname(probe)) {
    probe = dirname(probe);
  }
  const realProbe = existsSync(probe) ? realpathSync(probe) : probe;
  const normalizedTarget =
    probe === absTarget
      ? realProbe
      : resolve(realProbe, absTarget.slice(probe.length).replace(/^[/\\]+/, ""));
  if (
    normalizedTarget !== realRoot &&
    !normalizedTarget.startsWith(realRoot + sep)
  ) {
    throw new Error(
      `Path "${targetPath}" is outside allowed CLAD_WORKSPACE_ROOT "${realRoot}"`
    );
  }
}

export function createCladMcpServer(
  config: HarnessConfig = loadConfig(),
  options: CladMcpServerOptions = {}
): Server {
  const workspaceRoot =
    options.workspaceRoot ??
    (process.env.CLAD_WORKSPACE_ROOT?.trim() || null);
  const allowSpecLockWrite = options.allowSpecLockWrite !== false;

  const server = new Server(
    { name: "clad", version: "0.1.1" },
    { capabilities: { tools: {} } }
  );

  server.setRequestHandler(ListToolsRequestSchema, async () => {
    const allTools = [
      {
        name: "clad_doctor",
        description:
          "Inspect discovered Rattle/AnTT fork or prebuilt binaries, binary SHA-256 digests, loaded skills, active verification mode, and workflow guidance.",
        inputSchema: { type: "object", properties: {} },
      },
      {
        name: "clad_get_skill",
        description:
          "Read the discovered Rattle or AnTT SKILL.md reference guide from the configured fork.",
        inputSchema: {
          type: "object",
          properties: {
            name: {
              type: "string",
              enum: ["rattle", "antt"],
              description: "Which fork skill to return",
            },
            maxChars: {
              type: "integer",
              minimum: 1,
              description: "Optional maximum character length before truncation",
            },
          },
          required: ["name"],
        },
      },
      {
        name: "clad_init_crate",
        description:
          "Scaffold a clean, immediately verifiable AnTT crate layout (root antt-project.json mounting ./specs, specs/antt-project.json, specs/Lib.antt, src/Lib.antt, and optional BUILD.bazel).",
        inputSchema: {
          type: "object",
          properties: {
            crateDir: {
              type: "string",
              description: "Absolute path to the target crate directory",
            },
            crateName: {
              type: "string",
              minLength: 1,
              description: "Optional crate identifier (defaults to directory basename)",
            },
            includeBazel: {
              type: "boolean",
              default: false,
              description: "Whether to also generate a minimal BUILD.bazel file",
            },
            overwrite: {
              type: "boolean",
              default: false,
              description: "Allow overwriting existing scaffold files (default: false)",
            },
          },
          required: ["crateDir"],
        },
      },
      {
        name: "clad_lock_specs",
        description:
          "SHA-256 lock specs/**/*.antt, project manifests (antt-project.json, BUILD.bazel), and .rt contract clauses in .clad-lock.json after human sign-off. Host clients should require human confirmation before invoking.",
        inputSchema: {
          type: "object",
          properties: {
            crateDir: { type: "string", description: "Absolute path to the crate" },
            approvedBy: { type: "string", default: "mcp-caller" },
            makeSpecsReadOnly: { type: "boolean", default: true },
          },
          required: ["crateDir"],
        },
      },
      {
        name: "clad_check_spec_lock",
        description:
          "Verify that no locked specs, project manifests, or .rt contracts were modified or weakened since approval.",
        inputSchema: {
          type: "object",
          properties: {
            crateDir: { type: "string", description: "Absolute path to the crate" },
          },
          required: ["crateDir"],
        },
      },
      {
        name: "clad_check_antt",
        description:
          "Deterministically check an AnTT file or directory with --no-cache and return admitted/rejected/hole counts and open goals. Supports opt-in allowHoles for iterative proof development.",
        inputSchema: {
          type: "object",
          properties: {
            targetPath: {
              type: "string",
              description: "Absolute path to a .antt file or directory",
            },
            allowHoles: {
              type: "boolean",
              default: false,
              description:
                "Opt-in iterative proof-development mode (--allow-holes --goals). Never used by clad_verify_and_receipt.",
            },
            cwd: {
              type: "string",
              description: "Optional working directory for project resolution",
            },
          },
          required: ["targetPath"],
        },
      },
      {
        name: "clad_antt_info",
        description:
          "Inspect types, hover info, and hole goals via `antt info --json --no-cache FILE[:LINE:COL]` without shelling out.",
        inputSchema: {
          type: "object",
          properties: {
            targetSpec: {
              type: "string",
              description: "Target spec in `FILE[:LINE:COL[-LINE:COL]]` format",
            },
            cwd: {
              type: "string",
              description: "Optional working directory for project resolution",
            },
          },
          required: ["targetSpec"],
        },
      },
      {
        name: "clad_mutate_specs",
        description:
          "Run parallel Spec Mutation Testing (Contract Coverage Score): inject surgical bugs into implementations in isolated sandboxes and verify formal proofs catch them.",
        inputSchema: {
          type: "object",
          properties: {
            crateDir: { type: "string", description: "Absolute path to the crate" },
            maxMutants: { type: "integer", minimum: 1, maximum: 100, default: 25 },
            concurrency: { type: "integer", minimum: 1, maximum: 16, default: 4 },
            format: {
              type: "string",
              enum: ["json", "markdown"],
              default: "markdown",
            },
          },
          required: ["crateDir"],
        },
      },
      {
        name: "clad_verify_and_receipt",
        description:
          "Run independent Spec-Lock verification, static anti-cheat/TCB scanning, --no-cache checking, and optional parallel Spec Mutation Testing to emit a Verification & TCB Audit Receipt.",
        inputSchema: {
          type: "object",
          properties: {
            crateDir: { type: "string", description: "Absolute path to the crate" },
            requireSpecLock: { type: "boolean", default: true },
            runMutationChecks: { type: "boolean", default: false },
            maxMutants: { type: "integer", minimum: 1, maximum: 100, default: 25 },
            concurrency: { type: "integer", minimum: 1, maximum: 16, default: 4 },
            format: {
              type: "string",
              enum: ["json", "markdown"],
              default: "markdown",
            },
          },
          required: ["crateDir"],
        },
      },
      {
        name: "clad_analyze_rust_migration",
        description:
          "Analyze a Rust .rs file for incremental Rattle migration (functions, unsafe/FFI, porting challenges) and optionally bootstrap a #![dialect(Rust)] Rattle crate.",
        inputSchema: {
          type: "object",
          properties: {
            rustFilePath: { type: "string", description: "Absolute path to .rs file" },
            bootstrapOutDir: {
              type: "string",
              description: "Optional output directory to scaffold a #![dialect(Rust)] Rattle crate",
            },
            crateName: { type: "string" },
          },
          required: ["rustFilePath"],
        },
      },
      {
        name: "clad_plan_module",
        description:
          "Invoke the Planner/Decomposer subagent to break an objective or Rust module into a bottom-up verifiable Rattle DAG plan.",
        inputSchema: {
          type: "object",
          properties: {
            objective: { type: "string" },
            existingContext: { type: "string" },
          },
          required: ["objective"],
        },
      },
    ];
    return {
      tools: allowSpecLockWrite
        ? allTools
        : allTools.filter((t) => t.name !== "clad_lock_specs"),
    };
  });

  server.setRequestHandler(CallToolRequestSchema, async (request) => {
    const { name, arguments: rawArgs } = request.params;
    const args = rawArgs ?? {};

    try {
      switch (name) {
      case "clad_doctor": {
        const status = inspectToolchain(config);
        const guidance: string[] = [];
        if (status.mode === "unavailable") {
          guidance.push(
            `No antt or rattle binary was discovered. Build antt from https://github.com/anthropics/rattle (cargo build --release --manifest-path <rattle>/antt/Cargo.toml --bin antt) and set CLAD_ANTT_BIN or CLAD_RATTLE_REPO.`
          );
        }
        if (status.skillsAvailable.length > 0) {
          guidance.push(
            `Call clad_get_skill({ name: "antt" }) or clad_get_skill({ name: "rattle" }) to read the discovered SKILL.md reference guides (${status.skillsAvailable.join(", ")}).`
          );
        }
        guidance.push(
          `Call clad_init_crate to scaffold a canonical AnTT crate layout (root antt-project.json mounting ./specs alongside src/).`
        );
        guidance.push(
          `During proof development, use clad_check_antt({ targetPath, allowHoles: true }) and clad_antt_info; finish with clad_verify_and_receipt for strict --no-cache zero-hole verification.`
        );
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify({ ...status, guidance }, null, 2),
            },
          ],
        };
      }

      case "clad_get_skill": {
        const { name: skillName, maxChars } = GetSkillArgs.parse(args);
        const skill = getForkSkill(config, skillName, maxChars);
        if (!skill) {
          return {
            isError: true,
            content: [
              {
                type: "text",
                text: `Skill "${skillName}" is not available. Configure a Rattle fork containing skills/${skillName}/SKILL.md (see clad_doctor).`,
              },
            ],
          };
        }
        const header = `# Skill: ${skill.name} (${skill.path})${skill.truncated ? " [truncated]" : ""}\n\n`;
        return {
          content: [{ type: "text", text: `${header}${skill.content}` }],
        };
      }

      case "clad_init_crate": {
        const { crateDir, crateName, includeBazel, overwrite } =
          InitCrateArgs.parse(args);
        assertInsideWorkspaceRoot(crateDir, workspaceRoot);
        const result = initAnTTCrate(crateDir, crateName, {
          includeBazel,
          overwrite,
        });
        return {
          content: [{ type: "text", text: JSON.stringify(result, null, 2) }],
        };
      }

      case "clad_lock_specs": {
        if (!allowSpecLockWrite) {
          return {
            isError: true,
            content: [
              {
                type: "text",
                text: "clad_lock_specs is disabled in this session (specs are pre-locked).",
              },
            ],
          };
        }
        const { crateDir, approvedBy, makeSpecsReadOnly } =
          LockSpecsArgs.parse(args);
        assertInsideWorkspaceRoot(crateDir, workspaceRoot);
        // Never allow MCP callers to silently overwrite an existing .clad-lock.json
        const manifest = createSpecLock(crateDir, {
          approvedBy,
          makeSpecsReadOnly,
          overwrite: false,
        });
        return {
          content: [{ type: "text", text: JSON.stringify(manifest, null, 2) }],
        };
      }

      case "clad_check_spec_lock": {
        const { crateDir } = CheckSpecLockArgs.parse(args);
        assertInsideWorkspaceRoot(crateDir, workspaceRoot);
        const loaded = loadSpecLockSafe(crateDir);
        if (!loaded.present) {
          return {
            isError: true,
            content: [
              {
                type: "text",
                text: `No .clad-lock.json found in ${crateDir}. Run clad_lock_specs first.`,
              },
            ],
          };
        }
        if (!loaded.manifest) {
          return {
            isError: true,
            content: [
              {
                type: "text",
                text: JSON.stringify(
                  {
                    verified: false,
                    violations: [
                      {
                        code: "MANIFEST_TAMPERED",
                        path: LOCK_FILENAME,
                        detail: loaded.error ?? "Corrupt .clad-lock.json",
                      },
                    ],
                  },
                  null,
                  2
                ),
              },
            ],
          };
        }
        const result = verifySpecLock(crateDir, loaded.manifest);
        return {
          isError: !result.verified,
          content: [{ type: "text", text: JSON.stringify(result, null, 2) }],
        };
      }

      case "clad_check_antt": {
        const { targetPath, allowHoles, cwd } = CheckAnttArgs.parse(args);
        assertInsideWorkspaceRoot(targetPath, workspaceRoot);
        if (cwd) assertInsideWorkspaceRoot(cwd, workspaceRoot);
        const result = runAnttCheck(config, targetPath, {
          noCache: true,
          allowHoles,
          cwd,
        });
        return {
          isError: !result.passed,
          content: [{ type: "text", text: JSON.stringify(result, null, 2) }],
        };
      }

      case "clad_antt_info": {
        const { targetSpec, cwd } = AnttInfoArgs.parse(args);
        const specPath = targetSpec.split(":")[0] ?? targetSpec;
        assertInsideWorkspaceRoot(specPath, workspaceRoot);
        if (cwd) assertInsideWorkspaceRoot(cwd, workspaceRoot);
        const result = runAnttInfoJson(config, targetSpec, { cwd });
        return {
          isError: !result.ok,
          content: [{ type: "text", text: JSON.stringify(result, null, 2) }],
        };
      }

      case "clad_mutate_specs": {
        const { crateDir, maxMutants, concurrency, format } =
          MutateSpecsArgs.parse(args);
        assertInsideWorkspaceRoot(crateDir, workspaceRoot);
        const report = await runSpecMutationSuiteAsync(config, crateDir, {
          maxMutants,
          concurrency,
        });
        const text =
          format === "markdown"
            ? formatMutationMarkdown(report)
            : JSON.stringify(report, null, 2);
        return {
          isError: !report.passed,
          content: [{ type: "text", text }],
        };
      }

      case "clad_verify_and_receipt": {
        const {
          crateDir,
          requireSpecLock,
          runMutationChecks,
          maxMutants,
          concurrency,
          format,
        } = VerifyReceiptArgs.parse(args);
        assertInsideWorkspaceRoot(crateDir, workspaceRoot);
        const receipt = await verifyCrateAndBuildReceiptAsync(config, crateDir, {
          requireSpecLock,
          runMutationChecks,
          maxMutants,
          concurrency,
        });
        const text =
          format === "markdown"
            ? formatReceiptMarkdown(receipt)
            : JSON.stringify(receipt, null, 2);
        return {
          isError:
            receipt.overallVerdict === "FAILED" ||
            receipt.overallVerdict === "BLOCKED" ||
            receipt.overallVerdict === "WEAK_SPEC",
          content: [{ type: "text", text }],
        };
      }

      case "clad_analyze_rust_migration": {
        const { rustFilePath, bootstrapOutDir, crateName } =
          AnalyzeRustMigrationArgs.parse(args);
        assertInsideWorkspaceRoot(rustFilePath, workspaceRoot);
        if (bootstrapOutDir) {
          assertInsideWorkspaceRoot(bootstrapOutDir, workspaceRoot);
          const bootstrapped = bootstrapRustDialectCrate(
            rustFilePath,
            bootstrapOutDir,
            crateName
          );
          return {
            content: [
              { type: "text", text: JSON.stringify(bootstrapped, null, 2) },
            ],
          };
        }
        const analysis = analyzeRustSource(rustFilePath);
        return {
          content: [{ type: "text", text: JSON.stringify(analysis, null, 2) }],
        };
      }

      case "clad_plan_module": {
        const { objective, existingContext } = PlanModuleArgs.parse(args);
        if (!hasApiKeyForRole(config, "planner")) {
          const fallback = {
            mode: "host_agent_template",
            objective,
            existingContext: existingContext ?? "",
            systemPrompt: PLANNER_SYSTEM_PROMPT,
            modulePlanJsonSchema: MODULE_PLAN_JSON_SCHEMA,
            instructions:
              "No server-side LLM API key is configured for clad_plan_module. As the calling MCP host agent, follow systemPrompt to produce a validated bottom-up ModulePlan JSON object matching modulePlanJsonSchema (leaf specs/types first, implementations and proofs after, acyclic dependencies).",
          };
          return {
            content: [{ type: "text", text: JSON.stringify(fallback, null, 2) }],
          };
        }
        try {
          const provider = createProviderForRole(config, "planner");
          const orchestrator = new CentralOrchestrator(config, provider);
          const plan = await orchestrator.planModule(
            objective,
            existingContext ?? ""
          );
          return {
            content: [{ type: "text", text: JSON.stringify(plan, null, 2) }],
          };
        } catch (err) {
          return {
            isError: true,
            content: [
              {
                type: "text",
                text: err instanceof Error ? err.message : String(err),
              },
            ],
          };
        }
      }

      default:
        return {
          isError: true,
          content: [{ type: "text", text: `Unknown tool: ${name}` }],
        };
      }
    } catch (err) {
      return {
        isError: true,
        content: [
          {
            type: "text",
            text: err instanceof Error ? err.message : String(err),
          },
        ],
      };
    }
  });

  return server;
}

export async function startMcpStdioServer(
  config: HarnessConfig = loadConfig()
): Promise<void> {
  const server = createCladMcpServer(config);
  const transport = new StdioServerTransport();
  await server.connect(transport);
}
