# Contributing

## Git rules (strict, no exceptions)

1. **Never commit or push to `dev` or `main` directly.** This applies to people and agents, including one-line, docs-only and revert commits.
2. All changes go on a branch and reach `dev` through a pull request with `ci` passing.
3. Never force-push `dev` or `main`.
4. Before committing, check `git branch --show-current`; if it is `dev` or `main`, create a branch first.
