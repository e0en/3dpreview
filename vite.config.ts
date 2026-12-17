import { defineConfig } from "vite";

export default defineConfig({
  build: {
    rolldownOptions: {
      input: ["index.html", "gallery/index.html", "about/index.html"],
    },
  },
  worker: {
    format: "es",
    // The STEP binding policy in public/_headers applies only to this entry.
    rolldownOptions: {
      output: { entryFileNames: "assets/worker-slicer-[hash].js" },
    },
  },
});
