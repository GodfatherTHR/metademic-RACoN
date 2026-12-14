/* RACoN /join — tabs, copy buttons, node check, PWA install prompt. */
(function () {
  "use strict";

  var toastEl = document.getElementById("toast");
  var toastTimer = null;
  function toast(message) {
    toastEl.textContent = message;
    toastEl.hidden = false;
    window.clearTimeout(toastTimer);
    toastTimer = window.setTimeout(function () { toastEl.hidden = true; }, 3200);
  }

  /* tabs */
  var tabs = {
    android: document.getElementById("tab-android"),
    iphone: document.getElementById("tab-iphone"),
    pc: document.getElementById("tab-pc"),
    termux: document.getElementById("tab-termux")
  };
  var panels = {
    android: document.getElementById("panel-android"),
    iphone: document.getElementById("panel-iphone"),
    pc: document.getElementById("panel-pc"),
    termux: document.getElementById("panel-termux")
  };
  function selectTab(name) {
    Object.keys(tabs).forEach(function (key) {
      var on = key === name;
      tabs[key].classList.toggle("is-on", on);
      tabs[key].setAttribute("aria-selected", String(on));
      panels[key].hidden = !on;
    });
  }
  Object.keys(tabs).forEach(function (key) {
    tabs[key].addEventListener("click", function () { selectTab(key); });
  });
  // Default: iPhone if iOS, else Android (the page is phone-first).
  if (/iPhone|iPad|iPod/i.test(navigator.userAgent)) selectTab("iphone");

  /* copy buttons */
  document.querySelectorAll("[data-copy]").forEach(function (btn) {
    btn.addEventListener("click", function () {
      var target = document.getElementById(btn.getAttribute("data-copy"));
      if (!target) return;
      var text = (target.textContent || "").trim();
      function done() {
        btn.textContent = "Copied";
        toast("Copied: " + text);
        window.setTimeout(function () { btn.textContent = "Copy"; }, 1800);
      }
      if (navigator.clipboard && navigator.clipboard.writeText) {
        navigator.clipboard.writeText(text).then(done, function () { fallbackCopy(text); done(); });
      } else {
        fallbackCopy(text);
        done();
      }
    });
  });
  function fallbackCopy(text) {
    var ta = document.createElement("textarea");
    ta.value = text;
    ta.style.position = "fixed";
    ta.style.opacity = "0";
    document.body.appendChild(ta);
    ta.select();
    try { document.execCommand("copy"); } catch (e) { /* ignore */ }
    ta.remove();
  }

  /* node check: ask the public chat bootstrap whether any node is free */
  var form = document.getElementById("join-form");
  var result = document.getElementById("join-result");
  form.addEventListener("submit", function (event) {
    event.preventDefault();
    var name = (document.getElementById("node-name").value || "").trim();
    result.className = "result";
    result.textContent = "Checking the network…";
    fetch("/chat/api/bootstrap", { credentials: "same-origin" })
      .then(function (res) { return res.json(); })
      .then(function (data) {
        var net = data.network || {};
        if (net.free_count > 0) {
          result.className = "result is-ok";
          result.textContent =
            "The network has " + net.free_count + " free node(s) ready" +
            (name ? " — and yours (" + name + ") joins them in seconds after install." : ".");
        } else if (net.online_count > 0) {
          result.className = "result";
          result.textContent = net.online_count + " node(s) online but busy right now — yours would queue politely, never fail.";
        } else {
          result.className = "result is-bad";
          result.textContent = "No nodes online right now. Be the first: finish the steps above and refresh.";
        }
      })
      .catch(function () {
        result.className = "result is-bad";
        result.textContent = "Couldn't reach the network just now. Check your connection and try again.";
      });
  });

  /* PWA install prompt (Chrome/Android + desktop) */
  var deferred = null;
  var installBtn = document.querySelector(".install-btn");
  window.addEventListener("beforeinstallprompt", function (event) {
    event.preventDefault();
    deferred = event;
    if (installBtn) installBtn.hidden = false;
  });
  if (installBtn) {
    installBtn.addEventListener("click", function () {
      if (!deferred) return;
      deferred.prompt();
      deferred.userChoice.then(function () {
        deferred = null;
        installBtn.hidden = true;
      });
    });
  }
})();
