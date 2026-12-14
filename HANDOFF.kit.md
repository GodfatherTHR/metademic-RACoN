# RACoN Windows to Linux handoff

> **Published-copy note:** this `HANDOFF.kit.md` is the sanitized repo copy.
> Real tunnel IDs, tailnet IPs, and every credential live only in the
> private kit (`racon.env`, `cloudflared/`, `db/racon-postgres.sql`) — never commit those.
> See `SECURITY.md` before exposing any server.

Date: 2026-11-27
Project: RACoN
Branch: `new_style`
Commit at handoff: `61d397a`
App version: 1.5.1
CLI version: 1.5.2

This document is for the next Command Code session. Read it completely before changing the
server. The goal is an unattended Ubuntu server that brings the whole RACoN stack and the
public website back after every power-on.

---

## 1. Status at handoff

- The Linux kit is complete on the USB drive at `RACON-LINUX-KIT`.
- The Windows stack is still running and remains the live server until the Linux server is
  verified.
- The Linux install has not yet been executed on Ubuntu hardware. Do not claim it works
  until you run it and verify it there.
- No files in `F:\RACoN` were deleted. The USB kit is additive.

### Verified on Windows before packaging

- All six images build from the current working tree and are `amd64/linux`.
- Image archives were exported, checksummed and one archive was loaded back successfully.
- The compose overlay parses with the base file and lists all six services.
- The source archive extracts and its compose configuration parses from a clean directory.
- An isolated compose stack on alternate ports with new volumes started all six containers
  healthy.
- The website served its pages, the downloads manifest, and the `/health` proxy to the
  coordinator.
- Token scopes: client token 200 on `/api/v1/status` and `/v1/models`, 403 on
  `/api/v1/admin/overview`; admin token 200 on the admin endpoint; no token 401.
- The PostgreSQL dump restored into a fresh Postgres 16 container: 15 tables, 69 API keys,
  8 nodes, 22,339 routing events.
- All deployment scripts pass `bash -n`.
- `install.sh --dry-run` reads the real kit and prints the expected plan.

### Not yet verified

- Package installation on Ubuntu (Docker, Tailscale, cloudflared).
- systemd boot behavior and a real reboot.
- Tailscale login on the Linux node.
- Cloudflare connector cutover and public DNS.
- The two user GGUF files being served by the coordinator.
- The Python test suite on Linux.

Treat those as the first tasks.

---

## 2. What is on the USB

```
RACON-LINUX-KIT/
  START-HERE.md                 user-facing quick start
  HANDOFF.md                    this file
  AGENT-PROMPT.txt              prompt to paste into a new session
  KIT-MANIFEST.md               contents, versions, image IDs
  SHA256SUMS.txt                integrity manifest for the kit
  install.sh                    main installer
  uninstall.sh update.sh status.sh verify.sh backup.sh watchdog.sh
  docker-compose.linux.yml      adds the website on port 80
  racon.env                     migrated secrets and Linux settings, LF endings
  racon-src.tar.gz               source snapshot (includes .git and uncommitted changes)
  db/racon-postgres.sql          live PostgreSQL dump
  downloads/                     website installer downloads
  images/                        six prebuilt amd64 Docker images and their checksums
  cloudflared/                   tunnel template, tunnel credentials JSON, cert.pem
  deploy/linux/                 systemd units and the same helper scripts
  models/                       optional extra GGUF drop folder
```

The two GGUF files stay at the USB root:
`Qwen2.5-Omni-3B-Q4_K_S.gguf` and `Qwen3.5-0.8B-Q3_K_M.gguf`. The installer scans the kit's
`models/` folder and the USB root.

The source archive excludes these large development directories, which remain on
`F:\RACoN`: `.venv`, `.venv-linux`, `.pytest_cache`, `build`, `dist`, `d-inference-master`,
`mesh-llm`, `models`, `node_modules`, `target`, `__pycache__`, `.env`. Do not delete the
Windows originals.

---

## 3. Install on Ubuntu

```bash
find /media /mnt -maxdepth 4 -type d -name RACON-LINUX-KIT 2>/dev/null
cd /media/$USER/<drive>/RACON-LINUX-KIT
sudo bash install.sh
```

The installer is idempotent and preserves an existing `/opt/racon/.env`, the PostgreSQL
volume and installed models. It does not delete anything by default.

Relevant options:

```bash
sudo bash install.sh --site-port 8080
sudo bash install.sh --no-cloudflared
sudo bash install.sh --no-tailscale
sudo bash install.sh --build
sudo bash install.sh --skip-models
sudo bash install.sh --restore-db /path/to/dump.sql
```

The log is `/var/log/racon-install.log`. On failure, read it before changing anything.

What the installer does, in order:

1. `apt-get` base packages.
2. Docker Engine plus Compose v2, enabled at boot.
3. Extract the source to `/opt/racon`.
4. Copy the deployment scripts and handoff documents into `/opt/racon`.
5. Normalize `.env` to LF, add Linux paths, generate the PostgreSQL password, and validate
   the admin and client tokens.
6. Copy website downloads and GGUF models.
7. Verify and load the image archives, or build from source.
8. Start PostgreSQL, restore the dump into an empty database, then start the full stack.
9. Copy models into the shared `/models` volume and restart the coordinator if needed.
10. Wait for the coordinator and website health.
11. Install and enable `racon-stack.service` and `racon-watchdog.timer`.
12. Mask suspend and hibernate and ignore lid close.
13. Open ports in `ufw` if it is active.
14. Install Tailscale and cloudflared.
15. Write `CREDENTIALS.txt` and `INSTALL-REPORT.txt`, then run `verify.sh`.

---

## 4. Architecture on the Linux host

| Service | Container | Host port | Notes |
|---|---|---|---|
| PostgreSQL | `racn-postgres` | internal | Named volume `racon_racon-postgres-data` |
| Coordinator | `racn-coordinator` | 8765 | Worker ingress, admin API, scheduler |
| Web app | `racn-webapp` | 3000 | nginx proxy for `/api`, `/v1`, `/admin`, `/health` |
| Website | `racon-site` | 80 | From `docker-compose.linux.yml`, downloads bind mount |
| Model registry | `racn-model-registry` | 8001 | Shares `racon_racon-models` |
| llama proxy | `racn-llama` | 8080 | Shares models; backend configured by env |

Named volumes: `racon_racon-data`, `racon_racon-models`, `racon_racon-postgres-data`.
Bind mount: `/opt/racon/downloads` into the website, read-only.

The website is independent of the coordinator. If the backend is down, the pages still load
and `/health` reports the failure honestly. The site joins `racon-net` so the nginx
`/health` location can proxy to `racn-coordinator:8765` with a deferred resolver.

`docker-compose.yml` is unchanged for Windows compatibility. The Linux-specific website
service lives only in `docker-compose.linux.yml`. Both files are always used together:

```bash
docker compose -f docker-compose.yml -f docker-compose.linux.yml up -d
```

---

## 5. Autostart and recovery

Installed units:

- `/etc/systemd/system/racon-stack.service`
  - `Type=oneshot`, `RemainAfterExit=yes`
  - runs `docker compose up -d --remove-orphans` after `docker.service` and
    `network-online.target`
  - runs `docker compose stop` on shutdown
- `/etc/systemd/system/racon-watchdog.timer`
  - every two minutes
  - runs `watchdog.sh`, which reconciles missing containers, restarts unhealthy ones, and
    restarts the coordinator or website if their HTTP checks fail
- `/etc/systemd/system/racon-watchdog.service`
  - oneshot service started by the timer

Docker is enabled at boot. Containers use `restart: unless-stopped`. Suspend and hibernate
are masked by default; `--allow-sleep` skips that.

A correct reboot test:

```bash
sudo reboot
# after boot, without using the USB:
sudo /opt/racon/deploy/linux/status.sh
sudo /opt/racon/deploy/linux/verify.sh
```

All containers must be `running` or `healthy`, and the verification must report zero
failures. If not, fix the unit before continuing.

Important: if the Ubuntu disk uses full-disk encryption, the machine stops at the unlock
prompt and cannot auto-start. The user must switch to an unencrypted system disk or configure
TPM auto-unlock. Also set the BIOS "Restore on AC Power Loss" option to "Power On" for
power-cut recovery.

---

## 6. PostgreSQL migration

The dump is `db/racon-postgres.sql`, created from the live Windows `racn-postgres` on
2026-11-27. It contains schema and data:

- 15 public tables
- 69 API keys (SHA-256 hashes, not plaintext)
- 8 nodes
- 22,339 routing events at dump time

The installer restores it only when `public.nodes` does not exist. Re-running the installer
never overwrites an existing database. A copy is kept at
`/opt/racon/backups/racon-postgres.sql`.

The new database password is generated by the installer and stored as
`POSTGRES_PASSWORD` in `/opt/racon/.env`. It is not the old Windows password.

Manual restore:

```bash
docker exec -i racn-postgres psql -v ON_ERROR_STOP=1 -U racon -d racon \
  < /opt/racon/backups/racon-postgres.sql
```

The dump has no `CREATE ROLE` and no plaintext secrets. The API key hashes still allow the
existing `rk_` keys to authenticate after migration.

---

## 7. Credentials and public endpoints

- `/opt/racon/.env` contains `AUTH_TOKEN`, `RACON_CLIENT_TOKEN`, the Together AI key, the
  Supabase secret, `POSTGRES_PASSWORD`, `RACON_JOIN_CODE`, and the rest.
- `/opt/racon/CREDENTIALS.txt` has the URLs and tokens, mode 600.
- Admin URL: `http://<host>:8765/admin` or `https://racon.metademic.org/admin`.
- Desktop UI: `http://<host>:3000/?token=<client-token>`.
- API: `http://<host>:8765/v1` or `https://racon.metademic.org/v1`.
- Public website: `https://racon.metademic.org`.
- Join code: `RCN-PUBLIC-JOIN`; auto-approve workers is `true`.

Never paste tokens into chat, docs, screenshots or commits. The USB copy is unencrypted.

The kit's `.env` sets `RACON_PUBLIC_URL=https://racon.metademic.org`. The Windows `.env` still
has the old Funnel URL; that is intentional. New installer builds should use the domain.

---

## 8. Tailscale and Cloudflare

### Tailscale

The installer installs Tailscale and enables `tailscaled`. If `TS_AUTHKEY` is empty, the
user must run `sudo tailscale up` once. After that the node stays logged in across reboots.

The kit sets `TS_HOSTNAME=racon-server`. The Windows node uses a different hostname. Do not
reuse the Windows hostname. Remove the old node from the Tailscale admin console only after
the Linux node is verified.

Workers currently use the Windows tailnet address `<windows-tailnet-ipv4>`. After the Linux node is
online, update each worker:

```bash
RACON_COORDINATOR_URL=http://<linux-tailscale-ip>:8765
RACON_JOIN_CODE=RCN-PUBLIC-JOIN
```

The public tunnel does not expose `/enroll`, `/heartbeat` or `/tasks/*`. Workers need the
tailnet or LAN address, not the public domain.

### Cloudflare

The kit includes the existing tunnel credentials. The installer writes
`/etc/cloudflared/config.yml` and enables the service. The config routes:

- `/v1/*`, `/health`, `/admin`, `/api/*`, `/chat/completions`, `/models` to `127.0.0.1:8765`;
- everything else to the website on `127.0.0.1:80`.

Check:

```bash
systemctl status cloudflared
journalctl -u cloudflared -n 50 --no-pager
curl -I https://racon.metademic.org/
curl -fsS https://racon.metademic.org/health
```

The Windows cloudflared connector may still be running. Once the Linux connector is healthy,
stop the Windows connector so Cloudflare does not send traffic to a machine that is about to
be turned off. The tunnel ID is `<your-tunnel-id>`.

If `--no-cloudflared` was used, the site still works locally and the domain remains on the
existing tunnel configuration.

---

## 9. Models

The installer imports `*.gguf` from the USB root and `kit/models` into `/opt/racon/models`,
then copies them into the `racon_racon-models` volume through `racn-coordinator`. Existing
files are not overwritten. Files found:

- `Qwen2.5-Omni-3B-Q4_K_S.gguf` (about 2.0 GB)
- `Qwen3.5-0.8B-Q3_K_M.gguf` (about 470 MB)

These are user files, not built-in catalog entries. The llama.cpp adapter discovers GGUF
files by filename in the model directory, so they can be served by name. The Model Hub
catalog entries are separate and still download from Hugging Face.

Add a model later:

```bash
sudo cp model.gguf /opt/racon/models/
docker cp /opt/racon/models/model.gguf racn-coordinator:/models/
docker restart racn-coordinator
```

Use the same model id on the coordinator and on any worker.

---

## 10. Prebuilt images

`images/` contains six `amd64/linux` archives, checksummed in `images/SHA256SUMS`:

| Tag | Image ID | Archive size |
|---|---|---|
| `racon-server:1.4` | `sha256:3263cc685747` | 103.7 MB |
| `racon-webapp:1.4` | `sha256:f632465e4f1b` | 27.6 MB |
| `racn-model-registry:latest` | `sha256:75f61a9f18d6` | 52.5 MB |
| `racn-llama:latest` | `sha256:563912a3c267` | 53.2 MB |
| `racon-site:0.2.0` | `sha256:2d224fcd7935` | 20.5 MB |
| `postgres:16-alpine` | `sha256:57c72fd2a128` | 110.7 MB |

The images were built from the current working tree just before packaging. The source
archive also contains `apps/desktop/dist`, which the Dockerfiles need for a rebuild.

If the Linux host is not x86_64, `install.sh` skips the images and builds from source (it
needs internet for the base images and the llama.cpp release).

To rebuild after editing source:

```bash
sudo /opt/racon/deploy/linux/update.sh
```

---

## 11. Operations

```bash
sudo /opt/racon/deploy/linux/status.sh
sudo /opt/racon/deploy/linux/verify.sh
sudo /opt/racon/deploy/linux/update.sh
sudo /opt/racon/deploy/linux/backup.sh
sudo /opt/racon/deploy/linux/backup.sh --with-models
```

Backups go to `/opt/racon/backups/<timestamp>/` with a SHA-256 manifest.

Logs:

```bash
docker compose -f /opt/racon/docker-compose.yml -f /opt/racon/docker-compose.linux.yml logs -f
docker logs racn-coordinator --tail 100
journalctl -u racon-stack.service -u racon-watchdog.timer -n 100 --no-pager
journalctl -u cloudflared -n 100 --no-pager
```

Uninstall:

```bash
sudo /opt/racon/deploy/linux/uninstall.sh          # keeps data
sudo /opt/racon/deploy/linux/uninstall.sh --purge  # deletes /opt/racon and volumes
```

Never run `--purge` or `docker compose down -v` unless the user explicitly wants to delete
the database, API keys and models.

---

## 12. First tasks for the next session

1. Locate the kit and run `sudo bash install.sh` if `/opt/racon` does not exist.
2. Run `sudo /opt/racon/deploy/linux/verify.sh` and fix every failure.
3. Run a real reboot and verify again. Do not mark the migration complete before this.
4. Run `sudo tailscale up` if needed, record the Linux tailnet address, and update workers.
5. Stop the Windows cloudflared connector after the Linux one is healthy. Verify
   `https://racon.metademic.org/` and `/health` from an external network.
6. Send one real `/v1/chat/completions` request with a restored API key and confirm the
   response comes from the Linux coordinator.
7. Test one user GGUF by name to confirm the model volume is wired correctly.
8. Run the Python test suite in a fresh venv in chunks:
   `python3 -m venv .venv && . .venv/bin/activate && pip install -r requirements.txt`.
   The previous session noted the full suite exceeded a ten-minute shell cap but reached
   96 percent with no failures; run it in chunks.
9. Continue the open items in `session.md`: Linux worker upgrade, planner quality, new API
   surfaces, task cancellation, installer rebuilds.
10. If the user asks for updated installers, rebuild with `scripts/build_linux_docker.ps1`
    and `scripts/publish_website.ps1` on Windows, then publish. Do not rebuild them unless
    asked.

---

## 13. Cautions

- The Windows stack is still the live server until step 5. Do not shut it down early.
- Do not delete anything in `F:\RACoN` or on the USB. The USB is the rollback copy.
- The kit contains real credentials and tunnel keys. Keep it safe and rotate if lost.
- The `.env` on the USB is plaintext on FAT32. The installer sets mode 600 on the copy.
- The database dump includes API key hashes and node history. Treat it as sensitive.
- Two Cloudflare connectors on the same tunnel are load-balanced. Stop the Windows one after
  cutover.
- The public tunnel does not expose worker ingress. Workers use the tailnet or LAN.
- A full-disk encryption passphrase at boot breaks unattended auto-start.
- The default site port is 80. If another web server uses it, reinstall with
  `--site-port 8080`; the Cloudflare template is rendered with that port.
- The app still has known gaps from `session.md`; this kit is a deployment migration, not a
  rewrite of the application.
