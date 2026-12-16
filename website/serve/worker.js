/* RACoN browser worker — turns this phone/laptop browser tab into a node.
 *
 * Speaks the exact signed protocol the native workers use:
 *   POST /enroll    (Ed25519-signed canonical JSON)
 *   POST /heartbeat (signed, every ~5s, carries live model inventory)
 *   POST /tasks/claim | /tasks/progress | /tasks/report
 * Coordinator URL is same-origin (the tunnel already exposes worker ingress),
 * so any phone on any network can join with one tap — no LAN needed.
 *
 * Ed25519 is implemented in pure JS (RFC 8032) because WebCrypto key export
 * is unavailable/restricted on mobile browsers (Chrome Android + Safari
 * reject exportKey("raw", privateKey)). Identity persists in localStorage
 * as a raw 32-byte seed, like the desktop CLI.
 */
(function () {
  "use strict";

  var PROTOCOL_VERSION = "1.0.0";
  var JOIN_CODE = "RCN-PUBLIC-JOIN";
  var HEARTBEAT_MS = 5000;
  var CLAIM_POLL_MS = 1200;
  var STORAGE_KEY = "racon.browser-worker.identity.v2";
  var MODEL_ID = "SmolLM2-360M-Instruct-Q4"; // advertised friendly name

  var FLOAT_KEYS = new Set([
    "timestamp", "expiry", "timeout_s", "cpu_util_pct", "ram_available_mb",
    "ram_total_mb", "gpu_util_pct", "gpu_vram_free_mb", "gpu_vram_mb",
    "execution_time_ms", "compute_time_seconds", "total_duration_s",
    "prompt_tps", "eval_tps", "temperature", "top_p", "presence_penalty",
    "frequency_penalty"
  ]);

  function encodeValue(value, key) {
    if (value === null || value === undefined) return "null";
    if (typeof value === "number") {
      if (!Number.isFinite(value)) throw new Error("Non-finite number in signed payload");
      if (FLOAT_KEYS.has(key) && Number.isInteger(value)) return value + ".0";
      return String(value);
    }
    if (typeof value === "boolean") return value ? "true" : "false";
    if (typeof value === "string") return JSON.stringify(value);
    if (Array.isArray(value)) return "[" + value.map(function (v) { return encodeValue(v, ""); }).join(",") + "]";
    if (typeof value === "object") {
      var keys = Object.keys(value).filter(function (k) { return value[k] !== undefined; }).sort();
      return "{" + keys.map(function (k) { return JSON.stringify(k) + ":" + encodeValue(value[k], k); }).join(",") + "}";
    }
    throw new Error("Unsupported payload value: " + typeof value);
  }
  function canonicalize(value) { return encodeValue(value, ""); }
  function payloadBytes(value) { return new TextEncoder().encode(canonicalize(value)); }

  function bytesToHex(bytes) {
    return Array.from(bytes).map(function (b) { return b.toString(16).padStart(2, "0"); }).join("");
  }
  function hexToBytes(hex) {
    var out = new Uint8Array(hex.length / 2);
    for (var i = 0; i < out.length; i++) out[i] = parseInt(hex.substr(i * 2, 2), 16);
    return out;
  }
  function randomHex(bytes) {
    var buf = new Uint8Array(bytes);
    crypto.getRandomValues(buf);
    return bytesToHex(buf);
  }

  /* ------------------------------------------------- Ed25519 (pure JS) --- */
  /* RFC 8032. BigInt field arithmetic; a browser worker signs ~12x/minute
     (enroll + heartbeats), so simplicity beats raw speed here. SHA-512
     comes from WebCrypto digest, which every mobile browser supports. */

  var FIELD_P = (1n << 255n) - 19n;
  var L_ORDER = (1n << 252n) + 27742317777372353535851937790883648493n;

  function edMod(a, m) { var r = a % m; return r < 0n ? r + m : r; }
  function edPow(base, exp, m) {
    var result = 1n;
    var b = edMod(base, m);
    var e = exp;
    while (e > 0n) {
      if (e & 1n) result = (result * b) % m;
      b = (b * b) % m;
      e >>= 1n;
    }
    return result;
  }
  function edInv(a) { return edPow(edMod(a, FIELD_P), FIELD_P - 2n, FIELD_P); }
  var ED_D = edMod(-121665n * edInv(121666n), FIELD_P);
  var ED_I = edPow(2n, (FIELD_P - 1n) / 4n, FIELD_P);

  function leToBigInt(bytes) {
    var out = 0n;
    for (var i = bytes.length - 1; i >= 0; i--) out = (out << 8n) | BigInt(bytes[i]);
    return out;
  }
  function bigIntToLe(value, length) {
    var out = new Uint8Array(length);
    var v = value;
    for (var i = 0; i < length; i++) { out[i] = Number(v & 0xffn); v >>= 8n; }
    return out;
  }
  function concatBytes(a, b) {
    var out = new Uint8Array(a.length + b.length);
    out.set(a); out.set(b, a.length);
    return out;
  }
  async function sha512(bytes) {
    return new Uint8Array(await crypto.subtle.digest("SHA-512", bytes));
  }
  function clampScalar(hash32) {
    var a = new Uint8Array(hash32);
    a[0] &= 248; a[31] &= 127; a[31] |= 64;
    return leToBigInt(a);
  }
  function pointAdd(P, Q) {
    // Twisted Edwards curve -x^2 + y^2 = 1 + d x^2 y^2 (a = -1):
    //   x3 = (x1*y2 + x2*y1) / (1 + d*t)
    //   y3 = (y1*y2 + x1*x2) / (1 - d*t),  t = x1*x2*y1*y2
    var x1 = P[0], y1 = P[1], x2 = Q[0], y2 = Q[1];
    var t = edMod(ED_D * x1 * x2 * y1 * y2, FIELD_P);
    var x3 = edMod(x1 * y2 + x2 * y1, FIELD_P) * edInv(edMod(1n + t, FIELD_P));
    var y3 = edMod(y1 * y2 + x1 * x2, FIELD_P) * edInv(edMod(1n - t, FIELD_P));
    return [edMod(x3, FIELD_P), edMod(y3, FIELD_P)];
  }
  function scalarMult(P, e) {
    var Q = [0n, 1n];
    var bits = e.toString(2);
    for (var i = 0; i < bits.length; i++) {
      Q = pointAdd(Q, Q);
      if (bits[i] === "1") Q = pointAdd(Q, P);
    }
    return Q;
  }
  function xRecover(y) {
    var xx = edMod((y * y - 1n) * edInv(edMod(ED_D * y * y + 1n, FIELD_P)), FIELD_P);
    var x = edPow(xx, (FIELD_P + 3n) / 8n, FIELD_P);
    if (edMod(x * x - xx, FIELD_P) !== 0n) x = edMod(x * ED_I, FIELD_P);
    if (x % 2n !== 0n) x = FIELD_P - x;
    return x;
  }
  var BASE_Y = edMod(4n * edInv(5n), FIELD_P);
  var BASE = [xRecover(BASE_Y), BASE_Y];

  function encodePoint(P) {
    var bytes = bigIntToLe(P[1], 32);
    if (P[0] % 2n === 1n) bytes[31] |= 0x80;
    return bytes;
  }

  async function ed25519PublicFromSeed(seed32) {
    var hash = await sha512(seed32);
    return encodePoint(scalarMult(BASE, clampScalar(hash.subarray(0, 32))));
  }

  async function ed25519Sign(seed32, messageBytes) {
    var hash = await sha512(seed32);
    var a = clampScalar(hash.subarray(0, 32));
    var prefix = hash.subarray(32, 64);
    var pub = encodePoint(scalarMult(BASE, a));
    var r = leToBigInt(await sha512(concatBytes(prefix, messageBytes))) % L_ORDER;
    var R = encodePoint(scalarMult(BASE, r));
    var h = leToBigInt(await sha512(concatBytes(R, concatBytes(pub, messageBytes)))) % L_ORDER;
    var S = edMod(r + h * a, L_ORDER);
    return concatBytes(R, bigIntToLe(S, 32));
  }

  /* -------------------------------------------------------------- identity */

  var identity = null; // { nodeId, seed (Uint8Array 32), publicKeyHex }
  async function loadOrCreateIdentity() {
    var stored = null;
    try { stored = JSON.parse(localStorage.getItem(STORAGE_KEY) || "null"); } catch (e) { stored = null; }
    if (stored && stored.node_id && stored.seed_hex && stored.seed_hex.length === 64) {
      var seed0 = hexToBytes(stored.seed_hex);
      var pub0 = await ed25519PublicFromSeed(seed0);
      return { nodeId: stored.node_id, seed: seed0, publicKeyHex: bytesToHex(pub0) };
    }
    var seed = new Uint8Array(32);
    crypto.getRandomValues(seed);
    var pub = await ed25519PublicFromSeed(seed);
    var nodeId = "browser-" + randomHex(6);
    identity = { nodeId: nodeId, seed: seed, publicKeyHex: bytesToHex(pub) };
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify({
        node_id: nodeId,
        seed_hex: bytesToHex(seed)
      }));
    } catch (e) { /* private mode: session-only identity */ }
    return identity;
  }

  async function sign(value) {
    var sig = await ed25519Sign(identity.seed, payloadBytes(value));
    return bytesToHex(sig);
  }

  /* --------------------------------------------------------------- helpers */

  var coordinator = ""; // same-origin worker ingress (tunnel-exposed)

  async function postJson(path, body) {
    var res = await fetch(coordinator + path, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      credentials: "omit",
      body: JSON.stringify(body)
    });
    var data = null;
    try { data = await res.json(); } catch (e) { data = null; }
    if (!res.ok) {
      var msg = (data && (data.detail || (data.error && data.error.message))) || ("HTTP " + res.status);
      var err = new Error(msg);
      err.status = res.status;
      err.body = data;
      throw err;
    }
    return data;
  }

  function hardware() {
    var cores = (navigator.hardwareConcurrency || 4);
    var memGb = navigator.deviceMemory || 4; // Chrome exposes a rough heap cap
    return {
      cpu_name: "Browser (" + (navigator.platform || "unknown") + ")",
      cpu_cores: Math.max(1, Math.min(512, cores)),
      ram_total_mb: Math.round(memGb * 1024),
      ram_available_mb: Math.round(memGb * 1024 * 0.5),
      gpu_name: null,
      gpu_vram_mb: null,
      runtimes: ["browser_wasm"],
      os_name: navigator.userAgent.slice(0, 120),
      is_simulated: false,
      rpc_endpoint: null,
      assigned_shards: []
    };
  }

  async function enroll() {
    var payload = {
      node_id: identity.nodeId,
      public_key_hex: identity.publicKeyHex,
      invite_code: JOIN_CODE,
      role: "contributor",
      capabilities: hardware(),
      protocol_version: PROTOCOL_VERSION,
      timestamp: Date.now() / 1000,
      models: [(engine && engine.loadedModel) || MODEL_ID],
      features: ["text_generation", "streaming_chat"]
    };
    payload.signature = await sign(payload);
    var res = await postJson("/enroll", payload);
    return res;
  }

  async function heartbeat(activeTasks) {
    var message = {
      node_id: identity.nodeId,
      timestamp: Date.now() / 1000,
      nonce: randomHex(16),
      cpu_util_pct: 20,
      ram_available_mb: Math.round((navigator.deviceMemory || 4) * 1024 * 0.5),
      active_tasks: activeTasks.slice().sort(),
      models: [(engine && engine.loadedModel) || MODEL_ID],
      models_reported: true,
      runtime_reported: true,
      loaded_models: engine.loadedModel ? [engine.loadedModel] : [],
      slots: 1,
      supervisor_restarts: 0,
      model_swaps: 0
    };
    message.signature = await sign(message);
    return postJson("/heartbeat", message);
  }

  /* ---------------------------------------------------------------- engine */

  var engine = {
    ready: false,
    loadedModel: null,
    async ensure() { throw new Error("engine not initialised"); },
    fork: null
  };

  /* ------------------------------------------------------------ task loop */

  var session = { token: "", expiry: 0 };
  var activeTasks = new Set();
  var stopped = false;

  async function claimLoop(onStatus) {
    while (!stopped) {
      try {
        var res = await postJson("/tasks/claim", {
          node_id: identity.nodeId,
          session_token: session.token
        });
        if (res && res.has_task && res.task) {
          runTask(res.task, onStatus).catch(function (e) {
            onStatus("task error: " + e.message);
          });
        }
      } catch (e) {
        if (e.status === 401) {
          onStatus("session expired — re-enrolling…");
          await reEnroll();
        }
      }
      await sleep(CLAIM_POLL_MS);
    }
  }

  async function heartbeatLoop(onStatus) {
    while (!stopped) {
      try {
        var ack = await heartbeat(Array.from(activeTasks));
        if (ack && ack.status === "revoked") {
          onStatus("revoked by operator — stopping");
          stopped = true;
          return;
        }
        if (ack && ack.commands && ack.commands.indexOf("re_enroll") !== -1) {
          await reEnroll();
        }
        if (ack && ack.status === "ok") session.expiry = Date.now() + 14 * 60 * 1000;
      } catch (e) {
        onStatus("heartbeat failed: " + e.message);
      }
      await sleep(HEARTBEAT_MS);
    }
  }

  async function reEnroll() {
    var res = await enroll();
    session.token = res.session_token || "";
    session.expiry = Date.now() + 14 * 60 * 1000;
  }

  function verifyTaskEnvelope(task) {
    // The terminal result is signed by us; the envelope signature is verified
    // by the coordinator side. We still sanity-check the shape here.
    return !!(task && task.task_id && task.node_id === identity.nodeId && task.parameters);
  }

  async function runTask(task, onStatus) {
    if (!verifyTaskEnvelope(task)) return;
    activeTasks.add(task.task_id);
    var started = Date.now();
    var seq = 0;
    var text = "";
    try {
      var messages = (task.parameters && task.parameters.messages) || [];
      var options = (task.parameters && task.parameters.options) || {};
      await engine.ensure();
      var result = await engine.chat({
        model: task.model_name,
        messages: messages,
        options: options,
        onDelta: function (delta) {
          text += delta;
          postJson("/tasks/progress", {
            node_id: identity.nodeId,
            task_id: task.task_id,
            session_token: session.token,
            seq: seq++,
            delta: { content: delta },
            finish_reason: null,
            timestamp: Date.now() / 1000
          }).catch(function () {});
        }
      });
      var resultData = {
        response: result.text || text,
        usage: result.usage || {},
        finish_reason: result.finish_reason || "stop",
        runtime: result.runtime || "browser_wasm"
      };
      var envelope = {
        task_id: task.task_id,
        node_id: identity.nodeId,
        status: "completed",
        result_data: resultData,
        execution_time_ms: Date.now() - started,
        error: null
      };
      envelope.worker_signature = await sign(envelope);
      await postJson("/tasks/report", envelope);
      onStatus("answered task " + task.task_id.slice(0, 12) + " in " + ((Date.now() - started) / 1000).toFixed(1) + "s");
    } catch (e) {
      var failEnv = {
        task_id: task.task_id,
        node_id: identity.nodeId,
        status: "failed",
        result_data: {},
        execution_time_ms: Date.now() - started,
        error: String(e.message || e).slice(0, 1000)
      };
      failEnv.worker_signature = await sign(failEnv);
      await postJson("/tasks/report", failEnv).catch(function () {});
      onStatus("task failed: " + e.message);
    } finally {
      activeTasks.delete(task.task_id);
    }
  }

  function sleep(ms) { return new Promise(function (r) { setTimeout(r, ms); }); }

  /* ------------------------------------------------------------ public API */

  window.RaconBrowserWorker = {
    setEngine: function (eng) { engine = eng; },
    getEngine: function () { return engine; },
    start: async function (opts) {
      opts = opts || {};
      coordinator = (opts.coordinator || "").replace(/\/+$/, "");
      identity = await loadOrCreateIdentity();
      var res = await enroll();
      if (res.trust_state !== "approved") {
        throw new Error("not approved (state=" + res.trust_state + "): " + (res.message || ""));
      }
      session.token = res.session_token || "";
      session.expiry = Date.now() + 14 * 60 * 1000;
      stopped = false;
      var onStatus = opts.onStatus || function () {};
      heartbeatLoop(onStatus);
      claimLoop(onStatus);
      return { nodeId: identity.nodeId, trust: res.trust_state };
    },
    stop: function () { stopped = true; },
    identity: function () { return identity; }
  };
})();
