import { defineConfig } from "vite";

export default defineConfig({
  clearScreen: false,
  build: {
    rolldownOptions: {
      input: ["index.html", "simulator-3d.html"],
    },
  },
  server: {
    host: "127.0.0.1",
    port: 1420,
    strictPort: true,
    watch: {
      ignored: ["**/src-tauri/**"],
    },
  },
});
