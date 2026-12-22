import { defineConfig } from "vite";

export default defineConfig({
  plugins: [
    {
      name: "preload-demo-slicer",
      apply: "build",
      transformIndexHtml: {
        order: "post",
        handler(_, { bundle }) {
          const assets = Object.keys(bundle!)
            .filter((file) =>
              /^assets\/(?:(?:worker-slicer|core|slice|rolldown-runtime)-.+\.js|manifold-.+\.wasm)$/.test(
                file,
              ),
            )
            .map((file) => "/" + file);
          return [
            {
              tag: "script",
              attrs: {
                async: true,
                src: "/preload-demo.js",
                "data-assets": assets.join(" "),
              },
              injectTo: "head",
            },
          ];
        },
      },
    },
    {
      name: "paint-startup-before-styles",
      apply: "build",
      transformIndexHtml: {
        order: "post",
        handler(html) {
          // The bundled stylesheet in the head would block the inline loader.
          return html.replace(
            /(<link rel="stylesheet"[^>]*>)([\s\S]*?)(<noscript>)/,
            "$2$1\n    $3",
          );
        },
      },
    },
  ],
  worker: {
    format: "es",
    // The STEP binding policy in public/_headers applies only to this entry.
    rolldownOptions: {
      output: { entryFileNames: "assets/worker-slicer-[hash].js" },
    },
  },
});
