import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";
import { fileURLToPath, URL } from "node:url";
import { ROUGHDRAFT_DEFAULT_API_PORT } from "../server/defaults.mjs";

export default defineConfig(() => {
  const apiPort = process.env.API_PORT || ROUGHDRAFT_DEFAULT_API_PORT;

  return {
    plugins: [tailwindcss(), react()],
    resolve: {
      alias: {
        "@": fileURLToPath(new URL("./src", import.meta.url)),
      },
    },
    build: {
      outDir: "dist",
      chunkSizeWarningLimit: 1000,
    },
    server: {
      proxy: {
        "/api": { target: `http://localhost:${apiPort}`, ws: true },
      },
    },
  };
});
