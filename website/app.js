(function () {
  document.documentElement.classList.add("js");

  function detectPlatform() {
    const raw =
      (navigator.userAgentData && navigator.userAgentData.platform) ||
      navigator.platform ||
      navigator.userAgent ||
      "";
    const value = raw.toLowerCase();
    if (value.includes("linux") || value.includes("ubuntu")) return "linux";
    if (value.includes("win")) return "windows";
    return null;
  }

  function formatSize(bytes) {
    if (typeof bytes !== "number" || bytes <= 0) return "size unavailable";
    return (bytes / 1048576).toFixed(1) + " MB";
  }

  function prefixFor(key) {
    return key === "windows" ? "win" : key;
  }

  function bindPlatform(key, data) {
    if (!data || !data.file) return;
    const prefix = prefixFor(key);
    const meta = document.getElementById(prefix + "-meta");
    const sha = document.getElementById(prefix + "-sha");
    const btn = document.getElementById(prefix + "-btn");
    if (!meta || !btn) return;

    meta.textContent =
      data.file +
      " / " +
      formatSize(data.size_bytes) +
      " / built " +
      (data.built_at || "unknown");
    if (sha) sha.textContent = data.sha256 || "unavailable";

    btn.href = "/downloads/" + encodeURIComponent(data.file);
    btn.setAttribute("download", data.file);
    btn.textContent = key === "windows" ? "Download for Windows" : "Download for Ubuntu";

    if (key === "linux") {
      const install = document.getElementById("linux-install");
      if (install) {
        const extractDir = data.file.replace(/\.tar\.gz$/, "");
        install.textContent =
          "tar -xzf " + data.file + "\n" +
          "cd " + extractDir + "\n" +
          "./install.sh\n" +
          "racon";
      }

      if (data.deb && data.deb.file) {
        const wrap = document.getElementById("linux-deb-wrap");
        const link = document.getElementById("linux-deb");
        if (wrap && link) {
          link.href = "/downloads/" + encodeURIComponent(data.deb.file);
          link.setAttribute("download", data.deb.file);
          link.textContent = data.deb.file;
          wrap.hidden = false;
        }
      }
    }
  }

  function bindDesktopDownloads(desktop) {
    if (!desktop || typeof desktop !== "object") return false;
    const win = desktop.windows;
    if (win && win.file) {
      const meta = document.getElementById("win-meta");
      const sha = document.getElementById("win-sha");
      const btn = document.getElementById("win-btn");
      if (meta) {
        meta.textContent =
          win.file +
          " / " +
          formatSize(win.size_bytes) +
          " / built " +
          (win.built_at || "unknown");
      }
      if (sha) sha.textContent = win.sha256 || "unavailable";
      if (btn) {
        btn.href = "/downloads/" + encodeURIComponent(win.file);
        btn.setAttribute("download", win.file);
        btn.textContent = "Download for Windows";
      }
    }

    const linux = desktop.linux;
    if (linux && typeof linux === "object") {
      const deb = linux.deb || (linux.file ? linux : null);
      if (deb && deb.file) {
        const meta = document.getElementById("linux-meta");
        const sha = document.getElementById("linux-sha");
        const btn = document.getElementById("linux-btn");
        if (meta) {
          meta.textContent =
            deb.file +
            " / " +
            formatSize(deb.size_bytes) +
            " / built " +
            (deb.built_at || "unknown");
        }
        if (sha) sha.textContent = deb.sha256 || "unavailable";
        if (btn) {
          btn.href = "/downloads/" + encodeURIComponent(deb.file);
          btn.setAttribute("download", deb.file);
          btn.textContent = "Download .deb for Ubuntu";
        }
        const install = document.getElementById("linux-install");
        if (install) {
          install.textContent =
            "sudo apt install ./" + deb.file + "\n" +
            "racon-desktop";
        }
      }
      const appimage = linux.appimage;
      if (appimage && appimage.file) {
        const wrap = document.getElementById("linux-appimage-wrap");
        const link = document.getElementById("linux-appimage");
        if (wrap && link) {
          link.href = "/downloads/" + encodeURIComponent(appimage.file);
          link.setAttribute("download", appimage.file);
          link.textContent = appimage.file + " (" + formatSize(appimage.size_bytes) + ")";
          wrap.hidden = false;
        }
      }
    }
    return true;
  }

  function markRecommended(key) {
    const prefix = prefixFor(key);
    const card = document.getElementById(prefix + "-card");
    const badge = document.getElementById(prefix + "-badge");
    if (card) card.classList.add("recommended");
    if (badge) badge.textContent = "recommended for this PC";
  }

  function bindCopyButtons() {
    document.querySelectorAll(".copy-btn").forEach(function (button) {
      button.addEventListener("click", async function () {
        const targetId = button.getAttribute("data-copy-target");
        const target = targetId ? document.getElementById(targetId) : null;
        if (!target) return;
        const text = target.textContent || "";
        try {
          await navigator.clipboard.writeText(text);
          const previous = button.textContent;
          button.textContent = "Copied";
          setTimeout(function () {
            button.textContent = previous;
          }, 1600);
        } catch (error) {
          button.textContent = "Select and copy";
          setTimeout(function () {
            button.textContent = "Copy";
          }, 1800);
        }
      });
    });
  }

  function bindNavigation() {
    const toggle = document.getElementById("nav-toggle");
    const nav = document.getElementById("site-nav");
    if (!toggle || !nav) return;
    toggle.addEventListener("click", function () {
      const open = nav.classList.toggle("open");
      toggle.setAttribute("aria-expanded", open ? "true" : "false");
    });
    nav.addEventListener("click", function (event) {
      if (event.target && event.target.tagName === "A") {
        nav.classList.remove("open");
        toggle.setAttribute("aria-expanded", "false");
      }
    });
  }

  async function loadHealth() {
    const health = document.getElementById("health");
    if (!health) return;
    try {
      const res = await fetch("/health", { cache: "no-store" });
      if (!res.ok) throw new Error(String(res.status));
      const data = await res.json();
      health.classList.add("ok");
      health.textContent =
        "Gateway online, model " +
        (data.model || "ready") +
        ", checked " +
        new Date().toLocaleTimeString();
    } catch (error) {
      health.classList.add("down");
      health.textContent = "Gateway offline. The host PC or the tunnel is not running.";
    }
  }

  async function loadDownloads() {
    try {
      const res = await fetch("/downloads/manifest.json", { cache: "no-store" });
      if (!res.ok) throw new Error(String(res.status));
      const manifest = await res.json();

      let hasDesktop = false;
      if (manifest.desktop) {
        hasDesktop = bindDesktopDownloads(manifest.desktop);
      }

      const platforms =
        manifest.platforms && typeof manifest.platforms === "object"
          ? manifest.platforms
          : {
              windows: {
                file: manifest.file,
                size_bytes: manifest.size_bytes,
                sha256: manifest.sha256,
                built_at: manifest.built_at,
              },
            };

      if (!hasDesktop) {
        Object.keys(platforms).forEach(function (key) {
          bindPlatform(key, platforms[key]);
        });
      }

      const detected = detectPlatform();
      if (detected && (hasDesktop || platforms[detected])) markRecommended(detected);
    } catch (error) {
      ["win", "linux"].forEach(function (prefix) {
        const meta = document.getElementById(prefix + "-meta");
        const sha = document.getElementById(prefix + "-sha");
        if (meta) meta.textContent = "Download metadata unavailable.";
        if (sha) sha.textContent = "unavailable";
      });
    }
  }

  bindNavigation();
  bindCopyButtons();
  loadHealth();
  loadDownloads();
})();
