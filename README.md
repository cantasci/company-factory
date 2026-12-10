# company-factory

**Governed, AI-driven software delivery for Claude Code.**

company-factory turns a request into delivered, tested code through a controlled pipeline: every plan is signed and
approved by a person before work starts, tool calls are checked against policy, tests are re-run independently before
delivery, and every decision is kept in a permanent audit record.

> **Status:** early development (0.1.0). Some safety capabilities are still being verified and stay disabled until they
> pass their acceptance tests.

## Features

- **Human approval at every gate** — work starts only after you approve a signed plan, and again after the detailed
  delivery plan is ready. Each approval is bound to exactly what you saw and can be used once.
- **Policy-enforced tool use** — MCP tool calls are allowed only when the approved plan and the active policy permit
  them; anything unknown is denied.
- **Independent verification** — the test command is pinned at approval and re-run by company-factory on a clean copy
  before delivery.
- **Tamper evidence** — delivery state, plan files and plugin files are checked against recorded hashes.
- **Permanent audit trail** — plans, decisions, tool calls and results are stored append-only in a local database.
- **Runs on your machine** — no hosted service; company-factory's data stays in `~/.company-factory`.

## Requirements

- macOS or Linux
- Node.js 22.18 or newer, npm
- git, jq, bash
- Docker (running)
- [Claude Code](https://claude.com/claude-code) (`claude` CLI)

## Installation

```bash
npx github:cantasci/company-factory#v0.1.1 install
```

The installer checks the requirements before it changes anything, verifies the integrity of every file it installs,
sets up a local database, installs the Claude Code plugin and runs a health check. Run it again at any time to repair an
installation; it reuses what is already correct.

```bash
npx github:cantasci/company-factory#v0.1.1 doctor    # check an existing installation
npx github:cantasci/company-factory#v0.1.1 verify    # check the package's integrity only
```

Restart Claude Code after installing.

Planning advice is off until you allow it. The tool is read-only for your repository; the change is recorded with who
and when, and can be reverted:

```bash
npx github:cantasci/company-factory#v0.1.1 allow guidance_recommend
npx github:cantasci/company-factory#v0.1.1 revoke guidance_recommend
```

## Usage

Run these in Claude Code, inside the git repository you want to work on:

| Command | Description |
|---|---|
| `/company-factory:start <request>` | Prepare a signed plan for the request |
| `/company-factory:approve [note]` | Approve the plan that is waiting for you |
| `/company-factory:reject <reason>` | Reject it, saying what to change |
| `/company-factory:status` | Show waiting plans and running work |
| `/company-factory:answer <id> <answer>` | Answer a question raised during delivery |
| `/company-factory:abort <reason>` | Stop the current job |

A typical run: `start` → review the plan → `approve` → review the delivery plan → `approve` → the work is built,
tested, reviewed and handed back for your review (as a pull request when the repository has a remote).

## Development

```bash
npm ci
npm run typecheck
npm test                       # unit and integration tests
scripts/test-full.sh [log]     # full suite with throw-away Postgres and Docker sandboxes
node scripts/build-npm.ts --out <dir> && (cd <dir> && npm pack)   # build the installable package
node scripts/release.ts         # commit the package on the release branch and tag it (does not push)
```

| Path | Contents |
|---|---|
| `src/` | core library |
| `scripts/` | command entry points and build scripts |
| `installer/` | the `npx` installer |
| `plugin/` | Claude Code plugin skills |
| `db/migrations/` | database migrations |
| `config/`, `contracts/` | configuration and schemas |
| `tests/` | test suites |
| `docs/` | design, decisions and plans |
| `evidence/` | recorded test and verification runs |

See [`docs/SKELETON-PLAN.md`](docs/SKELETON-PLAN.md) for the roadmap and [`docs/DECISIONS.md`](docs/DECISIONS.md) for
design decisions. Pinned third-party versions are listed in [`refs.lock`](refs.lock); some integration tests need those
sources checked out under `.refs/` and are skipped without them.

## License

[Apache-2.0](LICENSE). The plugin bundles third-party components under their own licenses; see `NOTICE` and
`licenses/` in the installed plugin.
