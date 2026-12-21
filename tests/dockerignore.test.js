/**
 * Regression test for #77: Dockerfile's `COPY . .` bakes agent/config.json
 * (real pairing token + integration API keys) and models/ (multi-GB GGUF
 * files from setup-integrated-llm.sh) into images. .dockerignore must exclude
 * both, while example config files keep shipping.
 */
import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';

const ROOT = path.resolve(new URL('.', import.meta.url).pathname, '..');
const lines = fs.readFileSync(path.join(ROOT, '.dockerignore'), 'utf8')
  .split('\n')
  .map((l) => l.trim())
  .filter(Boolean);

function excludedBy(p) {
  return lines.some((l) => (l === p || (l.endsWith('/') && p.startsWith(l))));
}

describe('.dockerignore (#77)', () => {
  it('excludes agent/config.json (pairing token + integration keys)', () => {
    expect(excludedBy('agent/config.json')).toBe(true);
  });
  it('excludes models/ (multi-GB GGUF files)', () => {
    expect(lines).toContain('models/');
    expect(excludedBy('models/llama.gguf')).toBe(true);
  });
  it('keeps agent/config.example.json shipped (examples must not be excluded)', () => {
    expect(excludedBy('agent/config.example.json')).toBe(false);
  });
});