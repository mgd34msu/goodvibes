import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';

export default defineConfig({
  plugins: [react()],
  server: {
    host: '127.0.0.1',
    port: 4879,
  },
  build: {
    outDir: 'dist',
    emptyOutDir: true,
    sourcemap: true,
    assetsInlineLimit: 0,
    rolldownOptions: {
      output: {
        manualChunks(id: string): string | undefined {
          if (!id.includes('node_modules')) return undefined;
          if (id.includes('/react/') || id.includes('/react-dom/') || id.includes('/scheduler/')) {
            return 'react';
          }
          if (id.includes('/@xterm/')) return 'xterm';
          if (id.includes('/highlight.js/')) return 'highlight';
          if (id.includes('/jsqr/')) return 'qr-decoder';
          if (id.includes('/lucide-react/')) return 'icons';
          if (
            id.includes('/react-markdown/')
            || id.includes('/remark-')
            || id.includes('/mdast-')
            || id.includes('/micromark')
            || id.includes('/hast-')
            || id.includes('/unified/')
            || id.includes('/unist-')
            || id.includes('/vfile/')
          ) {
            return 'markdown';
          }
          return 'vendor';
        },
      },
    },
  },
});
