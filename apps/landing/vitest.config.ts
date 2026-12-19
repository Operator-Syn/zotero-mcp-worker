import viteReact from '@vitejs/plugin-react';
import { defineConfig } from 'vitest/config';

// Plain node, not workerd: nothing here touches a binding. The page renders to a string and the
// logic modules are pure, so the suite needs no Worker runtime and no DOM.
export default defineConfig({
  resolve: { tsconfigPaths: true },
  plugins: [viteReact()],
  test: { environment: 'node', include: ['tests/**/*.test.{ts,tsx}'] },
});
