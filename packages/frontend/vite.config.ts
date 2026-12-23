import path from "path"
import { randomUUID } from "node:crypto"
import react from "@vitejs/plugin-react"
import { defineConfig } from "vite"
import { visualizer } from 'rollup-plugin-visualizer';

export default defineConfig(({ command }) => {
  const buildId = randomUUID();
  return {
  define: {
    __APP_BUILD_ID__: JSON.stringify(buildId),
    __APP_VERSION_CHECK_ENABLED__: JSON.stringify(command === 'build'),
  },
  plugins: [
    react(),
    visualizer({ filename: 'bundle-stats.json', template: "raw-data", gzipSize: true }),
    {
      name: 'app-version',
      generateBundle() {
        this.emitFile({ type: 'asset', fileName: 'version.json', source: JSON.stringify({ id: buildId }) });
      },
    },
  ],
  server: {
    proxy: {
      '/api': {
        target: 'http://localhost:3001',
        changeOrigin: true,
      },
    },
  },
  resolve: {
    alias: {
      "@": path.resolve(__dirname, "./src"),
    },
  },
  build: {
    chunkSizeWarningLimit: 600,
    rollupOptions: {
      output: {
        manualChunks(id) {
          if (id.includes('node_modules')) {
            return 'vendor';
          }
        }
      }
    }
  }
}});
