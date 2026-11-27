import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { PublicClientApplication } from '@azure/msal-node';
const scripted = { exp: 1, fail: false, oid: 'offline-user', tenant: 'offline-tenant' };
vi.spyOn(PublicClientApplication.prototype, 'getTokenCache').mockImplementation(() => ({
  deserialize() {}, serialize: () => '{}',
  getAllAccounts: async () => [{ username: 'offline', tenantId: scripted.tenant, localAccountId: 'offline-user' }],
}) as unknown as ReturnType<PublicClientApplication['getTokenCache']>);
vi.spyOn(PublicClientApplication.prototype, 'acquireTokenSilent').mockImplementation(async () => {
  if (scripted.fail) throw new Error('offline');
  const claims = { exp: scripted.exp, tid: scripted.tenant, oid: scripted.oid };
  return { accessToken: 'x.' + Buffer.from(JSON.stringify(claims)).toString('base64url') + '.x' } as Awaited<ReturnType<PublicClientApplication['acquireTokenSilent']>>;
});

afterEach(() => { vi.unstubAllEnvs(); vi.useRealTimers(); });
it('keeps readiness fresh through silent renewal, and reports expired auth without opening a browser', async () => {
  vi.stubEnv('M365_DATA_DIR', mkdtempSync(join(tmpdir(), 'm365-auth-state-')));
  vi.stubEnv('M365_CACHE_FILE', ''); vi.stubEnv('M365_SECRETS_FILE', '');
  vi.resetModules();
  const { getToken, authenticationStatus, authenticationAccountKey, refreshAuthenticationSilently } = await import('./auth.js');
  scripted.exp = Math.floor(Date.now()/1000) + 3600;
  await getToken(); expect(authenticationStatus().status).toBe('ready');
  expect(authenticationAccountKey()).toMatch(/^[a-f0-9]{64}$/);
  expect(JSON.stringify(authenticationStatus())).not.toContain('offline-tenant');
  vi.useFakeTimers(); await vi.advanceTimersByTimeAsync(3_601_000);
  expect(authenticationStatus().status).toBe('auth_required');
  scripted.fail = true;
  expect(await refreshAuthenticationSilently()).toBe(false);
  expect(authenticationStatus().status).toBe('auth_required');
  scripted.fail = false; scripted.exp = Math.floor(Date.now()/1000) + 3600;
  expect(await refreshAuthenticationSilently()).toBe(true);
  expect(authenticationStatus().status).toBe('ready');
});

it('rejects a switched token after a successful bound silent refresh', async () => {
  vi.stubEnv('M365_DATA_DIR', mkdtempSync(join(tmpdir(), 'm365-bound-')));
  vi.stubEnv('M365_CACHE_FILE', '');
  vi.stubEnv('M365_SECRETS_FILE', '');
  vi.resetModules();
  const { createHash } = await import('node:crypto');
  const binding = createHash('sha256').update(JSON.stringify(['offline-tenant','offline-user'])).digest('hex');
  vi.stubEnv('M365_BOUND_ACCOUNT_KEY', binding);
  const auth = await import('./auth.js');
  scripted.oid = 'offline-user';
  scripted.exp = Math.floor(Date.now()/1000) + 3600;
  await auth.getToken();
  scripted.oid = 'different-user';
  try {
    await expect(auth.getToken()).rejects.toThrow('sign-in required');
    expect(auth.authenticationStatus().status).toBe('auth_required');
    expect(auth.authenticationAccountKey()).toBeNull();
  } finally { scripted.oid = 'offline-user'; }
});

it('keeps bound chat readiness when a secondary scope fails silently', async () => {
  vi.stubEnv('M365_DATA_DIR', mkdtempSync(join(tmpdir(), 'm365-secondary-scope-')));
  vi.stubEnv('M365_CACHE_FILE', '');
  vi.stubEnv('M365_SECRETS_FILE', '');
  vi.resetModules();
  const { createHash } = await import('node:crypto');
  const binding = createHash('sha256').update(JSON.stringify(['offline-tenant', 'offline-user'])).digest('hex');
  vi.stubEnv('M365_BOUND_ACCOUNT_KEY', binding);
  const auth = await import('./auth.js');
  scripted.exp = Math.floor(Date.now() / 1000) + 3600;
  await auth.getToken();
  const ready = auth.authenticationStatus();
  expect(ready.status).toBe('ready');
  scripted.fail = true;
  try {
    await expect(auth.getTokenForScope(['offline-secondary-scope'])).resolves.toBeNull();
    expect(auth.authenticationAccountKey()).toBe(binding);
    expect(auth.authenticationStatus()).toEqual(ready);
  } finally { scripted.fail = false; }
  await auth.getToken();
  expect(auth.authenticationStatus()).toEqual(ready);
  await expect(auth.getTokenForScope(['offline-secondary-scope'])).rejects.toBeInstanceOf(auth.BoundAccountError);
  expect(auth.authenticationStatus().status).toBe('auth_required');
});

it('derives tenant evidence from a bound token and clears it after an identity mismatch', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'm365-bound-tenant-'));
  vi.stubEnv('M365_DATA_DIR', dir);
  vi.stubEnv('M365_CACHE_FILE', '');
  vi.stubEnv('M365_SECRETS_FILE', '');
  const tenant = 'A3F02741-8B20-49DE-A0D6-A38F81903FFC';
  const binding = createHash('sha256').update(JSON.stringify([tenant, 'offline-user'])).digest('hex');
  vi.stubEnv('M365_BOUND_ACCOUNT_KEY', binding);
  vi.resetModules();
  const auth = await import('./auth.js');
  scripted.tenant = tenant;
  scripted.exp = Math.floor(Date.now() / 1000) + 3600;
  try {
    expect(auth.authenticationTenantEvidence()).toBeNull();
    await auth.getToken();
    expect(auth.authenticationTenantEvidence()).toEqual({
      fingerprint: createHash('sha256').update(tenant.toLowerCase()).digest('hex'),
      expiresAt: scripted.exp * 1000,
    });
    expect(Object.keys(auth.authenticationStatus()).sort()).toEqual(['expiresAt', 'status']);
    scripted.oid = 'different-user';
    await expect(auth.getToken()).rejects.toBeInstanceOf(auth.BoundAccountError);
    expect(auth.authenticationTenantEvidence()).toBeNull();
  } finally {
    scripted.tenant = 'offline-tenant';
    scripted.oid = 'offline-user';
    rmSync(dir, { recursive: true });
  }
});
