import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { runInThisContext } from 'node:vm';

// integrations.js is a browser IIFE that attaches NodeDeckIntegrations to
// globalThis. The parsers/classifier are pure, so load the source into this
// context and unit-test it without a browser. localStorage is absent here,
// so load()/save() fall back to empty settings.
const src = readFileSync(fileURLToPath(new URL('../integrations.js', import.meta.url)), 'utf8');
runInThisContext(src);
const I = globalThis.NodeDeckIntegrations;

/* ---------- mock fixtures (shape samples from vendor docs) ---------- */

const dockerAllUp = [
  { Names: ['/web'], State: 'running', Health: { Status: 'healthy' } },
  { Names: ['/db'], State: 'running', Health: { Status: 'healthy' } },
];
const dockerSomeStopped = [
  { Names: ['/web'], State: 'running' },
  { Names: ['/db'], State: 'exited' },
];
const dockerUnhealthy = [
  { Names: ['/web'], State: 'running', Health: { Status: 'unhealthy' } },
];
const dockerAllStopped = [{ Names: ['/web'], State: 'exited' }];

const proxmoxAllOnline = { data: [{ type: 'node', node: 'pve1', status: 'online' }, { type: 'node', node: 'pve2', status: 'online' }] };
const proxmoxMixed = { data: [{ type: 'node', node: 'pve1', status: 'online' }, { type: 'node', node: 'pve2', status: 'offline' }] };
const proxmoxNone = { data: [{ type: 'node', node: 'pve1', status: 'offline' }] };

const truenasOk = { hostname: 'nas', version: '24.03' };
const haOk = { message: 'Server running', version: '2024.12.5' };
const adguardOk = { num_domains_blocked: 1234, num_domains_allowed: 500, num_queries: 9000 };
const piholeOk = { domains_blocked: 4321, queries_recent: 12000 };
const jellyfinOk = { ServerName: 'Media', Version: '10.9.7' };
const genericOk = { status: 'degraded', summary: '2 of 3 monitors down', details: [{ label: 'web', value: 'down' }] };

/* ---------- manifest integrity ---------- */

describe('manifest', () => {
  it('has unique ids and every entry has name/statusPath/parse', () => {
    const ids = I.INTEGRATIONS.map((x) => x.id);
    expect(new Set(ids).size).toBe(ids.length);
    for (const x of I.INTEGRATIONS) {
      expect(typeof x.name).toBe('string');
      expect(typeof x.statusPath).toBe('string');
      expect(typeof x.parse).toBe('function');
    }
  });
  it('flags session-auth vendors as agent-only', () => {
    expect(I.byId('synology').requiresAgent).toBe(true);
    expect(I.byId('uptimekuma').requiresAgent).toBe(true);
    expect(I.byId('docker').requiresAgent).toBeUndefined();
  });
});

/* ---------- parsers ---------- */

describe('parseDocker', () => {
  it('all running -> up', () => {
    const r = I.parseDocker(dockerAllUp);
    expect(r.state).toBe('up');
    expect(r.summary).toBe('2/2 containers running');
  });
  it('some stopped -> degraded', () => {
    expect(I.parseDocker(dockerSomeStopped).state).toBe('degraded');
  });
  it('unhealthy -> degraded with attention detail', () => {
    const r = I.parseDocker(dockerUnhealthy);
    expect(r.state).toBe('degraded');
    expect(r.details.some((d) => d.label === 'attention')).toBe(true);
  });
  it('all stopped -> down', () => {
    expect(I.parseDocker(dockerAllStopped).state).toBe('down');
  });
  it('empty list -> up', () => {
    expect(I.parseDocker([]).state).toBe('up');
  });
  it('non-array -> null (unsupported)', () => {
    expect(I.parseDocker({ nope: 1 })).toBeNull();
    expect(I.parseDocker(null)).toBeNull();
  });
});

describe('parseProxmox', () => {
  it('all online -> up', () => {
    expect(I.parseProxmox(proxmoxAllOnline).state).toBe('up');
  });
  it('mixed -> degraded', () => {
    expect(I.parseProxmox(proxmoxMixed).state).toBe('degraded');
  });
  it('none online -> down', () => {
    expect(I.parseProxmox(proxmoxNone).state).toBe('down');
  });
  it('no node entries -> null', () => {
    expect(I.parseProxmox({ data: [{ type: 'pool' }] })).toBeNull();
  });
});

describe('parseTrueNAS', () => {
  it('hostname+version -> up', () => {
    const r = I.parseTrueNAS(truenasOk);
    expect(r.state).toBe('up');
    expect(r.summary).toContain('nas');
  });
  it('junk -> null', () => {
    expect(I.parseTrueNAS({ foo: 'bar' })).toBeNull();
    expect(I.parseTrueNAS([])).toBeNull();
  });
});

describe('parseHomeAssistant', () => {
  it('message+version -> up', () => {
    expect(I.parseHomeAssistant(haOk).state).toBe('up');
  });
  it('junk -> null', () => {
    expect(I.parseHomeAssistant({ hello: 'world' })).toBeNull();
  });
});

describe('parseAdGuard', () => {
  it('stats -> up', () => {
    const r = I.parseAdGuard(adguardOk);
    expect(r.state).toBe('up');
    expect(r.summary).toContain('1234');
  });
  it('junk -> null', () => {
    expect(I.parseAdGuard({})).toBeNull();
  });
});

describe('parsePihole', () => {
  it('summaryRaw shape -> up', () => {
    expect(I.parsePihole(piholeOk).state).toBe('up');
  });
  it('junk -> null', () => {
    expect(I.parsePihole({ status: 'ok' })).toBeNull();
  });
});

describe('parseJellyfin', () => {
  it('ServerName+Version -> up', () => {
    expect(I.parseJellyfin(jellyfinOk).state).toBe('up');
  });
  it('junk -> null', () => {
    expect(I.parseJellyfin({ Id: 'abc' })).toBeNull();
  });
});

describe('parseGeneric', () => {
  it('valid status passes through with details', () => {
    const r = I.parseGeneric(genericOk);
    expect(r.state).toBe('degraded');
    expect(r.summary).toBe('2 of 3 monitors down');
    expect(r.details[0]).toEqual({ label: 'web', value: 'down' });
  });
  it('invalid status -> null', () => {
    expect(I.parseGeneric({ status: 'maybe' })).toBeNull();
    expect(I.parseGeneric(null)).toBeNull();
  });
});

/* ---------- classifier: the blocked/unsupported vs unhealthy distinction ---------- */

describe('classify', () => {
  it('401/403 -> unsupported (credentials)', () => {
    expect(I.classify(401, null, false).state).toBe('unsupported');
    expect(I.classify(403, null, false).state).toBe('unsupported');
  });
  it('404 -> unsupported (wrong URL/version)', () => {
    expect(I.classify(404, null, false).state).toBe('unsupported');
  });
  it('5xx -> down', () => {
    expect(I.classify(500, null, false).state).toBe('down');
    expect(I.classify(502, null, false).state).toBe('down');
  });
  it('network/CORS error -> blocked', () => {
    expect(I.classify(null, new Error('Failed to fetch'), false).state).toBe('blocked');
  });
  it('timeout -> down', () => {
    expect(I.classify(null, null, true).state).toBe('down');
  });
  it('healthy -> null (no classification)', () => {
    expect(I.classify(200, null, false)).toBeNull();
  });
});

/* ---------- probe isolation + routing ---------- */

function fakeFetch(map) {
  return (url) => {
    for (const key of Object.keys(map)) {
      if (url.includes(key)) return Promise.resolve(map[key]);
    }
    return Promise.reject(new Error('Failed to fetch'));
  };
}

describe('probe', () => {
  it('routes agent-only integrations to the agent when agentUrl is set', async () => {
    const settings = I.emptySettings();
    settings.agentUrl = 'http://agent.local:8792';
    const fetchImpl = fakeFetch({ '/status/synology': { status: 200, json: () => Promise.resolve(genericOk) } });
    const r = await I.probe('synology', settings, fetchImpl);
    expect(r.state).toBe('degraded');
  });
  it('agent-only integration without agentUrl -> unsupported', async () => {
    const r = await I.probe('synology', I.emptySettings(), fakeFetch({}));
    expect(r.state).toBe('unsupported');
    expect(r.message).toContain('agent');
  });
  it('missing base URL -> unsupported', async () => {
    const r = await I.probe('docker', I.emptySettings(), fakeFetch({}));
    expect(r.state).toBe('unsupported');
    expect(r.message).toContain('base URL');
  });
  it('unknown integration -> unsupported', async () => {
    const r = await I.probe('nope', I.emptySettings(), fakeFetch({}));
    expect(r.state).toBe('unsupported');
  });
});

describe('probeAll isolation', () => {
  it('one failing integration never breaks the others', async () => {
    const settings = I.emptySettings();
    settings.enabled = { docker: true, truenas: true, jellyfin: true };
    settings.baseUrls = {
      docker: 'http://docker.local',
      truenas: 'http://truenas.local',
      jellyfin: 'http://jellyfin.local',
    };
    // docker resolves healthy, truenas rejects (network), jellyfin resolves healthy
    const fetchImpl = (url) => {
      if (url.includes('docker')) return Promise.resolve({ status: 200, json: () => Promise.resolve(dockerAllUp) });
      if (url.includes('truenas')) return Promise.reject(new Error('Failed to fetch'));
      if (url.includes('jellyfin')) return Promise.resolve({ status: 200, json: () => Promise.resolve(jellyfinOk) });
      return Promise.reject(new Error('Failed to fetch'));
    };
    const results = await I.probeAll(settings, fetchImpl);
    expect(results.length).toBe(3);
    const byId = Object.fromEntries(results.map((r) => [r.id, r]));
    expect(byId.docker.state).toBe('up');
    expect(byId.jellyfin.state).toBe('up');
    expect(byId.truenas.state).toBe('blocked'); // isolated failure, not a crash
  });
  it('disabled integrations are skipped', async () => {
    const settings = I.emptySettings();
    settings.enabled = { docker: true };
    settings.baseUrls = { docker: 'http://docker.local' };
    const results = await I.probeAll(settings, fakeFetch({ docker: { status: 200, json: () => Promise.resolve(dockerAllUp) } }));
    expect(results.length).toBe(1);
    expect(results[0].id).toBe('docker');
  });
});

/* ---------- settings migration / sanitisation (no secrets) ---------- */

describe('migrateSettings', () => {
  it('junk -> empty settings', () => {
    expect(I.migrateSettings(null)).toEqual(I.emptySettings());
    expect(I.migrateSettings('nope')).toEqual(I.emptySettings());
  });
  it('keeps only known integration ids and trims strings', () => {
    const s = I.migrateSettings({
      agentUrl: '  http://agent.local:8792  ',
      enabled: { docker: true, ghost: true, pihole: 'yes' },
      baseUrls: { docker: '  http://docker.local  ', ghost: 'http://ghost' },
    });
    expect(s.agentUrl).toBe('http://agent.local:8792');
    expect(s.enabled).toEqual({ docker: true }); // ghost dropped, non-true dropped
    expect(s.baseUrls).toEqual({ docker: 'http://docker.local' }); // ghost dropped
  });
});

/* ---------- session pairing token (issue #24): memory-only bearer ---------- */

describe('session pairing token', () => {
  it('agent-routed probes carry the Bearer token when one is set', async () => {
    I.setSessionPairingToken('sekret');
    let seen = null;
    const fetchImpl = (url, init) => {
      seen = init;
      return Promise.resolve({ status: 200, json: () => Promise.resolve(genericOk) });
    };
    const settings = I.emptySettings();
    settings.agentUrl = 'http://agent.local:8792';
    const r = await I.probe('synology', settings, fetchImpl);
    expect(r.state).toBe('degraded');
    expect(seen && seen.headers && seen.headers.Authorization).toBe('Bearer sekret');
    I.setSessionPairingToken('');
  });
  it('without a token no Authorization header is sent', async () => {
    I.setSessionPairingToken('');
    let seen = null;
    const fetchImpl = (url, init) => {
      seen = init;
      return Promise.resolve({ status: 200, json: () => Promise.resolve(dockerAllUp) });
    };
    const settings = I.emptySettings();
    settings.baseUrls = { docker: 'http://docker.local' };
    await I.probe('docker', settings, fetchImpl);
    expect(seen && seen.headers).toBeFalsy();
  });
  it('the token never lands in migrated/saved settings', () => {
    I.setSessionPairingToken('sekret');
    const s = I.migrateSettings({ agentUrl: 'http://agent.local:8792', pairingToken: 'sekret' });
    expect(JSON.stringify(s)).not.toContain('sekret');
    I.setSessionPairingToken('');
  });
});