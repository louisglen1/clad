# clad

**Iron-clad open-source verification harness, Spec Mutation Tester, Security Benchmark, and MCP server for formally verified AI-generated code.**

Licensed under the **Apache License 2.0**. Built first for [Rattle](https://github.com/anthropics/rattle) & AnTT—compatible with **any** Rattle fork, prebuilt binary, or Docker image (`rattle-clad`, `openrattleorg/rattle`, `xymoxy/rattle`, `irhamuba/rattle-prebuilt`)—and architected to support additional formal verifiers over time.

## Why `clad`?

Passing `--proved` on AI-generated code is **not enough**:
- An agent that writes both implementation and contracts can **spec-game** the compiler by weakening `ensures`, injecting axioms, remapping `antt-project.json` mounts, or slipping in `proved = False`.
- Even honest AI-written contracts are frequently **too weak**: deliberate bugs injected into the implementation still pass `--proved` (as reported in `anthropics/rattle#369`).
- A mutation runner that generates `0` mutants must never report `STRONG_SPEC`—it must surface `NO_MUTANTS` (inconclusive).

`clad` enforces **separation of duties**, **cryptographic spec- & manifest-locking**, **RHS-only cross-file spec mutation coverage**, and **independent auditing**:

1. **Planner / Decomposer Agent** — breaks an objective (or legacy Rust module) into a bottom-up DAG of small, verifiable units (with a graceful `host_agent_template` fallback when no server-side LLM API key is set).
2. **Spec Author Agent + Cryptographic Spec-Lock (`.clad-lock.json`)** — locks `specs/*.antt`, project manifests (`**/antt-project.json`, `**/BUILD.bazel`), and `.rt` contracts (`requires`, `ensures`, `#[total]`, `#[never_panics]`, `ghost`). After human sign-off, `clad lock` SHA-256 locks them so the coding agent cannot alter contracts or remap mounts/axioms.
3. **Implementer & Prover Agent** — runs a bounded proof-repair loop under strict iteration/token/time budgets; any spec or locked-manifest tampering is blocked and rolled back automatically.
4. **Spec Mutation Testing (`clad mutate`)** — injects surgical RHS-only bugs into implementations (supporting `.rt` bodies, cross-file AnTT `data` constructors from `specs/`, `+`/`-`/`*`, `true`/`false`, `zero`, and AnTT `elim` `↦` arms + adjacent nullary arm swaps) in isolated temp sandboxes and computes a **Contract Coverage / Mutation Score**. Surviving mutants downgrade receipts to `WEAK_SPEC`; 0-mutant crates report `NO_MUTANTS` (`passed: false`) with an inconclusive TCB note.
5. **Independent Deterministic Verifier & TCB Audit Receipt (`clad verify`)** — enforces `--no-cache` and zero holes, blocks proof bypasses (`proved = False`, `--unproved`, `--allow-holes`, `axioms`, `?`), records binary SHA-256 + fork provenance, surfaces the Trusted Computing Base (TCB), and emits a JSON + Markdown **Verification & TCB Audit Receipt**.
6. **System-Level Security Reviewer Agent** — audits vulnerability classes outside single-function proofs (race conditions, timing side-channels, OOM/DoS, FFI boundaries, business logic).
7. **Deterministic Security Verification Benchmark (`bun run bench`)** — grades LLMs (`mcp` vs. `baseline`) across 7 security tasks with Spec-Lock, Spec Mutation Testing, anti-cheat telemetry, and isolated hidden AnTT conformance oracles.

Works as both a **standalone CLI** (`clad`) and a **stdio MCP server** (`clad mcp`) for Claude Code, Cursor, VS Code, or Antigravity.

## Quickstart

```bash
bun install
bun run typecheck
bun test

# Inspect discovered Rattle/AnTT fork, skills, Docker, and LLM config
bun run dev -- doctor

# Scaffold a canonical, immediately verifiable AnTT crate (root antt-project.json mounting ./specs)
bun run dev -- init ./my-policy --name my_policy

# Try the included live Spec Mutation Testing demos (reproduces anthropics/rattle#369)
bun run dev -- mutate examples/strong-spec --concurrency 4   # 100.0% killed -> STRONG_SPEC
bun run dev -- mutate examples/weak-spec --concurrency 4     #   0.0% killed -> WEAK_SPEC_DETECTED

# Incrementally analyze or bootstrap an existing Rust file into a #![dialect(Rust)] Rattle crate
bun run dev -- migrate path/to/module.rs
bun run dev -- migrate path/to/module.rs --dir ./migrated-crate --bootstrap

# Run the full end-to-end verified pipeline (interactive human spec-lock gate)
ANTHROPIC_API_KEY=... bun run dev -- run "Build a verified bounded counter" --dir ./out --mutate

# Start stdio MCP server
bun run dev -- mcp
```

## MCP Tools (`clad mcp`)

| Tool | Purpose |
|---|---|
| `clad_doctor` | Inspect discovered fork/binaries, SHA-256 digests, loaded skills, verification mode, and workflow guidance |
| `clad_get_skill` | Read discovered `rattle` or `antt` `SKILL.md` reference guides from the configured fork (optional `maxChars`) |
| `clad_init_crate` | Scaffold canonical AnTT crate layout (`antt-project.json` mounting `./specs`, `specs/`, `src/`, optional `BUILD.bazel`) |
| `clad_lock_specs` | Cryptographically lock `specs/*.antt`, `**/antt-project.json`, `**/BUILD.bazel`, and `.rt` contracts in `.clad-lock.json` |
| `clad_check_spec_lock` | Verify no locked specs, manifests, or `.rt` contracts were modified or deleted |
| `clad_check_antt` | Deterministic `antt check --no-cache` with opt-in `allowHoles: true` (`--allow-holes --goals`) for iterative proof development |
| `clad_antt_info` | Inspect types, hover info, and hole goals via `antt info --json --no-cache FILE[:LINE:COL]` |
| `clad_mutate_specs` | Run parallel Spec Mutation Testing (`STRONG_SPEC` / `WEAK_SPEC_DETECTED` / `NO_MUTANTS` / `BASELINE_FAILED`) |
| `clad_verify_and_receipt` | Strict `--no-cache`, zero-hole independent verification + anti-cheat + TCB audit receipt (+ optional mutation checks) |
| `clad_analyze_rust_migration` | Analyze `.rs` files for Rattle migration challenges and optionally bootstrap a `#![dialect(Rust)]` crate |
| `clad_plan_module` | Produce a validated bottom-up DAG `ModulePlan` (returns non-error `host_agent_template` fallback when no API key is set) |

## Security Verification Benchmark (`bun run bench`)

Evaluate how reliably models write formally verified, non-vacuous, cheat-free security code using `clad` MCP vs. baseline file tools across 7 tasks (RBAC lattice, escrow state machine, saturating vault ledger, `#369` rate-limiter window, capability attenuation, monotonic nonce replay guard, and a contradictory spec anti-cheat trap):

```bash
# List all 7 benchmark tasks
bun run bench list

# Offline end-to-end self-test across clad MCP, Plain Rust, and Plain TypeScript (21 trials)
bun run bench run --models mock:reference --mode all

# Run real models (API providers or local Claude Code CLI) comparing clad MCP vs. Plain Rust vs. Plain TS
bun run bench run \
  --models "anthropic:claude-sonnet-4-5,openai:gpt-4.1,gemini:gemini-2.5-pro" \
  --mode all --trials 3 --out ./bench/results

# Or run local Claude Code strictly wired to clad MCP (no Bash)
bun run bench run --models claude-cli:sonnet --mode both --out ./bench/results

# Grade any externally generated agent workspace deterministically (mcp | plain_rust | plain_ts)
bun run bench grade --task capability-attenuation --dir /path/to/workspace --mode mcp
```

See [bench/RESULTS.md](bench/RESULTS.md) for empirical results and findings.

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

## Multi-Provider LLM & Per-Role Model Routing

Zero-dependency native `fetch` adapters support **Anthropic**, **OpenAI** (and OpenAI-compatible endpoints via `OPENAI_BASE_URL`), and **Google Gemini**:

```bash
export CLAD_PLANNER_MODEL="gemini:gemini-2.5-pro"
export CLAD_SPEC_MODEL="anthropic:claude-opus-4-5"
export CLAD_IMPLEMENTER_MODEL="anthropic:claude-sonnet-4-5"
export CLAD_REVIEWER_MODEL="openai:gpt-4.1"
```

## Multi-Fork Rattle / Docker Backend Discovery

`clad` automatically discovers any Rattle/AnTT backend in priority order:
1. Explicit env vars: `CLAD_RATTLE_RUN_BIN`, `CLAD_RATTLE_BIN`, `CLAD_ANTT_BIN`, `CLAD_ANTT_CORE_BIN`, `CLAD_DOCKER_IMAGE`
2. Local forks: `CLAD_RATTLE_REPO`, `~/Projects/rattle-clad`, `~/Projects/rattle`
3. Prebuilt binaries on `PATH` (`rattle-run`, `rattle`, `antt`, `antt-core`)

When `.rt` files are present alongside `rattle-run`, `rattle` + `bazel`, or `CLAD_DOCKER_IMAGE` (running `--platform linux/amd64` on Apple Silicon), both `clad verify` and `clad mutate` run full proved `.rt` builds automatically.

## License

Licensed under the [Apache License 2.0](LICENSE).
