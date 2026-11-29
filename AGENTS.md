# MonoCode Agent Guide

## Package Manager

- Use **`npm`** only (`package-lock.json` is the source of truth).
- **Never** run `pnpm`, `yarn`, or `bun install` here. MonoCode imports transitive packages hoisted by npm (such as `@codemirror/view`, `@codemirror/state`, and `mermaid`), so a non-hoisted `pnpm` install breaks Vitest and builds.
- Do **not** run `npm install` inside Rust-only worktrees (`crates/monocode-core`, `crates/monocode-gpui`, `src-tauri`). Native Rust commands do not require `node_modules`.

## Scoped Testing (Do Not Run Full Suites by Default)

MonoCode has 557+ web Vitest files, 25 serial host integration suites, 35 mobile suites, 16 Playwright browser specs, and two separate multi-GB Rust workspaces. **Never** run `npm test`, `npm run check`, or `npm run native:check` for a localized change — run only the slice affected by your edits, and let CI cover the full cross-OS matrix.

### Default Verification Command

```bash
# Preview what will run for your changes:
npm run test:changed -- --dry-run

# Run only the affected slices (web vitest related + tsc, host, scripts, narrowed Rust modules):
npm run test:changed

# Fast inner-loop for src/ edits (direct sibling tests first, skip full tsc):
npm run test:changed -- --fast --no-typecheck
```

### Targeted Commands by Area

| Changed area | Narrow command |
| --- | --- |
| `src/features/<area>/**` | `npx vitest run src/features/<area>/<file>.test.ts` or `npx vitest related --run <changed-files> --passWithNoTests` |
| `src/**/*.ts(x)` types | `npx tsc --noEmit` (avoid `npm run build` unless bundling/entry HTML changed) |
| `host/**` | `npx vitest run --config host/vitest.config.ts host/<file>.test.ts` (run `npm run host:build` first if testing `cli.test.ts` or `child-backend.test.ts`) |
| `mobile/**` / `tests/mobile/**` | `npx vitest run --config mobile/vitest.config.ts mobile/tests/<file>.test.tsx` (requires `mobile/node_modules`) |
| `tests/browser/**` / layout CSS | `npx playwright test tests/browser/<spec>.spec.ts --project=chromium` |
| `scripts/*` | `node --test scripts/<matching>.test.mjs` |
| `crates/monocode-core/**` | `cargo test --manifest-path crates/monocode-gpui/Cargo.toml --locked -p monocode-core --profile native-dev <module>::` |
| `crates/monocode-gpui/**` | `cargo test --manifest-path crates/monocode-gpui/Cargo.toml --locked -p monocode-gpui --bin monocode-gpui --profile native-dev <module>:: -- --test-threads=1` |
| `src-tauri/**` | `cargo test -p monocode --lib <module>::` |
| `crates/mobile-link/**` | `cargo test -p monocode-mobile-link --lib` |
| `docs/**`, `*.md` | No tests needed |

## Rust & Disk Discipline

- **Always pass `--profile native-dev`** (and `--locked`) for `crates/monocode-gpui/Cargo.toml` commands. Running bare `cargo test` or `cargo clippy` without `--profile native-dev` builds a duplicate `target/debug` tree alongside `target/native-dev`.
- Avoid `--all-targets` during iteration — target `--lib` (`monocode-core`, `monocode`, `monocode-mobile-link`) or `--bin monocode-gpui` (`monocode-gpui`).
- Do **not** override `CARGO_TARGET_DIR` to a per-worktree path. Worktrees share Cargo build artifacts to prevent 40–50 GB of duplicated target directories.
- For mobile-specific Expo/React Native rules, see `mobile/AGENTS.md`.
