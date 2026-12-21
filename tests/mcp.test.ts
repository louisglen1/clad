import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig, type HarnessConfig } from "../src/core/config.ts";
import { loadForkSkills } from "../src/core/skills.ts";
import { unlockSpecsWritable } from "../src/core/spec-lock.ts";
import { createCladMcpServer } from "../src/mcp/server.ts";
import { PLANNER_SYSTEM_PROMPT } from "../src/orchestrator/prompts.ts";

const tempDirs: string[] = [];

function makeTempDir(prefix = "clad-mcp-test-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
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

async function connectTestMcp(config: HarnessConfig) {
  const server = createCladMcpServer(config);
  const client = new Client({ name: "clad-test-client", version: "0.1.0" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  return {
    client,
    server,
    close: async () => {
      await client.close();
      await server.close();
    },
  };
}

function getTextContent(result: unknown): string {
  const obj = result as { content?: unknown };
  const items = Array.isArray(obj.content) ? obj.content : [];
  const first = items[0] as { text?: string } | undefined;
  return first?.text ?? "";
}

const skipLiveAntt =
  !loadConfig().anttBinPath && process.env.CLAD_REQUIRE_LIVE_ANTT !== "true";
const skipLocalSkills = (() => {
  const skills = loadForkSkills(loadConfig());
  return !skills.antt || !skills.rattle;
})();

describe("clad MCP server UX & workflow tools", () => {
  test("lists new tools and clad_doctor includes guidance referencing clad_get_skill", async () => {
    const config = loadConfig();
    const { client, close } = await connectTestMcp(config);
    try {
      const { tools } = await client.listTools();
      const names = tools.map((t) => t.name);
      expect(names).toContain("clad_doctor");
      expect(names).toContain("clad_get_skill");
      expect(names).toContain("clad_init_crate");
      expect(names).toContain("clad_check_antt");
      expect(names).toContain("clad_antt_info");
      expect(names).toContain("clad_plan_module");

      const docRes = await client.callTool({ name: "clad_doctor", arguments: {} });
      expect(docRes.isError).toBeFalsy();
      const parsed = JSON.parse(getTextContent(docRes));
      expect(Array.isArray(parsed.guidance)).toBe(true);
      if (parsed.skillsAvailable.length > 0) {
        expect(
          parsed.guidance.some((g: string) => g.includes("clad_get_skill"))
        ).toBe(true);
      }
    } finally {
      await close();
    }
  });

  test.skipIf(skipLocalSkills)(
    "clad_get_skill returns full AnTT and Rattle SKILL.md and supports maxChars truncation",
    async () => {
      const config = loadConfig();
      const { client, close } = await connectTestMcp(config);
      try {
        const anttRes = await client.callTool({
          name: "clad_get_skill",
          arguments: { name: "antt" },
        });
        expect(anttRes.isError).toBeFalsy();
        const anttText = getTextContent(anttRes);
        expect(anttText).toContain("# Skill: antt");
        expect(anttText.length).toBeGreaterThan(1000);

        const rattleTruncRes = await client.callTool({
          name: "clad_get_skill",
          arguments: { name: "rattle", maxChars: 200 },
        });
        expect(rattleTruncRes.isError).toBeFalsy();
        const rattleText = getTextContent(rattleTruncRes);
        expect(rattleText).toContain("# Skill: rattle");
        expect(rattleText).toContain("[truncated]");
      } finally {
        await close();
      }
    }
  );

  test.skipIf(skipLiveAntt)(
    "clad_init_crate scaffolds a canonical layout that passes live antt check, lock, and mutation receipt",
    async () => {
      const config = loadConfig();
      const crateDir = makeTempDir("clad-init-");
      const { client, close } = await connectTestMcp(config);
      try {
        const initRes = await client.callTool({
          name: "clad_init_crate",
          arguments: { crateDir, crateName: "my_policy", includeBazel: true },
        });
        expect(initRes.isError).toBeFalsy();
        const initData = JSON.parse(getTextContent(initRes));
        expect(initData.crateName).toBe("my_policy");
        expect(initData.specsMountName).toBe("my_policy_specs");
        expect(initData.filesWritten).toEqual([
          "antt-project.json",
          "specs/antt-project.json",
          "specs/Lib.antt",
          "src/Lib.antt",
          "BUILD.bazel",
        ]);

        // Live antt check on scaffolded implementation
        const checkRes = await client.callTool({
          name: "clad_check_antt",
          arguments: { targetPath: join(crateDir, "src", "Lib.antt") },
        });
        expect(checkRes.isError).toBeFalsy();
        const checkData = JSON.parse(getTextContent(checkRes));
        expect(checkData.passed).toBe(true);
        expect(checkData.rejectedDeclarations).toBe(0);
        expect(checkData.holesCount).toBe(0);

        // Lock specs + manifests
        const lockRes = await client.callTool({
          name: "clad_lock_specs",
          arguments: { crateDir, makeSpecsReadOnly: true },
        });
        expect(lockRes.isError).toBeFalsy();
        const lockData = JSON.parse(getTextContent(lockRes));
        expect(Object.keys(lockData.configFiles).sort()).toEqual([
          "BUILD.bazel",
          "antt-project.json",
          "specs/antt-project.json",
        ]);

        // Strict verification + Spec Mutation Testing (cross-file Bit swap killed 100%)
        const verifyRes = await client.callTool({
          name: "clad_verify_and_receipt",
          arguments: {
            crateDir,
            requireSpecLock: true,
            runMutationChecks: true,
            format: "json",
          },
        });
        expect(verifyRes.isError).toBeFalsy();
        const receipt = JSON.parse(getTextContent(verifyRes));
        expect(receipt.specLock.verified).toBe(true);
        expect(receipt.mutationCoverage.status).toBe("STRONG_SPEC");
        expect(receipt.mutationCoverage.mutationScore).toBe(1);
        expect(receipt.overallVerdict).toBe("VERIFIED_WITH_TCB_NOTES");
      } finally {
        await close();
      }
    }
  );

  test.skipIf(skipLiveAntt)(
    "clad_check_antt supports opt-in allowHoles while clad_verify_and_receipt rejects holes; clad_antt_info returns JSON",
    async () => {
      const config = loadConfig();
      const crateDir = makeTempDir("clad-holes-");
      const { client, close } = await connectTestMcp(config);
      try {
        await client.callTool({
          name: "clad_init_crate",
          arguments: { crateDir, crateName: "hole_demo" },
        });

        // Inspect symbol info via clad_antt_info
        const srcLib = join(crateDir, "src", "Lib.antt");
        const infoRes = await client.callTool({
          name: "clad_antt_info",
          arguments: { targetSpec: `${srcLib}:5:1`, cwd: crateDir },
        });
        expect(infoRes.isError).toBeFalsy();
        const infoData = JSON.parse(getTextContent(infoRes));
        expect(infoData.ok).toBe(true);
        expect(infoData.json).toBeTruthy();
        expect(infoData.json.file).toBe(srcLib);

        // Introduce a proof hole `?`
        writeFileSync(
          srcLib,
          `from hole_demo_specs use Bit, Eq, b0, b1, refl

unfoldable pub flip : Bit → Bit
flip b0 = ?
flip b1 = b0
`,
          "utf8"
        );

        // Default clad_check_antt (allowHoles: false) MUST reject holes
        const strictCheck = await client.callTool({
          name: "clad_check_antt",
          arguments: { targetPath: srcLib },
        });
        expect(strictCheck.isError).toBe(true);
        const strictData = JSON.parse(getTextContent(strictCheck));
        expect(strictData.passed).toBe(false);
        expect(strictData.holesCount).toBe(1);

        // Iterative clad_check_antt (allowHoles: true) succeeds while reporting open goals
        const iterCheck = await client.callTool({
          name: "clad_check_antt",
          arguments: { targetPath: srcLib, allowHoles: true },
        });
        expect(iterCheck.isError).toBeFalsy();
        const iterData = JSON.parse(getTextContent(iterCheck));
        expect(iterData.passed).toBe(true);
        expect(iterData.holesCount).toBe(1);
        expect(iterData.openGoals.length).toBeGreaterThan(0);

        // clad_verify_and_receipt ALWAYS enforces zero holes & anti-cheat
        const receiptRes = await client.callTool({
          name: "clad_verify_and_receipt",
          arguments: { crateDir, requireSpecLock: false, format: "json" },
        });
        expect(receiptRes.isError).toBe(true);
        const receipt = JSON.parse(getTextContent(receiptRes));
        expect(receipt.overallVerdict).toBe("FAILED");
      } finally {
        await close();
      }
    }
  );

  test("clad_plan_module returns non-error host_agent_template fallback when no API key is configured", async () => {
    const noKeyConfig = loadConfig({
      llmProvider: "anthropic",
      anthropicApiKey: null,
      openaiApiKey: null,
      geminiApiKey: null,
    });
    const { client, close } = await connectTestMcp(noKeyConfig);
    try {
      const res = await client.callTool({
        name: "clad_plan_module",
        arguments: {
          objective: "Build a formally verified RBAC policy engine",
          existingContext: "Three roles: Admin, Editor, Viewer",
        },
      });
      expect(res.isError).toBeFalsy();
      const payload = JSON.parse(getTextContent(res));
      expect(payload.mode).toBe("host_agent_template");
      expect(payload.systemPrompt).toBe(PLANNER_SYSTEM_PROMPT);
      expect(payload.modulePlanJsonSchema.type).toBe("object");
      expect(payload.modulePlanJsonSchema.required).toContain("units");
      expect(payload.objective).toBe(
        "Build a formally verified RBAC policy engine"
      );
      expect(payload.instructions).toContain("ModulePlan");
    } finally {
      await close();
    }
  });
});
