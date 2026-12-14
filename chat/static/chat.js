/* RACoN web chat client. No framework, no CDN: the site CSP allows only same-origin
   scripts and styles, so everything here is plain DOM work. */

(function () {
  "use strict";

  var STARTERS = [
    "Explain what RACoN does in two sentences",
    "Write a Python function that reverses a linked list",
    "Compare local and distributed inference for me",
    "Draft a short release note for a new version"
  ];

  var state = {
    user: null,
    allowance: null,
    network: null,
    conversations: [],
    activeId: null,
    sending: false,
    authMode: "login"
  };

  var el = {
    app: document.getElementById("app"),
    scrim: document.getElementById("scrim"),
    sidebar: document.getElementById("sidebar"),
    sidebarOpen: document.getElementById("sidebar-open"),
    sidebarClose: document.getElementById("sidebar-close"),
    newChat: document.getElementById("new-chat"),
    convList: document.getElementById("conv-list"),
    netCard: document.getElementById("net-card"),
    account: document.getElementById("account"),
    convTitle: document.getElementById("conv-title"),
    status: document.getElementById("status"),
    messages: document.getElementById("messages"),
    inner: document.getElementById("messages-inner"),
    scrollBottom: document.getElementById("scroll-bottom"),
    allowance: document.getElementById("allowance"),
    input: document.getElementById("input"),
    send: document.getElementById("send"),
    modal: document.getElementById("auth-modal"),
    authClose: document.getElementById("auth-close"),
    authForm: document.getElementById("auth-form"),
    authLead: document.getElementById("auth-lead"),
    authError: document.getElementById("auth-error"),
    authSubmit: document.getElementById("auth-submit"),
    authName: document.getElementById("auth-name"),
    authEmail: document.getElementById("auth-email"),
    authPassword: document.getElementById("auth-password"),
    nameField: document.getElementById("name-field"),
    tabLogin: document.getElementById("tab-login"),
    tabSignup: document.getElementById("tab-signup"),
    toast: document.getElementById("toast")
  };

  /* ------------------------------------------------------------- utilities */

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

  function initials(value) {
    var text = String(value || "").trim();
    if (!text) return "?";
    var parts = text.split(/[\s@._-]+/).filter(Boolean);
    if (parts.length === 1) return parts[0].slice(0, 2);
    return (parts[0][0] + parts[1][0]).slice(0, 2);
  }

  var toastTimer = null;
  function toast(message) {
    el.toast.textContent = message;
    el.toast.hidden = false;
    window.clearTimeout(toastTimer);
    toastTimer = window.setTimeout(function () {
      el.toast.hidden = true;
    }, 3600);
  }

  async function api(path, options) {
    var response = await fetch(path, Object.assign({
      credentials: "same-origin",
      headers: { "Content-Type": "application/json" }
    }, options || {}));
    var data = null;
    try {
      data = await response.json();
    } catch (err) {
      data = null;
    }
    if (!response.ok) {
      var error = new Error(
        (data && data.error && data.error.message) || "Something went wrong."
      );
      error.code = data && data.error && data.error.code;
      error.status = response.status;
      throw error;
    }
    return data;
  }

  /* -------------------------------------------------------------- markdown */

  function inlineMarkdown(text) {
    var out = escapeHtml(text);
    out = out.replace(/`([^`]+)`/g, "<code>$1</code>");
    out = out.replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>");
    out = out.replace(/__([^_]+)__/g, "<strong>$1</strong>");
    out = out.replace(/(^|[^*])\*([^*\n]+)\*/g, "$1<em>$2</em>");
    out = out.replace(/\[([^\]]+)\]\(([^)\s]+)\)/g, function (match, label, url) {
      if (!/^https?:\/\//i.test(url)) return label;
      return '<a href="' + url + '" target="_blank" rel="noopener noreferrer">' + label + "</a>";
    });
    return out;
  }

  function isTableDivider(line) {
    return /^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)+\|?\s*$/.test(line);
  }

  function splitRow(line) {
    return line
      .trim()
      .replace(/^\|/, "")
      .replace(/\|$/, "")
      .split("|")
      .map(function (cell) {
        return cell.trim();
      });
  }

  function stripThinking(text) {
    return String(text == null ? "" : text)
      .replace(/<think\b[^>]*>[\s\S]*?<\/think>/gi, "")
      .replace(/<thinking\b[^>]*>[\s\S]*?<\/thinking>/gi, "")
      .replace(/<think\b[^>]*>[\s\S]*$/i, "");
  }

  function renderMarkdown(source) {
    var lines = stripThinking(source).replace(/\r\n/g, "\n").split("\n");
    var html = "";
    var i = 0;

    while (i < lines.length) {
      var line = lines[i];

      var fence = line.match(/^```([\w+-]*)\s*$/);
      if (fence) {
        var body = [];
        i += 1;
        while (i < lines.length && !/^```\s*$/.test(lines[i])) {
          body.push(lines[i]);
          i += 1;
        }
        i += 1;
        html += "<pre><code>" + escapeHtml(body.join("\n")) + "</code></pre>";
        continue;
      }

      if (!line.trim()) {
        i += 1;
        continue;
      }

      var heading = line.match(/^(#{1,4})\s+(.*)$/);
      if (heading) {
        var level = heading[1].length;
        html += "<h" + level + ">" + inlineMarkdown(heading[2]) + "</h" + level + ">";
        i += 1;
        continue;
      }

      if (/^\s*(---|\*\*\*|___)\s*$/.test(line)) {
        html += "<hr>";
        i += 1;
        continue;
      }

      if (/^>\s?/.test(line)) {
        var quote = [];
        while (i < lines.length && /^>\s?/.test(lines[i])) {
          quote.push(lines[i].replace(/^>\s?/, ""));
          i += 1;
        }
        html += "<blockquote>" + renderMarkdown(quote.join("\n")) + "</blockquote>";
        continue;
      }

      if (line.indexOf("|") !== -1 && i + 1 < lines.length && isTableDivider(lines[i + 1])) {
        var header = splitRow(line);
        i += 2;
        var rows = [];
        while (i < lines.length && lines[i].indexOf("|") !== -1 && lines[i].trim()) {
          rows.push(splitRow(lines[i]));
          i += 1;
        }
        html +=
          "<table><thead><tr>" +
          header.map(function (cell) {
            return "<th>" + inlineMarkdown(cell) + "</th>";
          }).join("") +
          "</tr></thead><tbody>" +
          rows.map(function (row) {
            return (
              "<tr>" +
              row.map(function (cell) {
                return "<td>" + inlineMarkdown(cell) + "</td>";
              }).join("") +
              "</tr>"
            );
          }).join("") +
          "</tbody></table>";
        continue;
      }

      if (/^\s*[-*+]\s+/.test(line)) {
        var bullets = [];
        while (i < lines.length && /^\s*[-*+]\s+/.test(lines[i])) {
          bullets.push(lines[i].replace(/^\s*[-*+]\s+/, ""));
          i += 1;
        }
        html +=
          "<ul>" +
          bullets.map(function (item) {
            return "<li>" + inlineMarkdown(item) + "</li>";
          }).join("") +
          "</ul>";
        continue;
      }

      if (/^\s*\d+[.)]\s+/.test(line)) {
        var numbers = [];
        while (i < lines.length && /^\s*\d+[.)]\s+/.test(lines[i])) {
          numbers.push(lines[i].replace(/^\s*\d+[.)]\s+/, ""));
          i += 1;
        }
        html +=
          "<ol>" +
          numbers.map(function (item) {
            return "<li>" + inlineMarkdown(item) + "</li>";
          }).join("") +
          "</ol>";
        continue;
      }

      var paragraph = [];
      while (
        i < lines.length &&
        lines[i].trim() &&
        !/^(#{1,4}\s|```|>\s?|\s*[-*+]\s|\s*\d+[.)]\s)/.test(lines[i]) &&
        !(lines[i].indexOf("|") !== -1 && i + 1 < lines.length && isTableDivider(lines[i + 1]))
      ) {
        paragraph.push(lines[i]);
        i += 1;
      }
      if (paragraph.length) {
        html += "<p>" + inlineMarkdown(paragraph.join("\n")).replace(/\n/g, "<br>") + "</p>";
      } else {
        i += 1;
      }
    }

    return html;
  }

  /* --------------------------------------------------------------- render */

  function nearBottom() {
    var box = el.messages;
    return box.scrollHeight - box.scrollTop - box.clientHeight < 120;
  }

  function scrollToBottom(force) {
    if (force || nearBottom()) {
      el.messages.scrollTop = el.messages.scrollHeight;
    }
  }

  function sourceBadge(message) {
    var badge = make("span", "badge");
    if (message.source === "node") {
      badge.className = "badge badge--node";
      badge.textContent = "RACoN";
      return badge;
    }
    if (message.source === "server") {
      badge.className = "badge badge--server";
      badge.textContent = "RACoN";
      return badge;
    }
    if (message.source === "user") {
      badge.textContent = "you";
      return badge;
    }
    return null;
  }

  function messageElement(message) {
    var role = message.role === "user" ? "user" : "assistant";
    var row = make("article", "msg msg--" + role);

    var avatar = make("div", "avatar" + (role === "assistant" ? " avatar--bot" : ""));
    if (role === "assistant") {
      var mark = document.createElement("img");
      mark.src = "/chat/assets/racon-avatar-64.webp";
      mark.alt = "";
      mark.width = 34;
      mark.height = 34;
      mark.loading = "lazy";
      mark.decoding = "async";
      avatar.appendChild(mark);
    } else {
      avatar.textContent = initials(
        state.user ? state.user.display_name || state.user.email : "You"
      );
    }
    avatar.setAttribute("aria-hidden", "true");

    var bubble = make("div", "bubble");
    var body = make("div", "msg-body");
    if (role === "user") {
      body.textContent = message.content || "";
    } else {
      body.innerHTML = renderMarkdown(message.content || "");
    }
    bubble.appendChild(body);

    var meta = make("div", "msg-meta");
    var badge = sourceBadge(message);
    if (badge) meta.appendChild(badge);
    if (role === "assistant") {
      var copy = make("button", "copy-btn", "Copy");
      copy.type = "button";
      copy.addEventListener("click", function () {
        var text = message.content || "";
        if (navigator.clipboard && navigator.clipboard.writeText) {
          navigator.clipboard.writeText(text).then(function () {
            toast("Copied to clipboard");
          }, function () {
            toast("Could not copy");
          });
        }
      });
      meta.appendChild(copy);
    }
    bubble.appendChild(meta);

    row.appendChild(avatar);
    row.appendChild(bubble);
    return row;
  }

  function renderEmpty() {
    el.inner.innerHTML = "";
    var wrap = make("div", "empty");
    wrap.appendChild(make("h2", null, "Ask the network."));
    wrap.appendChild(
      make("p", null, "Ask anything — your RACoN network answers.")
    );
    var starters = make("div", "starters");
    STARTERS.forEach(function (text) {
      var chip = make("button", "starter", text);
      chip.type = "button";
      chip.addEventListener("click", function () {
        el.input.value = text;
        autoGrow();
        send();
      });
      starters.appendChild(chip);
    });
    wrap.appendChild(starters);
    el.inner.appendChild(wrap);
    el.convTitle.textContent = "New chat";
  }

  function renderMessages(messages) {
    el.inner.innerHTML = "";
    if (!messages.length) {
      renderEmpty();
      return;
    }
    messages.forEach(function (message) {
      el.inner.appendChild(messageElement(message));
    });
    scrollToBottom(true);
  }

  function renderConversations() {
    el.convList.innerHTML = "";
    if (!state.conversations.length) {
      el.convList.appendChild(make("div", "conv-empty", "No chats yet."));
      return;
    }
    state.conversations.forEach(function (conversation) {
      var row = make("div", "conv" + (conversation.id === state.activeId ? " is-active" : ""));

      var open = make("button", "conv-title", conversation.title || "Untitled chat");
      open.type = "button";
      open.addEventListener("click", function () {
        openConversation(conversation.id);
        closeDrawer();
      });

      var del = make("button", "conv-del");
      del.type = "button";
      del.setAttribute("aria-label", "Delete chat");
      del.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M6 6l12 12M18 6L6 18"/></svg>';
      del.addEventListener("click", function () {
        removeConversation(conversation.id);
      });

      row.appendChild(open);
      row.appendChild(del);
      el.convList.appendChild(row);
    });
  }

  function renderNetwork() {
    var net = state.network;
    el.netCard.innerHTML = "";
    var row = make("div", "net-row");
    var dot = make("span", "dot");
    var text = make("span");

    if (!net || !net.reachable) {
      dot.className = "dot is-warn";
      text.textContent = "Coordinator unreachable";
    } else if (net.free_count > 0) {
      dot.className = "dot is-live";
      text.textContent = net.free_count + (net.free_count === 1 ? " node free" : " nodes free");
    } else {
      dot.className = "dot is-warn";
      text.textContent = "No free node";
    }
    row.appendChild(dot);
    row.appendChild(text);
    el.netCard.appendChild(row);

    el.status.textContent =
      net && net.reachable && net.free_count > 0
        ? net.free_count + (net.free_count === 1 ? " node" : " nodes") + " ready"
        : "RACoN online";
  }

  function renderAccount() {
    el.account.innerHTML = "";
    if (state.user) {
      var avatar = make("div", "avatar", initials(state.user.display_name || state.user.email));
      var meta = make("div", "account-meta");
      meta.appendChild(make("div", "account-name", state.user.display_name || state.user.email));
      meta.appendChild(make("div", "account-sub", state.user.email));
      var out = make("button", "link-btn", "Sign out");
      out.type = "button";
      out.addEventListener("click", signOut);
      el.account.appendChild(avatar);
      el.account.appendChild(meta);
      el.account.appendChild(out);
      return;
    }
    var guestAvatar = make("div", "avatar", "You");
    var guestMeta = make("div", "account-meta");
    guestMeta.appendChild(make("div", "account-name", "Guest"));
    guestMeta.appendChild(make("div", "account-sub", "Sign in to keep your chats"));
    var signIn = make("button", "link-btn", "Sign in");
    signIn.type = "button";
    signIn.addEventListener("click", function () {
      openAuth("login", "Sign in or create an account to keep your chats.");
    });
    el.account.appendChild(guestAvatar);
    el.account.appendChild(guestMeta);
    el.account.appendChild(signIn);
  }

  function renderAllowance() {
    var allowance = state.allowance;
    if (!allowance || allowance.remaining === null || state.user) {
      el.allowance.hidden = true;
      return;
    }
    el.allowance.hidden = false;
    el.allowance.innerHTML = "";
    el.allowance.className = "allowance" + (allowance.remaining === 0 ? " is-out" : "");

    var label = make("span");
    if (allowance.remaining === 0) {
      label.textContent = "You have used all " + allowance.limit + " free prompts.";
    } else {
      label.textContent =
        allowance.remaining + " of " + allowance.limit + " free prompts left";
    }
    el.allowance.appendChild(label);

    var right = make("span");
    right.style.display = "inline-flex";
    right.style.alignItems = "center";
    right.style.gap = "10px";

    var pips = make("span", "allowance-pips");
    for (var i = 0; i < allowance.limit; i += 1) {
      pips.appendChild(make("span", "pip" + (i < allowance.used ? " is-used" : "")));
    }
    right.appendChild(pips);

    if (allowance.remaining === 0) {
      var cta = make("button", "link-btn", "Sign in");
      cta.type = "button";
      cta.addEventListener("click", function () {
        openAuth("login", "Sign in or create an account to keep chatting.");
      });
      right.appendChild(cta);
    }
    el.allowance.appendChild(right);

    el.input.disabled = allowance.remaining === 0;
    el.send.disabled = allowance.remaining === 0 || state.sending;
    if (allowance.remaining === 0) {
      el.input.placeholder = "Sign in to keep chatting";
    } else {
      el.input.placeholder = "Ask RACoN anything…";
    }
  }

  /* ----------------------------------------------------------------- data */

  async function loadConversations() {
    try {
      var data = await api("/chat/api/conversations");
      state.conversations = data.conversations || [];
    } catch (err) {
      state.conversations = [];
    }
    renderConversations();
  }

  async function openConversation(id) {
    if (state.sending) return;
    try {
      var data = await api("/chat/api/conversations/" + encodeURIComponent(id) + "/messages");
      state.activeId = id;
      el.convTitle.textContent = (data.conversation && data.conversation.title) || "Chat";
      renderMessages(data.messages || []);
      renderConversations();
    } catch (err) {
      toast(err.message);
    }
  }

  async function removeConversation(id) {
    try {
      await api("/chat/api/conversations/" + encodeURIComponent(id), { method: "DELETE" });
      state.conversations = state.conversations.filter(function (item) {
        return item.id !== id;
      });
      if (state.activeId === id) {
        state.activeId = null;
        renderEmpty();
      }
      renderConversations();
    } catch (err) {
      toast(err.message);
    }
  }

  function startNewChat() {
    if (state.sending) return;
    state.activeId = null;
    renderEmpty();
    renderConversations();
    el.input.focus();
  }

  /* -------------------------------------------------------------- sending */

  function autoGrow() {
    el.input.style.height = "auto";
    el.input.style.height = Math.min(el.input.scrollHeight, 190) + "px";
  }

  function setSending(value) {
    state.sending = value;
    el.send.disabled = value || el.input.disabled;
    el.newChat.disabled = value;
  }

  function streamFrame(text, onFrame) {
    var chunks = text.split("\n");
    var data = [];
    chunks.forEach(function (line) {
      if (line.indexOf("data:") === 0) {
        data.push(line.slice(5).trim());
      }
    });
    if (!data.length) return;
    var payload = data.join("\n");
    if (payload === "[DONE]") return;
    try {
      onFrame(JSON.parse(payload));
    } catch (err) {
      /* a partial frame is not fatal */
    }
  }

  async function send() {
    var content = el.input.value.trim();
    if (!content || state.sending) return;

    if (state.allowance && state.allowance.remaining === 0 && !state.user) {
      openAuth("login", "Sign in or create an account to keep chatting.");
      return;
    }

    if (!state.activeId && el.inner.querySelector(".empty")) {
      el.inner.innerHTML = "";
    }

    el.input.value = "";
    autoGrow();
    setSending(true);

    var userMessage = { role: "user", content: content, source: "user" };
    el.inner.appendChild(messageElement(userMessage));
    scrollToBottom(true);

    var pending = { role: "assistant", content: "", source: "", node_id: "" };
    var row = messageElement(pending);
    var body = row.querySelector(".msg-body");
    var meta = row.querySelector(".msg-meta");
    var typing = make("div", "typing");
    typing.innerHTML = "<span></span><span></span><span></span>";
    body.appendChild(typing);
    el.inner.appendChild(row);
    scrollToBottom(true);

    var buffer = "";
    var dirty = false;
    var rendered = false;
    var frame = null;

    function paint() {
      frame = null;
      if (!dirty) return;
      dirty = false;
      body.innerHTML = renderMarkdown(pending.content);
      rendered = true;
      scrollToBottom(false);
    }

    function updateMeta() {
      meta.innerHTML = "";
      var badge = sourceBadge(pending);
      if (badge) meta.appendChild(badge);
      var copy = make("button", "copy-btn", "Copy");
      copy.type = "button";
      copy.addEventListener("click", function () {
        if (navigator.clipboard && navigator.clipboard.writeText) {
          navigator.clipboard.writeText(pending.content).then(function () {
            toast("Copied to clipboard");
          }, function () {
            toast("Could not copy");
          });
        }
      });
      meta.appendChild(copy);
    }

    try {
      var response = await fetch("/chat/api/messages", {
        method: "POST",
        credentials: "same-origin",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          conversation_id: state.activeId,
          content: content
        })
      });

      if (!response.ok) {
        var failure = null;
        try {
          failure = await response.json();
        } catch (err) {
          failure = null;
        }
        var code = failure && failure.error && failure.error.code;
        var message =
          (failure && failure.error && failure.error.message) || "The message could not be sent.";
        row.remove();
        if (code === "login_required") {
          var limit = state.allowance ? state.allowance.limit : 3;
          state.allowance = { limit: limit, used: limit, remaining: 0 };
          renderAllowance();
          openAuth("login", message);
        } else {
          el.inner.appendChild(errorElement(message));
          el.input.value = content;
          autoGrow();
          toast(message);
        }
        return;
      }

      var reader = response.body.getReader();
      var decoder = new TextDecoder();
      var leftover = "";

      while (true) {
        var result = await reader.read();
        if (result.done) break;
        leftover += decoder.decode(result.value, { stream: true });
        var index = leftover.indexOf("\n\n");
        while (index !== -1) {
          var chunk = leftover.slice(0, index);
          leftover = leftover.slice(index + 2);
          streamFrame(chunk, function (event) {
            if (event.type === "meta") {
              pending.source = event.source || pending.source;
              pending.node_id = event.node_id || "";
              if (state.activeId !== event.conversation_id) {
                state.activeId = event.conversation_id;
              }
              updateMeta();
            } else if (event.type === "delta") {
              pending.content += event.content || "";
              dirty = true;
              if (!frame) frame = window.requestAnimationFrame(paint);
            } else if (event.type === "done") {
              if (event.allowance) {
                state.allowance = event.allowance;
                renderAllowance();
              }
            } else if (event.type === "error") {
              body.appendChild(errorElement(event.message || "The answer failed."));
            }
          });
          index = leftover.indexOf("\n\n");
        }
      }
      // Flush a trailing frame that arrived without its "\n\n" terminator.
      if (leftover.trim()) {
        streamFrame(leftover.trim(), function (event) {
          if (event.type === "delta") {
            pending.content += event.content || "";
            dirty = true;
          } else if (event.type === "done" && event.allowance) {
            state.allowance = event.allowance;
            renderAllowance();
          }
        });
      }

      if (frame) {
        window.cancelAnimationFrame(frame);
        frame = null;
      }
      // Flush whatever arrived before deciding anything. A trailing delta can be
      // sitting behind an un-painted requestAnimationFrame when the stream ends,
      // and must never be mistaken for an empty answer.
      paint();
      var finalText = (pending.content || "").trim();
      if (!finalText) {
        body.innerHTML = "";
        body.appendChild(loadingFailure());
      }
      updateMeta();
      await loadConversations();
    } catch (err) {
      row.remove();
      el.inner.appendChild(errorElement(err.message || "The connection dropped."));
      el.input.value = content;
      autoGrow();
    } finally {
      setSending(false);
      renderAllowance();
      scrollToBottom(false);
      el.input.focus();
    }
  }

  function loadingFailure() {
    var wrap = make("div", "msg-loading-failed");
    var dots = make("span", "typing");
    dots.innerHTML = "<span></span><span></span><span></span>";
    dots.setAttribute("aria-hidden", "true");
    wrap.appendChild(dots);
    wrap.appendChild(make("span", "msg-loading-text", "Couldn't reach RACoN. Try sending again."));
    var retry = make("button", "link-btn msg-retry", "Retry");
    retry.type = "button";
    retry.addEventListener("click", function () {
      send();
    });
    wrap.appendChild(retry);
    return wrap;
  }

  function errorElement(message) {
    var wrap = make("div", "msg msg--assistant");
    var bubble = make("div", "bubble");
    bubble.appendChild(make("div", "msg-error", message));
    wrap.appendChild(bubble);
    return wrap;
  }

  /* ----------------------------------------------------------------- auth */

  function setAuthMode(mode) {
    state.authMode = mode;
    var isSignup = mode === "signup";
    el.tabLogin.classList.toggle("is-active", !isSignup);
    el.tabSignup.classList.toggle("is-active", isSignup);
    el.tabLogin.setAttribute("aria-selected", String(!isSignup));
    el.tabSignup.setAttribute("aria-selected", String(isSignup));
    el.nameField.hidden = !isSignup;
    el.authSubmit.textContent = isSignup ? "Create account" : "Sign in";
    el.authPassword.setAttribute(
      "autocomplete",
      isSignup ? "new-password" : "current-password"
    );
    el.authError.hidden = true;
  }

  function openAuth(mode, lead) {
    setAuthMode(mode || "login");
    el.authLead.textContent = lead || "Sign in or create an account to continue.";
    el.modal.hidden = false;
    window.setTimeout(function () {
      (mode === "signup" ? el.authName : el.authEmail).focus();
    }, 30);
  }

  function closeAuth() {
    el.modal.hidden = true;
    el.authError.hidden = true;
  }

  async function submitAuth(event) {
    event.preventDefault();
    el.authError.hidden = true;
    el.authSubmit.disabled = true;
    var path = state.authMode === "signup" ? "/chat/api/auth/signup" : "/chat/api/auth/login";
    try {
      var data = await api(path, {
        method: "POST",
        body: JSON.stringify({
          email: el.authEmail.value,
          password: el.authPassword.value,
          display_name: state.authMode === "signup" ? el.authName.value : null
        })
      });
      state.user = data.user;
      state.allowance = null;
      el.authPassword.value = "";
      closeAuth();
      renderAccount();
      renderAllowance();
      el.input.disabled = false;
      el.input.placeholder = "Ask RACoN anything…";
      await loadConversations();
      if (data.claimed_conversations) {
        toast("Signed in. Your earlier chats are in the sidebar.");
      } else {
        toast("Signed in.");
      }
    } catch (err) {
      el.authError.textContent = err.message;
      el.authError.hidden = false;
    } finally {
      el.authSubmit.disabled = false;
    }
  }

  async function signOut() {
    try {
      await api("/chat/api/auth/logout", { method: "POST" });
    } catch (err) {
      /* signing out locally is enough */
    }
    state.user = null;
    state.activeId = null;
    state.conversations = [];
    renderAccount();
    renderEmpty();
    renderConversations();
    await bootstrap();
    toast("Signed out.");
  }

  /* --------------------------------------------------------------- drawer */

  function isCollapsed() {
    return el.app.classList.contains("is-sidebar-collapsed");
  }

  function openDrawer() {
    el.app.classList.add("is-drawer-open");
    el.scrim.hidden = false;
  }

  function closeDrawer() {
    el.app.classList.remove("is-drawer-open");
    el.scrim.hidden = true;
  }

  function toggleSidebar() {
    if (window.innerWidth <= 860) {
      if (el.app.classList.contains("is-drawer-open")) {
        closeDrawer();
      } else {
        openDrawer();
      }
      return;
    }
    el.app.classList.toggle("is-sidebar-collapsed");
    syncSidebarAttributes();
  }

  function syncSidebarAttributes() {
    if (window.innerWidth > 860) {
      el.sidebar.setAttribute("aria-hidden", String(isCollapsed()));
      el.sidebarOpen.setAttribute("aria-expanded", String(!isCollapsed()));
      if (isCollapsed()) {
        el.sidebar.setAttribute("inert", "");
      } else {
        el.sidebar.removeAttribute("inert");
      }
    } else {
      el.sidebar.setAttribute("aria-hidden", "false");
      el.sidebarOpen.setAttribute(
        "aria-expanded",
        String(el.app.classList.contains("is-drawer-open"))
      );
    }
  }

  /* -------------------------------------------------------------- startup */

  async function bootstrap() {
    try {
      var data = await api("/chat/api/bootstrap");
      state.user = data.user;
      state.allowance = data.allowance;
      state.network = data.network;
    } catch (err) {
      state.network = null;
    }
    renderNetwork();
    renderAccount();
    renderAllowance();
    await loadConversations();
    if (!state.activeId) renderEmpty();
  }

  /* ---------------------------------------------------------------- wiring */

  el.newChat.addEventListener("click", function () {
    startNewChat();
    closeDrawer();
  });
  el.sidebarOpen.addEventListener("click", toggleSidebar);
  el.sidebarClose.addEventListener("click", closeDrawer);
  el.scrim.addEventListener("click", closeDrawer);
  el.send.addEventListener("click", send);

  el.input.addEventListener("input", autoGrow);
  el.input.addEventListener("keydown", function (event) {
    if (event.key === "Enter" && !event.shiftKey && !event.isComposing) {
      event.preventDefault();
      send();
    }
  });

  el.messages.addEventListener("scroll", function () {
    el.scrollBottom.hidden = nearBottom();
  });
  el.scrollBottom.addEventListener("click", function () {
    scrollToBottom(true);
  });

  el.tabLogin.addEventListener("click", function () {
    setAuthMode("login");
  });
  el.tabSignup.addEventListener("click", function () {
    setAuthMode("signup");
  });
  el.authClose.addEventListener("click", closeAuth);
  el.authForm.addEventListener("submit", submitAuth);
  el.modal.addEventListener("click", function (event) {
    if (event.target === el.modal) closeAuth();
  });

  document.addEventListener("keydown", function (event) {
    if (event.key === "Escape") {
      if (!el.modal.hidden) closeAuth();
      closeDrawer();
    }
  });

  var resizeTimer = null;
  window.addEventListener("resize", function () {
    window.clearTimeout(resizeTimer);
    resizeTimer = window.setTimeout(syncSidebarAttributes, 120);
  });

  syncSidebarAttributes();
  bootstrap();
})();
