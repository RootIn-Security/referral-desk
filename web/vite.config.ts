import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

export default defineConfig({
  plugins: [react()],
  // Inlined files would be blocked by the content security policy.
  server: { proxy: { "/api": "http://localhost:8080" } },
  build: { outDir: "../dist", emptyOutDir: true, assetsInlineLimit: 0 },
});
