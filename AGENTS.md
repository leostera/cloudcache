# Agent instructions for CloudCache

## Specs and traces (spock)

- Protocols and state machines are specified in `specs/*.spock` (see `specs/README.md`).
  Run `spock check specs/` whenever a protocol, state machine, or implementation changes.
- If a trace diverges from the spec, fix the code or update and re-prove the spec first.
  Never weaken an invariant to hide a bug.
- When a modeled action or field changes, update its instrumentation and trace test in the
  same change. Traces come from what the real system logs, never from the test's expectations.

## Guardrails (semguard)

- `semguard check` runs in CI with the rules in `semguard.toml` and `.semguard/rules/`.
  If a rule is wrong for a change, say so instead of working around it; suppress a line only
  with `// semguard: -<rule> -- <reason>`.

## Builds

- Rust: `cargo gc build`, `cargo gc test`, `cargo gc clippy --workspace --all-targets -- -D warnings`,
  and `cargo fmt --all --check`.
- Everything CI runs: `bun run check`.
