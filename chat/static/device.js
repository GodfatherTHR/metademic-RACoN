/* RACoN Desktop device authorization flow. */
(function () {
  "use strict";

  var params = new URLSearchParams(window.location.search);
  var code = String(params.get("code") || "").trim().toUpperCase();
  var authError = String(params.get("auth_error") || "").trim();

  var loading = document.getElementById("device-loading");
  var body = document.getElementById("device-body");
  var card = document.getElementById("device-card");

  var ERROR_TEXT = {
    google_cancelled: "Google sign-in was cancelled. Try again when you are ready.",
    google_state: "That sign-in session expired. Start Google sign-in again.",
    google_token_failed: "Google sign-in could not be completed. Try again.",
    google_profile_failed: "Google did not share your profile. Try again.",
    google_email_unverified: "Google did not verify that email address.",
    google_unreachable: "Could not reach Google to complete sign-in.",
    google_not_configured: "Google sign-in is not configured on this server.",
    google_failed: "Google sign-in failed. Try again."
  };

  function el(tag, opts, children) {
    var node = document.createElement(tag);
    opts = opts || {};
    if (opts.className) node.className = opts.className;
    if (opts.text !== undefined) node.textContent = opts.text;
    if (opts.type) node.type = opts.type;
    if (opts.href) node.href = opts.href;
    if (opts.disabled) node.disabled = true;
    (children || []).forEach(function (child) {
      if (child) node.appendChild(child);
    });
    return node;
  }

  function googleIcon() {
    var ns = "http://www.w3.org/2000/svg";
    var svg = document.createElementNS(ns, "svg");
    svg.setAttribute("viewBox", "0 0 24 24");
    svg.setAttribute("aria-hidden", "true");
    var paths = [
      ["M22.56 12.25c0-.78-.07-1.53-.2-2.25H12v4.26h5.92c-.26 1.37-1.04 2.53-2.21 3.31v2.77h3.57c2.08-1.92 3.28-4.74 3.28-8.09z", "#4285F4"],
      ["M12 23c2.97 0 5.46-.98 7.28-2.66l-3.57-2.77c-.98.66-2.23 1.06-3.71 1.06-2.86 0-5.29-1.93-6.16-4.53H2.18v2.84C3.99 20.53 7.7 23 12 23z", "#34A853"],
      ["M5.84 14.1c-.22-.66-.35-1.36-.35-2.1s.13-1.44.35-2.1V7.06H2.18C1.43 8.55 1 10.22 1 12s.43 3.45 1.18 4.94l3.66-2.84z", "#FBBC05"],
      ["M12 5.38c1.62 0 3.06.56 4.21 1.64l3.15-3.15C17.45 2.09 14.97 1 12 1 7.7 1 3.99 3.47 2.18 7.06l3.66 2.84c.87-2.6 3.3-4.52 6.16-4.52z", "#EA4335"]
    ];
    paths.forEach(function (item) {
      var path = document.createElementNS(ns, "path");
      path.setAttribute("d", item[0]);
      path.setAttribute("fill", item[1]);
      svg.appendChild(path);
    });
    return svg;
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

  function detailRow(label, value) {
    return el("div", { className: "device-detail-row" }, [
      el("span", { text: label }),
      el("span", { text: value || "—" })
    ]);
  }

  function show(node) {
    loading.hidden = true;
    body.hidden = false;
    card.setAttribute("aria-busy", "false");
    body.replaceChildren(node);
  }

  function messageState(title, message, actions, extra) {
    var children = [el("h2", { text: title }), el("p", { text: message })];
    if (extra) children.push(extra);
    var wrap = el("div", { className: "device-state" }, children);
    if (actions && actions.length) {
      wrap.appendChild(el("div", { className: "device-actions" }, actions));
    }
    return wrap;
  }

  function linkButton(label, href, secondary) {
    return el("a", {
      className: (secondary ? "ghost-btn" : "primary-btn") + (label === "Continue with Google" ? " device-google-btn" : ""),
      href: href
    }, label === "Continue with Google" ? [googleIcon(), el("span", { text: label })] : [el("span", { text: label })]);
  }

  function deviceCard(info) {
    return el("div", { className: "device-detail" }, [
      detailRow("Device", info.device_name),
      detailRow("Platform", info.platform),
      info.app_version ? detailRow("App version", info.app_version) : null
    ].filter(Boolean));
  }

  function renderError(message, actions) {
    show(messageState("Could not authorize this device", message, actions || []));
  }

  function render(data) {
    if (data.status === "expired") {
      show(messageState(
        "This sign-in request expired",
        "Device codes last 10 minutes. Go back to RACoN Desktop, start Google sign-in again, and use the new code.",
        [linkButton("Open RACoN Chat", "/chat", false)]
      ));
      return;
    }
    if (data.status === "consumed") {
      show(messageState(
        "This device is already authorized",
        "You can close this tab and return to RACoN Desktop.",
        [linkButton("Back to RACoN", "/", true)]
      ));
      return;
    }
    if (data.status === "approved") {
      show(messageState(
        "Authorization approved",
        "Return to RACoN Desktop. It will finish signing in automatically.",
        [linkButton("Back to RACoN", "/", true)],
        deviceCard(data)
      ));
      return;
    }

    var actions = [];
    var safeNext = "/chat/device?code=" + encodeURIComponent(code);

    if (!data.authenticated) {
      if (data.google_auth_enabled) {
        actions.push(linkButton(
          "Continue with Google",
          "/chat/api/auth/google/start?next=" + encodeURIComponent(safeNext),
          false
        ));
      }
      actions.push(linkButton("Sign in another way", "/chat", true));
      var note = authError
        ? el("p", { className: "device-error", text: ERROR_TEXT[authError] || "Google sign-in failed. Try again." })
        : null;
      show(messageState(
        "Sign in to continue",
        "Use the Google account that owns this RACoN worker. After signing in you will come back here to approve this computer.",
        actions,
        el("div", { className: "device-state" }, [
          note,
          deviceCard(data),
          el("p", {}, [
            el("span", { text: "Device code " }),
            el("span", { className: "device-code", text: code })
          ])
        ].filter(Boolean))
      ));
      return;
    }

    var user = data.user || {};
    var detail = deviceCard(data);
    detail.appendChild(detailRow("Signed in as", user.display_name ? user.display_name + " · " + user.email : user.email));
    var approve = el("button", { className: "primary-btn", type: "button", text: "Authorize this computer" });
    var cancel = linkButton("Cancel", "/chat", true);
    approve.addEventListener("click", async function () {
      approve.disabled = true;
      approve.textContent = "Authorizing…";
      try {
        await api("/chat/api/auth/device/approve", {
          method: "POST",
          body: JSON.stringify({ code: code })
        });
        show(messageState(
          "Computer authorized",
          "Return to RACoN Desktop. It will finish signing in automatically.",
          [linkButton("Back to RACoN", "/", true)],
          detail
        ));
      } catch (err) {
        approve.disabled = false;
        approve.textContent = "Authorize this computer";
        var error = el("p", { className: "device-error", text: err.message || "Could not authorize this device." });
        body.insertBefore(error, body.firstChild);
      }
    });
    actions.push(approve, cancel);
    show(messageState(
      "Approve RACoN Desktop",
      "This will sign this computer in as " + (user.display_name || user.email) + " and replace any active RACoN API key on the account. Only continue if you started this sign-in from the app.",
      actions,
      detail
    ));
  }

  async function load() {
    if (!code) {
      renderError("This link is missing a device code. Start Google sign-in again from RACoN Desktop.", [linkButton("Open RACoN Chat", "/chat", true)]);
      return;
    }
    try {
      var data = await api("/chat/api/auth/device/info?code=" + encodeURIComponent(code));
      render(data);
    } catch (err) {
      renderError(err.message || "That device code is not valid.", [linkButton("Open RACoN Chat", "/chat", true)]);
    }
  }

  load();
})();
