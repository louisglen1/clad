# Contributing to `clad`

Thanks for your interest in contributing to `clad`! We welcome bug reports, security bypass disclosures, new mutators, benchmark tasks, verifier backends, and documentation improvements.

## Development Setup

### Prerequisites
- [Bun](https://bun.sh) `>= 1.2.0`
- *(Optional, for Plain Rust baseline benchmarks)* Rust toolchain (`cargo` / `rustc`)
- *(Optional, for live AnTT verification)* A local checkout or prebuilt binary of `antt` (e.g. [anthropics/rattle](https://github.com/anthropics/rattle) built via `cargo build --release -p antt --bin antt`, pointed to via `CLAD_ANTT_BIN` or `CLAD_RATTLE_REPO`).

### Quick Checks
```bash
bun install
bun run typecheck     # Strict TypeScript check (must pass with 0 errors)
bun test              # Unit, MCP, Spec-Lock, benchmark & live AnTT tests
bun run dev -- doctor # Inspect discovered toolchain & skills
```

### Running the Security Benchmark Locally
```bash
# Offline self-test of all 7 benchmark tasks across plain_rust & plain_ts
bun run bench run --models mock:reference --mode plain_rust
bun run bench run --models mock:reference --mode plain_ts

# Full 21-trial self-test including live AnTT + clad MCP (requires antt binary)
bun run bench run --models mock:reference --mode all
```

## High-Impact Contribution Areas

1. **Mutation Operators (`src/core/mutation.ts`)**: Improve `.rt` and `.antt` mutation precision (especially separating proof-term lemmas from executable implementation functions, reducing equivalent mutants, and covering more language constructs).
2. **Harder Security Benchmark Tasks (`bench/tasks.ts`, `bench/plain-baseline.ts`)**: Add realistic CVE-class tasks (parsers, protocol state machines, multi-account ledgers, auth token rotation) with both AnTT hidden oracles and Plain Rust/TS adversarial test suites.
3. **Additional Formal Verifier Backends**: Extend `src/core/toolchain.ts` and `src/core/spec-lock.ts` cleanly toward additional verifiers (e.g. Verus, Kani, Lean, Dafny) while preserving `--no-cache` deterministic receipts.
4. **Spec-Lock & Anti-Cheat Hardening (`src/core/spec-lock.ts`, `src/core/toolchain.ts`)**: Submit regression tests for any spec-gaming or anti-cheat bypass you discover.

## Pull Request Checklist
- `bun run typecheck` passes with 0 errors.
- `bun test` passes (add focused regression tests in `tests/` for every bug fix or new feature).
- Update `README.md` or `bench/RESULTS.md` if CLI flags, MCP tools, or benchmark tasks change.
- All contributions are licensed under the [Apache License 2.0](LICENSE).
