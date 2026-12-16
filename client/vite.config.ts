import { fileURLToPath, URL } from 'node:url';
import react from '@vitejs/plugin-react';
import { defineConfig } from 'vitest/config';

// Shared VITE_* variables (e.g. AMap Web JS key) live in the repository root .env.
const envDir = fileURLToPath(new URL('..', import.meta.url));

export default defineConfig(({ mode }) => {
  const rawTarget = process.env.VITE_TARGET ?? (mode === 'mobile' ? 'mobile' : 'web');
  const target = rawTarget === 'mobile' ? 'mobile' : 'web';
  const outDir = target === 'mobile' ? 'dist-mobile' : 'dist-web';
  const apiProxyTarget = process.env.VITE_API_PROXY_TARGET ?? 'http://127.0.0.1:8000';

  return {
    envDir,
    plugins: [react()],
    define: {
      'import.meta.env.VITE_TARGET': JSON.stringify(target),
    },
    resolve: {
      alias: {
        '@': fileURLToPath(new URL('./src', import.meta.url)),
      },
    },
    build: {
      outDir,
      emptyOutDir: true,
    },
    server: {
      host: true,
      port: 5173,
      proxy: {
        '/api': {
          target: apiProxyTarget,
          changeOrigin: true,
        },
        '/health': {
          target: apiProxyTarget,
          changeOrigin: true,
        },
      },
    },
    test: {
      environment: 'node',
      include: ['src/**/*.test.ts', 'src/**/*.test.tsx', 'tests/unit/**/*.test.ts', 'tests/unit/**/*.test.tsx'],
      exclude: ['tests/e2e/**', 'node_modules/**', 'dist/**', 'dist-web/**', 'dist-mobile/**', 'android/**'],
    },
  };
});
