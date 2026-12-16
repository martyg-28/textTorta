# Contributing

## Workflow

- One issue, one branch, one pull request per feature or fix.
- Work through pull requests and let the CI workflow pass before merging. `main` is **not** branch-protected on
  GitHub today: nothing technical stops a direct push or a merge with failing checks, so this rule is a
  convention that depends on you. Enabling protection (required pull request, required `CI` checks) is a
  repository setting that is still to be done.
- Keep pull requests small and focused. Update `docs/ARCHITECTURE.md` in the same PR as any change that
  contradicts it, and update `DEVELOPMENT_STATUS.md` and `CHANGELOG.md` when status changes.

## Branch names

Use one of these prefixes, then a short kebab-case description:

| Prefix      | Use for                               |
| ----------- | ------------------------------------- |
| `feature/`  | New product functionality             |
| `fix/`      | Bug fixes                             |
| `refactor/` | Behaviour-preserving code changes     |
| `infra/`    | Build, CI, deployment, infrastructure |
| `test/`     | Tests only                            |
| `docs/`     | Documentation only                    |

## Commits

[Conventional Commits](https://www.conventionalcommits.org/): `type(scope): summary`, for example
`feat(core): add migration runner` or `ci: pin actions to major versions`. Types in use: `feat`, `fix`,
`refactor`, `test`, `docs`, `build`, `ci`, `chore`. Make small, atomic commits; run `npm run format:check`,
`npm run lint`, `npm run typecheck` and `npm test` before committing. Never bypass hooks or CI.

## Checks

```
npm run format:check
npm run lint
npm run typecheck
DATABASE_URL_ADMIN=postgres://... npm test
npm run build
```

Code rules: TypeScript strict; no `any` escape hatches and no `eslint-disable` to get green; no secrets in
the repository (`.env` is git-ignored, use `.env.example` for local-dev examples only);
`packages/core` must not import from `apps/*`.

## Releases

Versions follow [Semantic Versioning](https://semver.org/). Releases are annotated tags `vMAJOR.MINOR.PATCH`
on `main`; the `Unreleased` section of `CHANGELOG.md` is moved under the new version at release time.
