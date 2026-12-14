# Database schema (published)

`schema-postgres.sql` contains **DDL only** — the 15 public tables from the
production PostgreSQL 16 dump, with all live data stripped:

- no API-key hashes (`api_keys`), no nodes, no prompts/responses, no routing
  or audit history;
- no `CREATE ROLE`/owners and no plaintext passwords (the PostgreSQL password
  is generated per-install by `install.sh` into `/opt/racon/.env`).

Fresh installs normally let the application create/migrate its own tables.
Use this file only to inspect or bootstrap the schema by hand:

```bash
docker exec -i racn-postgres psql -v ON_ERROR_STOP=1 -U racon -d racon \
  < db/schema-postgres.sql
```

Never commit a production data dump (`db/racon-postgres.sql`) to a public
repo: it contains usable API-key hashes and operational history even though
keys are hashed. Keep dumps encrypted and off version control (see
`SECURITY.md`).
