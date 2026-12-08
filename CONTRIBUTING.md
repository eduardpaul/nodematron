# Contributing

1. `npm run setup` once (Bun 1.4.5 as `.tools/bun`, `node_modules/`, a `services/` from the starter).
2. Before a pull request: `npm run fix`, then `npm run check` (lint, types, tests). CI
   (`.github/workflows/ci.yml`) runs the same and builds the image. Reformatting is its own commit,
   listed in `.git-blame-ignore-revs`.
3. A change to the runtime comes with a test in `test/unit/runtime.test.ts`; a new integration or
   helper, with its own `<name>.test.ts`.
4. Rules for services and for the repo: [AGENTS.md](AGENTS.md); the day-to-day loop:
   [DEVELOPER.md](DEVELOPER.md).
5. Never put addresses, chat ids or tokens in code, tests or fixtures: use placeholders
   (`example.com`, `tv.local`). Never run development against a real broker or real devices: use
   the harness or `npm run broker`.

Releases: set `version` in `package.json` (and `package-lock.json`), move what is under
"Unreleased" in [CHANGELOG.md](CHANGELOG.md) under the version with its date, and push the tag
`v<version>`. The tag runs `.github/workflows/release.yml`, which publishes
`ghcr.io/<owner>/nodematron:<version>` and `:<version>-slim` for amd64 and arm64.
