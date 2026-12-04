# Agent guide

## Toolchain

- Runtime: Node.js `>= 24` (executes `.ts` directly with `erasableSyntaxOnly`).
- Package manager: `pnpm` only.
- Formatter & linter: Biome (`pnpm run format`, `pnpm run lint`).
- Typecheck: `pnpm run typecheck`.
- Build (`dist/`): `pnpm run build`.
- Tests: Vitest (`pnpm test`, tests live beside source files as `*.test.ts`).
- Full verification: `pnpm run check`.

## Conventions

- Zero runtime dependencies: use Node.js built-ins only inside `src/`.
- Pin any devDependencies to exact versions in `package.json`.
- Strict TypeScript: no `any`, handle `noUncheckedIndexedAccess`, use `import type`, and end union switches with an exhaustive `never` check.
- Log diagnostics to stderr via `src/logger.ts`; reserve stdout for program/hook output.
- Keep code, tests, and docs portable and impersonal (no machine-specific paths, usernames, or secrets).
