import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";
import { kernelProxy } from "./kernel-proxy.ts";

const kernelUrl = process.env.KEEL_KERNEL_URL ?? "http://127.0.0.1:4318";

export default defineConfig({
  plugins: [react(), tailwindcss()],
  server: {
    port: 5173,
    strictPort: true,
    proxy: {
      "/api": kernelProxy(kernelUrl),
    },
  },
  preview: {
    port: 4173,
    proxy: {
      "/api": kernelProxy(kernelUrl),
    },
  },
});
