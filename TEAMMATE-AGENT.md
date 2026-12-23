# TEAMMATE-AGENT.md — CI/CD & Collaboration Guide for Teammate AI Agents

**Purpose:** This is the first file a teammate's AI coding agent should read before touching
RACoN. It explains how the private repository, CI, self-hosted production deployment, server
sync, and safe collaboration workflow actually work today.

**Repository:** https://github.com/GodfatherTHR/metademic-RACoN (private)
**Production site:** https://racon.metademic.org
**Default branch / production branch:** `main`
**Owner:** `GodfatherTHR`

Related docs: [`AGENTS.md`](AGENTS.md) (full system map), [`COLLABORATOR.md`](COLLABORATOR.md)
(human onboarding), [`docs/CI_CD.md`](docs/CI_CD.md) (operator detail), [`SECURITY.md`](SECURITY.md),
[`docs/OPERATIONS.md`](docs/OPERATIONS.md).

---

## 1. Golden Rules for an AI Agent

1. **Read before editing:** read `TEAMMATE-AGENT.md`, `AGENTS.md`, `COLLABORATOR.md`,
   `docs/CI_CD.md`, and the files you intend to change.
2. **Never commit secrets or runtime data.** No `.env`, `chat/chat.env`, `client.json`,
   `gateway.json`, tunnel credentials, DB dumps, API keys, or GGUF/model files. Use
   `.env.example` / `chat/chat.env.example` and synthetic test tokens only.
3. **Never work directly on `main`.** Create a feature branch, push it, open a pull request,
   let CI pass, and merge through GitHub. Production deploys only from `main`.
4. **Never deploy manually or touch `/opt/racon` on the production server** unless the owner
   explicitly asks. The self-hosted GitHub Actions deploy job owns `/opt/racon`.
5. **Do not put PR/CI jobs on the self-hosted runner.** `ubuntu-latest` GitHub-hosted runners
   run CI; the self-hosted `racon-prod` runner is only for the production deploy job.
6. **Do not edit deployment/workflow files casually.** Changes to `.github/workflows/*`,
   `deploy/linux/*`, `docker-compose*.yml`, or protected paths require extra care and explicit
   review; keep them minimal and tested.
7. **Do not run destructive git commands** (`push --force`, `reset --hard` on shared branches,
   branch deletion) or modify production databases/env files.
8. **Run tests before pushing** and report what you ran. CI must be green before merge.
9. **After merge to `main`, watch the `deploy` workflow.** A failed deploy rolls back
   automatically; report the run URL and failure if it happens.
10. **No production credentials are needed** to develop or test. If you think you need one,
    stop and ask the owner.

---

## 2. How the Pipeline Works (End-to-End)

```
Teammate / AI agent
  └─ feature branch → Pull Request on GitHub
        │
        ├─ CI workflow (GitHub-hosted ubuntu-latest)
        │    ├─ python-tests  (pytest suite, Python 3.12)
        │    ├─ cli-tests     (Node 22.19, apps/cli)
        │    └─ validate      (compose config, shellcheck, JS syntax, git diff --check)
        │
        ├─ human review + merge into main
        │
        └─ deploy workflow (only main / workflow_dispatch)
             └─ production environment (main-only branch policy)
                  └─ self-hosted runner [self-hosted, linux, racon-prod]
                       └─ sudo /opt/racon/deploy/linux/deploy.sh \
                             --source "$GITHUB_WORKSPACE" --ref "$GITHUB_SHA"
                            ├─ pre-deploy PostgreSQL/config backup
                            ├─ save previous source + rollback image tags
                            ├─ rsync source into /opt/racon, preserving runtime paths
                            ├─ rebuild/restart only changed components
                            ├─ verify.sh (32 checks)
                            └─ record SHA in /opt/racon/.deploy/last-sha
                                 (rollback on failure)
```

### GitHub settings currently configured

- Repository is **private**.
- `production` GitHub Environment: custom branch policy allows **only `main`**.
- Actions token default permissions: read-only; allowed actions restricted to
  GitHub-owned and verified actions. Workflow files declare minimal `permissions`.
- Special guard in `deploy.yml`: for non-owner actors (`github.actor != 'GodfatherTHR'`),
  the deployed commit must be associated with a **merged pull request**; direct collaborator
  pushes to `main` are rejected by the deploy job.

### Important GitHub Free limitation

GitHub returns HTTP 403 for classic branch protection and repository rulesets on a **private
personal repository under GitHub Free**:

> "Upgrade to GitHub Pro or make this repository public to enable this feature."

Therefore `main` does **not** currently have GitHub-enforced PR/force-push protection. Until
the owner upgrades to GitHub Pro/Team (recommended), rely on the workflow rules above, the
`production` environment main-only policy, the non-owner merged-PR deploy guard, and owner
review. Do not assume branch protection is blocking direct pushes.

---

## 3. Access & Local Setup (For a New Teammate Agent)

The owner must add the teammate as a repository collaborator with **Write** permission
(the teammate accepts the GitHub invitation). After that:

```bash
gh auth login
gh auth status
git clone https://github.com/GodfatherTHR/metademic-RACoN.git
cd metademic-RACoN
git checkout main
git pull --ff-only origin main
git checkout -b <short-branch-name>
```

Typical branch names: `fix/...`, `feat/...`, `docs/...`, `chore/...`.

### Python environment

```bash
python3.12 -m venv .venv
. .venv/bin/activate
python -m pip install --upgrade pip
python -m pip install -e ".[dev]"
# numpy is included in dev extras; if needed: python -m pip install "numpy>=1.26"
```

Default test command (live-model/GPU/Laya markers are excluded by `pyproject.toml`):

```bash
QT_QPA_PLATFORM=offscreen python -m pytest tests/ -q \
  -m "not live_laya and not live_runtime and not live_gpu"
```

On a clean Ubuntu runner, Qt offscreen tests need `libegl1 libgl1 libxkbcommon-x11-0
libxcb-cursor0 libdbus-1-3`. `tests/conftest.py` supplies deterministic test tokens and
isolated paths; no production credentials or network services are needed.

### CLI tests

```bash
cd apps/cli
npm ci --ignore-scripts
npm test
```

Requires **Node.js 22.19+** (CI uses `22.19.0`).

### Validation checks (same as CI `validate` job)

```bash
# Compose config with disposable values (never real tokens)
AUTH_TOKEN=ci-test RACON_CLIENT_TOKEN=ci-client POSTGRES_USER=racon \
  POSTGRES_PASSWORD=ci-pass POSTGRES_DB=racon \
  docker compose -f docker-compose.yml -f docker-compose.linux.yml config -q

bash -n deploy/linux/*.sh packaging/cli/*.sh
shellcheck -S error deploy/linux/*.sh packaging/cli/*.sh   # if shellcheck installed
node --check website/app.js
node --check website/world-map.js
node --check apps/cli/racon.mjs
node --check apps/cli/worker.mjs
node --check apps/cli/tui.mjs
git diff --check
```

Note: tests that launch `apps/cli/racon.mjs` from the Python suite require CLI dependencies
installed (`cd apps/cli && npm ci --ignore-scripts`); the CI `python-tests` job does this.

---

## 4. CI Workflow (`.github/workflows/tests.yml` → workflow `ci`)

**Triggers:** `pull_request`, `push` to `main`, `workflow_dispatch`
**Permissions:** `contents: read`
**Concurrency:** one run per ref; newer push cancels older CI run on the same ref.

| Job (required check name) | Runner | Commands / checks |
|---|---|---|
| `python-tests` | `ubuntu-latest`, Python 3.12 | Qt libs; `pip install -e ".[dev]"`; `npm ci --ignore-scripts` in `apps/cli`; full default `pytest` suite |
| `cli-tests` | `ubuntu-latest`, Node 22.19.0 | `cd apps/cli`; `npm ci --ignore-scripts`; `npm test` |
| `validate` | `ubuntu-latest`, Node 22.19.0 | Compose config check with disposable env; `bash -n` + `shellcheck -S error`; `node --check` website/CLI JS; `git diff --check` |

**What an agent should do on a PR:**

```bash
git push -u origin <branch>
gh pr create --fill --base main
gh pr checks --watch
# If a check fails:
gh run list --branch <branch> --limit 5
gh run view <run-id> --log-failed
```

Fix failures on the branch, push, wait for re-run. Do not bypass failing checks.

---

## 5. Production Deploy Workflow (`.github/workflows/deploy.yml` → workflow `deploy`)

- **Triggers:** `push` to `main`, `workflow_dispatch`.
- **Job:** `deploy-production`, `runs-on: [self-hosted, linux, racon-prod]`,
  `environment: production`, `timeout-minutes: 25`.
- **Permissions:** `contents: read`, `pull-requests: read`.
- **Concurrency:** `production-deploy`, no cancel-in-progress (deploys queue).
- **Steps:**
  1. `actions/checkout@v4` with `fetch-depth: 0`.
  2. Verify `GITHUB_REF == refs/heads/main`.
  3. For non-owner actor, verify commit belongs to a merged PR.
  4. Run root deploy script:
     ```bash
     sudo /opt/racon/deploy/linux/deploy.sh \
       --source "$GITHUB_WORKSPACE" --ref "$GITHUB_SHA"
     ```
- No app secrets are stored in GitHub; server secrets stay in local env files.

### Self-hosted runner (production Ubuntu server)

- Runner name: `racon-prod`; labels: `self-hosted`, `linux`, `racon-prod`.
- Installed at `/opt/actions-runner`; systemd service
  `actions.runner.GodfatherTHR-metademic-RACoN.racon-prod.service` (enabled at boot).
- Runs as dedicated user `racon-deploy`; outbound GitHub connection only; no inbound port.
- Sudo is restricted in `/etc/sudoers.d/racon-deploy` to:
  ```sudoers
  racon-deploy ALL=(root) NOPASSWD: /opt/racon/deploy/linux/deploy.sh *
  ```
- Never register this runner for PR/CI jobs; PR code must not execute on the production host.

---

## 6. What `deploy/linux/deploy.sh` Does

Interface:

```bash
sudo /opt/racon/deploy/linux/deploy.sh \
  --source /opt/actions-runner/_work/metademic-RACoN/metademic-RACoN \
  --ref <git-sha> [--dry-run] [--force] [--skip-backup]
sudo /opt/racon/deploy/linux/deploy.sh --rollback
```

1. **Lock & preflight:** `flock` lock, log to `/var/log/racon-deploy.log`, require clean
   source checkout, validate target ref, Docker reachable, run as root.
2. **Backup:** runs `deploy/linux/backup.sh` (PostgreSQL dump + `.env` + `chat/chat.env` +
   manifest) into `/opt/racon/backups/<timestamp>/`. Backups are secrets; never commit.
3. **Rollback snapshot:** saves previous source under `/opt/racon/.deploy/previous/source.tar.gz`
   and tags current images `:rollback`.
4. **Safe source sync:** `rsync -a --delete` from clean checkout into `/opt/racon` with
   explicit protected exclusions. **Never uses `--delete-excluded`.**
   Protected/runtime paths include:
   - `.env`, `.env.*` (except `.env.example`), `chat/chat.env`
   - `.git/`, `.github/`, `.deploy/`, `.venv/`, `.venv-linux/`, `chat/.venv/`, `node_modules/`
   - `downloads/`, `models/`, `chat/models/`, `backups/`, `data/`, `website/serve/vendor/`
   - `apps/desktop/dist/`, `web-tools/searxng-data/`, `web-tools/searxng/settings.yml`
   - `cloudflared/` credentials, `racon.env`, `CREDENTIALS.txt`, `INSTALL-REPORT.txt`
   - `.agents/`, `.claude/`, `.commandcode/`, `.hallmark/`, `.openidea/`, `racon_original/`,
     `cli-anything/`, `build/`, `dist/`, `racon.egg-info/`
   - dumps, archives, GGUF, `.pem`/`.key`, `client.json`, `gateway.json`, credential JSON
5. **Selective component deploy** using changed paths vs `/opt/racon/.deploy/last-sha`
   (all components on first deploy or `--force`):
   - `backend/`, `protocols/`, `racon/`, `cli/`, `db/`, `docker/`, `pyproject.toml`,
     `requirements*.txt`, `docker-compose*.yml` → rebuild/restart `racn-coordinator`
     (and registry/llama when their Dockerfiles/scripts change).
   - `website/` → rebuild/restart Compose service **`racn-site`** (container `racon-site`).
   - `chat/` → sync host chat; install `chat/requirements.txt` into `chat/.venv` if changed;
     restart `racon-chat.service`.
   - changed `deploy/linux/*.service|timer` → refresh `/etc/systemd/system/` units + reload.
   - `/etc/cloudflared/config.yml` is **never overwritten** automatically (repo copy is
     sanitized); tunnel changes require explicit validated manual sync.
6. **Verification:** runs `deploy/linux/verify.sh` (32 checks): required containers/health
   (`racn-postgres`, `racn-coordinator`, `racn-model-registry`, `racon-site`, optional
   `racn-llama`), local HTTP (`/health`, `/worker/health`, `/api/v1/public/world-map`,
   `/admin`, `/demicdb`, website `/`, website `/health`, downloads manifest,
   `http://172.17.0.1:8080/chat/api/health`, registry health), auth-scope checks using
   local `.env`, systemd `racon-chat.service` + `cloudflared.service`, Postgres readiness,
   and best-effort public Cloudflare checks.
7. **Failure:** collects sanitized logs, restores previous source snapshot + rollback images,
   restarts services, exits non-zero. On success writes `/opt/racon/.deploy/last-sha`.

### Server runtime map (for understanding changes)

- Docker Compose stack in `/opt/racon` (`docker-compose.yml` + `docker-compose.linux.yml`):
  - `racn-postgres` (Postgres 16, internal only)
  - `racn-coordinator` (FastAPI, host :8765)
  - `racn-model-registry` (host :8001)
  - `racn-llama` (optional internal proxy at `racn-llama:8080`; **no host port** — host
    loopback 8080 is another service and chat uses `172.17.0.1:8080`)
  - `racn-site` (website nginx, container `racon-site`, host :80; proxies `/chat` to
    `host.docker.internal:8080` via `extra_hosts: host-gateway`)
  - `racn-webapp` (legacy optional shell; not required by verify)
- Host systemd: `racon-chat.service` (User `jaz`, `/opt/racon/chat/.venv`),
  `cloudflared.service`, optional SearXNG.
- Domain routing via Cloudflare Tunnel to `127.0.0.1:8765` / `127.0.0.1:80`.

### Ops/owner commands (not for routine teammate work)

```bash
# Watch latest runs (requires repo access)
gh run list --repo GodfatherTHR/metademic-RACoN --limit 10
gh run view <run-id> --repo GodfatherTHR/metademic-RACoN --log-failed

# On the server, inspect deploy state/logs
sudo cat /opt/racon/.deploy/last-sha
sudo tail -100 /var/log/racon-deploy.log
sudo bash /opt/racon/deploy/linux/verify.sh

# Rollback previous source/images if a deploy failed and auto-rollback did not restore
sudo /opt/racon/deploy/linux/deploy.sh --rollback

# Dry-run deploy plan from a clean checkout
sudo bash deploy/linux/deploy.sh --source "$PWD" --ref "$(git rev-parse HEAD)" --dry-run
```

---

## 7. Repository Areas & Where to Make Changes

| Area | Paths | Notes |
|---|---|---|
| Unified backend/coordinator | `backend/`, `protocols/`, `racon/` | FastAPI, routing, scheduler, workers, admin, DemicDB |
| Web chat | `chat/` | Host service; env `chat/chat.env` is server-only |
| Public website | `website/` | Static site + nginx config; Compose service `racn-site` |
| CLI (`@metademic/racon`) | `apps/cli/` | Node 22.19+; TUI/agent/worker; npm release is **not** auto-published by server deploy |
| Database schema | `db/` | Backup before schema changes; no destructive auto-migration |
| Deploy/ops scripts | `deploy/linux/` | Root-run; treat changes carefully |
| CI/CD workflows | `.github/workflows/` | `tests.yml` (CI), `deploy.yml` (CD) |
| Docs | `docs/`, root `*.md` | Update relevant docs with behavior changes |

**Do not edit** tracked files directly in `/opt/racon` on the server; the next deploy sync
overwrites them. Always put changes in the repo via a PR.

---

## 8. Common Failure Modes & Troubleshooting

| Symptom | Likely cause / action |
|---|---|
| CI fails instantly (~0s) with no jobs | Workflow YAML parse error (e.g. invalid context). Run `actionlint .github/workflows/*.yml`. |
| `python-tests` fails `ERR_MODULE_NOT_FOUND: @earendil-works/...` | CLI npm deps not installed; run `cd apps/cli && npm ci --ignore-scripts` (CI does this). |
| `python-tests` fails Qt/display | Ensure `QT_QPA_PLATFORM=offscreen` and system Qt libs installed. |
| CI fails tests after changing catalog/model logic | Update tests and run full default pytest command locally before pushing. |
| `deploy` stays queued | Runner offline/busy or missing labels. Owner checks `/opt/actions-runner` service and `gh api repos/.../actions/runners`. |
| `deploy` rejected by guard | Non-owner direct push to `main`; merge through a PR from a branch. |
| Deploy fails and rolls back | Read `gh run view --log-failed` and `/var/log/racon-deploy.log`; confirm backup in `/opt/racon/backups/`; fix in a new PR. |
| Website/chat container restarting | Inspect `docker logs racon-site` / `journalctl -u racon-chat.service`; verify compose service name is `racn-site` and `host.docker.internal` mapping exists. |
| Port 8080 conflict | `racn-llama` must stay internal (no `ports: 8080:8080`); host loopback 8080 belongs to another service and chat binds `172.17.0.1:8080`. |
| Secrets missing from server after deploy | They should never be overwritten; check protected paths and permissions `.env`/`chat/chat.env` mode 600. Restore from `/opt/racon/backups/...` only if needed, with owner approval. |
| Need branch protection | Currently unavailable on private GitHub Free; owner must upgrade to GitHub Pro/Team. |

---

## 9. Agent Pre-PR and Post-Merge Checklist

**Before opening a PR:**
- [ ] Branch created from latest `main`; no direct commits on `main`.
- [ ] Read relevant docs and code; scope change minimal and focused.
- [ ] No secrets/runtime files added; `git diff --check` clean.
- [ ] Python default test suite passes locally (or explain environment limit).
- [ ] CLI tests pass if `apps/cli` changed.
- [ ] Compose config validates if compose/deploy changes.
- [ ] Docs updated for behavior/config/API/workflow changes.

**After opening PR:**
- [ ] `gh pr checks --watch` shows `python-tests`, `cli-tests`, `validate` green.
- [ ] Request review from `GodfatherTHR` (only a human can approve/merge).
- [ ] Respond to review comments; push fixes to the same branch.

**After merge to `main`:**
- [ ] Watch the `deploy` workflow triggered by the merge (`gh run list --workflow deploy.yml`).
- [ ] Confirm it succeeds (deploy log prints `Deployment succeeded: <sha>`).
- [ ] If it fails, do **not** manually edit `/opt/racon`; inspect logs, notify owner, open a fix PR.
- [ ] For docs-only changes, deploy still syncs source and runs verification; no rebuild needed.

**Never:**
- Commit/push `.env`, `chat/chat.env`, tunnel credentials, DB dumps, API keys, GGUF files.
- Put app secrets in GitHub Actions secrets or print them in logs.
- Run PR workflow code on the self-hosted runner.
- Disable/alter rollout verification, force-push `main`, or bypass the deploy script.
- Publish npm/CLI artifacts as part of server deploy (separate versioned release process).

---

## 10. Quick Reference

| Item | Value |
|---|---|
| Repo | `GodfatherTHR/metademic-RACoN` (private) |
| Live site | `https://racon.metademic.org` |
| CI workflow | `.github/workflows/tests.yml` (`ci`) |
| CD workflow | `.github/workflows/deploy.yml` (`deploy`) |
| Required checks | `python-tests`, `cli-tests`, `validate` |
| Deploy environment | `production` (branch policy: `main` only) |
| Runner | `racon-prod`, labels `self-hosted,linux,racon-prod` |
| Runner host path | `/opt/actions-runner` |
| Deploy script | `/opt/racon/deploy/linux/deploy.sh` |
| Deploy log | `/var/log/racon-deploy.log` |
| Deploy state | `/opt/racon/.deploy/last-sha` |
| Backups | `/opt/racon/backups/<timestamp>/` |
| Verification | `/opt/racon/deploy/linux/verify.sh` |
| Ops docs | `docs/CI_CD.md`, `docs/OPERATIONS.md`, `docs/SERVER_DEPLOYMENT.md` |
