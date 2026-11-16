import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";

// The desk's frontend lives in web/ and builds into vercel-static/, which Vercel serves next to the /api function.
// Locally: bun run journal (the API on 8787) plus bun run dev:web (this, proxying /api to it).
export default defineConfig({
  root: "web",
  plugins: [react(), tailwindcss()],
  build: { outDir: "../vercel-static", emptyOutDir: true },
  server: {
    proxy: {
      "/api": { target: "http://127.0.0.1:8787", changeOrigin: false },
    },
  },
});
