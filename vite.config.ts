import { env } from "node:process";
import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

export default defineConfig(() => {
  return {
    clearScreen: false,
    server: {
      host: env.TAURI_DEV_HOST || false,
      port: 5173,
      strictPort: true,
      watch: { ignored: ["**/src-tauri/**"] }
    },
    plugins: [react()],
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
