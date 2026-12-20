# clad

**Iron-clad verification harness, Spec Mutation Tester, and MCP server for formally verified AI-generated code.**

Open source under the **Apache License 2.0**. Built first for [Rattle](https://github.com/anthropics/rattle) & AnTT—compatible with **any** Rattle fork or prebuilt binary (`rattle-clad`, `openrattleorg/rattle`, `xymoxy/rattle`, `irhamuba/rattle-prebuilt`, or Docker)—and architected to support additional formal verifiers over time.

## Why `clad`?

Proving that AI-generated code passes `--proved` is **not enough**:
- An agent that writes both the implementation and the spec can **spec-game** the compiler by weakening `ensures`, adding axioms, or slipping in `proved = False`.
- Even honest AI-written contracts are often **too weak**: deliberate bugs injected into the implementation still pass `--proved` (as reported in the wild in `anthropics/rattle#369`).

`clad` enforces **separation of duties**, **cryptographic spec-locking**, **spec mutation coverage**, and **independent auditing**:

1. **Planner / Decomposer Agent** — breaks a feature (or legacy Rust module being ported) into a bottom-up DAG of small, verifiable units.
2. **Spec Author Agent + Cryptographic Spec-Lock (`.clad-lock.json`)** — drafts `specs/*.antt` and `.rt` contracts (`requires`, `ensures`, `#[total]`, `#[never_panics]`, `ghost`) with plain-English summaries. After human sign-off, `clad lock` SHA-256 locks them so the coding agent cannot alter or weaken contracts.
3. **Implementer & Prover Agent** — runs a bounded proof-repair loop under strict iteration/token/time budgets; any contract tampering is rolled back automatically.
4. **Spec Mutation Testing (`clad mutate`)** — injects surgical bugs into the implementation (never touching specs/contracts), re-runs clean `--no-cache` verification, and computes a **Contract Coverage / Mutation Score**. Surviving mutants pinpoint weak contracts immediately.
5. **Independent Deterministic Verifier & TCB Audit Receipt (`clad verify`)** — re-checks with `--no-cache`, blocks proof bypasses (`proved = False`, `--unproved`, `--allow-holes`, `axioms`, `?`), records binary SHA-256 provenance, surfaces the Trusted Computing Base (TCB), and emits a JSON + Markdown **Verification & TCB Audit Receipt**.
6. **System-Level Security Reviewer Agent** — audits vulnerability classes outside single-function Rattle proofs (race conditions, timing side-channels, OOM/DoS, FFI boundaries, business logic).

Works as both a **standalone CLI** (`clad`) and a **stdio MCP server** (`clad mcp`) for Claude Code, Cursor, VS Code, or Antigravity.

## Quickstart

```bash
bun install
bun run typecheck
bun test

# Check discovered Rattle/AnTT fork or prebuilt binaries
bun run dev -- doctor

# Cryptographically lock specs & .rt contracts after human review
bun run dev -- lock /path/to/crate --readonly

# Measure Contract Coverage by injecting implementation mutations
bun run dev -- mutate /path/to/crate

# Deterministically verify & emit a Verification + TCB Audit Receipt
bun run dev -- verify /path/to/crate --mutate

# Start stdio MCP server
bun run dev -- mcp
```

## Multi-Fork Backend Discovery

`clad` automatically discovers any Rattle/AnTT backend in priority order:
1. Explicit env vars: `CLAD_RATTLE_BIN`, `CLAD_ANTT_BIN`, `CLAD_ANTT_CORE_BIN`, `CLAD_DOCKER_IMAGE`
2. Local forks: `CLAD_RATTLE_REPO`, `~/Projects/rattle-clad`, `~/Projects/rattle`
3. Prebuilt binaries on `PATH` (`rattle`, `rattle-run`, `antt`, `antt-core`)

## License

Licensed under the [Apache License 2.0](LICENSE).
