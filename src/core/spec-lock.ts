import { createHash } from "node:crypto";
import {
  chmodSync,
  existsSync,
  lstatSync,
  readdirSync,
  readFileSync,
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

const IGNORED_DIRS = new Set([".git", "node_modules", ".memorygraph", "target"]);

function walkFiles(dir: string, extension: string): string[] {
  if (!existsSync(dir)) return [];
  const out: string[] = [];
  for (const entry of readdirSync(dir)) {
    if (IGNORED_DIRS.has(entry) || entry.startsWith("bazel-")) continue;
    const full = join(dir, entry);
    let st;
    try {
      st = lstatSync(full);
    } catch {
      continue;
    }
    if (st.isSymbolicLink()) continue;
    if (st.isDirectory()) {
      out.push(...walkFiles(full, extension));
    } else if (st.isFile() && full.endsWith(extension)) {
      out.push(full);
    }
  }
  return out.sort();
}

const LOCKED_CONFIG_BASENAMES = new Set([
  "antt-project.json",
  "BUILD.bazel",
  "BUILD",
  "MODULE.bazel",
  "WORKSPACE",
  "WORKSPACE.bazel",
  ".bazelrc",
]);

function walkConfigFiles(dir: string): string[] {
  if (!existsSync(dir)) return [];
  const out: string[] = [];
  for (const entry of readdirSync(dir)) {
    if (IGNORED_DIRS.has(entry) || entry.startsWith("bazel-")) {
      continue;
    }
    const full = join(dir, entry);
    let st;
    try {
      st = lstatSync(full);
    } catch {
      continue;
    }
    if (st.isSymbolicLink()) continue;
    if (st.isDirectory()) {
      out.push(...walkConfigFiles(full));
    } else if (
      st.isFile() &&
      (LOCKED_CONFIG_BASENAMES.has(basename(full)) || full.endsWith(".bzl"))
    ) {
      out.push(full);
    }
  }
  return out.sort();
}

function safeLockedPath(absRoot: string, relPath: string): string | null {
  const target = resolve(absRoot, relPath);
  if (!target.startsWith(absRoot + "/")) return null;
  return target;
}

/**
 * Masks comments (`// ...`, `/* ... *\/`) and string/char literals with spaces
 * (preserving newlines) so comment/string decoys cannot spoof or duplicate `.rt`
 * contracts during extraction.
 */
function stripCommentsAndStringsForContractScan(source: string): string {
  const out: string[] = [];
  let i = 0;
  while (i < source.length) {
    const ch = source[i]!;
    const next = source[i + 1];

    // Line comment
    if (ch === "/" && next === "/") {
      while (i < source.length && source[i] !== "\n") {
        out.push(" ");
        i++;
      }
      continue;
    }
    // Block comment (supports Rust nested /* /* */ */)
    if (ch === "/" && next === "*") {
      let depth = 1;
      out.push(" ", " ");
      i += 2;
      while (i < source.length && depth > 0) {
        if (source[i] === "/" && source[i + 1] === "*") {
          depth++;
          out.push(" ", " ");
          i += 2;
        } else if (source[i] === "*" && source[i + 1] === "/") {
          depth--;
          out.push(" ", " ");
          i += 2;
        } else {
          out.push(source[i] === "\n" ? "\n" : " ");
          i++;
        }
      }
      continue;
    }
    // Normal string literal (keep crate attribute strings like #![targets("x86_64-linux")] intact by only masking bodies outside #[...] / #![...])
    if (ch === '"') {
      out.push('"');
      i++;
      while (i < source.length) {
        const c = source[i]!;
        if (c === "\\" && i + 1 < source.length) {
          out.push(" ", " ");
          i += 2;
        } else if (c === '"') {
          out.push('"');
          i++;
          break;
        } else {
          out.push(c === "\n" ? "\n" : " ");
          i++;
        }
      }
      continue;
    }
    out.push(ch);
    i++;
  }
  return out.join("");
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
  const masked = stripCommentsAndStringsForContractScan(source);

  // 1. Capture crate-level inner attributes (#![total], #![never_panics], #![targets(...)], #![dialect(...)])
  // Match offsets on `masked` (so comments are ignored) and slice real attribute text from `source`.
  const crateAttrs = Array.from(
    masked.matchAll(/^\s*#!\[[^\]]+\]/gm),
    (m) => {
      const start = m.index ?? 0;
      return normalizeWhitespace(source.slice(start, start + m[0].length));
    }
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
    /((?:^\s*#\[[^\]]+\]\s*\n)*)\s*((?:pub(?:\([^)]*\))?\s+)?(?:const\s+)?(?:async\s+)?(?:unsafe\s+)?(?:extern\s+(?:"[^"]*"\s+)?)?)fn\s+([A-Za-z_][A-Za-z0-9_]*)\s*(<[^>]*>)?\s*\(([^)]*)\)\s*(?:->\s*([^\n{;]+?))?(?=\s*(?:where\b|requires\b|ensures\b|\{|;))/gm;

  for (const match of masked.matchAll(fnRegex)) {
    const matchStart = match.index ?? 0;
    const rawAttrSlice = source.slice(
      matchStart,
      matchStart + (match[1] ?? "").length
    );
    const qualifiers = normalizeWhitespace(match[2] ?? "");
    const fnName = match[3]!;
    const generics = match[4] ? normalizeWhitespace(match[4]) : "";
    const params = normalizeWhitespace(match[5] ?? "");
    const retType = match[6] ? normalizeWhitespace(match[6]) : "()";
    const attributes = Array.from(
      rawAttrSlice.matchAll(/#\[[^\]]+\]/g),
      (m) => normalizeWhitespace(m[0])
    );

    const requires: string[] = [];
    const ensures: string[] = [];
    let whereClause = "";

    // Scan forward on masked source (comments already whitespace) until the function body `{` or `;`
    let cursor = matchStart + match[0].length;
    while (cursor < masked.length) {
      const ws = masked.slice(cursor).match(/^\s+/);
      if (ws) cursor += ws[0].length;

      const tail = masked.slice(cursor);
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

      // Capture `where ...` bounds until requires/ensures/`{`
      if (tail.startsWith("where")) {
        const nextClause = tail.search(/\b(requires|ensures)\b|\{|;/);
        if (nextClause <= 0) break;
        whereClause = normalizeWhitespace(
          source.slice(cursor, cursor + nextClause)
        );
        cursor += nextClause;
        continue;
      }

      break;
    }

    const prefix = qualifiers ? `${qualifiers} ` : "";
    const whereSuffix = whereClause ? ` ${whereClause}` : "";
    const signature = `${prefix}fn ${fnName}${generics}(${params}) -> ${retType}${whereSuffix}`;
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
  for (const match of masked.matchAll(ghostRegex)) {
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
    const fullPath = safeLockedPath(absRoot, relPath);
    if (!fullPath) {
      violations.push({
        code: "PATH_TRAVERSAL",
        path: relPath,
        detail: `Locked spec path escapes crate root`,
      });
      continue;
    }
    if (!existsSync(fullPath) || lstatSync(fullPath).isSymbolicLink() || !lstatSync(fullPath).isFile()) {
      violations.push({
        code: "SPEC_FILE_DELETED",
        path: relPath,
        detail: `Locked spec file was deleted or replaced with non-file`,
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

  // 3. Check extracted `.rt` contracts (body edits allowed; contract weakening, duplication, or unapproved .rt files blocked!)
  const currentRtPaths = new Set(
    walkFiles(join(absRoot, "src"), ".rt").map((p) => relative(absRoot, p))
  );
  for (const relPath of currentRtPaths) {
    if (!(relPath in manifest.rtContracts)) {
      violations.push({
        code: "RT_FILE_ADDED",
        path: relPath,
        detail: `Unapproved .rt file added under src/ after lock`,
      });
    }
  }

  for (const [relPath, expectedContracts] of Object.entries(
    manifest.rtContracts
  )) {
    const fullPath = safeLockedPath(absRoot, relPath);
    if (!fullPath) {
      violations.push({
        code: "PATH_TRAVERSAL",
        path: relPath,
        detail: `Locked .rt path escapes crate root`,
      });
      continue;
    }
    if (!existsSync(fullPath) || lstatSync(fullPath).isSymbolicLink() || !lstatSync(fullPath).isFile()) {
      violations.push({
        code: "RT_FILE_DELETED",
        path: relPath,
        detail: `Locked .rt file was deleted or replaced with non-file`,
      });
      continue;
    }
    const currentContracts = extractRtContracts(
      relPath,
      readFileSync(fullPath, "utf8")
    );
    // Group by symbol as arrays (never last-wins Map) to prevent duplicate-symbol spoofing
    const currentBySymbol = new Map<string, ExtractedContract[]>();
    for (const c of currentContracts) {
      const arr = currentBySymbol.get(c.symbol) ?? [];
      arr.push(c);
      currentBySymbol.set(c.symbol, arr);
    }
    const expectedBySymbol = new Map<string, ExtractedContract[]>();
    for (const e of expectedContracts) {
      const arr = expectedBySymbol.get(e.symbol) ?? [];
      arr.push(e);
      expectedBySymbol.set(e.symbol, arr);
    }

    for (const [sym, expectedList] of expectedBySymbol.entries()) {
      const actualList = currentBySymbol.get(sym);
      if (!actualList || actualList.length < expectedList.length) {
        violations.push({
          code: "CONTRACT_REMOVED",
          path: relPath,
          detail: `Locked symbol/contract "${sym}" was removed`,
        });
        continue;
      }
      if (actualList.length > expectedList.length) {
        violations.push({
          code: "CONTRACT_MODIFIED",
          path: relPath,
          detail: `Duplicate/extra declaration for locked symbol "${sym}" (expected ${expectedList.length}, found ${actualList.length})`,
        });
        continue;
      }
      for (let idx = 0; idx < expectedList.length; idx++) {
        const expected = expectedList[idx]!;
        const actual = actualList[idx]!;
        if (actual.sha256 !== expected.sha256) {
          violations.push({
            code: "CONTRACT_MODIFIED",
            path: relPath,
            detail: `Contract for "${sym}" changed (expected ${expected.sha256.slice(0, 12)}, got ${actual.sha256.slice(0, 12)})`,
          });
        }
      }
    }

    // Detect newly added crate attributes (#![dialect(Rust)], etc.) that didn't exist at lock time
    if (currentBySymbol.has("<crate>") && !expectedBySymbol.has("<crate>")) {
      violations.push({
        code: "CONTRACT_ADDED",
        path: relPath,
        detail: `Unapproved crate-level attributes added after lock`,
      });
    }
  }

  // 4. Check locked project/build manifests (antt-project.json, BUILD.bazel, etc.)
  for (const [relPath, expectedSha] of Object.entries(configFiles)) {
    const fullPath = safeLockedPath(absRoot, relPath);
    if (!fullPath) {
      violations.push({
        code: "PATH_TRAVERSAL",
        path: relPath,
        detail: `Locked project manifest path escapes crate root`,
      });
      continue;
    }
    if (!existsSync(fullPath) || lstatSync(fullPath).isSymbolicLink() || !lstatSync(fullPath).isFile()) {
      violations.push({
        code: "CONFIG_FILE_DELETED",
        path: relPath,
        detail: `Locked project manifest was deleted or replaced with non-file`,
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
