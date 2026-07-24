import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { defineConfig } from 'vitest/config'

const __dirname = path.dirname(fileURLToPath(import.meta.url))

export default defineConfig({
  root: __dirname,
  define: {
    'process.env.NODE_ENV': JSON.stringify('production'),
  },
  // Classic JSX transform -> React.createElement, satisfied at runtime by the
  // host-injected React obtained via hostReact() (see host-react.ts). This
  // matches the psm-word-cloud reference plugin and is the safest choice across
  // host React versions. Type-checking still uses the automatic runtime
  // (tsconfig jsx: react-jsx) against @types/react.
  esbuild: {
    jsx: 'transform',
    jsxFactory: 'React.createElement',
    jsxFragment: 'React.Fragment',
  },
  build: {
    emptyOutDir: true,
    minify: false,
    sourcemap: false,
    lib: {
      entry: path.resolve(__dirname, 'index.tsx'),
      formats: ['es'],
      fileName: () => 'index.mjs',
    },
    rollupOptions: {
      // Defense-in-depth: the SDK is imported type-only (erased) and React is
      // injected by the host, so neither should ever appear as a runtime import
      // in the bundle. Externalize anyway so an accidental value import fails
      // loudly instead of bundling a second React copy.
      external: ['react', 'react-dom', '@pi-session-manager/plugin-sdk'],
    },
  },
  test: {
    environment: 'node',
    include: ['__tests__/**/*.test.ts'],
  },
})
