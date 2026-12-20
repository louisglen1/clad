# clad

**Iron-clad open-source verification harness, Spec Mutation Tester, and MCP server for formally verified AI-generated code.**

Licensed under the **Apache License 2.0**. Built first for [Rattle](https://github.com/anthropics/rattle) & AnTT—compatible with **any** Rattle fork, prebuilt binary, or Docker image (`rattle-clad`, `openrattleorg/rattle`, `xymoxy/rattle`, `irhamuba/rattle-prebuilt`)—and architected to support additional formal verifiers over time.

## Why `clad`?

Passing `--proved` on AI-generated code is **not enough**:
- An agent that writes both implementation and contracts can **spec-game** the compiler by weakening `ensures`, injecting axioms, or slipping in `proved = False`.
- Even honest AI-written contracts are frequently **too weak**: deliberate bugs injected into the implementation still pass `--proved` (as reported in `anthropics/rattle#369`).

`clad` enforces **separation of duties**, **cryptographic spec-locking**, **spec mutation coverage**, and **independent auditing**:

1. **Planner / Decomposer Agent** — breaks an objective (or legacy Rust module) into a bottom-up DAG of small, verifiable units.
2. **Spec Author Agent + Cryptographic Spec-Lock (`.clad-lock.json`)** — drafts `specs/*.antt` and `.rt` contracts (`requires`, `ensures`, `#[total]`, `#[never_panics]`, `ghost`) with plain-English summaries and auto-injected Rattle/AnTT `SKILL.md` references. After human sign-off, `clad lock` SHA-256 locks them so the coding agent cannot alter or weaken contracts.
3. **Implementer & Prover Agent** — runs a bounded proof-repair loop under strict iteration/token/time budgets; any contract tampering is rolled back automatically.
4. **Spec Mutation Testing (`clad mutate`)** — injects surgical bugs into implementations in isolated temp sandboxes (never touching specs/contracts), re-runs clean `--no-cache` verification, and computes a **Contract Coverage / Mutation Score**. Surviving mutants downgrade the receipt to `WEAK_SPEC`.
5. **Independent Deterministic Verifier & TCB Audit Receipt (`clad verify`)** — enforces `--no-cache`, blocks proof bypasses (`proved = False`, `--unproved`, `--allow-holes`, `axioms`, `?`), records binary SHA-256 + fork provenance, surfaces the Trusted Computing Base (TCB), and emits a JSON + Markdown **Verification & TCB Audit Receipt**.
6. **System-Level Security Reviewer Agent** — audits vulnerability classes outside single-function Rattle proofs (race conditions, timing side-channels, OOM/DoS, FFI boundaries, business logic).

Works as both a **standalone CLI** (`clad`) and a **stdio MCP server** (`clad mcp`) for Claude Code, Cursor, VS Code, or Antigravity.

## Quickstart

```bash
bun install
bun run typecheck
bun test

# Inspect discovered Rattle/AnTT fork, skills, Docker, and LLM config
bun run dev -- doctor

# Try the included live Spec Mutation Testing demos (reproduces anthropics/rattle#369)
bun run dev -- mutate examples/strong-spec   # 100.0% killed -> STRONG_SPEC
bun run dev -- mutate examples/weak-spec     #   0.0% killed -> WEAK_SPEC_DETECTED

# Run the full end-to-end verified pipeline (interactive human spec-lock gate)
ANTHROPIC_API_KEY=... bun run dev -- run "Build a verified bounded counter" --dir ./out --mutate

# Start stdio MCP server
bun run dev -- mcp
```

## Multi-Provider LLM & Per-Role Model Routing

Zero-dependency native `fetch` adapters support **Anthropic**, **OpenAI** (and OpenAI-compatible endpoints via `OPENAI_BASE_URL`), and **Google Gemini**:

```bash
# Mix models per subagent role using provider:model syntax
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
