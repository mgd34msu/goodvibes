import { fileURLToPath } from 'node:url';
import react from '@vitejs/plugin-react';
import { defineConfig, type Plugin } from 'vite';

/** Vite calls a function of its own around each `import()`, with the files that it needs. Here it calls `importPart`. */
const partFiles: Plugin = {
  name: 'goodvibes:part-files',
  apply: 'build',
  enforce: 'pre',
  load: {
    filter: { id: /^\0vite\/preload-helper\.js$/ },
    handler: () => `export { importPart as __vitePreload } from ${JSON.stringify(fileURLToPath(new URL('src/lib/chunk-loader.ts', import.meta.url)))};`,
  },
};

/** The names of all files, for `src/lib/offline-parts.ts`. */
const fileList: Plugin = {
  name: 'goodvibes:file-list',
  apply: 'build',
  enforce: 'post',
  generateBundle(_options, bundle) {
    const files = Object.keys(bundle).filter((name) => /^assets\/.+\.(?!map$)\w+$/.test(name));
    this.emitFile({ type: 'asset', fileName: 'files.json', source: JSON.stringify(files) });
  },
};

export default defineConfig({
  // The page finds its files next to it, so that it also opens under an address with a path.
  base: './',
  plugins: [partFiles, react(), fileList],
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
    // Vite leaves a part that needs no other file without a list
    modulePreload: { resolveDependencies: (part, needed) => (needed.length > 0 ? needed : [part]) },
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
            // What every page needs at once. In fifty small files it would take longer to come, and pack worse.
            {
              name: 'start',
              priority: 20,
              tags: ['$initial'],
              test: /[\\/](?:apps[\\/]web[\\/]src[\\/](?:app|components|lib)|packages[\\/][\w-]+[\\/]src|node_modules[\\/]lucide-react)[\\/]/,
              includeDependenciesRecursively: false,
            },
            // The first chat needs a hundred more, most of them smaller than the request for them. Those that several pages share come together.
            {
              name: 'icons',
              priority: 15,
              minShareCount: 2,
              test: /[\\/]node_modules[\\/]lucide-react[\\/]/,
            },
            {
              name: 'shared',
              priority: 10,
              minShareCount: 3,
              maxModuleSize: 4_000,
              test: /[\\/](?:apps[\\/]web|packages[\\/][\w-]+)[\\/]src[\\/]/,
            },
          ],
        },
      },
    },
  },
});
