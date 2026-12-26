import { fileURLToPath } from "node:url";
import { defineConfig, mergeConfig, type Plugin } from "vite";
import fixtures from "./vite.fixtures.config.ts";

// The made-up version as one HTML file, for looking at where the project can't be installed: `bun run build:copy`, then
// open dist/copy/index.html. Nothing is loaded from outside it and nothing is sent. A file on a disk has no server to
// answer /today, so pages are after the #: index.html?data=empty&theme=muted&look=dark#/today.
const at = (p: string) => fileURLToPath(new URL(p, import.meta.url));
const ROUTER = "\0copy-router";

/** The app's router, with its addresses after the #. */
const hashRouter: Plugin = {
  name: "copy-router",
  enforce: "pre",
  async resolveId(id, from) {
    if (id === "react-router" && from?.endsWith("/web/src/ui/App.tsx")) return ROUTER;
    if (id === "react-router" && from === ROUTER) return this.resolve(id, at("./web/src/ui/App.tsx"), { skipSelf: true });
    return null;
  },
  load: (id) => (id === ROUTER ? `export * from "react-router";\nexport { HashRouter as BrowserRouter } from "react-router";` : null),
  // A file has no web address of its own to show on "Connect".
  transform: (code, id) => (id.endsWith("/web/src/ui/components/agents/Connect.tsx") ? code.replace("location.origin", '"https://tradespace.example"') : null),
};

/** The script and the styles go inside the page. */
const oneFile: Plugin = {
  name: "copy-one-file",
  enforce: "post",
  // After Vite's own last pass over the script.
  generateBundle: {
    order: "post",
    handler(_, bundle) {
      const page = bundle["index.html"];
      if (page?.type !== "asset") throw new Error("no index.html in the build");
      let html = String(page.source);
      // One file has no icon or manifest beside it.
      html = html.replace(/\s*<link rel="(?:icon|manifest)"[^>]*>/g, "");
      for (const [name, file] of Object.entries(bundle)) {
        if (name === "index.html") continue;
        if (file.type === "chunk") html = html.replace(/<script type="module"[^>]*src="[^"]*"[^>]*><\/script>/, () => `<script type="module">${file.code.replace(/<\/script/gi, "<\\/script")}</script>`);
        else if (name.endsWith(".css")) html = html.replace(/<link rel="stylesheet"[^>]*>/, () => `<style>${String(file.source)}</style>`);
        else throw new Error(`${name} is not inside the page`);
        delete bundle[name];
      }
      if (/<script[^>]+src=|<link rel="(?:stylesheet|modulepreload)"/.test(html)) throw new Error("the page still loads a file");
      page.source = html;
    },
  },
};

export default mergeConfig(
  fixtures,
  defineConfig({
    base: "./",
    plugins: [hashRouter, oneFile],
    build: {
      outDir: at("./dist/copy"),
      emptyOutDir: true,
      assetsInlineLimit: () => true,
      cssCodeSplit: false,
      modulePreload: false,
      chunkSizeWarningLimit: 10_000,
      rollupOptions: { output: { inlineDynamicImports: true } },
    },
  }),
);
