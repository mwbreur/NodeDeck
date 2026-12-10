import { describe, expect, it } from 'vitest';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { spawn } from 'node:child_process';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

describe('runtime bootstrap contracts', () => {
  // Issue #15 split the monolith into server modules; contracts now live in
  // the module that owns each concern.
  async function readServerModules(...names) {
    return Promise.all(names.map((name) => readFile(new URL('../server/' + name, import.meta.url), 'utf8')));
  }

  it('documents stable service identifiers and HTTP(S)-only endpoints', async () => {
    const [servicesModule, storeModule] = await readServerModules('services.js', 'store.js');
    expect(servicesModule).toContain('Invalid service id');
    expect(servicesModule).toContain("['http:', 'https:']");
    expect(servicesModule).toContain('Duplicate service id');
    expect(storeModule).toContain('MAX_HISTORY_PER_SERVICE');
  });

  // Issue #17 adds backup/restore write ops; service configuration stays
  // file-based, so the guidance message names the allowed surface.
  it('limits the bootstrap API to reads plus backup/restore operations', async () => {
    const [apiModule] = await readServerModules('api.js');
    expect(apiModule).toContain('backup/restore operations');
    expect(apiModule).toContain("req.method === 'GET' && parsed.pathname === '/api/v1/health'");
  });

  it('serves only public dashboard assets and implements HEAD without a body', async () => {
    const port = await new Promise((resolve, reject) => {
      const probe = createServer();
      probe.once('error', reject);
      probe.listen(0, '127.0.0.1', () => {
        const selected = probe.address().port;
        probe.close((error) => error ? reject(error) : resolve(selected));
      });
    });
    const dataDir = await mkdtemp(join(tmpdir(), 'nodedeck-runtime-'));
    const child = spawn(process.execPath, [fileURLToPath(new URL('../server/index.js', import.meta.url))], {
      env: {
        ...process.env,
        HOST: '127.0.0.1',
        PORT: String(port),
        NODEDECK_DATA_DIR: dataDir,
        NODEDECK_SERVICES_FILE: join(dataDir, 'services.json')
      },
      stdio: 'ignore'
    });
    const base = `http://127.0.0.1:${port}`;
    try {
      let ready = false;
      for (let attempt = 0; attempt < 50; attempt += 1) {
        try {
          const response = await fetch(base + '/api/v1/health');
          if (response.ok) { ready = true; break; }
        } catch {
          // The server may still be starting; retry until the readiness deadline.
        }
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
      expect(ready).toBe(true);
      expect((await fetch(base + '/')).status).toBe(200);
      expect((await fetch(base + '/app.js')).status).toBe(200);
      for (const asset of ['/alerts.js', '/reports.js', '/sw.js', '/manifest.webmanifest']) {
        expect((await fetch(base + asset)).status).toBe(200);
      }
      const manifest = await fetch(base + '/manifest.webmanifest');
      expect(manifest.headers.get('content-type')).toContain('application/manifest+json');
      for (const path of ['/server/index.js', '/package.json', '/.gitignore', '/config/services.json', '/data/history.json', '/docs/DOCKER_SETUP.md', '/tests/runtime.test.js']) {
        expect((await fetch(base + path)).status).toBe(404);
      }
      const head = await fetch(base + '/app.js', { method: 'HEAD' });
      expect(head.status).toBe(200);
      expect(await head.text()).toBe('');
    } finally {
      if (child.exitCode === null) {
        child.kill('SIGTERM');
        await new Promise((resolve) => child.once('exit', resolve));
      }
      await rm(dataDir, { recursive: true, force: true });
    }
  });

});