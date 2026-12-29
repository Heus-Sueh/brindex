import { defineConfig } from 'vite-plus';

export default defineConfig({
  pack: {
    entry: {
      server: 'src/server.ts',
    },
    format: ['esm'],
    fixedExtension: false,
    dts: false,
    platform: 'node',
    outDir: 'dist',
    sourcemap: true,
    clean: true,
  },
  fmt: {
    singleQuote: true,
    semi: true,
    ignorePatterns: [
      'dist/**',
      'public/**',
      'test-artifacts/**',
      'docs/aiostreams-config-exemplo.json',
    ],
  },
  lint: {
    options: {
      typeAware: true,
      typeCheck: true,
    },
    ignorePatterns: ['dist/**', 'public/**', 'tests/**', 'test-artifacts/**'],
  },
  test: {
    include: ['tests/unit/**/*.test.ts'],
    environment: 'node',
  },
});
