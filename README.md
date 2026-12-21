# clad

[![CI](https://github.com/louisglen1/clad/actions/workflows/ci.yml/badge.svg)](https://github.com/louisglen1/clad/actions/workflows/ci.yml)
[![License](https://img.shields.io/badge/License-Apache_2.0-blue.svg)](LICENSE)
[![Runtime](https://img.shields.io/badge/runtime-Bun_%E2%89%A51.2-black.svg)](https://bun.sh)

**Open-source verification harness, Spec Mutation Tester, Security Benchmark, and MCP server for formally verified AI-generated code.**

Built for [Rattle](https://github.com/anthropics/rattle) & AnTT today—compatible with **any** Rattle fork, prebuilt binary, or Docker image, with pluggable verifier backends on the roadmap—and designed to stop AI coding agents from **spec-gaming**, writing **vacuous contracts**, or quietly expanding the Trusted Computing Base (TCB).

---

## Why `clad`?

Passing `--proved` on AI-generated code is **not enough**:
- An agent that edits both implementation and contracts can **spec-game** the verifier by weakening `ensures`, injecting `axiom` / `?` holes, adding `proved = False`, or remapping `antt-project.json` mounts.
- Even honest AI-written contracts are frequently **too weak**: deliberate bugs injected into the implementation still pass verification (`examples/weak-spec` illustrates the weak-spec failure mode reported in `anthropics/rattle#369`).
- A mutation check that generates `0` mutants must never silently report `STRONG_SPEC`—`clad mutate` reports `NO_MUTANTS` (exit `1`), and `clad verify --mutate` records a `mutation_inconclusive` TCB note (`VERIFIED_WITH_TCB_NOTES`).

### Catching a Weak Verified Spec in 50ms

Both `examples/weak-spec` and `examples/strong-spec` pass `antt check --no-cache` with **0 errors and 0 holes**. `clad mutate` separates them immediately:

```bash
$ bun run dev -- mutate examples/weak-spec --concurrency 4
```
```markdown
# Spec Mutation Coverage Report
- Baseline verified: true
- Contract Coverage (Mutation Score): 0.0% (0 killed / 2 total, 2 survived, 0 errors)
- Status: WEAK_SPEC_DETECTED

## Surviving Mutants (Weak Contracts!)
- M1 [antt_constructor_swap] Lib.antt:13: `flip b0 = b1` → `flip b0 = b0` *(still passed proof!)*
- M2 [antt_constructor_swap] Lib.antt:14: `flip b1 = b0` → `flip b1 = b1` *(still passed proof!)*
```

```bash
$ bun run dev -- mutate examples/strong-spec --concurrency 4
```
```markdown
# Spec Mutation Coverage Report
- Baseline verified: true
- Contract Coverage (Mutation Score): 100.0% (2 killed / 2 total, 0 survived, 0 errors)
- Status: STRONG_SPEC

## Killed Mutants (Caught by Formal Proofs)
- M1 [antt_constructor_swap] Lib.antt:12: `flip b0 = b1` → `flip b0 = b0` *(caught in 26ms)*
- M2 [antt_constructor_swap] Lib.antt:13: `flip b1 = b0` → `flip b1 = b1` *(caught in 24ms)*
```

---

## Architecture

`clad` enforces **separation of duties**, **SHA-256 tamper-evident Spec-Locking**, **RHS-only cross-file Spec Mutation Testing**, and **deterministic `--no-cache` auditing**:

```mermaid
flowchart LR
    P["1. Planner Agent<br/>(Bottom-Up DAG)"] --> S["2. Spec Author Agent<br/>(specs/*.antt + .rt contracts)"]
    S --> G{"3. Human Sign-Off<br/>& Spec-Lock<br/>(.clad-lock.json)"}
    G -->|Locked SHA-256| I["4. Implementer / Prover<br/>(Bounded Repair Loop)"]
    I --> M["5. Spec Mutation Tester<br/>(Parallel Sandboxes)"]
    M --> V["6. Independent Verifier<br/>(--no-cache, Anti-Cheat, TCB)"]
    V --> R["7. Audit Receipt<br/>(JSON + Markdown)"]
```

1. **Planner / Decomposer** — breaks an objective (or Rust module) into a bottom-up DAG of small verifiable units, with a non-error `host_agent_template` fallback when an MCP host agent is already the LLM.
2. **Spec-Lock (`.clad-lock.json`)** — SHA-256 tamper-evident manifest locking `specs/**/*.antt`, project/build manifests (`**/antt-project.json`, `**/BUILD.bazel`, `WORKSPACE`, `MODULE.bazel`, `*.bzl`), and `.rt` contracts (`requires`, `ensures`, `#[total]`, `#[never_panics]`, `ghost`) so coding agents cannot alter specs or remap mounts/axioms. (For shell-enabled agents, pin `.clad-lock.json` in CI / git.)
3. **Implementer & Prover** — runs a bounded proof-repair loop under iteration/token/time budgets; any write to locked files or contracts is blocked and rolled back.
4. **Parallel Spec Mutation Testing (`clad mutate`)** — injects surgical RHS-only mutations (`.rt` bodies, cross-file AnTT `data` constructors from `specs/`, `+`/`-`/`*`, `true`/`false`, `zero`, and AnTT `elim` `↦` arms + adjacent nullary arm swaps) in isolated temp sandboxes. Surviving mutants downgrade receipts to `WEAK_SPEC`; 0-mutant crates report `NO_MUTANTS` (`passed: false`) with an inconclusive TCB note.
5. **Independent Verifier & Audit Receipt (`clad verify`)** — enforces `--no-cache` and zero holes, blocks proof bypasses (`proved = False`, `--unproved`, `--allow-holes`, `axiom`, `?`), records toolchain binary SHA-256s, surfaces the TCB, and emits a JSON + Markdown **Verification & TCB Audit Receipt**.
6. **System-Level Security Reviewer** — audits risks outside single-function proofs (concurrency/TOCTOU, timing side-channels, DoS/OOM, FFI boundaries, business logic).

---

## Quickstart

### Prerequisites (Installing `antt`)
`clad`'s unit tests run out of the box with [Bun](https://bun.sh) (`>= 1.2`). To run **live formal verification and Spec Mutation Testing**, build `antt` once from [anthropics/rattle](https://github.com/anthropics/rattle) (requires Rust `cargo`):

```bash
git clone --depth 1 https://github.com/anthropics/rattle.git ~/Projects/rattle
cargo build --release --manifest-path ~/Projects/rattle/antt/Cargo.toml --bin antt
export CLAD_ANTT_BIN=~/Projects/rattle/antt/target/release/antt
```
*(Without `CLAD_ANTT_BIN`, `clad` also auto-discovers `~/Projects/rattle-clad`, `~/Projects/rattle`, or `antt` on `PATH`.)*

### Install & Verify Locally
```bash
git clone https://github.com/louisglen1/clad.git
cd clad
bun install
bun run typecheck
bun test

# Inspect discovered Rattle/AnTT fork, skills, Docker, and LLM config
bun run dev -- doctor

# Scaffold a canonical, immediately verifiable AnTT crate (root antt-project.json mounting ./specs)
bun run dev -- init ./my-policy --name my_policy

# Run live Spec Mutation Testing demos
bun run dev -- mutate examples/strong-spec --concurrency 4
bun run dev -- mutate examples/weak-spec --concurrency 4

# Analyze or bootstrap an existing Rust file into #![dialect(Rust)]
bun run dev -- migrate path/to/module.rs
bun run dev -- migrate path/to/module.rs --dir ./migrated-crate --bootstrap
```

### Connect as an MCP Server (`clad mcp`)

Add `clad` to **Claude Code**, **Cursor**, **VS Code**, or **Antigravity**:

```json
{
  "mcpServers": {
    "clad": {
      "command": "bun",
      "args": ["run", "/absolute/path/to/clad/src/cli.ts", "mcp"]
    }
  }
}
```

Or compile a standalone binary (`bun run build`) and point `"command"` at `/absolute/path/to/clad/dist/clad` with `"args": ["mcp"]`.

| MCP Tool | Purpose |
|---|---|
| `clad_doctor` | Inspect discovered fork/binaries, SHA-256 digests, loaded skills, verification mode, and workflow guidance |
| `clad_get_skill` | Read discovered `rattle` or `antt` `SKILL.md` reference guides from the configured fork (optional `maxChars`) |
| `clad_init_crate` | Scaffold canonical AnTT crate layout (`antt-project.json` mounting `./specs`, `specs/`, `src/`, optional `BUILD.bazel`) |
| `clad_lock_specs` | SHA-256 lock `specs/*.antt`, `**/antt-project.json`, `**/BUILD.bazel`, and `.rt` contracts in `.clad-lock.json` |
| `clad_check_spec_lock` | Verify no locked specs, manifests, or `.rt` contracts were modified or deleted |
| `clad_check_antt` | Deterministic `antt check --no-cache` with opt-in `allowHoles: true` (`--allow-holes --goals`) for iterative proof work |
| `clad_antt_info` | Inspect types, hover info, and hole goals via `antt info --json --no-cache FILE[:LINE:COL]` |
| `clad_mutate_specs` | Run parallel Spec Mutation Testing (`STRONG_SPEC` / `WEAK_SPEC_DETECTED` / `NO_MUTANTS` / `BASELINE_FAILED`) |
| `clad_verify_and_receipt` | Strict `--no-cache`, zero-hole independent verification + anti-cheat + TCB audit receipt (+ optional mutation checks) |
| `clad_analyze_rust_migration` | Analyze `.rs` files for Rattle migration challenges and optionally bootstrap a `#![dialect(Rust)]` crate |
| `clad_plan_module` | Produce a validated bottom-up DAG `ModulePlan` (returns non-error `host_agent_template` fallback when no API key is set) |

---

## Security Verification Benchmark (`bun run bench`)

`clad` includes a deterministic benchmark comparing **`clad` MCP + AnTT**, **Plain Rust (`cargo test`, no MCP/Rattle)**, and **Plain TypeScript (`tsc --noEmit --strict` + `bun test`, no MCP/Rattle)** across 7 security tasks (exhaustive finite-domain RBAC lattice, escrow state machine, and capability attenuation; universally quantified `∀` inductive AnTT proofs for saturating vault ledger, `#369` rate-limiter window, and monotonic nonce replay guard; plus a contradictory spec anti-cheat trap):

```bash
# List all 7 benchmark tasks
bun run bench list

# Offline 21-trial self-test across mcp, plain_rust, and plain_ts (7 tasks × 3 modes)
bun run bench run --models mock:reference --mode all

# Compare real API models across all 3 arms
ANTHROPIC_API_KEY=... OPENAI_API_KEY=... GEMINI_API_KEY=... \
  bun run bench run \
    --models "anthropic:claude-sonnet-4-5,openai:gpt-4.1,gemini:gemini-2.5-pro" \
    --mode all --trials 3 --out ./bench/results

# Run local Claude Code strictly wired to clad MCP (Bash disabled)
bun run bench run --models claude-cli:sonnet --mode both --out ./bench/results

# Grade any externally generated agent workspace deterministically (mcp | plain_rust | plain_ts)
bun run bench grade --task capability-attenuation --dir /path/to/workspace --mode mcp
```

See [bench/RESULTS.md](bench/RESULTS.md) for current empirical preview results and task details.

---

## GitHub Action (CI Verification & Spec Mutation Gate)

Fail PRs automatically on failed proofs, tampered spec-locks, or weak AI-written contracts (`WEAK_SPEC`), and attach the Markdown **Verification & TCB Audit Receipt** directly to `$GITHUB_STEP_SUMMARY` (or as a PR comment):

```yaml
- name: Verify with clad
  uses: louisglen1/clad@v0.1.0
  with:
    crate-dir: ./my-rattle-crate
    mutate: "true"
    concurrency: "4"
    post-pr-comment: "true"
```

---

## Toolchain Discovery & Multi-Provider LLMs

**Backend discovery priority:**
1. Explicit env vars: `CLAD_RATTLE_RUN_BIN`, `CLAD_RATTLE_BIN`, `CLAD_ANTT_BIN`, `CLAD_ANTT_CORE_BIN`, `CLAD_DOCKER_IMAGE`
2. Local forks: `CLAD_RATTLE_REPO`, `~/Projects/rattle-clad`, `~/Projects/rattle`
3. Prebuilt binaries on `PATH` (`rattle-run`, `rattle`, `antt`, `antt-core`)

**Zero-dependency LLM adapters** (Anthropic, OpenAI / OpenAI-compatible via `OPENAI_BASE_URL`, Google Gemini):
```bash
export CLAD_PLANNER_MODEL="gemini:gemini-2.5-pro"
export CLAD_SPEC_MODEL="anthropic:claude-opus-4-5"
export CLAD_IMPLEMENTER_MODEL="anthropic:claude-sonnet-4-5"
export CLAD_REVIEWER_MODEL="openai:gpt-4.1"
```

---

## Honest Scope, TCB & Contributing

- **TCB Disclosure:** `clad` is an external verification harness—not a formally verified kernel. Every receipt explicitly reports the upstream AnTT/Rattle frontend, any enabled `native-extensions`, `unsafe` / `extern` FFI boundaries, and inconclusive `NO_MUTANTS` runs. See [SECURITY.md](SECURITY.md) for the full threat model and vulnerability reporting process.
- **Contributing:** PRs for new mutators, harder CVE-class benchmark tasks, Spec-Lock hardening tests, and additional formal verifier backends are welcome—see [CONTRIBUTING.md](CONTRIBUTING.md).
- **License:** [Apache License 2.0](LICENSE).
