import { defineConfig } from "vite";
import { verifyFrontend } from "./scripts/verify-frontend.mjs";

export default defineConfig({
  clearScreen: false,
  plugins: [verifyFrontend()],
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
