/* /serve page controller: wires the button to the browser worker + engine. */
(function () {
  "use strict";

  var dot = document.getElementById("serve-dot");
  var head = document.getElementById("serve-head");
  var sub = document.getElementById("serve-sub");
  var startBtn = document.getElementById("serve-btn");
  var stopBtn = document.getElementById("stop-btn");
  var progress = document.getElementById("progress");
  var progressBar = document.getElementById("progress-bar");
  var progressLabel = document.getElementById("progress-label");
  var logEl = document.getElementById("serve-log");
  var toastEl = document.getElementById("toast");
  var toastTimer = null;

  function toast(message) {
    toastEl.textContent = message;
    toastEl.hidden = false;
    window.clearTimeout(toastTimer);
    toastTimer = window.setTimeout(function () { toastEl.hidden = true; }, 3400);
  }

  function log(message) {
    var line = document.createElement("div");
    line.textContent = new Date().toLocaleTimeString() + "  " + message;
    logEl.appendChild(line);
    logEl.scrollTop = logEl.scrollHeight;
    while (logEl.children.length > 40) logEl.removeChild(logEl.firstChild);
  }

  function setState(kind, headline, detail) {
    dot.className = "serve-dot" + (kind === "on" ? " is-on" : kind === "busy" ? " is-busy" : "");
    head.textContent = headline;
    if (detail) sub.textContent = detail;
  }

  function setProgress(pct, label) {
    if (pct === null || pct === undefined) {
      progress.hidden = true;
      progressLabel.textContent = label || "";
      return;
    }
    progress.hidden = false;
    progressBar.style.width = Math.max(0, Math.min(100, pct)) + "%";
    progressLabel.textContent = label || "";
  }

  function onEngineProgress(p) {
    if (!p) return;
    if (p.status === "progress" && typeof p.progress === "number") {
      setProgress(p.progress, "Downloading model… " + Math.round(p.progress) + "% (once only, then cached)");
    } else if (p.status === "ready") {
      setProgress(100, "Model ready.");
    }
  }

  startBtn.addEventListener("click", async function () {
    startBtn.disabled = true;
    stopBtn.hidden = false;
    setState("busy", "Starting…", "Loading the on-device model, then enrolling as a node.");
    try {
      var engine = window.__raconSmolEngine;
      if (!engine) throw new Error("engine failed to load — check connection and reload");
      progress.hidden = false;
      if (typeof chosenMode !== "undefined" && chosenMode === "local") {
        log("loading imported model from this device…");
        await engine.loadImported(onEngineProgress);
      } else {
        log("loading model (first time downloads ~370 MB on Wi-Fi)…");
        await engine.ensure(onEngineProgress);
      }
      setProgress(100, "Model loaded.");
      log("model ready: " + engine.loadedModel);

      var worker = window.RaconBrowserWorker;
      if (!worker) throw new Error("worker core failed to load");
      worker.setEngine(engine);
      var res = await worker.start({
        coordinator: "",
        onStatus: function (msg) { log(msg); }
      });
      setState("on", "Serving as " + res.nodeId, "This tab answers RACoN chats now. Keep it open; plug in for long sessions.");
      log("enrolled: " + res.nodeId + " (" + res.trust + ")");
      toast("You're live — this phone is now a RACoN node.");
      startBtn.hidden = true;
    } catch (e) {
      setState("", "Stopped", String(e.message || e));
      log("error: " + (e.message || e));
      toast("Couldn't start: " + (e.message || e));
      startBtn.disabled = false;
      stopBtn.hidden = true;
    }
  });

  /* ------------------------------------------------------------ model picker */

  var presetsEl = document.getElementById("model-presets");
  var customInput = document.getElementById("custom-model");
  var importInput = document.getElementById("import-files");
  var importZone = document.getElementById("import-zone");
  var importStatus = document.getElementById("import-status");
  var chosenMode = "preset"; // preset | custom | local

  function smolEngine() {
    return window.__raconSmolEngine || null;
  }

  function renderPresets() {
    var eng = smolEngine();
    if (!eng || !presetsEl) return;
    var current = eng.current();
    presetsEl.innerHTML = "";
    eng.presets().forEach(function (p) {
      var isOn = chosenMode === "preset" && current === p.id;
      var btn = document.createElement("button");
      btn.type = "button";
      btn.className = "preset" + (isOn ? " is-on" : "");
      btn.setAttribute("role", "radio");
      btn.setAttribute("aria-checked", String(isOn));
      var radio = document.createElement("span");
      radio.className = "p-radio";
      radio.setAttribute("aria-hidden", "true");
      var label = document.createElement("span");
      var nm = document.createElement("span");
      nm.className = "p-name";
      nm.textContent = p.name;
      var meta = document.createElement("span");
      meta.className = "p-meta";
      meta.textContent = "~" + p.sizeMB + " MB · " + p.note + " · " + p.id;
      label.appendChild(nm);
      label.appendChild(meta);
      btn.appendChild(radio);
      btn.appendChild(label);
      btn.addEventListener("click", function () {
        chosenMode = "preset";
        eng.sets(p.id);
        if (customInput) customInput.value = "";
        renderPresets();
        log("model selected: " + p.name);
      });
      presetsEl.appendChild(btn);
    });
  }

  if (customInput) {
    customInput.addEventListener("input", function () {
      var v = customInput.value.trim();
      if (/^[\w.-]+\/[\w.\-]+$/.test(v)) {
        chosenMode = "custom";
        var eng = smolEngine();
        if (eng) {
          eng.sets(v);
          renderPresets();
        }
      }
    });
  }

  async function handleImport(fileList) {
    var eng = smolEngine();
    if (!eng) return;
    try {
      chosenMode = "local";
      renderPresets();
      importStatus.textContent = "Storing model files on this device…";
      var stored = await eng.importLocalFiles(fileList, function (done, total) {
        importStatus.textContent = "Stored " + done + "/" + total + " files…";
      });
      importStatus.textContent = "Imported " + stored + " files. Tap Start serving — the model loads from this device.";
      log("imported " + stored + " model file(s) from device storage");
      toast("Model imported on-device.");
    } catch (e) {
      importStatus.textContent = "Import failed: " + e.message;
      chosenMode = "preset";
      renderPresets();
    }
  }

  if (importInput) {
    importInput.addEventListener("change", function () {
      if (importInput.files && importInput.files.length) handleImport(importInput.files);
    });
  }
  if (importZone) {
    ["dragenter", "dragover"].forEach(function (ev) {
      importZone.addEventListener(ev, function (e) {
        e.preventDefault();
        importZone.classList.add("is-over");
      });
    });
    ["dragleave", "drop"].forEach(function (ev) {
      importZone.addEventListener(ev, function (e) {
        e.preventDefault();
        importZone.classList.remove("is-over");
      });
    });
    importZone.addEventListener("drop", function (e) {
      if (e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files.length) {
        handleImport(e.dataTransfer.files);
      }
    });
  }
  // engine.js may register after this script depending on load order; poll briefly.
  var presetTimer = window.setInterval(function () {
    if (smolEngine()) {
      window.clearInterval(presetTimer);
      renderPresets();
    }
  }, 400);

  /* PWA install: show the button only when the browser offers install. */
  var installBtn = document.getElementById("install-btn");
  var deferredPrompt = null;
  window.addEventListener("beforeinstallprompt", function (event) {
    event.preventDefault();
    deferredPrompt = event;
    if (installBtn) installBtn.hidden = false;
  });
  if (installBtn) {
    installBtn.addEventListener("click", function () {
      if (!deferredPrompt) return;
      deferredPrompt.prompt();
      deferredPrompt.userChoice.then(function () {
        deferredPrompt = null;
        installBtn.hidden = true;
      });
    });
  }

  stopBtn.addEventListener("click", function () {
    if (window.RaconBrowserWorker) window.RaconBrowserWorker.stop();
    setState("", "Stopped", "This tab is no longer answering chats.");
    log("stopped by user");
    startBtn.hidden = false;
    startBtn.disabled = false;
    stopBtn.hidden = true;
    setProgress(null, "");
  });
})();
