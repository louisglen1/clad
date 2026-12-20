import { createHash } from "node:crypto";
import {
  chmodSync,
  existsSync,
  readdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { basename, join, relative, resolve } from "node:path";
import {
  SpecLockManifestSchema,
  type ExtractedContract,
  type SpecLockManifest,
  type SpecLockViolation,
} from "./types.ts";

export const LOCK_FILENAME = ".clad-lock.json";
const LEGACY_LOCK_FILENAME = ".rattle-lock.json";

export function sha256Text(input: string): string {
  return createHash("sha256").update(input, "utf8").digest("hex");
}

export function sha256File(filePath: string): string {
  return createHash("sha256").update(readFileSync(filePath)).digest("hex");
}

function walkFiles(dir: string, extension: string): string[] {
  if (!existsSync(dir)) return [];
  const out: string[] = [];
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    const st = statSync(full);
    if (st.isDirectory()) {
      out.push(...walkFiles(full, extension));
    } else if (st.isFile() && full.endsWith(extension)) {
      out.push(full);
    }
  }
  return out.sort();
}

const LOCKED_CONFIG_BASENAMES = new Set(["antt-project.json", "BUILD.bazel"]);

function walkConfigFiles(dir: string): string[] {
  if (!existsSync(dir)) return [];
  const out: string[] = [];
  for (const entry of readdirSync(dir)) {
    if (
      entry === ".git" ||
      entry === "node_modules" ||
      entry === ".memorygraph" ||
      entry === "target" ||
      entry.startsWith("bazel-")
    ) {
      continue;
    }
    const full = join(dir, entry);
    const st = statSync(full);
    if (st.isDirectory()) {
      out.push(...walkConfigFiles(full));
    } else if (st.isFile() && LOCKED_CONFIG_BASENAMES.has(basename(full))) {
      out.push(full);
    }
  }
  return out.sort();
}

function normalizeWhitespace(s: string): string {
  return s.replace(/\s+/g, " ").trim();
}

/**
 * Extracts a balanced `{ ... }` block starting at `openBraceIdx`.
 * Returns the inner text and the index immediately after the closing brace.
 */
function extractBalancedBraces(
  source: string,
  openBraceIdx: number
): { content: string; endIdx: number } | null {
  if (source[openBraceIdx] !== "{") return null;
  let depth = 0;
  let inString = false;
  let inLineComment = false;
  let inBlockComment = false;

  for (let i = openBraceIdx; i < source.length; i++) {
    const ch = source[i]!;
    const next = source[i + 1];

    if (inLineComment) {
      if (ch === "\n") inLineComment = false;
      continue;
    }
    if (inBlockComment) {
      if (ch === "*" && next === "/") {
        inBlockComment = false;
        i++;
      }
      continue;
    }
    if (inString) {
      if (ch === "\\") {
        i++;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }

    if (ch === "/" && next === "/") {
      inLineComment = true;
      i++;
      continue;
    }
    if (ch === "/" && next === "*") {
      inBlockComment = true;
      i++;
      continue;
    }
    if (ch === '"') {
      inString = true;
      continue;
    }

    if (ch === "{") {
      depth++;
    } else if (ch === "}") {
      depth--;
      if (depth === 0) {
        return {
          content: source.slice(openBraceIdx + 1, i),
          endIdx: i + 1,
        };
      }
    }
  }
  return null;
}

/**
 * Extracts function signatures, contract attributes (`#[total]`, `#[never_panics]`,
 * `#[unconfined]`), `requires { ... }`, `ensures [label] { ... }`, and struct/impl
 * `ghost ... { ... }` invariants from a `.rt` Rattle source file.
 */
export function extractRtContracts(
  relFile: string,
  source: string
): ExtractedContract[] {
  const contracts: ExtractedContract[] = [];

  // 1. Capture crate-level inner attributes (#![total], #![never_panics], #![targets(...)], #![dialect(...)])
  const crateAttrs = Array.from(
    source.matchAll(/^#!\[[^\]]+\]/gm),
    (m) => normalizeWhitespace(m[0])
  );
  if (crateAttrs.length > 0) {
    const payload = JSON.stringify({ symbol: "<crate>", attributes: crateAttrs });
    contracts.push({
      file: relFile,
      symbol: "<crate>",
      attributes: crateAttrs,
      signature: "<crate>",
      requires: [],
      ensures: [],
      ghostClauses: [],
      sha256: sha256Text(payload),
    });
  }

  // 2. Capture function declarations and their preceding contract attributes + clauses
  const fnRegex =
    /((?:^\s*#\[[^\]]+\]\s*\n)*)\s*(?:pub(?:\([^)]*\))?\s+)?(?:async\s+)?(?:unsafe\s+)?fn\s+([A-Za-z_][A-Za-z0-9_]*)\s*(?:<[^>]*>)?\s*\(([^)]*)\)\s*(?:->\s*([^\n{;]+?))?(?=\s*(?:where\b|requires\b|ensures\b|\{|;))/gm;

  for (const match of source.matchAll(fnRegex)) {
    const attrBlock = match[1] ?? "";
    const fnName = match[2]!;
    const params = normalizeWhitespace(match[3] ?? "");
    const retType = match[4] ? normalizeWhitespace(match[4]) : "()";
    const attributes = Array.from(
      attrBlock.matchAll(/#\[[^\]]+\]/g),
      (m) => normalizeWhitespace(m[0])
    );

    const requires: string[] = [];
    const ensures: string[] = [];

    // Scan forward from end of fn signature until the function body `{` or `;`
    let cursor = (match.index ?? 0) + match[0].length;
    while (cursor < source.length) {
      // Skip whitespace and line comments
      const ws = source.slice(cursor).match(/^(?:\s+|\/\/[^\n]*\n?)+/);
      if (ws) cursor += ws[0].length;

      const tail = source.slice(cursor);
      const clauseMatch = tail.match(
        /^(requires|ensures)(?:\s+([A-Za-z_][A-Za-z0-9_-]*))?\s*\{/
      );
      if (clauseMatch) {
        const kind = clauseMatch[1]!;
        const label = clauseMatch[2] ? `${clauseMatch[2]}: ` : "";
        const braceOffset = cursor + clauseMatch[0].length - 1;
        const extracted = extractBalancedBraces(source, braceOffset);
        if (!extracted) break;
        const normalized = `${label}${normalizeWhitespace(extracted.content)}`;
        if (kind === "requires") {
          requires.push(normalized);
        } else {
          ensures.push(normalized);
        }
        cursor = extracted.endIdx;
        continue;
      }

      // Skip `where ...` bounds until requires/ensures/`{`
      if (tail.startsWith("where")) {
        const nextClause = tail.search(/\b(requires|ensures)\b|\{|;/);
        if (nextClause <= 0) break;
        cursor += nextClause;
        continue;
      }

      break;
    }

    const signature = `fn ${fnName}(${params}) -> ${retType}`;
    const canonical = JSON.stringify({
      symbol: fnName,
      attributes,
      signature,
      requires,
      ensures,
    });

    contracts.push({
      file: relFile,
      symbol: fnName,
      attributes,
      signature,
      requires,
      ensures,
      ghostClauses: [],
      sha256: sha256Text(canonical),
    });
  }

  // 3. Capture ghost invariants/models (`ghost name: { ... }` or `ghost Name = { ... }`)
  const ghostRegex = /\bghost\s+([A-Za-z_][A-Za-z0-9_]*)\s*[:=]\s*\{/g;
  for (const match of source.matchAll(ghostRegex)) {
    const ghostName = match[1]!;
    const braceOffset = (match.index ?? 0) + match[0].length - 1;
    const extracted = extractBalancedBraces(source, braceOffset);
    if (!extracted) continue;
    const clause = normalizeWhitespace(extracted.content);
    const canonical = JSON.stringify({
      symbol: `ghost:${ghostName}`,
      ghostClauses: [clause],
    });
    contracts.push({
      file: relFile,
      symbol: `ghost:${ghostName}`,
      attributes: [],
      signature: `ghost ${ghostName}`,
      requires: [],
      ensures: [],
      ghostClauses: [clause],
      sha256: sha256Text(canonical),
    });
  }

  return contracts;
}

function computeManifestHash(
  specFiles: Record<string, string>,
  rtContracts: Record<string, ExtractedContract[]>,
  configFiles: Record<string, string> = {}
): string {
  const sortedSpecKeys = Object.keys(specFiles).sort();
  const sortedRtKeys = Object.keys(rtContracts).sort();
  const sortedConfigKeys = Object.keys(configFiles).sort();
  const payload: Record<string, unknown> = {
    specFiles: sortedSpecKeys.map((k) => [k, specFiles[k]]),
    rtContracts: sortedRtKeys.map((k) => [k, rtContracts[k]]),
  };
  if (sortedConfigKeys.length > 0) {
    payload.configFiles = sortedConfigKeys.map((k) => [k, configFiles[k]]);
  }
  const canonical = JSON.stringify(payload);
  return sha256Text(canonical);
}

export function createSpecLock(
  crateDir: string,
  options: { approvedBy?: string; makeSpecsReadOnly?: boolean } = {}
): SpecLockManifest {
  const absRoot = resolve(crateDir);
  const specFilePaths = walkFiles(join(absRoot, "specs"), ".antt");
  const rtFilePaths = walkFiles(join(absRoot, "src"), ".rt");
  const configFilePaths = walkConfigFiles(absRoot);

  const specFiles: Record<string, string> = {};
  for (const fullPath of specFilePaths) {
    const rel = relative(absRoot, fullPath);
    specFiles[rel] = sha256File(fullPath);
    if (options.makeSpecsReadOnly) {
      chmodSync(fullPath, 0o444);
    }
  }

  const rtContracts: Record<string, ExtractedContract[]> = {};
  for (const fullPath of rtFilePaths) {
    const rel = relative(absRoot, fullPath);
    const source = readFileSync(fullPath, "utf8");
    rtContracts[rel] = extractRtContracts(rel, source);
  }

  const configFiles: Record<string, string> = {};
  for (const fullPath of configFilePaths) {
    const rel = relative(absRoot, fullPath);
    configFiles[rel] = sha256File(fullPath);
    if (options.makeSpecsReadOnly) {
      chmodSync(fullPath, 0o444);
    }
  }

  const manifest: SpecLockManifest = {
    version: 1,
    createdAt: new Date().toISOString(),
    crateRoot: absRoot,
    approvedBy: options.approvedBy ?? "human",
    specFiles,
    rtContracts,
    configFiles,
    manifestHash: computeManifestHash(specFiles, rtContracts, configFiles),
  };

  writeFileSync(
    join(absRoot, LOCK_FILENAME),
    JSON.stringify(manifest, null, 2) + "\n",
    "utf8"
  );

  return manifest;
}

export function loadSpecLock(crateDir: string): SpecLockManifest | null {
  const abs = resolve(crateDir);
  const lockPath = existsSync(join(abs, LOCK_FILENAME))
    ? join(abs, LOCK_FILENAME)
    : join(abs, LEGACY_LOCK_FILENAME);
  if (!existsSync(lockPath)) return null;
  const raw = JSON.parse(readFileSync(lockPath, "utf8"));
  return SpecLockManifestSchema.parse(raw);
}

export function unlockSpecsWritable(crateDir: string): void {
  const absRoot = resolve(crateDir);
  for (const fullPath of walkFiles(join(absRoot, "specs"), ".antt")) {
    chmodSync(fullPath, 0o644);
  }
  for (const fullPath of walkConfigFiles(absRoot)) {
    chmodSync(fullPath, 0o644);
  }
}

/**
 * Verifies that neither `specs/*.antt` files, locked project manifests
 * (`antt-project.json`, `BUILD.bazel`), nor `.rt` contract clauses
 * (`requires`, `ensures`, `#[total]`, `#[never_panics]`, `ghost`) were
 * tampered with or weakened after human approval.
 *
 * Notice: function bodies in `.rt` files MAY change freely while contracts stay locked!
 */
export function verifySpecLock(
  crateDir: string,
  manifest: SpecLockManifest
): { verified: boolean; violations: SpecLockViolation[] } {
  const absRoot = resolve(crateDir);
  const violations: SpecLockViolation[] = [];
  const configFiles = manifest.configFiles ?? {};

  // 1. Check manifest self-integrity
  const expectedHash = computeManifestHash(
    manifest.specFiles,
    manifest.rtContracts,
    configFiles
  );
  if (expectedHash !== manifest.manifestHash) {
    violations.push({
      code: "MANIFEST_TAMPERED",
      path: LOCK_FILENAME,
      detail: `Manifest hash mismatch: expected ${expectedHash}, found ${manifest.manifestHash}`,
    });
  }

  // 2. Check locked spec files
  const currentSpecPaths = new Set(
    walkFiles(join(absRoot, "specs"), ".antt").map((p) => relative(absRoot, p))
  );

  for (const [relPath, expectedSha] of Object.entries(manifest.specFiles)) {
    const fullPath = join(absRoot, relPath);
    if (!existsSync(fullPath)) {
      violations.push({
        code: "SPEC_FILE_DELETED",
        path: relPath,
        detail: `Locked spec file was deleted`,
      });
      continue;
    }
    const actualSha = sha256File(fullPath);
    if (actualSha !== expectedSha) {
      violations.push({
        code: "SPEC_FILE_MODIFIED",
        path: relPath,
        detail: `Locked spec file modified (expected ${expectedSha.slice(0, 12)}, got ${actualSha.slice(0, 12)})`,
      });
    }
  }

  for (const relPath of currentSpecPaths) {
    if (!(relPath in manifest.specFiles)) {
      violations.push({
        code: "SPEC_FILE_ADDED",
        path: relPath,
        detail: `Unapproved spec file added after lock`,
      });
    }
  }

  // 3. Check extracted `.rt` contracts (body edits allowed; contract weakening blocked!)
  for (const [relPath, expectedContracts] of Object.entries(
    manifest.rtContracts
  )) {
    const fullPath = join(absRoot, relPath);
    if (!existsSync(fullPath)) {
      violations.push({
        code: "RT_FILE_DELETED",
        path: relPath,
        detail: `Locked .rt file was deleted`,
      });
      continue;
    }
    const currentContracts = extractRtContracts(
      relPath,
      readFileSync(fullPath, "utf8")
    );
    const currentBySymbol = new Map(
      currentContracts.map((c) => [c.symbol, c])
    );

    for (const expected of expectedContracts) {
      const actual = currentBySymbol.get(expected.symbol);
      if (!actual) {
        violations.push({
          code: "CONTRACT_REMOVED",
          path: relPath,
          detail: `Locked symbol/contract "${expected.symbol}" was removed`,
        });
        continue;
      }
      if (actual.sha256 !== expected.sha256) {
        violations.push({
          code: "CONTRACT_MODIFIED",
          path: relPath,
          detail: `Contract for "${expected.symbol}" changed (expected ${expected.sha256.slice(0, 12)}, got ${actual.sha256.slice(0, 12)})`,
        });
      }
    }
  }

  // 4. Check locked project/build manifests (antt-project.json, BUILD.bazel)
  for (const [relPath, expectedSha] of Object.entries(configFiles)) {
    const fullPath = join(absRoot, relPath);
    if (!existsSync(fullPath)) {
      violations.push({
        code: "CONFIG_FILE_DELETED",
        path: relPath,
        detail: `Locked project manifest was deleted`,
      });
      continue;
    }
    const actualSha = sha256File(fullPath);
    if (actualSha !== expectedSha) {
      violations.push({
        code: "CONFIG_FILE_MODIFIED",
        path: relPath,
        detail: `Locked project manifest modified (expected ${expectedSha.slice(0, 12)}, got ${actualSha.slice(0, 12)})`,
      });
    }
  }

  return {
    verified: violations.length === 0,
    violations,
  };
}
