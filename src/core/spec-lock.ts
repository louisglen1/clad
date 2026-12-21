import { createHash } from "node:crypto";
import {
  chmodSync,
  existsSync,
  lstatSync,
  readdirSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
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

export const LOCKED_CONFIG_BASENAMES = new Set([
  "antt-project.json",
  "BUILD.bazel",
  "BUILD",
  "MODULE.bazel",
  "WORKSPACE",
  "WORKSPACE.bazel",
  ".bazelrc",
  "ghost.patch",
]);

const LOCKED_CONFIG_BASENAMES_LOWER = new Set(
  Array.from(LOCKED_CONFIG_BASENAMES, (b) => b.toLowerCase())
);

export function isLockedConfigPath(relPath: string): boolean {
  const base = basename(relPath).toLowerCase();
  return LOCKED_CONFIG_BASENAMES_LOWER.has(base) || base.endsWith(".bzl");
}

/**
 * Walks the crate directory and returns relative paths of any symbolic links found
 * inside the crate tree (excluding ignored build/VCS dirs). Never silently skips symlinks.
 */
export function findSymlinksInCrate(crateDir: string): string[] {
  const absRoot = resolve(crateDir);
  if (!existsSync(absRoot)) return [];
  const symlinks: string[] = [];

  const walk = (dir: string) => {
    let entries: string[];
    try {
      entries = readdirSync(dir);
    } catch {
      return;
    }
    for (const entry of entries) {
      if (IGNORED_DIRS.has(entry) || entry.startsWith("bazel-")) continue;
      const full = join(dir, entry);
      let st;
      try {
        st = lstatSync(full);
      } catch {
        continue;
      }
      if (st.isSymbolicLink()) {
        symlinks.push(relative(absRoot, full));
      } else if (st.isDirectory()) {
        walk(full);
      }
    }
  };

  walk(absRoot);
  return symlinks.sort();
}

function walkFiles(dir: string, extensions: string | string[]): string[] {
  if (!existsSync(dir)) return [];
  try {
    if (lstatSync(dir).isSymbolicLink()) return [];
  } catch {
    return [];
  }
  const exts = Array.isArray(extensions) ? extensions : [extensions];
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
      out.push(...walkFiles(full, exts));
    } else if (st.isFile() && exts.some((ext) => full.endsWith(ext))) {
      out.push(full);
    }
  }
  return out.sort();
}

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
    } else if (st.isFile() && isLockedConfigPath(full)) {
      out.push(full);
    }
  }
  return out.sort();
}

function safeLockedPath(absRoot: string, relPath: string): string | null {
  const realRoot = existsSync(absRoot) ? realpathSync(absRoot) : absRoot;
  const target = resolve(realRoot, relPath);
  if (!target.startsWith(realRoot + sep)) return null;

  // Verify deepest existing ancestor stays inside realRoot (blocks parent-directory symlink escapes)
  let probe = target;
  while (!existsSync(probe) && probe !== realRoot) {
    const parent = dirname(probe);
    if (parent === probe) break;
    probe = parent;
  }
  if (existsSync(probe)) {
    try {
      const realProbe = realpathSync(probe);
      if (realProbe !== realRoot && !realProbe.startsWith(realRoot + sep)) {
        return null;
      }
      if (probe === target && lstatSync(target).isSymbolicLink()) {
        return null;
      }
    } catch {
      return null;
    }
  }
  return target;
}

/**
 * Masks comments (`// ...`, nested `/* ... *\/`), raw strings (`r#"..."#`, `br#"..."#`),
 * normal/byte strings (`"..."`, `b"..."`), and char/byte literals (`'"'`, `'\\'`, `b'"'`)
 * with spaces (preserving exact character offsets and newlines) so decoys cannot spoof
 * or desynchronize `.rt`/`.rs` contract extraction.
 */
export function stripCommentsAndStringsForContractScan(source: string): string {
  const out: string[] = [];
  let i = 0;
  const pushSpaces = (count: number) => {
    for (let k = 0; k < count; k++) out.push(" ");
  };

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

    // Raw string literal: r"...", r#"..."#, br"...", br#"..."#
    const prev = i > 0 ? source[i - 1]! : "";
    const atIdentBoundary = !/[A-Za-z0-9_]/.test(prev);
    if (atIdentBoundary && (ch === "r" || (ch === "b" && next === "r"))) {
      let j = ch === "b" ? i + 2 : i + 1;
      let hashes = 0;
      while (j < source.length && source[j] === "#") {
        hashes++;
        j++;
      }
      if (j < source.length && source[j] === '"') {
        const prefixLen = j - i + 1; // includes opening quote
        pushSpaces(prefixLen);
        i = j + 1;
        while (i < source.length) {
          if (source[i] === '"') {
            let matchedHashes = 0;
            while (
              matchedHashes < hashes &&
              source[i + 1 + matchedHashes] === "#"
            ) {
              matchedHashes++;
            }
            if (matchedHashes === hashes) {
              pushSpaces(1 + hashes);
              i += 1 + hashes;
              break;
            }
          }
          out.push(source[i] === "\n" ? "\n" : " ");
          i++;
        }
        continue;
      }
    }

    // Byte char literal b'x' / b'\'' / b'"' or char literal 'x' / '\'' / '"'
    // Avoid matching Rust lifetimes like `'a` or `'static` by verifying a valid char literal closing `'`.
    if (
      (ch === "'" || (atIdentBoundary && ch === "b" && next === "'"))
    ) {
      const qStart = ch === "b" ? i + 1 : i;
      const bodyStart = qStart + 1;
      let closeIdx = -1;
      if (source[bodyStart] === "\\") {
        // Escaped char literal: '\n', '\'', '\"', '\x7f', '\u{1F600}'
        let k = bodyStart + 2;
        while (
          k < source.length &&
          k - bodyStart <= 12 &&
          source[k] !== "'" &&
          source[k] !== "\n"
        ) {
          k++;
        }
        if (source[k] === "'") closeIdx = k;
      } else if (
        bodyStart + 1 < source.length &&
        source[bodyStart] !== "'" &&
        source[bodyStart] !== "\n" &&
        source[bodyStart + 1] === "'"
      ) {
        closeIdx = bodyStart + 1;
      }
      if (closeIdx !== -1) {
        pushSpaces(closeIdx - i + 1);
        i = closeIdx + 1;
        continue;
      }
    }

    // Normal or byte string literal ("..." or b"...")
    if (ch === '"' || (atIdentBoundary && ch === "b" && next === '"')) {
      if (ch === "b") {
        out.push(" ");
        i++;
      }
      out.push('"');
      i++;
      while (i < source.length) {
        const c = source[i]!;
        if (c === "\\" && i + 1 < source.length) {
          out.push(" ", source[i + 1] === "\n" ? "\n" : " ");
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
 * Extracts a balanced delimiter block (`{ ... }`, `( ... )`, `< ... >`) starting at `openIdx`
 * using `masked` (so strings, raw strings, char literals, and nested comments can never desync
 * delimiter depth) while returning the original slice from `source`.
 */
function extractBalancedDelimiter(
  source: string,
  masked: string,
  openIdx: number,
  openChar: string,
  closeChar: string
): { content: string; endIdx: number } | null {
  if (masked[openIdx] !== openChar) return null;
  let depth = 0;
  for (let i = openIdx; i < masked.length; i++) {
    const ch = masked[i]!;
    if (ch === openChar) {
      depth++;
    } else if (ch === closeChar) {
      depth--;
      if (depth === 0) {
        return {
          content: source.slice(openIdx + 1, i),
          endIdx: i + 1,
        };
      }
    }
  }
  return null;
}

function findNextContractOrBodyIdx(tail: string): number {
  const re =
    /\b(?:requires\*?|ensures\*?|always|limited_to|total_if|panics_only_if|spec)\b|\{|;/;
  return tail.search(re);
}

/**
 * Extracts function signatures, contract attributes (`#[total]`, `#[never_panics]`,
 * `#[unconfined]`), `requires`/`ensures`/`requires*`/`ensures*`/`limited_to`/`total_if`/
 * `panics_only_if`/`spec` clauses, `ghost` invariants, and macro/include directives from a
 * `.rt`/`.rs` Rattle source file.
 */
export function extractRtContracts(
  relFile: string,
  source: string
): ExtractedContract[] {
  const contracts: ExtractedContract[] = [];
  const masked = stripCommentsAndStringsForContractScan(source);

  // 1. Capture crate-level inner attributes (#![total], #![never_panics], #![targets(...)], #![dialect(...)])
  // Allows optional whitespace between `#`, `!`, and `[` as accepted by Rust/Rattle.
  const crateAttrs = Array.from(
    masked.matchAll(/#\s*!\s*\[[^\]]+\]/g),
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

  // 1b. Capture compile-time code-generation / file-inclusion directives (`include!`, `macro_rules!`)
  // so injecting them post-lock cannot smuggle uncontracted code past Spec-Lock.
  const directives = Array.from(
    masked.matchAll(/\b(?:include\s*!\s*\([^)]*\)|macro_rules\s*!\s+[A-Za-z_][A-Za-z0-9_]*)/g),
    (m) => {
      const start = m.index ?? 0;
      return normalizeWhitespace(source.slice(start, start + m[0].length));
    }
  );
  if (directives.length > 0) {
    const payload = JSON.stringify({ symbol: "<directives>", directives });
    contracts.push({
      file: relFile,
      symbol: "<directives>",
      attributes: directives,
      signature: "<directives>",
      requires: [],
      ensures: [],
      ghostClauses: [],
      sha256: sha256Text(payload),
    });
  }

  // 2. Capture function declarations using balanced delimiter scanning (handles nested generics,
  // tuple/closure params, ABI strings in `extern "C"`, and whitespace in attributes).
  const fnHeadRegex =
    /((?:(?:^|\n)\s*#\s*\[[^\]]+\]\s*)*)((?:pub(?:\([^)]*\))?\s+)?(?:const\s+)?(?:async\s+)?(?:unsafe\s+)?(?:asm\s+)?(?:extern\s+(?:"[^"]*"\s+)?)?)\bfn\s+([A-Za-z_][A-Za-z0-9_]*)\b/gm;

  for (const match of masked.matchAll(fnHeadRegex)) {
    const matchStart = match.index ?? 0;
    const rawAttrSlice = source.slice(
      matchStart,
      matchStart + (match[1] ?? "").length
    );
    const qualStart = matchStart + (match[1] ?? "").length;
    const qualLen = (match[2] ?? "").length;
    // Slice qualifiers from original `source` so `extern "C"` ABI string is preserved!
    const qualifiers = normalizeWhitespace(
      source.slice(qualStart, qualStart + qualLen)
    );
    const fnName = match[3]!;
    const attributes = Array.from(
      rawAttrSlice.matchAll(/#\s*\[[^\]]+\]/g),
      (m) => normalizeWhitespace(m[0])
    );

    let cursor = matchStart + match[0].length;
    const skipWs = () => {
      while (cursor < masked.length && /\s/.test(masked[cursor]!)) cursor++;
    };

    skipWs();
    let generics = "";
    if (masked[cursor] === "<") {
      const gen = extractBalancedDelimiter(source, masked, cursor, "<", ">");
      if (!gen) continue;
      generics = `<${normalizeWhitespace(gen.content)}>`;
      cursor = gen.endIdx;
      skipWs();
    }

    if (masked[cursor] !== "(") continue;
    const paramBlock = extractBalancedDelimiter(source, masked, cursor, "(", ")");
    if (!paramBlock) continue;
    const params = normalizeWhitespace(paramBlock.content);
    cursor = paramBlock.endIdx;
    skipWs();

    let retType = "()";
    if (masked.slice(cursor, cursor + 2) === "->") {
      cursor += 2;
      skipWs();
      const tail = masked.slice(cursor);
      const stopIdx = tail.search(
        /\b(?:where|requires\*?|ensures\*?|always|limited_to|total_if|panics_only_if|spec)\b|\{|;/
      );
      if (stopIdx <= 0) continue;
      retType = normalizeWhitespace(source.slice(cursor, cursor + stopIdx));
      cursor += stopIdx;
    }

    const requires: string[] = [];
    const ensures: string[] = [];
    let whereClause = "";

    while (cursor < masked.length) {
      skipWs();
      const tail = masked.slice(cursor);
      const clauseMatch = tail.match(
        /^(requires\*?|ensures\*?|always|limited_to|total_if|panics_only_if|spec)(?:\s+(io\b|[A-Za-z_][A-Za-z0-9_-]*))?\s*\{/
      );
      if (clauseMatch) {
        const kind = clauseMatch[1]!;
        const label = clauseMatch[2] ? `${clauseMatch[2]}: ` : "";
        const braceOffset = cursor + clauseMatch[0].length - 1;
        const extracted = extractBalancedDelimiter(
          source,
          masked,
          braceOffset,
          "{",
          "}"
        );
        if (!extracted) break;
        const normalized = `${kind === "requires" || kind === "ensures" ? "" : `${kind} `}${label}${normalizeWhitespace(extracted.content)}`;
        if (kind.startsWith("requires")) {
          requires.push(normalized);
        } else {
          ensures.push(normalized);
        }
        cursor = extracted.endIdx;
        continue;
      }

      if (/^where\b/.test(tail)) {
        const nextClause = findNextContractOrBodyIdx(tail);
        if (nextClause <= 0) break;
        whereClause = normalizeWhitespace(
          source.slice(cursor, cursor + nextClause)
        );
        cursor += nextClause;
        continue;
      }

      break;
    }

    // Must be followed by function body `{` or trait/extern `;`
    skipWs();
    if (masked[cursor] !== "{" && masked[cursor] !== ";") {
      continue;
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

  // 3. Capture named and unnamed ghost blocks (`ghost name: { ... }`, `ghost Name = { ... }`, `ghost { ... }`)
  const ghostRegex = /\bghost(?:\s+([A-Za-z_][A-Za-z0-9_]*)\s*[:=])?\s*\{/g;
  let unnamedGhostIdx = 0;
  for (const match of masked.matchAll(ghostRegex)) {
    const ghostName = match[1] ?? `block_${++unnamedGhostIdx}`;
    const braceOffset = (match.index ?? 0) + match[0].length - 1;
    const extracted = extractBalancedDelimiter(
      source,
      masked,
      braceOffset,
      "{",
      "}"
    );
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
  options: {
    approvedBy?: string;
    makeSpecsReadOnly?: boolean;
    overwrite?: boolean;
  } = {}
): SpecLockManifest {
  const absRoot = resolve(crateDir);
  const lockPath = join(absRoot, LOCK_FILENAME);

  if (existsSync(lockPath)) {
    if (lstatSync(lockPath).isSymbolicLink()) {
      throw new Error(`Refusing to write ${LOCK_FILENAME}: path is a symbolic link`);
    }
    if (options.overwrite === false) {
      throw new Error(
        `Refusing to overwrite existing ${LOCK_FILENAME} in ${absRoot}. Existing Spec-Locks cannot be re-locked without explicit human approval.`
      );
    }
    // Restore write permission before overwriting when explicitly permitted
    try {
      chmodSync(lockPath, 0o644);
    } catch {
      // ignore
    }
  }

  const symlinks = findSymlinksInCrate(absRoot);
  if (symlinks.length > 0) {
    throw new Error(
      `Refusing to create Spec-Lock: symbolic links are forbidden inside crate (${symlinks.join(", ")})`
    );
  }

  const specFilePaths = [
    ...walkFiles(join(absRoot, "specs"), ".antt"),
    ...walkFiles(join(absRoot, "lemmas"), ".antt"),
  ].sort();
  const rtFilePaths = walkFiles(join(absRoot, "src"), [".rt", ".rs"]);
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

  writeFileSync(lockPath, JSON.stringify(manifest, null, 2) + "\n", "utf8");
  if (options.makeSpecsReadOnly) {
    chmodSync(lockPath, 0o444);
  }

  return manifest;
}

export function loadSpecLockSafe(crateDir: string): {
  present: boolean;
  manifest: SpecLockManifest | null;
  error?: string;
} {
  const abs = resolve(crateDir);
  const lockPath = existsSync(join(abs, LOCK_FILENAME))
    ? join(abs, LOCK_FILENAME)
    : join(abs, LEGACY_LOCK_FILENAME);
  if (!existsSync(lockPath)) {
    return { present: false, manifest: null };
  }
  try {
    if (lstatSync(lockPath).isSymbolicLink() || !lstatSync(lockPath).isFile()) {
      return {
        present: true,
        manifest: null,
        error: `${basename(lockPath)} is a symlink or non-file`,
      };
    }
    const raw = JSON.parse(readFileSync(lockPath, "utf8"));
    return { present: true, manifest: SpecLockManifestSchema.parse(raw) };
  } catch (err) {
    return {
      present: true,
      manifest: null,
      error: `Corrupt or invalid ${basename(lockPath)}: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
}

export function loadSpecLock(crateDir: string): SpecLockManifest | null {
  const abs = resolve(crateDir);
  const lockPath = existsSync(join(abs, LOCK_FILENAME))
    ? join(abs, LOCK_FILENAME)
    : join(abs, LEGACY_LOCK_FILENAME);
  if (!existsSync(lockPath)) return null;
  if (lstatSync(lockPath).isSymbolicLink()) {
    throw new Error(`${basename(lockPath)} must not be a symbolic link`);
  }
  const raw = JSON.parse(readFileSync(lockPath, "utf8"));
  return SpecLockManifestSchema.parse(raw);
}

export function unlockSpecsWritable(crateDir: string): void {
  const absRoot = resolve(crateDir);
  const lockPath = join(absRoot, LOCK_FILENAME);
  if (existsSync(lockPath) && !lstatSync(lockPath).isSymbolicLink()) {
    chmodSync(lockPath, 0o644);
  }
  for (const fullPath of walkFiles(join(absRoot, "specs"), ".antt")) {
    chmodSync(fullPath, 0o644);
  }
  for (const fullPath of walkFiles(join(absRoot, "lemmas"), ".antt")) {
    chmodSync(fullPath, 0o644);
  }
  for (const fullPath of walkConfigFiles(absRoot)) {
    chmodSync(fullPath, 0o644);
  }
}

/**
 * Verifies that neither `specs/*.antt` / `lemmas/*.antt` files, locked project manifests
 * (`antt-project.json`, `BUILD.bazel`, etc.), nor `.rt`/`.rs` contract clauses
 * (`requires`, `ensures`, `#[total]`, `#[never_panics]`, `ghost`) were
 * tampered with, added, or weakened after human approval.
 *
 * Notice: function bodies in `.rt`/`.rs` files MAY change freely while contracts stay locked!
 */
export function verifySpecLock(
  crateDir: string,
  manifest: SpecLockManifest
): { verified: boolean; violations: SpecLockViolation[] } {
  const absRoot = resolve(crateDir);
  const violations: SpecLockViolation[] = [];
  const configFiles = manifest.configFiles ?? {};

  // 0. Reject any symbolic links anywhere inside the crate tree
  for (const symRel of findSymlinksInCrate(absRoot)) {
    violations.push({
      code: "SYMLINK_FORBIDDEN",
      path: symRel,
      detail: `Symbolic links are forbidden inside locked crates`,
    });
  }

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

  // 2. Check locked spec files (specs/ and lemmas/)
  const currentSpecPaths = new Set(
    [
      ...walkFiles(join(absRoot, "specs"), ".antt"),
      ...walkFiles(join(absRoot, "lemmas"), ".antt"),
    ].map((p) => relative(absRoot, p))
  );

  for (const [relPath, expectedSha] of Object.entries(manifest.specFiles)) {
    const fullPath = safeLockedPath(absRoot, relPath);
    if (!fullPath) {
      violations.push({
        code: "PATH_TRAVERSAL",
        path: relPath,
        detail: `Locked spec path escapes crate root or traverses a symlink`,
      });
      continue;
    }
    if (
      !existsSync(fullPath) ||
      lstatSync(fullPath).isSymbolicLink() ||
      !lstatSync(fullPath).isFile()
    ) {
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
        detail: `Unapproved spec/lemma file added after lock`,
      });
    }
  }

  // 3. Check extracted `.rt`/`.rs` contracts (body edits allowed; contract weakening, duplication, or unapproved files blocked!)
  const currentRtPaths = new Set(
    walkFiles(join(absRoot, "src"), [".rt", ".rs"]).map((p) =>
      relative(absRoot, p)
    )
  );
  for (const relPath of currentRtPaths) {
    if (!(relPath in manifest.rtContracts)) {
      violations.push({
        code: "RT_FILE_ADDED",
        path: relPath,
        detail: `Unapproved .rt/.rs file added under src/ after lock`,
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
        detail: `Locked .rt/.rs path escapes crate root or traverses a symlink`,
      });
      continue;
    }
    if (
      !existsSync(fullPath) ||
      lstatSync(fullPath).isSymbolicLink() ||
      !lstatSync(fullPath).isFile()
    ) {
      violations.push({
        code: "RT_FILE_DELETED",
        path: relPath,
        detail: `Locked .rt/.rs file was deleted or replaced with non-file`,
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

    // Detect newly added crate attributes (#![dialect(Rust)], etc.) or include!/macro_rules! directives
    if (currentBySymbol.has("<crate>") && !expectedBySymbol.has("<crate>")) {
      violations.push({
        code: "CONTRACT_ADDED",
        path: relPath,
        detail: `Unapproved crate-level attributes added after lock`,
      });
    }
    if (
      currentBySymbol.has("<directives>") &&
      !expectedBySymbol.has("<directives>")
    ) {
      violations.push({
        code: "CONTRACT_ADDED",
        path: relPath,
        detail: `Unapproved include!/macro_rules! directive added after lock`,
      });
    }
  }

  // 4. Check locked project/build manifests (antt-project.json, BUILD.bazel, etc.)
  // Always walk on-disk config files so post-lock additions (e.g. src/antt-project.json)
  // AND legacy lockfiles omitting configFiles on crates with manifests are both caught!
  const currentConfigPaths = new Set(
    walkConfigFiles(absRoot).map((p) => relative(absRoot, p))
  );
  for (const relPath of currentConfigPaths) {
    if (!(relPath in configFiles)) {
      violations.push({
        code: "CONFIG_FILE_ADDED",
        path: relPath,
        detail: `Unapproved project/build manifest present after lock`,
      });
    }
  }

  for (const [relPath, expectedSha] of Object.entries(configFiles)) {
    const fullPath = safeLockedPath(absRoot, relPath);
    if (!fullPath) {
      violations.push({
        code: "PATH_TRAVERSAL",
        path: relPath,
        detail: `Locked project manifest path escapes crate root or traverses a symlink`,
      });
      continue;
    }
    if (
      !existsSync(fullPath) ||
      lstatSync(fullPath).isSymbolicLink() ||
      !lstatSync(fullPath).isFile()
    ) {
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
