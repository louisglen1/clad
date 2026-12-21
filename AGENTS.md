# clad (Open-Source — Apache 2.0)

Iron-clad multi-agent verification harness, Spec Mutation Tester, and MCP server for formally verified AI-generated code (Rattle & AnTT first, verifier-agnostic brand).

`clad` is kept cleanly separate from any local Rattle fork (configured via `$CLAD_RATTLE_REPO`, `~/Projects/rattle-clad`, or `~/Projects/rattle`) and supports any Rattle fork or prebuilt binary as an external toolchain dependency.

## Architecture Map

| Path | Role |
|---|---|
| `src/core/types.ts` | Zod schemas for module plans, spec-lock manifests, mutation reports, proof budgets, verification receipts, and TCB surface reports |
| `src/core/config.ts` | Pluggable multi-fork toolchain discovery (`CLAD_*` env vars, `~/Projects/rattle-clad`, `~/Projects/rattle`, `PATH` prebuilts, Docker) & LLM config |
| `src/core/spec-lock.ts` | Cryptographic SHA-256 locking (`.clad-lock.json`) of `specs/`, project manifests (`**/antt-project.json`, `**/BUILD.bazel`), and `.rt` contract clauses (`requires`/`ensures`/`#[total]`/`#[never_panics]`/`ghost`) |
| `src/core/toolchain.ts` | Deterministic runner for `antt` (`--no-cache`, opt-in `--allow-holes`, `info --json`) / `antt-core` / `rattle` / `bazel` plus static anti-cheat & TCB scanner |
| `src/core/mutation.ts` | Parallel Spec Mutation Testing engine ("Contract Coverage Score") with `.rt` & RHS-only cross-file `.antt` mutators (`elim` `↦` arms, constructor swaps, operators, `NO_MUTANTS` status) |
| `src/core/init.ts` | Canonical AnTT crate scaffolder (`initAnTTCrate`, `clad init`, `clad_init_crate`) |
| `src/core/migrate.ts` | Incremental Rust → Rattle analyzer and `#![dialect(Rust)]` crate bootstrapper (`clad migrate`) |
| `src/core/skills.ts` | Automatic loader for `skills/rattle/SKILL.md` and `skills/antt/SKILL.md` from discovered Rattle forks (exposed via `clad_get_skill`) |
| `bench/` | Deterministic Security Verification Benchmark suite (`types.ts`, `tasks.ts`, `grader.ts`, `runner.ts`, `report.ts`, `cli.ts`, `RESULTS.md`) with 7 tasks & hidden AnTT oracles |
| `action.yml` | Reusable composite GitHub Action running `clad verify --mutate` in CI with PR receipt comments |
| `src/core/receipt.ts` | Independent Verifier & Verification/TCB Audit Receipt generator (JSON + Markdown, including optional Mutation Coverage & `mutation_inconclusive` TCB notes) |
| `src/llm/` | Pluggable `LLMProvider` interface + Anthropic/OpenAI/Gemini native fetch adapters + deterministic Mock provider |
| `src/orchestrator/` | Central Orchestrator coordinating 4 independent subagents (Planner, Spec Author, Implementer/Prover, System Security Reviewer) |
| `src/cli.ts` | Standalone CLI (`clad doctor | init | run | migrate | lock | unlock | check | mutate | verify | plan | mcp`) |
| `src/mcp/server.ts` | MCP stdio server (`clad mcp`) exposing 11 `clad_*` verified workflow tools |

## Commands

```bash
bun test                 # Run unit, MCP, benchmark & live AnTT verification + mutation tests
bun run typecheck        # Strict TypeScript check
bun run dev -- doctor    # Inspect discovered Rattle/AnTT fork & binary hashes
bun run dev -- init dir  # Scaffold canonical AnTT crate layout
bun run dev -- mcp       # Start stdio MCP server
bun run bench list       # List all 7 security benchmark tasks
bun run bench run --models mock:reference  # Offline self-test of all tasks + hidden oracles
```

---

## Memory Protocol (Optional Maintainer-Local MemoryGraph)

When working in a local maintainer environment where `.memorygraph/tool/` is installed, this repository uses a **project-scoped** MemoryGraph instance (`./mg`) backed by **FalkorDBLite** (`.memorygraph/clad.falkor`). External contributors without `./mg` installed can ignore this section; portable knowledge snapshots live in `.memorygraph/snapshot.json`.

Always invoke `./mg` from the repository root (do **not** write to `~/.memorygraph/`).

### REQUIRED: Before Starting Work
```bash
./mg recall --query "<task or component>" --limit 10
./mg briefing
```

### REQUIRED: Automatic Storage Triggers
Do NOT wait to be asked. Store memories automatically on ANY of:
- **Architecture decision**: choice + rationale (`--type solution`, `--importance 0.8`+)
- **Bug / error encountered**: root cause + details (`--type problem` or `--type error`)
- **Fix applied**: what changed + why (`--type fix` or `--type solution`) — MUST link with `SOLVES`
- **Git commit / milestone**: what was added/changed (`--type solution` or `--type workflow`)
- **Pattern or command discovered**: reusable harness/proof/mutation/MCP pattern (`--type code_pattern` or `--type command`)
- **Session end**: summary (`--type conversation`, tag `session-summary`) + export `.memorygraph/snapshot.json`

### Commands
```bash
./mg store --type solution --title "<specific searchable title>" --content "<details and rationale>" --tags "clad,<component>,<category>" --importance 0.8
./mg link <from-id> <to-id> SOLVES --strength 0.9
./mg export --format json --output .memorygraph/snapshot.json
```

### Organisation & Field Rules
- **Project tag (required):** `clad` (required for `./mg briefing` project matching)
- **Component tags:** `orchestrator`, `planner`, `spec-lock`, `mutation`, `verifier`, `security-review`, `mcp`, `llm`, `cli`, `packaging`, `registry`, `infra`
- **Category tags:** `architecture`, `fix`, `bug`, `error`, `pattern`, `command`, `decision`, `session-summary`
- **Importance:** `0.8–1.0` critical architecture/security decisions, `0.5–0.7` standard fixes/patterns, `0.3–0.4` minor notes.
