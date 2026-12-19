import { defineConfig } from "vite";

export default defineConfig({
  plugins: [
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
