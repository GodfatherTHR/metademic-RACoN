# Admin Console, World Map & DemicDB — Current Guide

All operator surfaces are served by the unified coordinator (`backend/racon/api/app.py`)
and require the **same administrator token (`AUTH_TOKEN`)**. Client/inference tokens are
rejected on admin APIs with `403`.

## 1. Admin Console (`/admin`)

Self-contained page: `backend/racon/admin_ui/index.html` (no CDN/build step).
Login stores the admin token in tab `sessionStorage`; token can also be passed via `?token=`
(consistent with existing admin behavior; prefer login form).

Tabs:
- **Overview** — server/version/database/uptime, worker/job counts, server info, network
  topology, recent routing.
- **Workers** — node cards with host/OS/CPU/RAM/GPU/runtimes/heartbeat, approve/revoke.
- **World map** — node worker world geometry map (see §2).
- **API keys** — create/list/revoke `rk_` inference keys.
- **Live routing** — append-only routing event stream with filters/clear.
- **Users** — web chat accounts and guest stats.
- **Agentic scheduler** — dispatch test task, scheduler summary, orchestration jobs/tasks.
- **Downloads & invites** — model download progress, invite creation/list.
- **Diagnostics** — health checks (`/api/v1/admin/diagnostics`) and smart router preview.

Admin API endpoints (`/api/v1/admin/*`): `GET /overview`, `/users`, `/nodes`,
`/world-map`, `/model-suggestions`, `/events`, `/scheduler`, `/jobs/{id}`, `/tasks`,
`/downloads`, `/invites`, `/diagnostics`; `POST /workers/{node_id}/approve|revoke`,
`/tasks/dispatch`, `/tasks/{task_id}/cancel`, `/invites`; API key CRUD under
`/api/v1/admin/keys`.

## 2. Worker World Map

Endpoint: `GET /api/v1/admin/world-map` (`backend/racon/api/routes_admin.py`,
`backend/racon/network/geoip.py`); geometry: `GET /admin/world-geo.json`.

- Excludes coordinator local node and internal `probe-*` nodes.
- **Privacy:** raw IPs, hostnames, names and node IDs are never returned by the map API.
  Each worker gets `worker_label`: first 8 hex chars of HMAC-SHA256 over node ID using
  server secret (`RACON_WORKER_LABEL_SECRET` or `AUTH_TOKEN`). Response includes status,
  OS family (e.g., Linux/Windows/Browser), model/task counts, last heartbeat, approximate
  geo, geo status.
- **IP geolocation** (`geoip.py`): public IPs only; private/loopback/link-local/reserved
  never sent to providers. Provider chain over HTTPS: `ipwho.is` → `ipapi.co` → `ipinfo.io`;
  in-process cache (default 6h success, 10m negative; env `RACON_GEOIP_*`); disable with
  `RACON_GEOIP_DISABLED=1`. Returns city-level coordinates; failures stay unlocated, no
  invented coordinates.
- **Rendering** (`admin_ui/index.html` + `world-geo.json`): offline equirectangular SVG land
  geometry with country outlines and graticule; custom pan/zoom (wheel, drag, +/−/Reset),
  hover tooltip, worker list/filter, collision-avoiding label placement, leader lines.
- **Pins at exact geolocated coordinates:**
  - online → green glowing dot with pulse;
  - offline but previously connected → black dot with light rim;
  - pending/never connected → amber dot.
- Multiple workers at same location share exact anchor; dots overlap while labels fan out
  and side list shows every encrypted label. Offline/unlocated workers list separately.
- UI note explicitly states geolocation is approximate and labels are HMAC pseudonyms.

### 2.1 Public landing page map

The public landing page (`website/index.html`, `world-map.js`, `world-map.css`) embeds the same world map section immediately after **“Runs on your machines.”** It uses the unauthenticated, read-only, trimmed endpoint `GET /api/v1/public/world-map` (excludes local/probe/revoked nodes; exposes only `worker_label`, `online`, `connected_before`, `trust_state`, `status`, `geo`, `geo_status`) and polls every 4 seconds. The public landing map groups located nodes by country and renders **one status dot per country** (green if any node is online, black if all are offline, amber pending) with **no worker names or labels**; hover shows the country and online/offline count. Admin still shows per-worker encrypted labels. Geometry is loaded from `/admin/world-geo.json`. Raw IPs/names/IDs never reach the browser.

## 3. DemicDB (`/demicdb`, alias `/admin/demicdb`)

Self-contained page: `backend/racon/admin_ui/demicdb.html`.
Backend: `backend/racon/api/routes_demicdb.py` under `/api/v1/admin/demicdb/*` (admin token
middleware protects every route). Browser login uses same `AUTH_TOKEN`; URL token is
stripped from history after load; token kept only in tab `sessionStorage`.

### Features

- **Overview:** database version/name/size, connections/max/active, cache hit %, commits,
  rollbacks, deadlocks, temp files/bytes, uptime/started, live metric cards, largest tables
  bars, FK relationships list, schema map cards for all relations (click to open table).
- **Table browser:** rows from PostgreSQL with pagination (25/50/100/250), clickable column
  sort, single-column filter (`contains`, `eq`, `neq`, `gt`, `gte`, `lt`, `lte`, `starts`,
  `ends`, `is_null`, `not_null`), page size, row count/size, PK badges, typed cell rendering
  (NULL/boolean/number/JSON/text).
- **Structure tab:** columns/types/nullability/default/mode, primary key, foreign keys
  (clickable to referenced table), indexes, size/comment.
- **Row CRUD:** Insert/Edit drawer auto-generates typed controls (text, number, boolean
  select, JSON/textarea, timestamp/date text) with NULL toggles, JSON validation, PK/NOT
  NULL/default hints, server error display; Delete with confirmation modal.
- **Live updates:** topbar Live toggle polls active view every 4s (pauses when hidden);
  refresh button; manual filters preserve in-progress input.
- **Flow:** live polling refreshes rows; catalog counts/browser sidebar refreshed on CRUD
  and periodically.

### Backend API

| Method | Path | Purpose |
|---|---|---|
| GET | `/api/v1/admin/demicdb/overview` | Database stats/health metrics |
| GET | `/api/v1/admin/demicdb/catalog` | Database + full catalog: tables/views, columns (type/pk/default/identity/generated), PKs, FKs, indexes, row counts, sizes, comments, stats |
| GET | `/api/v1/admin/demicdb/tables/{schema}/{table}/rows` | Paginated rows (`limit`, `offset`, `order_by`, `order_dir`, `filter_col`, `filter_op`, `filter_value`) |
| POST | `.../rows` | Insert row: `{values: {...}}` |
| PATCH | `.../rows` | Update row: `{rowid: "(ctid)", values: {...}}` |
| DELETE | `.../rows` | Delete row: `{rowid: "(ctid)"}` |

### Safety / Security

- Every request goes through `/api/v1/admin` auth middleware (admin token only; 401/403
  for missing/client/inference tokens).
- Table/schema identifiers validated against live catalog metadata before any query;
  column names validated for order/filter/write; direction/operator whitelisted.
- Values bound as SQLAlchemy parameters; PostgreSQL casts use catalog `format_type` per
  column; JSON objects serialized; row identity is `ctid` (PostgreSQL) / `rowid` (SQLite
  fallback); views are read-only; rowid format validated (`^\(\d+,\d+\)$` for Postgres).
- No arbitrary SQL console; errors return clean 400/404/422 without credential leakage.
- Current production schema has 22 tables (15 coordinator/control + 7 web chat); DemicDB can
  browse and CRUD any base table in non-system schemas, subject to DB permissions/FKs.
- Revoking/deleting web chat user cascades profile keys; deleting rows via DemicDB should
  respect foreign keys/application invariants (operator responsibility).

## 4. Tests

- `tests/test_world_map.py`: GeoIP filtering/normalization, privacy (no raw hosts/names/IDs),
  labels deterministic 8-hex, excluded local nodes, geometry route/admin page.
- `tests/test_demicdb.py`: auth gate, catalog including views, filtering/sorting/pagination,
  insert/update/delete round-trip, invalid identifiers/views/rowids, page route.
