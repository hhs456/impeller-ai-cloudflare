import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

export default defineConfig({
  root: "src/public-site",
  publicDir: false,
  plugins: [react()],
  build: {
    outDir: "../../dist-public",
    emptyOutDir: true,
    sourcemap: false
  }
});
