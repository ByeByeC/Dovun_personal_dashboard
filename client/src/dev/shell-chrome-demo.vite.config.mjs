import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';

const root = fileURLToPath(new URL('../..', import.meta.url));

export default defineConfig({
  root,
  plugins: [
    react(),
    tailwindcss(),
    {
      name: 'shell-chrome-demo-at-root',
      configureServer(server) {
        server.middlewares.use((req, _res, next) => {
          const url = req.url ?? '';
          if (url === '/' || url.startsWith('/?') || url === '/index.html') req.url = '/shell-chrome-demo.html';
          next();
        });
      },
    },
  ],
  resolve: { alias: { '@': path.resolve(root, 'src') } },
  server: { host: '127.0.0.1', port: 5198, strictPort: true },
});
