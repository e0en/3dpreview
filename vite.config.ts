import { defineConfig } from "vite";

export default defineConfig({
  worker: {
    format: "es",
    // The STEP binding policy in public/_headers applies only to this entry.
    rolldownOptions: {
      output: { entryFileNames: "assets/worker-slicer-[hash].js" },
    },
  },
});
