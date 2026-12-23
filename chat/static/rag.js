/* RACoN private RAG knowledge-base page. No framework, no CDN (same-origin CSP). */
(function () {
  "use strict";

  var state = {
    user: null,
    status: null,
    documents: [],
    selectedFile: null,
    uploading: false,
    asking: false,
    history: [],
    abort: null
  };

  var el = {
    gate: document.getElementById("rag-gate"),
    content: document.getElementById("rag-content"),
    stats: document.getElementById("rag-stats"),
    drop: document.getElementById("rag-drop"),
    file: document.getElementById("rag-file"),
    fileName: document.getElementById("rag-file-name"),
    dropHint: document.getElementById("rag-drop-hint"),
    title: document.getElementById("rag-title"),
    uploadBtn: document.getElementById("rag-upload-btn"),
    uploadStatus: document.getElementById("rag-upload-status"),
    docs: document.getElementById("rag-docs"),
    refreshDocs: document.getElementById("rag-refresh-docs"),
    thread: document.getElementById("rag-thread"),
    threadEmpty: document.getElementById("rag-thread-empty"),
    form: document.getElementById("rag-ask-form"),
    question: document.getElementById("rag-question"),
    askBtn: document.getElementById("rag-ask"),
    clear: document.getElementById("rag-clear"),
    toast: document.getElementById("rag-toast")
  };

  function escapeHtml(value) {
    return String(value).replace(/[&<>"']/g, function (char) {
      return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[char];
    });
  }

  function make(tag, className, text) {
    var node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined && text !== null) node.textContent = text;
    return node;
  }

  var toastTimer = null;
  function toast(message) {
    el.toast.textContent = message;
    el.toast.hidden = false;
    window.clearTimeout(toastTimer);
    toastTimer = window.setTimeout(function () { el.toast.hidden = true; }, 3400);
  }

  async function api(path, options) {
    var response = await fetch(path, Object.assign({
      credentials: "same-origin",
      headers: { "Content-Type": "application/json" }
    }, options || {}));
    var data = null;
    try { data = await response.json(); } catch (err) { data = null; }
    if (!response.ok) {
      var error = new Error((data && data.error && data.error.message) || "Something went wrong.");
      error.code = data && data.error && data.error.code;
      error.status = response.status;
      throw error;
    }
    return data;
  }

  function formatBytes(bytes) {
    var value = Number(bytes || 0);
    if (value < 1024) return value + " B";
    if (value < 1024 * 1024) return (value / 1024).toFixed(1) + " KB";
    return (value / (1024 * 1024)).toFixed(1) + " MB";
  }

  function formatDate(value) {
    if (!value) return "";
    var date = new Date(value);
    if (Number.isNaN(date.getTime())) return String(value);
    return date.toLocaleDateString(undefined, { year: "numeric", month: "short", day: "numeric" });
  }

  function showGate() {
    el.gate.hidden = false;
    el.content.hidden = true;
  }

  function showContent() {
    el.gate.hidden = true;
    el.content.hidden = false;
  }

  function updateDropHint() {
    var max = state.status && state.status.max_upload_mb ? state.status.max_upload_mb : 15;
    if (el.dropHint) el.dropHint.textContent = "PDF up to " + max + " MB";
  }

  function renderStats() {
    var status = state.status || {};
    el.stats.innerHTML = "";
    var items = [
      ["Documents", String(status.document_count || 0)],
      ["Chunks indexed", String(status.chunk_count || 0)],
      ["Embedding model", String(status.embedding_model || "local")]
    ];
    items.forEach(function (pair) {
      var box = make("div", "rag-stat");
      box.appendChild(make("div", "rag-stat-label", pair[0]));
      var value = make("span", "rag-stat-value", pair[1]);
      value.title = pair[1];
      box.appendChild(value);
      el.stats.appendChild(box);
    });
  }

  function renderDocuments(documents) {
    state.documents = Array.isArray(documents) ? documents : [];
    el.docs.innerHTML = "";
    if (!state.documents.length) {
      el.docs.appendChild(make("div", "rag-docs-empty", "No PDFs yet. Upload your first document to build your private knowledge base."));
      return;
    }
    state.documents.forEach(function (doc) {
      var row = make("div", "rag-doc");
      var main = make("div", "rag-doc-main");
      main.appendChild(make("div", "rag-doc-title", doc.title || doc.filename || "Document"));
      var meta = [
        doc.filename || "document.pdf",
        String(doc.page_count || 0) + (doc.page_count === 1 ? " page" : " pages"),
        String(doc.chunk_count || 0) + " chunks",
        formatBytes(doc.size_bytes),
        formatDate(doc.created_at)
      ].filter(Boolean).join(" · ");
      main.appendChild(make("div", "rag-doc-meta", meta));
      row.appendChild(main);
      var del = make("button", "rag-doc-delete", "Delete");
      del.type = "button";
      del.addEventListener("click", function () { deleteDocument(doc); });
      row.appendChild(del);
      el.docs.appendChild(row);
    });
  }

  function setUploadStatus(message, kind) {
    el.uploadStatus.textContent = message || "";
    el.uploadStatus.className = "rag-upload-status" + (kind ? " is-" + kind : "");
  }

  function validateFile(file) {
    if (!file) return "Choose a PDF file.";
    if (!/\.pdf$/i.test(file.name || "")) return "Only PDF files (.pdf) are supported.";
    var max = (state.status && state.status.max_upload_mb) || 15;
    if (file.size > max * 1024 * 1024) return "PDF is too large; maximum size is " + max + " MB.";
    return "";
  }

  function selectFile(file) {
    var error = validateFile(file);
    if (error) {
      state.selectedFile = null;
      el.fileName.hidden = true;
      el.uploadBtn.disabled = true;
      setUploadStatus(error, "error");
      return;
    }
    state.selectedFile = file;
    el.fileName.textContent = file.name + " · " + formatBytes(file.size);
    el.fileName.hidden = false;
    el.uploadBtn.disabled = state.uploading;
    setUploadStatus("", "");
  }

  async function refreshStatusAndDocs() {
    try {
      var status = await api("/chat/api/rag/status");
      state.status = status;
      renderStats();
      updateDropHint();
      var data = await api("/chat/api/rag/documents");
      renderDocuments(data.documents || []);
    } catch (err) {
      if (err.status === 401) {
        showGate();
        return;
      }
      toast(err.message || "Could not load your knowledge base.");
    }
  }

  async function uploadFile() {
    if (state.uploading) return;
    if (!state.selectedFile) {
      setUploadStatus("Choose a PDF first.", "error");
      return;
    }
    state.uploading = true;
    el.uploadBtn.disabled = true;
    el.uploadBtn.textContent = "Uploading & indexing…";
    setUploadStatus("Extracting text, chunking and creating embeddings…", "");
    var form = new FormData();
    form.append("file", state.selectedFile, state.selectedFile.name);
    var title = el.title.value.trim();
    if (title) form.append("title", title);
    try {
      var response = await fetch("/chat/api/rag/documents", {
        method: "POST",
        credentials: "same-origin",
        body: form
      });
      var data = null;
      try { data = await response.json(); } catch (err) { data = null; }
      if (!response.ok) {
        var error = new Error((data && data.error && data.error.message) || "PDF upload failed.");
        error.status = response.status;
        error.code = data && data.error && data.error.code;
        throw error;
      }
      if (data.status) {
        state.status = data.status;
        renderStats();
        updateDropHint();
      }
      renderDocuments(data.documents || []);
      var doc = data.document || {};
      setUploadStatus("Indexed " + (doc.page_count || 0) + " pages · " + (doc.chunk_count || 0) + " chunks", "ok");
      toast("PDF added to your private knowledge base");
      state.selectedFile = null;
      el.file.value = "";
      el.title.value = "";
      el.fileName.hidden = true;
    } catch (err) {
      if (err.status === 401) {
        showGate();
        return;
      }
      setUploadStatus(err.message || "PDF upload failed.", "error");
      toast(err.message || "PDF upload failed.");
    } finally {
      state.uploading = false;
      el.uploadBtn.textContent = "Upload & index PDF";
      el.uploadBtn.disabled = !state.selectedFile;
    }
  }

  async function deleteDocument(doc) {
    if (!window.confirm("Delete “" + (doc.title || doc.filename) + "” from your knowledge base?")) return;
    try {
      var data = await api("/chat/api/rag/documents/" + encodeURIComponent(doc.id), { method: "DELETE" });
      if (data.status) {
        state.status = data.status;
        renderStats();
        updateDropHint();
      }
      renderDocuments(data.documents || []);
      toast("Document deleted");
    } catch (err) {
      toast(err.message || "Could not delete that document.");
    }
  }

  /* -------------------------------------------------------------- markdown */

  function inlineMarkdown(text) {
    var out = escapeHtml(text);
    out = out.replace(/`([^`]+)`/g, "<code>$1</code>");
    out = out.replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>");
    out = out.replace(/\*([^*\n]+)\*/g, "<em>$1</em>");
    out = out.replace(/\[([^\]]+)\]\((https?:\/\/[^)\s]+)\)/g, function (match, label, url) {
      return '<a href="' + url + '" target="_blank" rel="noopener noreferrer">' + label + "</a>";
    });
    return out;
  }

  function renderTextBlocks(text) {
    var lines = String(text || "").split("\n");
    var html = [];
    var para = [];
    var list = null;
    function flushPara() {
      if (para.length) {
        html.push("<p>" + para.map(inlineMarkdown).join("<br>") + "</p>");
        para = [];
      }
    }
    function closeList() {
      if (list) {
        html.push("</" + list + ">");
        list = null;
      }
    }
    lines.forEach(function (line) {
      var trimmed = line.trim();
      if (!trimmed) {
        flushPara();
        closeList();
        return;
      }
      var heading = /^(#{1,4})\s+(.*)$/.exec(trimmed);
      if (heading) {
        flushPara();
        closeList();
        var level = Math.min(4, heading[1].length);
        html.push("<h" + level + ">" + inlineMarkdown(heading[2]) + "</h" + level + ">");
        return;
      }
      var bullet = /^[-*•]\s+(.*)$/.exec(trimmed);
      if (bullet) {
        flushPara();
        if (list !== "ul") { closeList(); list = "ul"; html.push("<ul>"); }
        html.push("<li>" + inlineMarkdown(bullet[1]) + "</li>");
        return;
      }
      var numbered = /^\d+[.)]\s+(.*)$/.exec(trimmed);
      if (numbered) {
        flushPara();
        if (list !== "ol") { closeList(); list = "ol"; html.push("<ol>"); }
        html.push("<li>" + inlineMarkdown(numbered[1]) + "</li>");
        return;
      }
      closeList();
      para.push(trimmed);
    });
    flushPara();
    closeList();
    return html.join("");
  }

  function renderMarkdown(source) {
    var text = String(source || "").replace(/\r\n/g, "\n");
    var out = [];
    var last = 0;
    var match;
    var re = /```([\w+-]*)\n([\s\S]*?)```/g;
    while ((match = re.exec(text))) {
      if (match.index > last) out.push(renderTextBlocks(text.slice(last, match.index)));
      out.push('<pre class="rag-code"><code>' + escapeHtml(match[2].replace(/\n$/, "")) + "</code></pre>");
      last = re.lastIndex;
    }
    if (last < text.length) out.push(renderTextBlocks(text.slice(last)));
    return out.join("");
  }

  /* ----------------------------------------------------------------- thread */

  function scrollThread() {
    el.thread.scrollTop = el.thread.scrollHeight;
  }

  function hideEmpty() {
    if (el.threadEmpty) el.threadEmpty.hidden = true;
  }

  function appendSourceList(container, sources) {
    if (!sources || !sources.length) return;
    var wrap = make("div", "rag-sources");
    wrap.appendChild(make("div", "rag-sources-title", "Sources from your PDFs"));
    sources.forEach(function (source) {
      var item = make("div", "rag-source");
      var title = String(source.title || source.filename || "Document");
      var page = String(source.page || ("page " + (source.page_start || "?")));
      var prefix = source.index ? "[" + source.index + "] " : "";
      var heading = make("div");
      heading.appendChild(make("b", null, prefix + title));
      heading.appendChild(document.createTextNode(" — " + (source.filename || "") + " · " + page));
      item.appendChild(heading);
      if (source.snippet) {
        item.appendChild(make("small", null, String(source.snippet).slice(0, 260)));
      }
      wrap.appendChild(item);
    });
    container.appendChild(wrap);
  }

  function addTurn(role, content, sources) {
    hideEmpty();
    var turn = make("article", "rag-turn rag-turn--" + role);
    turn.appendChild(make("div", "rag-turn-label", role === "user" ? "You" : "RACoN · your documents"));
    var body = make("div", "rag-turn-body");
    if (role === "user") body.textContent = content;
    else body.innerHTML = renderMarkdown(content);
    turn.appendChild(body);
    if (sources && sources.length) appendSourceList(turn, sources);
    el.thread.appendChild(turn);
    scrollThread();
    return { turn: turn, body: body };
  }

  function streamFrame(text, onFrame) {
    var lines = text.split("\n");
    var data = [];
    lines.forEach(function (line) {
      if (line.indexOf("data:") === 0) data.push(line.slice(5).trim());
    });
    if (!data.length) return;
    var payload = data.join("\n");
    if (payload === "[DONE]") return;
    try { onFrame(JSON.parse(payload)); } catch (err) { /* partial frame */ }
  }

  async function ask(event) {
    if (event) event.preventDefault();
    var question = el.question.value.trim();
    if (!question || state.asking) return;
    if (!state.documents.length) {
      toast("Upload a PDF first to ask questions.");
      return;
    }
    state.asking = true;
    el.askBtn.disabled = true;
    el.question.value = "";
    el.question.style.height = "auto";
    addTurn("user", question, []);

    var pending = { content: "", sources: [] };
    var assistant = addTurn("assistant", "", []);
    var body = assistant.body;
    var typing = make("div", "rag-typing");
    typing.innerHTML = "<span></span><span></span><span></span>";
    body.appendChild(typing);
    scrollThread();

    var controller = new AbortController();
    state.abort = controller;
    var buffer = "";
    var dirty = false;
    var frame = null;
    var sourceNode = null;

    function paint() {
      frame = null;
      if (!dirty) return;
      dirty = false;
      body.innerHTML = renderMarkdown(pending.content);
    }

    function addSources() {
      if (!pending.sources.length || sourceNode) return;
      sourceNode = make("div", null);
      appendSourceList(sourceNode, pending.sources);
      assistant.turn.appendChild(sourceNode);
    }

    try {
      var response = await fetch("/chat/api/rag/query", {
        method: "POST",
        credentials: "same-origin",
        headers: { "Content-Type": "application/json" },
        signal: controller.signal,
        body: JSON.stringify({
          question: question,
          history: state.history.slice(-8)
        })
      });
      if (!response.ok) {
        var failure = null;
        try { failure = await response.json(); } catch (err) { failure = null; }
        if (response.status === 401) {
          showGate();
          return;
        }
        throw new Error((failure && failure.error && failure.error.message) || "The question could not be sent.");
      }

      var reader = response.body.getReader();
      var decoder = new TextDecoder();
      var leftover = "";
      function handleFrame(ev) {
        if (ev.type === "meta") {
          if (ev.rag_sources && ev.rag_sources.length) pending.sources = ev.rag_sources;
        } else if (ev.type === "delta") {
          pending.content += ev.content || "";
          dirty = true;
          if (!frame) frame = window.requestAnimationFrame(paint);
        }
      }
      while (true) {
        var result = await reader.read();
        if (result.done) break;
        leftover += decoder.decode(result.value, { stream: true });
        var index = leftover.indexOf("\n\n");
        while (index !== -1) {
          var chunk = leftover.slice(0, index);
          leftover = leftover.slice(index + 2);
          streamFrame(chunk, handleFrame);
          index = leftover.indexOf("\n\n");
        }
      }
      if (leftover.trim()) streamFrame(leftover.trim(), handleFrame);
      if (frame) {
        window.cancelAnimationFrame(frame);
        frame = null;
      }
      paint();
      var finalText = (pending.content || "").trim();
      if (!finalText) {
        body.innerHTML = '<div class="rag-error">No answer was generated. Try asking again.</div>';
      } else {
        addSources();
        state.history.push({ role: "user", content: question });
        state.history.push({ role: "assistant", content: finalText });
        if (state.history.length > 16) state.history = state.history.slice(-16);
      }
    } catch (err) {
      if (controller.signal.aborted || (err && err.name === "AbortError")) {
        paint();
      } else {
        body.innerHTML = '<div class="rag-error">' + escapeHtml(err.message || "The connection dropped.") + "</div>";
      }
    } finally {
      if (state.abort === controller) state.abort = null;
      state.asking = false;
      el.askBtn.disabled = false;
      scrollThread();
      el.question.focus();
    }
  }

  function clearThread() {
    if (state.abort) {
      try { state.abort.abort(); } catch (err) { /* ignore */ }
    }
    state.history = [];
    el.thread.innerHTML = "";
    el.thread.appendChild(el.threadEmpty);
    el.threadEmpty.hidden = false;
  }

  /* ---------------------------------------------------------------- wiring */

  if (el.drop) {
    el.drop.addEventListener("click", function () { el.file.click(); });
    el.drop.addEventListener("keydown", function (event) {
      if (event.key === "Enter" || event.key === " ") {
        event.preventDefault();
        el.file.click();
      }
    });
    ["dragenter", "dragover"].forEach(function (name) {
      el.drop.addEventListener(name, function (event) {
        event.preventDefault();
        el.drop.classList.add("is-dragover");
      });
    });
    ["dragleave", "drop"].forEach(function (name) {
      el.drop.addEventListener(name, function (event) {
        event.preventDefault();
        el.drop.classList.remove("is-dragover");
      });
    });
    el.drop.addEventListener("drop", function (event) {
      var files = event.dataTransfer && event.dataTransfer.files;
      if (files && files.length) selectFile(files[0]);
    });
  }
  if (el.file) {
    el.file.addEventListener("change", function () {
      if (el.file.files && el.file.files.length) selectFile(el.file.files[0]);
    });
  }
  if (el.uploadBtn) el.uploadBtn.addEventListener("click", uploadFile);
  if (el.refreshDocs) el.refreshDocs.addEventListener("click", function () {
    refreshStatusAndDocs();
    toast("Documents refreshed");
  });
  if (el.form) el.form.addEventListener("submit", ask);
  if (el.question) {
    el.question.addEventListener("input", function () {
      el.question.style.height = "auto";
      el.question.style.height = Math.min(el.question.scrollHeight, 160) + "px";
    });
    el.question.addEventListener("keydown", function (event) {
      if (event.key === "Enter" && !event.shiftKey && !event.isComposing) {
        event.preventDefault();
        ask();
      }
    });
  }
  if (el.clear) el.clear.addEventListener("click", clearThread);

  (async function init() {
    try {
      var data = await api("/chat/api/bootstrap");
      if (!data.authenticated || !data.user) {
        showGate();
        return;
      }
      state.user = data.user;
      showContent();
      await refreshStatusAndDocs();
      updateDropHint();
    } catch (err) {
      showGate();
    }
  })();
})();
