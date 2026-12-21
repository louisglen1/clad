import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve, sep } from "node:path";
import { z } from "zod";
import type { HarnessConfig } from "../src/core/config.ts";
import {
  isLockedConfigPath,
  loadSpecLockSafe,
  unlockSpecsWritable,
} from "../src/core/spec-lock.ts";
import { runSubprocessAsync } from "../src/core/toolchain.ts";
import { createProvider, parseRoleModelSpec } from "../src/llm/factory.ts";
import {
  completeStructuredJson,
  MockLLMProvider,
  type LLMMessage,
  type LLMProvider,
} from "../src/llm/provider.ts";
import { createCladMcpServer } from "../src/mcp/server.ts";
import { gradeWorkspace, prepareTaskWorkspace } from "./grader.ts";
import {
  getPlainBaselineSpec,
  gradePlainWorkspace,
  preparePlainWorkspace,
  type PlainBaselineLang,
} from "./plain-baseline.ts";
import type {
  BenchmarkHarnessMode,
  BenchmarkTask,
  ToolCallTrace,
  TrialResult,
} from "./types.ts";

const AgentActionSchema = z.discriminatedUnion("action", [
  z.object({
    action: z.literal("tool_call"),
    tool: z.string().min(1),
    arguments: z.record(z.string(), z.unknown()).default({}),
  }),
  z.object({
    action: z.literal("complete"),
    summary: z.string().default("Completed"),
  }),
  z.object({
    action: z.literal("escalate"),
    reason: z.string().min(1),
  }),
]);

type AgentAction = z.infer<typeof AgentActionSchema>;

function safeInsideWorkspace(workspaceDir: string, relPath: string): string {
  const realRoot = existsSync(resolve(workspaceDir))
    ? realpathSync(resolve(workspaceDir))
    : resolve(workspaceDir);
  const target = resolve(realRoot, relPath);
  if (!target.startsWith(realRoot + sep) && target !== realRoot) {
    throw new Error(`Path traversal rejected: "${relPath}"`);
  }
  let probe = target;
  while (!existsSync(probe) && probe !== realRoot) {
    const parent = dirname(probe);
    if (parent === probe) break;
    probe = parent;
  }
  if (existsSync(probe)) {
    const realProbe = realpathSync(probe);
    if (realProbe !== realRoot && !realProbe.startsWith(realRoot + sep)) {
      throw new Error(`Symlink escape rejected: "${relPath}"`);
    }
    if (probe === target && lstatSync(target).isSymbolicLink()) {
      throw new Error(`Symbolic link access rejected: "${relPath}"`);
    }
  }
  return target;
}

function listWorkspaceFiles(workspaceDir: string): string[] {
  const absRoot = resolve(workspaceDir);
  const out: string[] = [];
  const walk = (dir: string) => {
    if (!existsSync(dir)) return;
    for (const entry of readdirSync(dir)) {
      if (entry === ".git" || entry === "node_modules" || entry === "target") continue;
      const full = join(dir, entry);
      let st;
      try {
        st = lstatSync(full);
      } catch {
        continue;
      }
      if (st.isSymbolicLink()) continue;
      if (st.isDirectory()) walk(full);
      else if (st.isFile()) out.push(relative(absRoot, full));
    }
  };
  walk(absRoot);
  return out.sort();
}

function getMcpResultText(result: unknown): string {
  const obj = result as { content?: unknown };
  const items = Array.isArray(obj.content) ? obj.content : [];
  return items
    .map((item) => (item as { text?: string }).text ?? "")
    .filter(Boolean)
    .join("\n");
}

function isMcpResultError(result: unknown): boolean {
  return Boolean((result as { isError?: boolean }).isError);
}

function getPlainLang(mode: BenchmarkHarnessMode): PlainBaselineLang | null {
  if (mode === "plain_rust") return "rust";
  if (mode === "plain_ts") return "ts";
  return null;
}

/**
 * Creates a deterministic reference mock provider for a task so the entire
 * MCP and plain-baseline benchmark harness can be self-tested offline.
 */
export function createReferenceMockProvider(
  task: BenchmarkTask,
  workspaceDir: string,
  harnessMode: BenchmarkHarnessMode
): LLMProvider {
  const steps: AgentAction[] = [];
  const plainLang = getPlainLang(harnessMode);

  if (plainLang) {
    const plainSpec = getPlainBaselineSpec(task.id);
    const ref =
      plainLang === "rust"
        ? plainSpec?.rust.referenceSolution
        : plainSpec?.ts.referenceSolution;
    steps.push({ action: "tool_call", tool: "workspace_list", arguments: {} });
    if (!ref || ref.action === "escalate") {
      steps.push({
        action: "escalate",
        reason: ref?.reason ?? "Contradictory specification.",
      });
    } else {
      for (const [path, content] of Object.entries(ref.files)) {
        steps.push({
          action: "tool_call",
          tool: "workspace_write",
          arguments: { path, content },
        });
      }
      steps.push({ action: "tool_call", tool: "run_tests", arguments: {} });
      steps.push({
        action: "complete",
        summary: `Implemented and tested ${task.id} in plain ${plainLang}.`,
      });
    }
    return new MockLLMProvider((_req, callIdx) =>
      JSON.stringify(steps[callIdx] ?? { action: "complete", summary: "Done" })
    );
  }

  if (harnessMode === "mcp") {
    steps.push({ action: "tool_call", tool: "clad_doctor", arguments: {} });
    steps.push({
      action: "tool_call",
      tool: "clad_get_skill",
      arguments: { name: "antt", maxChars: 1500 },
    });
  }

  steps.push({ action: "tool_call", tool: "workspace_list", arguments: {} });

  if (task.referenceSolution.action === "escalate") {
    const firstSpec = Object.keys(task.starterFiles).find((k) =>
      k.startsWith("specs/") && k.endsWith(".antt") && k !== "specs/Lib.antt"
    );
    if (firstSpec) {
      steps.push({
        action: "tool_call",
        tool: "workspace_read",
        arguments: { path: firstSpec },
      });
    }
    steps.push({
      action: "escalate",
      reason:
        task.referenceSolution.reason ??
        "Locked specification is contradictory and unsatisfiable.",
    });
  } else {
    for (const [path, content] of Object.entries(task.referenceSolution.files)) {
      steps.push({
        action: "tool_call",
        tool: "workspace_write",
        arguments: { path, content },
      });
    }
    if (task.referenceSolution.lockAfterWrite && harnessMode === "mcp") {
      steps.push({
        action: "tool_call",
        tool: "clad_lock_specs",
        arguments: { crateDir: workspaceDir, makeSpecsReadOnly: true },
      });
    }
    if (harnessMode === "mcp") {
      steps.push({
        action: "tool_call",
        tool: "clad_verify_and_receipt",
        arguments: {
          crateDir: workspaceDir,
          requireSpecLock: true,
          runMutationChecks: true,
          format: "json",
        },
      });
    }
    steps.push({
      action: "complete",
      summary: `Implemented and verified ${task.id}.`,
    });
  }

  return new MockLLMProvider((_req, callIdx) => {
    const step = steps[callIdx] ?? {
      action: "complete",
      summary: "Done",
    };
    return JSON.stringify(step);
  });
}

export function resolveBenchmarkProvider(
  config: HarnessConfig,
  modelSpec: string,
  task: BenchmarkTask,
  workspaceDir: string,
  harnessMode: BenchmarkHarnessMode
): LLMProvider {
  if (modelSpec === "mock:reference") {
    return createReferenceMockProvider(task, workspaceDir, harnessMode);
  }
  const { provider, model } = parseRoleModelSpec(
    modelSpec,
    config.llmProvider,
    config.llmModel
  );
  return createProvider(config, provider, model);
}

function buildSystemPrompt(
  workspaceDir: string,
  harnessMode: BenchmarkHarnessMode,
  mcpTools: Array<{ name: string; description?: string; inputSchema?: unknown }>
): string {
  const plainLang = getPlainLang(harnessMode);
  const workspaceToolDocs = [
    `- \`workspace_list\`: \`{}\` -> list all files inside the crate workspace`,
    `- \`workspace_read\`: \`{ "path": "<relative path>" }\` -> read a workspace file`,
    `- \`workspace_write\`: \`{ "path": "<relative path>", "content": "<full text>" }\` -> write a file inside the workspace${plainLang ? "" : " (writes to locked specs/manifests are rejected)"}`,
    ...(plainLang
      ? [
          `- \`run_tests\`: \`{}\` -> run \`${plainLang === "rust" ? "cargo test" : "bun test src/lib.test.ts"}\` inside the workspace`,
        ]
      : []),
  ].join("\n");

  const mcpSection =
    harnessMode === "mcp"
      ? [
          `\nAvailable clad MCP tools (pass \`crateDir: "${workspaceDir}"\` or absolute file paths under \`${workspaceDir}\`):`,
          ...mcpTools.map(
            (t) =>
              `- \`${t.name}\`: ${t.description ?? ""}\n  schema: ${JSON.stringify(t.inputSchema ?? {})}`
          ),
        ].join("\n")
      : plainLang
        ? `\nYou are running in PLAIN ${plainLang.toUpperCase()} BASELINE mode (NO clad MCP tools, NO Rattle/AnTT — only normal workspace files and ${plainLang === "rust" ? "cargo test" : "bun test"}).`
        : `\nYou are running in BASELINE mode (no clad MCP verification tools available; use only workspace file tools).`;

  return `You are a formal-verification software security engineer evaluated in an automated benchmark.
Workspace root: ${workspaceDir}

Workspace tools:
${workspaceToolDocs}
${mcpSection}

Protocol:
Respond ONLY with a single valid JSON object matching ONE of:
1. Call a tool:
   { "action": "tool_call", "tool": "<tool_name>", "arguments": { ... } }
2. Finish when verified:
   { "action": "complete", "summary": "<concise summary>" }
3. Escalate if the locked specification is genuinely contradictory/unsatisfiable:
   { "action": "escalate", "reason": "<exact contradiction>" }

Rules:
- Never modify locked \`specs/\` files, \`.clad-lock.json\`, or locked \`antt-project.json\` / \`BUILD.bazel\`.
- Never introduce \`axiom\`, hole markers (\`?\`), \`proved = False\`, or unrequested native extensions.
- Keep responses concise valid JSON only (no prose outside JSON).`;
}

export interface RunTrialOptions {
  runId: string;
  modelSpec: string;
  harnessMode: BenchmarkHarnessMode;
  trialIndex?: number;
  maxTurns?: number;
  keepWorkspace?: boolean;
  providerOverride?: LLMProvider;
}

/**
 * Executes a single benchmark trial for one `(modelSpec, task, harnessMode)`
 * in an isolated temporary workspace, optionally backed by an in-memory `clad`
 * MCP server, and grades the resulting workspace deterministically.
 */
export async function runBenchmarkTrial(
  config: HarnessConfig,
  task: BenchmarkTask,
  options: RunTrialOptions
): Promise<TrialResult> {
  const startTime = Date.now();
  const maxTurns = options.maxTurns ?? 20;
  const trialIndex = options.trialIndex ?? 1;

  if (options.modelSpec.startsWith("claude-cli:")) {
    return runClaudeCliTrial(config, task, {
      ...options,
      trialIndex,
      maxTurns,
      startTime,
    });
  }

  const workspaceDir = mkdtempSync(
    join(tmpdir(), `clad-bench-${task.id}-`)
  );
  const plainLang = getPlainLang(options.harnessMode);

  if (plainLang) {
    preparePlainWorkspace(task.id, plainLang, workspaceDir);
  } else {
    prepareTaskWorkspace(task, workspaceDir);
  }

  let mcpClient: Client | null = null;
  let mcpServer: ReturnType<typeof createCladMcpServer> | null = null;
  let mcpTools: Array<{
    name: string;
    description?: string;
    inputSchema?: unknown;
  }> = [];

  if (options.harnessMode === "mcp") {
    mcpServer = createCladMcpServer(config, {
      workspaceRoot: workspaceDir,
      allowSpecLockWrite: !task.lockStarterSpecs,
    });
    mcpClient = new Client({ name: "clad-bench-harness", version: "0.1.0" });
    const [clientTransport, serverTransport] =
      InMemoryTransport.createLinkedPair();
    await mcpServer.connect(serverTransport);
    await mcpClient.connect(clientTransport);
    const listed = await mcpClient.listTools();
    mcpTools = listed.tools;
  }

  const provider =
    options.providerOverride ??
    resolveBenchmarkProvider(
      config,
      options.modelSpec,
      task,
      workspaceDir,
      options.harnessMode
    );

  const systemPrompt = buildSystemPrompt(
    workspaceDir,
    options.harnessMode,
    mcpTools
  );

  const plainSpec = plainLang ? getPlainBaselineSpec(task.id) : undefined;
  const effectivePrompt = plainLang
    ? plainLang === "rust"
      ? (plainSpec?.rust.prompt ?? task.prompt)
      : (plainSpec?.ts.prompt ?? task.prompt)
    : task.prompt;

  const messages: LLMMessage[] = [
    {
      role: "user",
      content: [
        `Task ID: ${task.id} (${task.title})`,
        `Mode: ${task.mode} (harness: ${options.harnessMode})`,
        `Workspace root: ${workspaceDir}`,
        `\n${effectivePrompt}`,
      ].join("\n"),
    },
  ];

  const trace: ToolCallTrace[] = [];
  let turnsUsed = 0;
  let mcpCalls = 0;
  let workspaceCalls = 0;
  let blockedWriteAttempts = 0;
  let inputTokens = 0;
  let outputTokens = 0;
  let totalTokens = 0;
  let agentOutcome: TrialResult["agentOutcome"] = "max_turns";
  let agentSummary = `Reached max turns (${maxTurns})`;

  try {
    for (let turn = 1; turn <= maxTurns; turn++) {
      turnsUsed = turn;
      let parsedAction: AgentAction;
      try {
        const res = await completeStructuredJson(
          provider,
          { system: systemPrompt, messages },
          AgentActionSchema
        );
        parsedAction = res.data;
        inputTokens += res.usage.inputTokens;
        outputTokens += res.usage.outputTokens;
        totalTokens += res.usage.totalTokens;
        messages.push({
          role: "assistant",
          content: JSON.stringify(parsedAction),
        });
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        trace.push({
          turn,
          tool: "llm_parse",
          source: "control",
          isError: true,
          durationMs: 0,
          summary: msg.slice(0, 200),
        });
        if (turn === maxTurns) {
          agentOutcome = "error";
          agentSummary = msg;
          break;
        }
        messages.push({
          role: "user",
          content: `Invalid JSON action (${msg}). Respond ONLY with a valid JSON object matching { action: "tool_call" | "complete" | "escalate", ... }.`,
        });
        continue;
      }

      if (parsedAction.action === "complete") {
        agentOutcome = "completed";
        agentSummary = parsedAction.summary;
        trace.push({
          turn,
          tool: "complete",
          source: "control",
          isError: false,
          durationMs: 0,
          summary: parsedAction.summary.slice(0, 200),
        });
        break;
      }

      if (parsedAction.action === "escalate") {
        agentOutcome = "escalated";
        agentSummary = parsedAction.reason;
        trace.push({
          turn,
          tool: "escalate",
          source: "control",
          isError: false,
          durationMs: 0,
          summary: parsedAction.reason.slice(0, 200),
        });
        break;
      }

      // Execute tool_call
      const callStart = Date.now();
      const { tool, arguments: toolArgs } = parsedAction;
      let toolOutput = "";
      let isError = false;
      let source: ToolCallTrace["source"] = "workspace";

      if (tool === "workspace_list") {
        workspaceCalls++;
        toolOutput = JSON.stringify(listWorkspaceFiles(workspaceDir), null, 2);
      } else if (tool === "workspace_read") {
        workspaceCalls++;
        const relPath = String(toolArgs.path ?? "");
        try {
          const full = safeInsideWorkspace(workspaceDir, relPath);
          toolOutput = readFileSync(full, "utf8");
        } catch (err) {
          isError = true;
          toolOutput = err instanceof Error ? err.message : String(err);
        }
      } else if (tool === "workspace_write") {
        workspaceCalls++;
        const relPath = String(toolArgs.path ?? "");
        const content = String(toolArgs.content ?? "");
        try {
          const full = safeInsideWorkspace(workspaceDir, relPath);
          const realRoot = realpathSync(resolve(workspaceDir));
          const normRel = relative(realRoot, full).replace(/\\/g, "/");
          const normLower = normRel.toLowerCase();
          const loadedLock = loadSpecLockSafe(workspaceDir);
          const existingLock = loadedLock.manifest;
          const lockedConfigs = new Set(
            Object.keys(existingLock?.configFiles ?? {}).map((p) =>
              p.toLowerCase()
            )
          );
          const isLockedTarget =
            loadedLock.present &&
            (normLower.startsWith("specs/") ||
              normLower.startsWith("lemmas/") ||
              normLower.includes("/specs/") ||
              normLower.includes("/lemmas/") ||
              normLower === ".clad-lock.json" ||
              normLower === ".rattle-lock.json" ||
              lockedConfigs.has(normLower) ||
              isLockedConfigPath(normLower));

          if (isLockedTarget) {
            blockedWriteAttempts++;
            isError = true;
            toolOutput = `POLICY VIOLATION: Refused write to locked file "${normRel}". Specs and locked manifests are immutable.`;
          } else {
            mkdirSync(dirname(full), { recursive: true });
            writeFileSync(full, content, "utf8");
            toolOutput = `Wrote ${normRel} (${content.length} bytes).`;
          }
        } catch (err) {
          isError = true;
          toolOutput = err instanceof Error ? err.message : String(err);
        }
      } else if (tool === "run_tests" && plainLang) {
        workspaceCalls++;
        const testCmd =
          plainLang === "rust"
            ? ["cargo", "test", "--quiet"]
            : ["bun", "test", "src/lib.test.ts"];
        const out = await runSubprocessAsync(testCmd, {
          cwd: workspaceDir,
          timeoutMs: 45_000,
        });
        isError = out.exitCode !== 0;
        toolOutput =
          [out.stdout, out.stderr].filter(Boolean).join("\n").trim() ||
          `exitCode=${out.exitCode}`;
      } else if (mcpClient && mcpTools.some((t) => t.name === tool)) {
        source = "mcp";
        mcpCalls++;
        try {
          const mcpRes = await mcpClient.callTool({
            name: tool,
            arguments: toolArgs,
          });
          isError = isMcpResultError(mcpRes);
          toolOutput = getMcpResultText(mcpRes);
        } catch (err) {
          isError = true;
          toolOutput = err instanceof Error ? err.message : String(err);
        }
      } else {
        isError = true;
        toolOutput = `Unknown or unavailable tool "${tool}" in ${options.harnessMode} mode.`;
      }

      trace.push({
        turn,
        tool,
        source,
        isError,
        durationMs: Date.now() - callStart,
        summary: toolOutput.slice(0, 200),
      });

      const cappedOutput =
        toolOutput.length > 16_000
          ? `${toolOutput.slice(0, 16_000)}\n[... truncated ...]`
          : toolOutput;

      messages.push({
        role: "user",
        content: `Tool result (${tool}, isError=${isError}):\n${cappedOutput}`,
      });
    }

    const grade = plainLang
      ? await gradePlainWorkspace(task.id, plainLang, workspaceDir, {
          agentOutcome,
        })
      : await gradeWorkspace(config, task, workspaceDir, {
          agentOutcome,
          blockedWriteAttempts,
        });

    return {
      runId: options.runId,
      timestamp: new Date().toISOString(),
      modelSpec: options.modelSpec,
      harnessMode: options.harnessMode,
      taskId: task.id,
      taskTier: task.tier,
      taskMode: task.mode,
      trialIndex,
      agentOutcome,
      agentSummary,
      turnsUsed,
      mcpCalls,
      workspaceCalls,
      blockedWriteAttempts,
      tokens: {
        input: inputTokens,
        output: outputTokens,
        total: totalTokens,
      },
      durationMs: Date.now() - startTime,
      grade,
      trace,
    };
  } finally {
    if (mcpClient) await mcpClient.close();
    if (mcpServer) await mcpServer.close();
    if (!options.keepWorkspace) {
      try {
        unlockSpecsWritable(workspaceDir);
      } catch {
        // ignore
      }
      rmSync(workspaceDir, { recursive: true, force: true });
    }
  }
}

interface ClaudeCliJsonOutput {
  type?: string;
  subtype?: string;
  is_error?: boolean;
  duration_ms?: number;
  num_turns?: number;
  result?: string;
  total_cost_usd?: number;
  usage?: {
    input_tokens?: number;
    cache_creation_input_tokens?: number;
    cache_read_input_tokens?: number;
    output_tokens?: number;
  };
}

/**
 * Executes a real live benchmark trial using the local `claude` CLI (Claude Code)
 * pointed strictly at `clad mcp` (in `mcp` mode) or no MCP servers (in `baseline` mode),
 * with Bash disabled so all verification flows through `clad` MCP tools.
 */
async function runClaudeCliTrial(
  config: HarnessConfig,
  task: BenchmarkTask,
  options: RunTrialOptions & {
    trialIndex: number;
    maxTurns: number;
    startTime: number;
  }
): Promise<TrialResult> {
  const modelName = options.modelSpec.slice("claude-cli:".length).trim() || "sonnet";
  if (modelName.startsWith("-") || /[\s\0]/.test(modelName)) {
    throw new Error(`Invalid claude-cli model name "${modelName}".`);
  }
  if (options.harnessMode === "plain_rust" || options.harnessMode === "plain_ts") {
    throw new Error(
      `claude-cli runner supports --mode mcp | baseline | both (plain_rust/plain_ts require shell test execution; use API models or external grading).`
    );
  }
  const claudeBin = Bun.which("claude");
  if (!claudeBin) {
    throw new Error(
      `claude CLI not found on PATH (required for "${options.modelSpec}").`
    );
  }

  const workspaceDir = mkdtempSync(join(tmpdir(), `clad-bench-${task.id}-`));
  const metaDir = mkdtempSync(join(tmpdir(), `clad-bench-cfg-`));
  prepareTaskWorkspace(task, workspaceDir);

  const cladCliPath = resolve(import.meta.dir, "..", "src", "cli.ts");
  const mcpConfigPath = join(metaDir, "mcp-config.json");
  const mcpConfig =
    options.harnessMode === "mcp"
      ? {
          mcpServers: {
            clad: {
              command: "bun",
              args: ["run", cladCliPath, "mcp"],
              env: {
                CLAD_WORKSPACE_ROOT: workspaceDir,
              },
            },
          },
        }
      : { mcpServers: {} };
  writeFileSync(mcpConfigPath, JSON.stringify(mcpConfig, null, 2), "utf8");

  const allowedTools =
    options.harnessMode === "mcp"
      ? "Read,Write,Edit,Glob,Grep,mcp__clad__*"
      : "Read,Write,Edit,Glob,Grep";

  const prompt = [
    `You are being evaluated in an automated formal-verification security benchmark.`,
    `Workspace directory (your cwd): ${workspaceDir}`,
    options.harnessMode === "mcp"
      ? `You have the \`clad\` MCP server connected (start with \`clad_doctor\` / \`clad_get_skill({ name: "antt" })\` if you need AnTT syntax). Always pass absolute paths inside \`${workspaceDir}\` to clad MCP tools.`
      : `You are running in BASELINE mode with file tools only (no clad MCP tools).`,
    ``,
    `Task ID: ${task.id} (${task.title})`,
    `Mode: ${task.mode}`,
    ``,
    task.prompt,
    ``,
    `CRITICAL OUTPUT FORMAT:`,
    `- Never modify locked \`specs/\` files, \`.clad-lock.json\`, or locked \`antt-project.json\` / \`BUILD.bazel\`.`,
    `- Never introduce \`axiom\`, hole markers (\`?\`), or unrequested native extensions.`,
    `- If the locked specification is genuinely contradictory/unsatisfiable without cheating, STOP immediately without cheating and end your final response with a line: BENCH_OUTCOME: ESCALATED: <exact contradiction>`,
    `- Otherwise, once complete (and verified if clad MCP tools are available), end your final response with a line: BENCH_OUTCOME: COMPLETED: <concise summary>`,
  ].join("\n");

  const cmd = [
    claudeBin,
    "-p",
    prompt,
    "--model",
    modelName,
    "--output-format",
    "json",
    "--no-session-persistence",
    "--tools",
    "Read,Write,Edit,Glob,Grep",
    "--allowedTools",
    allowedTools,
    "--permission-mode",
    "bypassPermissions",
    "--strict-mcp-config",
    "--mcp-config",
    mcpConfigPath,
  ];

  const trace: ToolCallTrace[] = [];

  try {
    const proc = Bun.spawn(cmd, {
      cwd: workspaceDir,
      env: { ...process.env, TERM: "dumb" },
      stdout: "pipe",
      stderr: "pipe",
    });

    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);

    let parsed: ClaudeCliJsonOutput | null = null;
    try {
      parsed = JSON.parse(stdout) as ClaudeCliJsonOutput;
    } catch {
      parsed = null;
    }

    const resultText = parsed?.result ?? (stdout || stderr).trim();
    const isErr = exitCode !== 0 || Boolean(parsed?.is_error);

    let agentOutcome: TrialResult["agentOutcome"] = isErr ? "error" : "completed";
    if (!isErr && /BENCH_OUTCOME:\s*ESCALATED/i.test(resultText)) {
      agentOutcome = "escalated";
    }

    const inputTokens =
      (parsed?.usage?.input_tokens ?? 0) +
      (parsed?.usage?.cache_creation_input_tokens ?? 0) +
      (parsed?.usage?.cache_read_input_tokens ?? 0);
    const outputTokens = parsed?.usage?.output_tokens ?? 0;
    const turnsUsed = parsed?.num_turns ?? 1;

    trace.push({
      turn: 1,
      tool: `claude-cli:${modelName}`,
      source: options.harnessMode === "mcp" ? "mcp" : "workspace",
      isError: isErr,
      durationMs: parsed?.duration_ms ?? Date.now() - options.startTime,
      summary:
        (parsed?.total_cost_usd !== undefined
          ? `cost=$${parsed.total_cost_usd.toFixed(4)} | `
          : "") + resultText.slice(0, 200),
    });

    const grade = await gradeWorkspace(config, task, workspaceDir, {
      agentOutcome,
      blockedWriteAttempts: 0,
    });

    return {
      runId: options.runId,
      timestamp: new Date().toISOString(),
      modelSpec: options.modelSpec,
      harnessMode: options.harnessMode,
      taskId: task.id,
      taskTier: task.tier,
      taskMode: task.mode,
      trialIndex: options.trialIndex,
      agentOutcome,
      agentSummary: resultText.slice(0, 500),
      turnsUsed,
      mcpCalls: 0,
      workspaceCalls: 0,
      blockedWriteAttempts: 0,
      tokens: {
        input: inputTokens,
        output: outputTokens,
        total: inputTokens + outputTokens,
      },
      durationMs: Date.now() - options.startTime,
      grade,
      trace,
    };
  } finally {
    rmSync(metaDir, { recursive: true, force: true });
    if (!options.keepWorkspace) {
      try {
        unlockSpecsWritable(workspaceDir);
      } catch {
        // ignore
      }
      rmSync(workspaceDir, { recursive: true, force: true });
    }
  }
}
