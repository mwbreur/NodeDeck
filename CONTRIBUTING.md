# Contributing to NodeDeck

Thanks for helping improve NodeDeck. It is a hobbyist-maintained project, so
small, focused changes with a clear "why" are the easiest to review and merge.

## Ways to help

- **Bug reports** — use the bug-report template. Include the NodeDeck version
  (image tag or commit), how you run it (GHCR image, Compose from source, or
  static mode), your browser/OS, and steps to reproduce. Redact secrets,
  tokens and internal hostnames from logs and screenshots.
- **Feature ideas** — use the feature-request template and describe the
  homelab problem first, then the solution you have in mind.
- **Security problems** — do not open a public issue; see
  [SECURITY.md](SECURITY.md).

## Development setup

Requirements: Node.js 22 (the version CI and the Docker image use; declared
in `engines` and `.nvmrc`, so `nvm use` picks it) and npm.
Docker is only needed to test the container/compose path.

```bash
git clone https://github.com/mwbreur/NodeDeck.git
cd NodeDeck
npm ci
npm run lint
npm test
node scripts/check-docs.js
```

Run the server locally with `npm run start:dev` (watch mode) or
`npm start`, then open <http://127.0.0.1:8097>. The full deployment,
configuration and recovery reference is
[docs/DOCKER_SETUP.md](docs/DOCKER_SETUP.md).

## Before opening a pull request

- Keep the change focused; unrelated refactors make review slow.
- Add or update tests for behaviour changes (`tests/`, vitest) and run
  `npm run lint`, `npm test` and `node scripts/check-docs.js` — CI runs
  these plus an npm audit gate, a Playwright smoke test and a Docker
  build/compose health check.
- If you change `app.js` (or another cache-busted asset), bump its `?v=N`
  cache-buster in `index.html` so clients pick up the new version.
- If you change documented behaviour, update the README/docs in the same PR
  and add a `CHANGELOG.md` entry under **Unreleased**.
- Never commit real credentials, `config/services.json`, `.env` files or
  database/backup files. Use `config/services.example.json` as the template.

## License

By contributing, you agree that your contributions are licensed under the
[MIT License](LICENSE), the same license as the project.
