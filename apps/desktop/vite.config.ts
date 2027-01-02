import { copyFileSync, existsSync, statSync } from "node:fs";
import { spawn } from "node:child_process";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { defineConfig, type Plugin } from "vite";
import react from "@vitejs/plugin-react";

const rootDir = dirname(fileURLToPath(import.meta.url));

function devBridgePlugin(): Plugin {
  return {
    name: "racon-dev-bridge",
    configureServer(server) {
      server.middlewares.use("/__dev_bridge/", (req, res, next) => {
        if (req.method !== "POST") return next();
        const action = decodeURIComponent(String(req.url || "").split("?")[0].replace(/^\/+/, ""));
        if (!action) {
          res.statusCode = 400;
          res.end(JSON.stringify({ ok: false, error: "Missing bridge action" }));
          return;
        }

        let body = "";
        req.on("data", chunk => {
          body += String(chunk);
        });
        req.on("end", () => {
          const bridgeSrc = resolve(rootDir, "bridge", "racon_bridge.mjs");
          const stagedBridge = resolve(rootDir, "src-tauri", "resources", "racon_bridge.mjs");
          if (!existsSync(stagedBridge)) {
            res.statusCode = 503;
            res.end(JSON.stringify({ ok: false, error: "Runtime not staged yet" }));
            return;
          }
          try {
            if (existsSync(bridgeSrc) && statSync(bridgeSrc).mtimeMs > statSync(stagedBridge).mtimeMs) {
              copyFileSync(bridgeSrc, stagedBridge);
            }
          } catch {
            /* best effort sync */
          }

          const child = spawn(process.execPath, [stagedBridge, action], {
            shell: false,
            windowsHide: true,
            env: { ...process.env, NO_COLOR: "1", RACON_DESKTOP: "1" },
            stdio: ["pipe", "pipe", "pipe"],
          });

          const events: unknown[] = [];
          let finalResult: { ok?: boolean; data?: unknown; error?: string } | null = null;
          let buf = "";

          child.stdout.on("data", chunk => {
            buf += String(chunk);
            const lines = buf.split(/\r?\n/);
            buf = lines.pop() || "";
            for (const raw of lines) {
              const line = raw.trim();
              if (!line) continue;
              try {
                const parsed = JSON.parse(line);
                if (parsed?.type === "result") {
                  finalResult = parsed;
                } else {
                  events.push(parsed);
                }
              } catch {
                /* ignore non-json log */
              }
            }
          });

          let stderr = "";
          child.stderr.on("data", chunk => {
            stderr += String(chunk);
          });

          child.on("close", () => {
            if (buf.trim()) {
              try {
                const parsed = JSON.parse(buf.trim());
                if (parsed?.type === "result") finalResult = parsed;
              } catch {
                /* ignore */
              }
            }
            res.setHeader("Content-Type", "application/json");
            if (finalResult) {
              res.statusCode = 200;
              res.end(JSON.stringify({ ...finalResult, events }));
            } else {
              res.statusCode = 500;
              res.end(
                JSON.stringify({
                  ok: false,
                  error: stderr.trim() || `Bridge exited without result for ${action}`,
                })
              );
            }
          });

          child.on("error", err => {
            res.statusCode = 500;
            res.setHeader("Content-Type", "application/json");
            res.end(JSON.stringify({ ok: false, error: err.message }));
          });

          child.stdin.write(body || "{}");
          child.stdin.end();
        });
      });
    },
  };
}

// https://vitejs.dev/config/
export default defineConfig({
  plugins: [react(), devBridgePlugin()],
  clearScreen: false,
  server: {
    port: 1420,
    strictPort: true,
    host: "127.0.0.1",
    watch: {
      ignored: ["**/src-tauri/**", "**/bridge/**"],
    },
  },
  envPrefix: ["VITE_", "TAURI_"],
  build: {
    target: "esnext",
    minify: !process.env.TAURI_DEBUG ? "esbuild" : false,
    sourcemap: !!process.env.TAURI_DEBUG,
  },
});
