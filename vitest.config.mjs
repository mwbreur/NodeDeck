import { defineConfig } from 'vitest/config';

// Issue-fix gate config: the repo keeps exploratory git worktrees (wt-*) for
// older fix branches; their stale test copies must not run against current
// code. Defaults (node_modules/dist) stay excluded as well.
export default defineConfig({
  test: {
    exclude: ['**/node_modules/**', 'dist/**', 'wt-*/**']
  }
});
