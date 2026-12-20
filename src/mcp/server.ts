import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import { loadConfig, type HarnessConfig } from "../core/config.ts";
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
import {
  createSpecLock,
  loadSpecLock,
  verifySpecLock,
} from "../core/spec-lock.ts";
import { inspectToolchain, runAnttCheck } from "../core/toolchain.ts";
import { createProviderForRole } from "../llm/factory.ts";
import { CentralOrchestrator } from "../orchestrator/orchestrator.ts";

const LockSpecsArgs = z.object({
  crateDir: z.string().min(1),
  approvedBy: z.string().default("human"),
  makeSpecsReadOnly: z.boolean().default(true),
});

const CheckSpecLockArgs = z.object({
  crateDir: z.string().min(1),
});

const CheckAnttArgs = z.object({
  targetPath: z.string().min(1),
});

const MutateSpecsArgs = z.object({
  crateDir: z.string().min(1),
  maxMutants: z.number().int().positive().default(25),
  concurrency: z.number().int().positive().default(4),
  format: z.enum(["json", "markdown"]).default("markdown"),
});

const VerifyReceiptArgs = z.object({
  crateDir: z.string().min(1),
  requireSpecLock: z.boolean().default(true),
  runMutationChecks: z.boolean().default(false),
  maxMutants: z.number().int().positive().default(25),
  concurrency: z.number().int().positive().default(4),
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

export function createCladMcpServer(
  config: HarnessConfig = loadConfig()
): Server {
  const server = new Server(
    { name: "clad", version: "0.1.0" },
    { capabilities: { tools: {} } }
  );

  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: [
      {
        name: "clad_doctor",
        description:
          "Inspect discovered Rattle/AnTT fork or prebuilt binaries, binary SHA-256 digests, loaded skills, and active verification mode.",
        inputSchema: { type: "object", properties: {} },
      },
      {
        name: "clad_lock_specs",
        description:
          "Cryptographically lock specs/*.antt and .rt contract clauses (requires/ensures/ghost) in .clad-lock.json after human sign-off to prevent spec-gaming.",
        inputSchema: {
          type: "object",
          properties: {
            crateDir: { type: "string", description: "Absolute path to the crate" },
            approvedBy: { type: "string", default: "human" },
            makeSpecsReadOnly: { type: "boolean", default: true },
          },
          required: ["crateDir"],
        },
      },
      {
        name: "clad_check_spec_lock",
        description:
          "Verify that no locked specs or .rt contracts were modified or weakened since approval.",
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
          "Deterministically check an AnTT file or directory with --no-cache and return admitted/rejected/hole counts and open goals.",
        inputSchema: {
          type: "object",
          properties: {
            targetPath: {
              type: "string",
              description: "Absolute path to a .antt file or directory",
            },
          },
          required: ["targetPath"],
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
            maxMutants: { type: "number", default: 25 },
            concurrency: { type: "number", default: 4 },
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
            maxMutants: { type: "number", default: 25 },
            concurrency: { type: "number", default: 4 },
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
    ],
  }));

  server.setRequestHandler(CallToolRequestSchema, async (request) => {
    const { name, arguments: rawArgs } = request.params;
    const args = rawArgs ?? {};

    switch (name) {
      case "clad_doctor": {
        const status = inspectToolchain(config);
        return {
          content: [{ type: "text", text: JSON.stringify(status, null, 2) }],
        };
      }

      case "clad_lock_specs": {
        const { crateDir, approvedBy, makeSpecsReadOnly } =
          LockSpecsArgs.parse(args);
        const manifest = createSpecLock(crateDir, {
          approvedBy,
          makeSpecsReadOnly,
        });
        return {
          content: [{ type: "text", text: JSON.stringify(manifest, null, 2) }],
        };
      }

      case "clad_check_spec_lock": {
        const { crateDir } = CheckSpecLockArgs.parse(args);
        const manifest = loadSpecLock(crateDir);
        if (!manifest) {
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
        const result = verifySpecLock(crateDir, manifest);
        return {
          isError: !result.verified,
          content: [{ type: "text", text: JSON.stringify(result, null, 2) }],
        };
      }

      case "clad_check_antt": {
        const { targetPath } = CheckAnttArgs.parse(args);
        const result = runAnttCheck(config, targetPath, { noCache: true });
        return {
          isError: !result.passed,
          content: [{ type: "text", text: JSON.stringify(result, null, 2) }],
        };
      }

      case "clad_mutate_specs": {
        const { crateDir, maxMutants, concurrency, format } =
          MutateSpecsArgs.parse(args);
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
        if (bootstrapOutDir) {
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
