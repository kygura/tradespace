import { fileURLToPath } from "node:url";
import { defineConfig, mergeConfig } from "vite";
import base from "./vite.config.ts";

// A copy of the desk that needs no server: made-up data, every write refused. Run it with `bun run dev:fixtures` and
// add ?data=empty, slow, failed, blip or long to the address. It is never part of the production build, which uses
// vite.config.ts and never sees web/fixtures/.
const at = (p: string) => fileURLToPath(new URL(p, import.meta.url));

export default mergeConfig(
  base,
  defineConfig({
    plugins: [
      {
        name: "fixtures-entry",
        transformIndexHtml: { order: "pre", handler: (html) => html.replace("/src/main.tsx", "/fixtures/main.ts") },
      },
    ],
    server: { proxy: {} },
    build: { outDir: at("./dist/fixtures"), emptyOutDir: true },
  }),
);
