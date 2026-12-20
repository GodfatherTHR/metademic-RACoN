# RACoN CI/CD & Private Repository Guide (Current)

**Updated:** 2026-12-21 — teammate AI agent companion: [`TEAMMATE-AGENT.md`](../TEAMMATE-AGENT.md)

## 1. Overview

RACoN uses a PR-gated CI/CD pipeline:

```
feature branch → Pull Request → GitHub-hosted CI (python-tests, cli-tests, validate)
    → review + required checks → merge to main
    → deploy workflow (production environment, main only)
    → self-hosted runner on the Ubuntu server
    → /opt/racon/deploy/linux/deploy.sh (backup → safe source sync →
      selective rebuild/restart → verify → state/rollback snapshot)
```

- Repository is **private**; team members are invited as collaborators with **Write**
  permission and contribute through branches + PRs.
- CI runs only on GitHub-hosted runners. The self-hosted production runner is used **only**
  by the `deploy` workflow for `main`/manual production deploys; PR code never executes on it.
- No application secrets are stored in GitHub. Server `.env` and `chat/chat.env` stay local
  (mode 600), are gitignored, and are excluded from every source sync. GitHub Actions needs no
  app credentials for normal deploy.

## 2. Repository, Environment & Branch Protection

Repository: `GodfatherTHR/metademic-RACoN` (**private**).

Configured now:

- Environment `production` uses a custom deployment branch policy allowing **only `main`**.
- Actions permissions: default workflow token is read-only; allowed actions are restricted to
  GitHub-owned and verified actions; workflow files declare minimal `permissions`.
- Deploy workflow checks `GITHUB_REF == refs/heads/main` and, for non-owner actors, verifies the
  deployed commit is associated with a **merged pull request** (direct collaborator pushes to
  `main` are rejected by the deploy job).
- CI runs on every PR and push to `main` with jobs `python-tests`, `cli-tests`, `validate`.

**GitHub Free limitation:** classic branch protection and repository rulesets return HTTP 403
on a private personal repository under GitHub Free:
`"Upgrade to GitHub Pro or make this repository public to enable this feature."`
So `main` is currently **not technically protected** against direct pushes/force pushes by
collaborators until the owner upgrades to GitHub Pro (or an org Team plan) or makes the repo
public. Recommended once upgraded: require PR + 1 approval, dismiss stale reviews, require
conversation resolution and branches up to date, require status checks
`python-tests`, `cli-tests`, `validate`, and block force pushes/deletions. The environment
`production` can also require reviewers as a secondary release gate.

Collaborator add (replace placeholder):

```bash
gh api -X PUT repos/GodfatherTHR/metademic-RACoN/collaborators/<github-username> \
  -f permission=push
```

## 3. CI Workflow (`.github/workflows/tests.yml` → workflow `ci`)

Triggers: `pull_request`, `push` to `main`, `workflow_dispatch`; permissions `contents: read`;
concurrency cancels superseded runs on the same ref.

| Job | Runner | What it checks |
|---|---|---|
| `python-tests` | `ubuntu-latest`, Python 3.12 | Installs Qt offscreen libs + `.[dev]` (includes `numpy`), runs full default pytest suite (live markers excluded) |
| `cli-tests` | `ubuntu-latest`, Node 22.19 | `npm ci --ignore-scripts` + `npm test` in `apps/cli` (43 tests) |
| `validate` | `ubuntu-latest`, Node 22.19 | `docker compose ... config -q` with disposable env, `bash -n` + shellcheck errors, JS syntax checks, `git diff --check` |

Tests are deterministic and need no production credentials. `tests/conftest.py` uses an
isolated `.pytest_cache/` test DB/data/log/model dirs and test tokens.

## 4. Server Deployment (`deploy/linux/deploy.sh`)

The live server root is `/opt/racon` (Docker Compose + host systemd chat/cloudflared services).
The server also has runtime-only data that must never be overwritten:

- `.env`, `chat/chat.env`, `chat/.venv`, `chat/models`, `downloads/`, `models/`, `backups/`,
  `data/`, `website/serve/vendor/`, `/cloudflared/` credentials, `.deploy/`
- operator-only directories (`racon_original`, `.agents`, `.claude`, `.commandcode`, etc.)

```bash
sudo /opt/racon/deploy/linux/deploy.sh \
  --source /opt/actions-runner/_work/metademic-RACoN/metademic-RACoN \
  --ref <git-sha> [--dry-run] [--force] [--skip-backup]
sudo /opt/racon/deploy/linux/deploy.sh --rollback
```

What it does:

1. Takes a single-instance `flock` lock, logs to `/var/log/racon-deploy.log`, validates a
   clean source checkout and Docker.
2. Creates a pre-deploy PostgreSQL/config backup via `deploy/linux/backup.sh` (including
   `chat/chat.env`) and saves previous source snapshot + rollback image tags under
   `/opt/racon/.deploy/previous`.
3. Syncs tracked source with `rsync -a --delete` and explicit protected exclusions (never
   `--delete-excluded`); chowns synced files to root, keeps chat service files readable/writable
   by the chat user, preserves secrets mode 600 and runtime data.
4. Detects changed paths vs `/opt/racon/.deploy/last-sha` and deploys selectively:
   - backend/protocols/racon/cli/db/docker/compose changes → rebuild/restart
     `racn-coordinator` (and affected registry/llama services). `racn-llama` is an internal
     Docker-network service (`racn-llama:8080`); it must not publish host port 8080.
   - `website/` → rebuild/restart Compose service `racn-site` (container `racon-site`; nginx
     reaches host chat via `host.docker.internal:8080` using an `extra_hosts` host-gateway entry)
   - `chat/` → update host chat source, install `chat/requirements.txt` into
     `chat/.venv` if changed, restart `racon-chat.service`
   - systemd unit file changes → refresh `/etc/systemd/system` units + daemon-reload
   - `/etc/cloudflared/config.yml` is not overwritten automatically (repo copy is sanitized);
     validate and sync tunnel config manually.
5. Runs `deploy/linux/verify.sh`: required containers/health, local HTTP endpoints
   (`/health`, `/worker/health`, `/api/v1/public/world-map`, `/admin`, `/demicdb`, website,
   `/chat/api/health`, model registry), auth-scope checks, host systemd services; public
   Cloudflare checks are best-effort warnings.
6. On verification failure, collects sanitized logs, rolls back to the previous source
   snapshot/images, and exits non-zero. On success records SHA/timestamp in `.deploy/`.

The deploy script does not publish npm/CLI release artifacts; CLI releases remain a separate
versioned release workflow/manual task.

## 5. Self-Hosted Runner (Ubuntu server)

Runner user: `racon-deploy` (systemd service installed under `/opt/actions-runner`), labels
`self-hosted,linux,racon-prod`, outbound-only connection to GitHub (no inbound SSH/firewall
port). Sudo is restricted to the root-owned deploy script:

```sudoers
racon-deploy ALL=(root) NOPASSWD: /opt/racon/deploy/linux/deploy.sh *
```

`/opt/racon/deploy/linux/deploy.sh` must be root-owned mode 755 and not writable by the runner
user. The runner checks out the repo into its workspace; the root script syncs into `/opt/racon`.

Bootstrap/register:

```bash
sudo useradd --system --create-home --shell /bin/bash racon-deploy
sudo mkdir -p /opt/actions-runner
sudo chown -R racon-deploy:racon-deploy /opt/actions-runner
# install actions/runner Linux x64 into /opt/actions-runner as racon-deploy
TOKEN=$(gh api -X POST repos/GodfatherTHR/metademic-RACoN/actions/runners/registration-token --jq .token)
sudo -u racon-deploy /opt/actions-runner/config.sh \
  --url https://github.com/GodfatherTHR/metademic-RACoN --token "$TOKEN" \
  --labels self-hosted,linux,racon-prod --unattended --replace
sudo /opt/actions-runner/svc.sh install racon-deploy
sudo /opt/actions-runner/svc.sh start
```

## 6. CD Workflow (`.github/workflows/deploy.yml`)

- Trigger: `push` to `main`, `workflow_dispatch`.
- `runs-on: [self-hosted, linux, racon-prod]`, `environment: production` (branches: `main` only).
- Concurrency group `production-deploy`, no cancel-in-progress.
- Checks out full history (`fetch-depth: 0`), verifies `GITHUB_REF == refs/heads/main`, then
  executes `sudo /opt/racon/deploy/linux/deploy.sh --source "$GITHUB_WORKSPACE" --ref "$GITHUB_SHA"`.

## 7. Rollback & Emergency Operations

- Manual rollback: `sudo /opt/racon/deploy/linux/deploy.sh --rollback` restores the previous
  source snapshot + tagged rollback images and restarts services.
- Database restore remains a separate deliberate operation; pre-deploy SQL dumps are in
  `/opt/racon/backups/<timestamp>/racon-postgres.sql` (treat as secret).
- To stop auto-deploys temporarily: disable the `deploy` workflow in GitHub Actions or pause
  the runner service; branch protection remains active.
- Never manually edit tracked files in `/opt/racon`; changes will be overwritten on next sync.
  Put changes in a PR instead.
- Never commit `.env`, `chat/chat.env`, tunnel credentials, dumps, or model files.

## 8. Local Validation

```bash
# CI checks
python -m pytest tests/ -q -m "not live_laya and not live_runtime and not live_gpu"
(cd apps/cli && npm ci --ignore-scripts && npm test)
docker compose -f docker-compose.yml -f docker-compose.linux.yml config -q

# Deploy dry run (from a clean checkout; requires Docker/root on server)
sudo bash deploy/linux/deploy.sh --source "$PWD" --ref "$(git rev-parse HEAD)" --dry-run
```
