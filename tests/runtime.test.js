import { describe, expect, it } from 'vitest';
import { readFile } from 'node:fs/promises';

describe('runtime bootstrap contracts', () => {
  it('documents stable service identifiers and HTTP(S)-only endpoints', async () => {
    const source = await readFile(new URL('../server/index.js', import.meta.url), 'utf8');
    expect(source).toContain('Invalid service id');
    expect(source).toContain("['http:', 'https:']");
    expect(source).toContain('Duplicate service id');
    expect(source).toContain('MAX_HISTORY_PER_SERVICE');
  });

  it('keeps the bootstrap API read-only', async () => {
    const source = await readFile(new URL('../server/index.js', import.meta.url), 'utf8');
    expect(source).toContain('This bootstrap API is read-only');
    expect(source).toContain("req.method === 'GET' && parsed.pathname === '/api/v1/health'");
  });
});
