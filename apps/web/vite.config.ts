import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';

export default defineConfig({
  // The page finds its files next to it, so that it also opens under an address with a path.
  base: './',
  plugins: [react()],
  server: {
    host: '127.0.0.1',
    port: 4879,
  },
  build: {
    outDir: 'dist',
    emptyOutDir: true,
    sourcemap: true,
    target: 'es2022',
    assetsInlineLimit: 0,
    rolldownOptions: {
      output: {
        codeSplitting: {
          groups: [
            {
              name: 'react',
              priority: 50,
              test: /[\\/]node_modules[\\/](?:react|react-dom|scheduler)[\\/]/,
            },
            {
              name: 'xterm',
              priority: 40,
              test: /[\\/]node_modules[\\/]@xterm[\\/]/,
            },
            {
              name: 'highlight-core',
              priority: 40,
              test: /[\\/]node_modules[\\/]highlight\.js[\\/](?:lib|es)[\\/]core\.js/,
            },
            {
              name: 'qr-decoder',
              priority: 40,
              test: /[\\/]node_modules[\\/]jsqr[\\/]/,
            },
            {
              name: 'markdown',
              priority: 30,
              test: /[\\/]node_modules[\\/](?:react-markdown|remark-|mdast-|micromark|hast-|unified|unist-|vfile)/,
            },
          ],
        },
      },
    },
  },
});
