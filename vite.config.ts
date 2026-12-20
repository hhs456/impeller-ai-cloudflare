import { env } from "node:process";
import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import { VitePWA } from "vite-plugin-pwa";

export default defineConfig(({ mode }) => {
  const isNative = mode === "native" || Boolean(env.TAURI_ENV_PLATFORM);

  return {
    clearScreen: false,
    server: {
      ...(isNative ? {
        host: env.TAURI_DEV_HOST || false,
        port: 5173,
        strictPort: true,
        watch: { ignored: ["**/src-tauri/**"] }
      } : {}),
      proxy: {
        "/api": { target: "http://127.0.0.1:8787", changeOrigin: true }
      }
    },
    preview: {
      proxy: {
        "/api": { target: "http://127.0.0.1:8787", changeOrigin: true }
      }
    },
    plugins: [
      react(),
      ...(!isNative ? [
        VitePWA({
          registerType: "autoUpdate",
          includeAssets: ["icon.svg", "icon-180.png", "icon-192.png", "icon-512.png", "icon-maskable-512.png"],
          manifest: {
            id: "/",
            name: "Impeller AI",
            short_name: "Impeller AI",
            description: "私人 Markdown 工作區與 AI 對話：寫下、檢索、生成、再寫回。",
            lang: "zh-Hant",
            theme_color: "#0a100e",
            background_color: "#0a100e",
            display: "standalone",
            start_url: "/",
            scope: "/",
            icons: [
              { src: "/icon-192.png", sizes: "192x192", type: "image/png", purpose: "any" },
              { src: "/icon-512.png", sizes: "512x512", type: "image/png", purpose: "any" },
              { src: "/icon-maskable-512.png", sizes: "512x512", type: "image/png", purpose: "maskable" }
            ]
          },
          workbox: {
            globPatterns: ["**/*.{js,css,html,svg,json,webmanifest}"],
            navigateFallbackDenylist: [/^\/api\//],
            cleanupOutdatedCaches: true,
            runtimeCaching: [
              {
                urlPattern: ({ request }) => request.destination === "font",
                handler: "CacheFirst",
                options: {
                  cacheName: "impeller-fonts",
                  expiration: { maxEntries: 24, maxAgeSeconds: 60 * 60 * 24 * 365 },
                  cacheableResponse: { statuses: [0, 200] }
                }
              }
            ]
          }
        })
      ] : [])
    ],
    build: {
      outDir: "dist",
      sourcemap: true,
      ...(env.TAURI_ENV_PLATFORM === "windows" ? { target: "chrome105" } : {}),
      rollupOptions: {
        output: {
          manualChunks(id) {
            if (!id.includes("node_modules")) return;
            if (/node_modules[\\/](react|react-dom|scheduler)[\\/]/.test(id)) return "react";
            if (/node_modules[\\/](react-markdown|remark-|micromark|mdast-|hast-|unified|vfile|bail|trough|comma-separated-tokens|space-separated-tokens|property-information|decode-named-character-reference|character-entities|escape-string-regexp|html-url-attributes|parse5|ccount|longest-streak|zwitch|devlop|is-plain-obj|unist-)/.test(id)) return "markdown";
          }
        }
      },
      chunkSizeWarningLimit: 420
    }
  };
});
