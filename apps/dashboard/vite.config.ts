import { cloudflare } from '@cloudflare/vite-plugin';
import tailwindcss from '@tailwindcss/vite';
import { tanstackStart } from '@tanstack/react-start/plugin/vite';
import viteReact from '@vitejs/plugin-react';
import { defineConfig } from 'vite';

export default defineConfig({
  // 127.0.0.1, not localhost, and a fixed port: the Workers' CORS allow-list (`@zmcp/core`'s dashboard.ts) names
  // exactly http://127.0.0.1:3101, and the session cookie is per host.
  server: { host: '127.0.0.1', port: 3101, strictPort: true },
  resolve: { tsconfigPaths: true },
  plugins: [tailwindcss(), cloudflare({ viteEnvironment: { name: 'ssr' } }), tanstackStart(), viteReact()],
});
