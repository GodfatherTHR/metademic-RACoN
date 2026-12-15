/* RACoN chat profile page: account info and per-user racon-cli API keys. */
(function () {
  "use strict";

  var state = { user: null, keys: [], timer: null, newKey: "" };

  var el = {
    guest: document.getElementById("guest-gate"),
    content: document.getElementById("profile-content"),
    avatar: document.getElementById("profile-avatar"),
    name: document.getElementById("profile-name"),
    email: document.getElementById("profile-email"),
    signOut: document.getElementById("sign-out"),
    form: document.getElementById("key-form"),
    keyName: document.getElementById("key-name"),
    keyCreate: document.getElementById("key-create"),
    keyError: document.getElementById("key-error"),
    newKey: document.getElementById("new-key"),
    newKeyValue: document.getElementById("new-key-value"),
    copyNewKey: document.getElementById("copy-new-key"),
    replacedNote: document.getElementById("replaced-note"),
    list: document.getElementById("key-list"),
    refresh: document.getElementById("refresh-keys"),
    updated: document.getElementById("key-updated"),
    toast: document.getElementById("toast")
  };

  var toastTimer = null;
  function toast(message) {
    el.toast.textContent = message;
    el.toast.hidden = false;
    window.clearTimeout(toastTimer);
    toastTimer = window.setTimeout(function () { el.toast.hidden = true; }, 2800);
  }

  function initials(value) {
    var text = String(value || "").trim();
    if (!text) return "?";
    var parts = text.split(/[\s@._-]+/).filter(Boolean);
    if (parts.length === 1) return parts[0].slice(0, 2).toUpperCase();
    return (parts[0][0] + parts[1][0]).toUpperCase();
  }

  function formatTime(value) {
    if (!value) return "never";
    var date = new Date(value);
    if (Number.isNaN(date.getTime())) return String(value);
    return date.toLocaleString();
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

  function copyText(text) {
    if (navigator.clipboard && navigator.clipboard.writeText) {
      return navigator.clipboard.writeText(text).then(function () { return true; }, function () {
        return fallbackCopy(text);
      });
    }
    return Promise.resolve(fallbackCopy(text));
  }

  function fallbackCopy(text) {
    var helper = document.createElement("textarea");
    helper.value = text;
    helper.setAttribute("readonly", "");
    helper.style.position = "fixed";
    helper.style.opacity = "0";
    document.body.appendChild(helper);
    helper.select();
    var ok = false;
    try { ok = document.execCommand("copy"); } catch (err) { ok = false; }
    helper.remove();
    return ok;
  }

  function showError(message) {
    el.keyError.textContent = message || "Something went wrong.";
    el.keyError.hidden = !message;
  }

  function renderUser(user) {
    el.name.textContent = user.display_name || user.email;
    el.email.textContent = user.email;
    el.avatar.textContent = initials(user.display_name || user.email);
    el.content.hidden = false;
    el.guest.hidden = true;
  }

  function renderKeys(keys) {
    state.keys = Array.isArray(keys) ? keys : [];
    el.list.innerHTML = "";
    if (!state.keys.length) {
      var empty = document.createElement("div");
      empty.className = "key-empty";
      empty.textContent = "No API keys yet. Create one to sign in to racon-cli.";
      el.list.appendChild(empty);
      return;
    }
    state.keys.forEach(function (key) {
      var row = document.createElement("div");
      row.className = "key-row" + (key.revoked ? " is-revoked" : "");

      var main = document.createElement("div");
      main.className = "key-main";
      var name = document.createElement("div");
      name.className = "key-name";
      name.textContent = key.name || "racon-cli";
      var meta = document.createElement("div");
      meta.className = "key-meta";
      var parts = [];
      parts.push(key.prefix + "…");
      parts.push("created " + formatTime(key.created_at));
      parts.push("last used " + formatTime(key.last_used_at));
      if (key.revoked) parts.push("revoked " + formatTime(key.revoked_at));
      meta.textContent = parts.join(" · ");
      main.appendChild(name);
      main.appendChild(meta);

      var actions = document.createElement("div");
      actions.className = "key-actions";
      var status = document.createElement("span");
      status.className = "key-status" + (key.revoked ? "" : " is-active");
      status.textContent = key.revoked ? "revoked" : "active";
      actions.appendChild(status);
      if (!key.revoked) {
        var revoke = document.createElement("button");
        revoke.className = "ghost-btn small";
        revoke.type = "button";
        revoke.textContent = "Revoke";
        revoke.addEventListener("click", function () { revokeKey(key); });
        actions.appendChild(revoke);
      }

      row.appendChild(main);
      row.appendChild(actions);
      el.list.appendChild(row);
    });
  }

  async function loadKeys(silent) {
    try {
      var data = await api("/chat/api/profile/keys");
      renderKeys(data.keys || []);
      el.updated.textContent = "Updated " + new Date().toLocaleTimeString();
      showError("");
    } catch (err) {
      if (err.status === 401) {
        el.content.hidden = true;
        el.guest.hidden = false;
        return;
      }
      if (!silent) showError(err.message);
    }
  }

  async function createKey(event) {
    event.preventDefault();
    showError("");
    el.keyCreate.disabled = true;
    try {
      var data = await api("/chat/api/profile/keys", {
        method: "POST",
        body: JSON.stringify({ name: el.keyName.value })
      });
      state.newKey = data.key;
      el.newKeyValue.textContent = data.key;
      el.newKey.hidden = false;
      el.replacedNote.hidden = !data.replaced_active;
      el.keyName.value = "";
      renderKeys(data.keys || []);
      toast(data.replaced_active ? "New key created; the previous key was revoked" : "API key created");
      el.newKey.scrollIntoView({ behavior: "smooth", block: "nearest" });
    } catch (err) {
      showError(err.message);
    } finally {
      el.keyCreate.disabled = false;
    }
  }

  async function revokeKey(key) {
    if (!window.confirm("Revoke this API key? Any racon-cli using it will stop working.")) return;
    showError("");
    try {
      var data = await api("/chat/api/profile/keys/" + encodeURIComponent(key.id), { method: "DELETE" });
      renderKeys(data.keys || []);
      if (state.newKey && data.id === key.id) {
        state.newKey = "";
        el.newKey.hidden = true;
      }
      toast("API key revoked");
    } catch (err) {
      showError(err.message);
    }
  }

  async function signOut() {
    try {
      await api("/chat/api/auth/logout", { method: "POST" });
    } catch (err) {
      /* local redirect is enough */
    }
    window.location.href = "/chat";
  }

  function startPolling() {
    if (state.timer) window.clearInterval(state.timer);
    state.timer = window.setInterval(function () {
      if (!document.hidden && !el.content.hidden) loadKeys(true);
    }, 5000);
  }

  el.form.addEventListener("submit", createKey);
  el.signOut.addEventListener("click", signOut);
  el.refresh.addEventListener("click", function () {
    loadKeys(false);
    toast("API keys refreshed");
  });
  el.copyNewKey.addEventListener("click", function () {
    if (!state.newKey) return;
    Promise.resolve(copyText(state.newKey)).then(function (ok) {
      if (ok) {
        toast("API key copied");
        el.copyNewKey.textContent = "Copied";
        window.setTimeout(function () { el.copyNewKey.textContent = "Copy"; }, 1500);
      } else {
        toast("Select and copy the key manually");
      }
    });
  });
  document.addEventListener("click", function (event) {
    var button = event.target && event.target.closest ? event.target.closest("[data-copy-text]") : null;
    if (!button) return;
    copyText(button.getAttribute("data-copy-text") || "").then(function (ok) {
      toast(ok ? "Copied" : "Copy failed");
    });
  });
  document.addEventListener("visibilitychange", function () {
    if (!document.hidden && !el.content.hidden) loadKeys(true);
  });

  (async function init() {
    try {
      var data = await api("/chat/api/bootstrap");
      if (!data.authenticated || !data.user) {
        el.guest.hidden = false;
        el.content.hidden = true;
        return;
      }
      state.user = data.user;
      renderUser(data.user);
      await loadKeys(false);
      startPolling();
    } catch (err) {
      el.guest.hidden = false;
      el.content.hidden = true;
    }
  })();
})();
