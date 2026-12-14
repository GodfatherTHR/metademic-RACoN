/* RACoN browser engine — Transformers.js (ONNX Runtime Web) adapter.
 *
 * Loads an onnx-community model fully in the browser tab: files download
 * once from Hugging Face and are cached by the Cache API; subsequent visits
 * serve instantly. Inference runs on WASM SIMD (multi-threaded when
 * cross-origin isolated, single-thread fallback everywhere else; WebGPU
 * jsep where available).
 *
 * Model selection:
 *   - Presets (verified-compatible exports): SmolLM2-360M (default),
 *     SmolLM2-135M, Qwen2.5-0.5B-Instruct.
 *   - Custom: any HF `org/repo` ONNX model id (dtype q4, fallback quantized).
 *   - Local import: user-picked ONNX files stored into the Cache API under
 *     the exact URLs transformers.js fetches, then loaded offline.
 *
 * Template handling is automatic: repos shipping a chat_template get the
 * messages array; SmolLM2-style repos (no template) get a manually rendered
 * ChatML prompt. <think> spans are stripped either way.
 *
 * (Qwen3.5-0.8B was tried first; its block-quantized embedding kernels are
 * not implemented in ORT Web 1.31.)
 *
 * This engine is registered into RaconBrowserWorker via setEngine().
 */
(function () {
  "use strict";

  var PRESETS = [
    {
      id: "onnx-community/SmolLM2-360M-Instruct-ONNX",
      name: "SmolLM2-360M-Instruct-Q4",
      sizeMB: 369,
      note: "default — balanced quality/size"
    },
    {
      id: "onnx-community/SmolLM2-135M-ONNX",
      name: "SmolLM2-135M-Instruct-Q4",
      sizeMB: 182,
      note: "smallest download, basic answers"
    },
    {
      id: "onnx-community/Qwen2.5-0.5B-Instruct-ONNX",
      name: "Qwen2.5-0.5B-Instruct-Q4",
      sizeMB: 750,
      note: "best quality, big download"
    }
  ];
  var DEFAULT_MODEL = PRESETS[0].id;
  var STORAGE_KEY = "racon.browser-worker.model.v1";

  var pipelines = new Map(); // modelId -> pipeline
  var loadings = new Map(); // modelId -> Promise
  var currentId = loadStoredModelId() || DEFAULT_MODEL;

  function loadStoredModelId() {
    try {
      var v = localStorage.getItem(STORAGE_KEY);
      return v && v.trim() ? v.trim() : null;
    } catch (e) {
      return null;
    }
  }
  function storeModelId(id) {
    currentId = id;
    try { localStorage.setItem(STORAGE_KEY, id); } catch (e) {}
  }
  function friendlyName(id) {
    var preset = PRESETS.filter(function (p) { return p.id === id; })[0];
    if (preset) return preset.name;
    return (id.split("/").pop() || id).replace(/-ONNX$/i, "") + "-Q4";
  }

  async function loadPipeline(modelId, onProgress) {
    if (pipelines.has(modelId)) return pipelines.get(modelId);
    if (loadings.has(modelId)) return loadings.get(modelId);
    var task = (async function () {
      var mod = await import("/serve/vendor/transformers.web.min.js");
      var env = mod.env;
      env.allowLocalModels = false;
      env.allowRemoteModels = true;
      env.backends.onnx.wasm.wasmPaths = "/serve/vendor/";
      env.backends.onnx.wasm.numThreads = (typeof crossOriginIsolated !== "undefined" && crossOriginIsolated)
        ? Math.max(1, Math.min(4, navigator.hardwareConcurrency || 1))
        : 1;
      env.cacheDir = undefined;
      var pipe = null;
      var lastErr = null;
      for (var di = 0; di < 2 && !pipe; di++) {
        try {
          pipe = await mod.pipeline("text-generation", modelId, {
            dtype: di === 0 ? "q4" : "quantized",
            device: "wasm",
            progress_callback: function (p) {
              if (onProgress) onProgress(p);
            }
          });
        } catch (e) {
          lastErr = e;
          // q4 unsupported (missing kernels) -> retry with dynamic quantized.
        }
      }
      if (!pipe) throw lastErr || new Error("model failed to load");
      pipelines.set(modelId, pipe);
      return pipe;
    })();
    loadings.set(modelId, task);
    try {
      return await task;
    } finally {
      loadings.delete(modelId);
    }
  }

  /* Official SmolLM2-Instruct chat template (ONNX repos ship without one,
     so build the ChatML prompt here in the training format). */
  var DEFAULT_SYSTEM =
    "<|im_start|>system\nYou are a helpful AI assistant named SmolLM, trained by Hugging Face<|im_end|>\n";

  function messagesToPrompt(messages) {
    var list = messages || [];
    var hasSystem = list.some(function (m) { return m.role === "system"; });
    var out = hasSystem ? "" : DEFAULT_SYSTEM;
    list.forEach(function (m) {
      var role = m.role === "assistant" ? "assistant" : m.role === "system" ? "system" : "user";
      var content = typeof m.content === "string" ? m.content : JSON.stringify(m.content || "");
      out += "<|im_start|>" + role + "\n" + content + "<|im_end|>\n";
    });
    out += "<|im_start|>assistant\n";
    return out;
  }

  var engine = {
    ready: false,
    loadedModel: null,
    sets: function (id) { storeModelId(id); },
    presets: function () { return PRESETS.slice(); },
    current: function () { return currentId; },
    async ensure(onProgress) {
      var pipe = await loadPipeline(currentId, onProgress);
      this.ready = true;
      this.loadedModel = friendlyName(currentId);
      return pipe;
    },
    /* Drop <think>…</think> spans from streamed text. Thinking models reason
       before answering; the visitor must only ever see the final answer. */
    _stripper: null,
    _feedStripper: function (text) {
      var s = this._stripper;
      if (!s) return text;
      var buf = s.pending + text;
      s.pending = "";
      var out = "";
      var lower = buf.toLowerCase();
      var i = 0;
      while (i < buf.length) {
        if (!s.inside) {
          var start = lower.indexOf("<think", i);
          if (start === -1) {
            var keep = 6;
            if (buf.length - i > keep) {
              out += buf.slice(i, buf.length - keep);
              s.pending = buf.slice(buf.length - keep);
            } else {
              s.pending = buf.slice(i);
            }
            i = buf.length;
            break;
          }
          out += buf.slice(i, start);
          var gt = buf.indexOf(">", start);
          if (gt === -1) { s.pending = buf.slice(start); i = buf.length; break; }
          i = gt + 1;
          s.inside = true;
          continue;
        }
        var end = lower.indexOf("</think>", i);
        if (end === -1) {
          var keep2 = 8;
          s.pending = buf.length - i > keep2 ? buf.slice(buf.length - keep2) : buf.slice(i);
          i = buf.length;
          break;
        }
        i = end + "</think>".length;
        s.inside = false;
      }
      return out;
    },
    _flushStripper: function () {
      var s = this._stripper;
      if (!s) return "";
      var tail = s.inside ? "" : s.pending;
      s.pending = "";
      return tail;
    },
    async chat(opts) {
      var pipe = await this.ensure();
      var messages = opts.messages || [];
      var options = opts.options || {};
      var chatMessages = messages.map(function (m) {
        return { role: m.role || "user", content: typeof m.content === "string" ? m.content : "" };
      });
      var generated = "";
      this._stripper = { inside: false, pending: "" };
      var emitVisible = (text) => {
        if (!text) return;
        var visible = this._feedStripper(text);
        if (visible) {
          generated += visible;
          if (opts.onDelta) opts.onDelta(visible);
        }
      };
      var streamer = null;
      try {
        var mod = await import("/serve/vendor/transformers.web.min.js");
        if (mod.TextStreamer) {
          streamer = new mod.TextStreamer(pipe.tokenizer, {
            skip_prompt: true,
            skip_special_tokens: true,
            callback_function: function (text) {
              emitVisible(text);
            }
          });
        }
      } catch (e) { streamer = null; }
      var genOpts = {
        max_new_tokens: Math.min(Number(options.max_tokens || 512), 2048),
        temperature: Number(options.temperature || 0.6),
        do_sample: true,
        top_p: Number(options.top_p || 0.95),
        repetition_penalty: 1.12,
        return_full_text: false,
        chat_template_kwargs: { enable_thinking: false },
        ...(streamer ? { streamer: streamer } : {})
      };
      var out;
      try {
        // Preferred: let the repo's own chat_template render the messages.
        out = await pipe(chatMessages, genOpts);
      } catch (e) {
        // No template in this repo (SmolLM2): render ChatML ourselves.
        out = await pipe(messagesToPrompt(messages), genOpts);
      }
      var text = "";
      if (Array.isArray(out) && out[0] && typeof out[0].generated_text === "string") {
        text = out[0].generated_text;
      } else if (typeof out === "string") {
        text = out;
      }
      if (text) {
        if (!generated) {
          // Streamer never fired (or produced only hidden thinking): emit the
          // visible remainder of the final text ourselves, think-stripped.
          var visibleFinal = this._feedStripper(text) + this._flushStripper();
          if (visibleFinal) {
            generated = visibleFinal;
            if (opts.onDelta) opts.onDelta(visibleFinal);
          }
        } else {
          var tail = this._flushStripper();
          if (tail) {
            generated += tail;
            if (opts.onDelta) opts.onDelta(tail);
          }
        }
      }
      return {
        text: generated,
        usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0, reported: false },
        finish_reason: "stop",
        runtime: "browser_wasm"
      };
    },
    advertises: function () { return friendlyName(currentId); },

    /* ---- local import: store user-picked files into the Cache API under
       the exact URLs transformers.js fetches, then load fully offline. ---- */
    async importLocalFiles(fileList, onProgress) {
      var files = Array.from(fileList || []);
      if (!files.length) throw new Error("no files selected");
      var cache = await caches.open("transformers-cache");
      var stored = 0;
      for (var i = 0; i < files.length; i++) {
        var file = files[i];
        var rel = (file.webkitRelativePath || file.name).replace(/^[^/]+\//, "");
        if (!rel) continue;
        var url = new URL("/serve/local-model/" + rel, location.href).toString();
        var buf = await file.arrayBuffer();
        var resp = new Response(buf, {
          headers: { "Content-Type": "application/octet-stream" }
        });
        await cache.put(url, resp);
        stored++;
        if (onProgress) onProgress(i + 1, files.length);
      }
      if (!stored) throw new Error("no model files were recognised (need config.json + onnx/…)");
      this.importedFromFiles = true;
      return stored;
    },

    async loadImported(onProgress) {
      var mod = await import("/serve/vendor/transformers.web.min.js");
      var env = mod.env;
      env.allowRemoteModels = false;
      env.allowLocalModels = true;
      env.localModelPath = "/serve/local-model/";
      env.backends.onnx.wasm.wasmPaths = "/serve/vendor/";
      env.backends.onnx.wasm.numThreads = (typeof crossOriginIsolated !== "undefined" && crossOriginIsolated)
        ? Math.max(1, Math.min(4, navigator.hardwareConcurrency || 1))
        : 1;
      // transformers.js looks in origin/path first (Cache API is consulted by
      // its fetch layer), so pre-seeded cache entries are served offline.
      var pipe = await mod.pipeline("text-generation", "local-imported", {
        dtype: "q4",
        device: "wasm",
        progress_callback: function (p) {
          if (onProgress) onProgress(p);
        }
      });
      pipelines.set("local-imported", pipe);
      this.ready = true;
      this.loadedModel = "Imported model (local files)";
      return pipe;
    }
  };

  if (window.RaconBrowserWorker) {
    window.RaconBrowserWorker.setEngine(engine);
  } else {
    window.__raconEngine = engine;
  }
  window.__raconSmolEngine = engine;
})();
