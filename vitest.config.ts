import { defineConfig, mergeConfig } from 'vitest/config';
import viteConfig from './vite.config';

export default defineConfig((env) =>
  mergeConfig(
    viteConfig(env),
    defineConfig({
      test: {
        testTimeout: 15_000,
        exclude: ['**/node_modules/**', '**/dist/**', 'e2e/**'],
        projects: [
          {
            extends: true,
            test: {
              name: 'unit',
              exclude: [
                '**/node_modules/**',
                '**/dist/**',
                'e2e/**',
                'src/__tests__/appSecretStartup.test.ts',
              ],
              sequence: {
                groupOrder: 0,
              },
            },
          },
          {
            extends: true,
            test: {
              name: 'startup',
              include: ['src/__tests__/appSecretStartup.test.ts'],
              pool: 'forks',
              sequence: {
                groupOrder: 1,
                concurrent: false,
              },
            },
          },
        ],
      },
    })
  )
);
