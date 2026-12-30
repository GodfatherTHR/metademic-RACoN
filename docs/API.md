# RACoN Public API Guide

**Base URL:** `https://racon.metademic.org/v1`

RACoN exposes the network through an OpenAI-compatible HTTP API so websites, mobile apps,
desktop apps, game engines, and agents can run inference on the RACoN network without
managing a model server themselves. Requests can route to one worker, decompose work across
multiple workers, or fall back to the coordinator's local runtime.

---

## 1. Authentication and API keys

Every request needs an inference key:

```http
Authorization: Bearer rk_your_key
```

`X-API-Key: rk_your_key` is also accepted. Never put the key in a URL query string for
production traffic.

### Create or rotate your key

1. Sign in at <https://racon.metademic.org/chat/profile> with Google or email/password.
2. Open **API keys**.
3. Click **Create API key**. The plaintext key is shown **once** — copy it immediately.
4. Store it in your server's secret manager or local environment file.

Desktop users can also use **Settings → Account → Sign in with Google**; desktop sign-in
creates the same account key and stores it in the CLI data directory.

### One active key per user

RACoN enforces **one active API key per account**:

- Creating or rotating a key revokes the previous active key in the same database transaction.
- The PostgreSQL partial unique index `uq_api_keys_user_active` enforces this at the database
  layer as well.
- Desktop Google sign-in and device authorization rotate the account key the same way.
- Revoking a key takes effect immediately across all requests.

`GET /v1/me` reports the active key's id, prefix, scopes, rate limit, and policy.

### One device at a time

When clients send the optional `X-RACoN-Device` header, the coordinator limits that key to one
active device id at a time (concurrent requests from the same device id are allowed). Browser
and game clients that do not send the header share the default device bucket.

### Rate limits

The default limit is **60 requests per minute per key** unless changed by an operator. The
response includes:

- `X-RateLimit-Limit`
- `X-RateLimit-Remaining`
- `Retry-After` on `429`

---

## 2. Browser / cross-origin use (CORS)

The public API is CORS-enabled so browser apps and games can call it directly:

- `Access-Control-Allow-Origin: *`
- `Authorization`, `Content-Type`, `Accept`, `Cache-Control`, `X-RACoN-Device`, and
  `X-Request-Id` are allowed request headers.
- `X-RateLimit-Limit`, `X-RateLimit-Remaining`, `Retry-After`, and `X-RACoN-Request-Id` are
  exposed to browser JavaScript.
- Authentication uses headers, not cookies, so no credentials/cookies are sent.

**Security warning for public sites and games:** a key embedded in public client code can be
copied by anyone. For a public website or distributed game, proxy requests through your own
backend and keep the RACoN key server-side. Letting players bring their own RACoN key is also
supported.

Every API response includes `X-RACoN-Request-Id` (or echoes an incoming `X-Request-Id`) to make
support/debugging easier.

---

## 3. Endpoints

| Method | Path | Purpose |
| --- | --- | --- |
| `GET` | `/v1/models` | List virtual network models, installed worker/local models, and catalog models |
| `GET` | `/v1/models/{model}` | Inspect one model and its metadata |
| `GET` | `/v1/me` | Inspect the active inference key and limits |
| `POST` | `/v1/chat/completions` | OpenAI-compatible chat completions (streaming or non-streaming) |
| `POST` | `/v1/completions` | Legacy OpenAI text completions (streaming or non-streaming) |

Paths without the `/v1` prefix are normalized for clients that put `/v1` in their SDK base URL
or omit it. Trailing slashes are normalized too.

### Virtual models

| Model | Behavior |
| --- | --- |
| `racon` | Auto routes to one capable worker or plans a multi-worker task (agentic layer when enabled) |
| `racon-single` | Forces one worker/model |
| `racon-task` | Forces planner decomposition across workers and merges results |
| `racon-agent` | Uses the agentic decision/tool/merge layer when the server has a provider key |
| `auto` | Deterministic local/network smart router; decision returned in `racon.router` |

`GET /v1/models` also returns concrete installed/worker model ids (for example
`Qwen3.5-0.8B-Q3_K_M`) and catalog models. Use those ids to pin a specific model on a worker.

---

## 4. Chat completions

`POST /v1/chat/completions`

### Request body

```json
{
  "model": "racon",
  "messages": [
    {"role": "system", "content": "Be concise."},
    {"role": "user", "content": "Explain CPU vs GPU inference in one sentence."}
  ],
  "max_tokens": 256,
  "temperature": 0.7,
  "top_p": 0.95,
  "stream": false
}
```

Supported fields include `model`, `messages` (text or multimodal content parts), `max_tokens`,
`temperature`, `top_p`, `top_k`, `stop`, `stream`, `seed`, `presence_penalty`,
`frequency_penalty`, `tools`, `tool_choice`, `parallel_tool_calls`, and `response_format`.

### Streaming

Set `"stream": true`. The response is `text/event-stream` with OpenAI-style
`chat.completion.chunk` JSON frames ending in `data: [DONE]`.

### curl example

```bash
curl https://racon.metademic.org/v1/chat/completions \
  -H "Authorization: Bearer rk_your_key" \
  -H "Content-Type: application/json" \
  -d '{
    "model": "racon",
    "messages": [{"role": "user", "content": "Compare CPU vs GPU inference."}],
    "stream": true
  }'
```

### Browser JavaScript streaming example

```js
async function raconChat(apiKey, messages, onDelta) {
  const response = await fetch("https://racon.metademic.org/v1/chat/completions", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${apiKey}`,
      "Content-Type": "application/json",
      Accept: "text/event-stream"
    },
    body: JSON.stringify({ model: "racon", messages, stream: true })
  });
  if (!response.ok) {
    throw new Error(`RACoN API ${response.status}: ${await response.text()}`);
  }
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  for (;;) {
    const { value, done } = await reader.read();
    buffer += decoder.decode(value || new Uint8Array(), { stream: !done });
    let split;
    while ((split = buffer.indexOf("\n\n")) !== -1) {
      const frame = buffer.slice(0, split).trim();
      buffer = buffer.slice(split + 2);
      if (!frame.startsWith("data:")) continue;
      const data = frame.slice(5).trim();
      if (!data) continue;
      if (data === "[DONE]") return;
      const chunk = JSON.parse(data);
      const delta = chunk.choices?.[0]?.delta?.content;
      if (delta) onDelta(delta);
    }
    if (done) break;
  }
}

await raconChat("rk_your_key", [{ role: "user", content: "Write a short quest hook." }], text => {
  document.querySelector("#output").textContent += text;
});
```

### Python OpenAI SDK example

```python
from openai import OpenAI

client = OpenAI(
    base_url="https://racon.metademic.org/v1",
    api_key="rk_your_key",
)

response = client.chat.completions.create(
    model="racon",
    messages=[{"role": "user", "content": "Explain RACoN in two sentences."}],
    max_tokens=256,
)
print(response.choices[0].message.content)
```

### Node.js OpenAI SDK example

```js
import OpenAI from "openai";

const client = new OpenAI({
  baseURL: "https://racon.metademic.org/v1",
  apiKey: process.env.RACON_API_KEY,
});

const completion = await client.chat.completions.create({
  model: "racon",
  messages: [{ role: "user", content: "Write a haiku about distributed compute." }],
});
console.log(completion.choices[0].message.content);
```

### Game / app integration pattern

- **Non-streaming** is best for turn-based NPC dialogue, verdicts, and tool calls.
- **Streaming** is best for typewriter dialogue boxes and chat UIs.
- Use `model: "racon"` for automatic network routing, or pick an installed model from
  `/v1/models` when you need consistent speed/quality.
- Use `max_tokens` to cap NPC responses (for example 80–160 tokens).
- Use `X-RACoN-Device` only if you deliberately want one active device per key.
- Add client-side retries with backoff for `429` and `503`; never retry a streaming request
  after consuming part of the answer unless your app can discard the partial output.

---

## 5. Legacy text completions

`POST /v1/completions`

```json
{
  "model": "racon",
  "prompt": "Once upon a time in a networked city,",
  "max_tokens": 64,
  "temperature": 0.7,
  "stream": false
}
```

`prompt` may be a string or a non-empty list of strings. `echo`, `suffix`, `stop`, and `stream`
are supported. Streaming yields `text_completion` SSE frames and ends with `data: [DONE]`.
This endpoint maps onto the same network/local inference pipeline as chat completions.

```bash
curl https://racon.metademic.org/v1/completions \
  -H "Authorization: Bearer rk_your_key" \
  -H "Content-Type: application/json" \
  -d '{"model":"racon","prompt":"RACoN is a network that","max_tokens":48}'
```

---

## 6. Inspect the active key

```bash
curl https://racon.metademic.org/v1/me \
  -H "Authorization: Bearer rk_your_key"
```

Example response:

```json
{
  "object": "racon.api_key",
  "id": "key_abc123def456",
  "name": "RACoN Desktop · my-laptop",
  "prefix": "rk_abc123def",
  "scopes": ["inference"],
  "rate_limit_per_min": 60,
  "created_at": "2026-12-28T08:20:00+00:00",
  "last_used_at": "2026-12-28T08:20:02+00:00",
  "revoked": false,
  "revoked_at": null,
  "policy": {
    "one_active_key_per_user": true,
    "one_device_at_a_time": true,
    "max_active_keys": 1
  }
}
```

---

## 7. Errors

Errors use an OpenAI-shaped object:

```json
{
  "error": {
    "message": "Human-readable explanation",
    "type": "invalid_request_error",
    "param": "messages",
    "code": "invalid_messages"
  }
}
```

| Status | Meaning |
| --- | --- |
| `400` | Invalid prompt/messages or request payload |
| `401` | Missing, wrong, or revoked key |
| `403` | Key has the wrong scope (for example an inference key hitting `/api/v1/*`) |
| `404` | Unknown model or endpoint |
| `409` | Same key is active from another device id |
| `422` | Request schema validation failed (OpenAI error shape for `/v1`) |
| `429` | Per-key rate limit reached; honor `Retry-After` |
| `500` | Internal server error |
| `502` | Worker failed while producing output |
| `503` | No worker/model is currently available, or key store unavailable |

---

## 8. Operational and privacy notes

- Public workloads may be visible to the operator. Do not send confidential, medical,
  financial, or credential data through the public network API.
- Keys are stored only as SHA-256 hashes in PostgreSQL. The plaintext key is returned once at
  creation and cannot be recovered.
- Delete/rotate a compromised key immediately from <https://racon.metademic.org/chat/profile>
  or sign out from RACoN Desktop.
- Operator/admin endpoints under `/api/v1/admin/*` are separate and require the administrator
  token; inference keys cannot call them.

## RACoN Mesh Runtime API

Owner-verified mesh clusters and model-parallel session planning are available under
`/api/v1/mesh/*`. State-changing cluster/credit endpoints require
`RACON_MESH_ENABLED=true` on the coordinator (server compose defaults it to `true`).

| Method and path | Purpose |
| --- | --- |
| `GET /api/v1/mesh/status` | Feature flag, planner/credit versions, cash-out boundary. |
| `POST /api/v1/mesh/plan` | Dry-run heterogeneous layer planner (head + workers → layer windows / RPC ratios). |
| `POST /api/v1/mesh/clusters` | Create an owner-only cluster for an installed model. |
| `GET /api/v1/mesh/clusters?owner_user_id=...` | List owner clusters. |
| `POST /api/v1/mesh/clusters/{id}/members` | Add verified owner node as `head` or `worker`. |
| `POST /api/v1/mesh/clusters/{id}/plan` | Create a planned session with rank layer windows. |
| `GET /api/v1/mesh/clusters/{id}/sessions` | List recent sessions. |
| `POST /api/v1/mesh/sessions/{id}/start` / `stop` | Update session lifecycle state. |
| `GET /api/v1/mesh/credits/{account_id}` | RCC balance + recent double-entry ledger. |
| `POST /api/v1/mesh/credits/{account_id}/holds` | Reserve RCC for an in-flight request. |
| `POST /api/v1/mesh/credits/holds/{id}/release` / `capture` | Release or capture a hold. |

Example:

```bash
curl https://racon.metademic.org/api/v1/mesh/plan \
  -H "X-RACON-TOKEN: your_client_token" \
  -H "Content-Type: application/json" \
  -d '{"total_layers":32,"bytes_per_layer_mb":300,
       "head":{"node_id":"this-pc","memory_free_mb":16000},
       "workers":[{"node_id":"gpu-pc","memory_free_mb":24000}]}'
```

See `docs/RACON_MESH_RUNTIME.md` for the desktop flow, security invariants, and limits.
