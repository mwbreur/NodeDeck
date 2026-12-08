import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';

describe('toolchain', () => {
  it('package.json is valid and wires lint + test scripts', () => {
    const pkg = JSON.parse(
      readFileSync(new URL('../package.json', import.meta.url), 'utf8')
    );
    expect(pkg.name).toBe('nodedeck');
    expect(pkg.scripts.lint).toContain('eslint');
    expect(pkg.scripts.test).toContain('vitest');
    expect(pkg.devDependencies).toHaveProperty('eslint');
    expect(pkg.devDependencies).toHaveProperty('vitest');
  });
});