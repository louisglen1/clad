# Security Policy & Threat Model

## Threat Model

`clad` is designed to harden AI-assisted formal verification workflows against **spec-gaming**, **vacuous contracts**, **proof bypasses**, and **manifest tampering**:

- **Tamper-Evident Spec-Lock (`.clad-lock.json`)** SHA-256 hashes `specs/**/*.antt`, `lemmas/**/*.antt`, project/build manifests (`**/antt-project.json`, `**/BUILD.bazel`, `WORKSPACE`, `MODULE.bazel`, `.bazelrc`, `ghost.patch`, `*.bzl`), and extracted `.rt`/`.rs` contract clauses (`requires`/`requires*`, `ensures`/`ensures*`, `limited_to`, `total_if`, `panics_only_if`, `spec`, `#[total]`, `#[never_panics]`, `ghost`).
  - **Post-Lock Addition & Symlink Defense:** `verifySpecLock` detects newly added manifests (`CONFIG_FILE_ADDED`, e.g., nested `src/antt-project.json`), newly added specs/lemmas (`SPEC_FILE_ADDED`), newly added `.rt`/`.rs` files (`RT_FILE_ADDED`), post-lock `include!`/`macro_rules!` directives (`CONTRACT_ADDED`), and rejects any symbolic link inside a verified crate (`SYMLINK_FORBIDDEN`).
  - **Trust Boundary Note:** `.clad-lock.json` uses SHA-256 (not asymmetric signatures) and lives inside the workspace. When running agents with unrestricted shell/filesystem access, enforce Spec-Lock integrity by pinning `.clad-lock.json` in git and verifying it in CI (e.g. via the `clad` GitHub Action).
  - **MCP Approval Gate & Confinement:** `clad_unlock_specs` is intentionally omitted from the MCP server, `clad_lock_specs` refuses to overwrite an existing `.clad-lock.json`, and `CLAD_WORKSPACE_ROOT` confines MCP filesystem access to a single workspace directory. Host applications should still require human confirmation before permitting an agent to invoke `clad_lock_specs`.
  - **`.rt` Helper Limitation:** `.rt` Spec-Lock pins all locked file contracts, crate attributes, and blocks unapproved new `.rt`/`.rs` files under `src/`, but newly added private helper functions inside an existing `.rt` file are outside the lock hash unless constrained by the locked public function's contract and checked by mutation testing.
- **Static Anti-Cheat Scanning** blocks `proved = False`, `proves_on_build = False`, `unproved = [...]`, `rattle_join`, `provable_library`/`provable_binary`, `--unproved`, `--allow-holes`, `--output_groups=code`, `axiom` declarations, `accepted:with-axioms`, external `antt-project.json` mounts / `.iantt` interfaces, symbolic links, and explicit hole markers (`?`, `{! ... !}`).
- **Deterministic Verification & Subprocess Isolation** enforces `--no-cache` and zero holes on `clad verify` / `clad_verify_and_receipt`, fails closed on empty/nonexistent crates or unverified `.rt`-only crates, allowlists subprocess env vars (preventing LLM API key / `GITHUB_TOKEN` leakage), enforces subprocess timeouts, and runs Docker bridges with `--network=none --cap-drop=ALL --security-opt=no-new-privileges`.
- **Spec Mutation Testing (`clad mutate`)** catches weak/tautological specifications by injecting surgical bugs into implementations in isolated temp sandboxes and verifying that formal proofs reject them.

## Trusted Computing Base (TCB) Disclosure

`clad` is an **audit and verification harness**, not a formally verified kernel itself. Every `VerificationReceipt` explicitly surfaces the TCB, including:
- The upstream AnTT kernel and Rattle source-to-MIR frontend (`unverified_frontend`).
- Any `native-extensions` enabled in `antt-project.json` (`native_extension`).
- Any `extern` FFI boundaries (`extern_ffi`), `unsafe` blocks (`unsafe_block`), or `#![dialect(Rust)]` modules (`rust_dialect`).
- Inconclusive 0-mutant runs (`mutation_inconclusive` / `NO_MUTANTS`).
- System-level vulnerability classes outside single-function formal proofs (concurrency/TOCTOU, timing side-channels, DoS/OOM, business-logic gaps in human-approved specs).

## Reporting a Vulnerability or Bypass

If you discover a **Spec-Lock bypass**, **anti-cheat evasion**, **command injection / path traversal** in the CLI, MCP server, or GitHub Action, or a **false-positive verification bug**:

1. **Do not** open a public issue with an active exploit against downstream users before triage.
2. Open a [GitHub Security Advisory](https://github.com/louisglen1/clad/security/advisories/new) on `louisglen1/clad`, or contact the maintainer directly via GitHub.
3. Include a minimal reproduction crate or test case (if applicable) and expected vs. observed receipt/verdict output.

We aim to acknowledge security reports within 72 hours and ship regression tests alongside every fix.
