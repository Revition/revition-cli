import assert from 'node:assert/strict';
import { generateKeyPairSync, sign } from 'node:crypto';
import { mkdtemp } from 'node:fs/promises';
import http, { type IncomingMessage } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';

import { ProfileSchema } from '../config/schema.js';
import { MemoryStore } from '../credentials/memory.js';
import type { StoredCredential } from '../credentials/store.js';
import { RevitionCliError } from '../errors/cli-error.js';

import { deviceTokenAttempt, pollForTokens, requestDeviceCode } from './device-flow.js';
import { verifyIdToken } from './id-token-verify.js';
import { ensureFresh } from './reauth.js';
import { authConfigFor, authorizeUrl, endpointsOf, hallmarkAuthConfig, type AuthConfig } from './token-exchange.js';

/**
 * Hallmark H12 (HALLMARK-PLAN.md :612-619): `revition login` on the Cognito sign-in. The loopback sign-in uses the
 * pool's /oauth2 endpoints (no audience), the id_token is verified on the pool's issuer (aud = the CLI client,
 * token_use id), `--device` uses the API's RFC 8628 routes, and a device sign-in (no refresh token) asks for a new
 * sign-in when the session needs renewal. The Auth0 sign-in is unchanged until H19.
 */
const POOL = {
  domain: 'https://revition-staging.auth.us-east-1.amazoncognito.com',
  issuer: 'https://cognito-idp.us-east-1.amazonaws.com/us-east-1_AbCdEf123',
  clientId: 'abcdefghij0123456789klmno',
};
const HOST = 'api.revition.com';
const CFG = hallmarkAuthConfig(HOST, {}, POOL) as AuthConfig;
const NOW = 1_800_000_000;
const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const JWKS = { keys: [{ ...(publicKey.export({ format: 'jwk' }) as object), kid: 'k1' }] };
const jwt = (claims: Record<string, unknown>): string => {
  const h = Buffer.from(JSON.stringify({ alg: 'RS256', kid: 'k1' })).toString('base64url');
  const p = Buffer.from(JSON.stringify(claims)).toString('base64url');
  return `${h}.${p}.${sign('RSA-SHA256', Buffer.from(`${h}.${p}`), privateKey).toString('base64url')}`;
};
const ID = { iss: POOL.issuer, aud: POOL.clientId, sub: 'cog-sub', token_use: 'id', exp: NOW + 600, nonce: 'n-1' };

describe('[H12] the Hallmark (Cognito) sign-in', () => {
  it('[H12] the config comes from the profile or REVITION_HALLMARK_*; none = the Auth0 sign-in; http refused', () => {
    assert.equal(hallmarkAuthConfig(HOST, {}), null);
    assert.equal(authConfigFor(HOST, {}).hallmark, undefined);
    assert.deepEqual(CFG.hallmark, { tokenIssuer: POOL.issuer, apiBase: `https://${HOST}` });
    const env = {
      REVITION_HALLMARK_DOMAIN: 'https://other.auth.us-east-1.amazoncognito.com/',
      REVITION_HALLMARK_ISSUER: POOL.issuer,
      REVITION_HALLMARK_CLIENT_ID: 'otherclient0123456789',
    };
    assert.equal(hallmarkAuthConfig(HOST, env, POOL)?.issuerBase, 'https://other.auth.us-east-1.amazoncognito.com');
    assert.throws(
      () => hallmarkAuthConfig(HOST, { ...env, REVITION_HALLMARK_DOMAIN: 'http://evil.example.com' }),
      (e) => e instanceof RevitionCliError && e.error.code === 'AUTH_ISSUER_INSECURE'
    );
  });

  it('[H12] the loopback sign-in: the pool /oauth2/authorize with PKCE, no audience, no offline_access', () => {
    const u = new URL(authorizeUrl(CFG, { redirectUri: 'http://127.0.0.1:5000/callback', challenge: 'c', state: 's', nonce: 'n', force: false }));
    assert.equal(`${u.origin}${u.pathname}`, `${POOL.domain}/oauth2/authorize`);
    assert.equal(u.searchParams.get('client_id'), POOL.clientId);
    assert.equal(u.searchParams.get('code_challenge_method'), 'S256');
    assert.equal(u.searchParams.get('audience'), null);
    assert.equal(u.searchParams.get('scope'), 'openid profile email');
    assert.deepEqual(
      { token: endpointsOf(CFG).token, jwks: endpointsOf(CFG).jwks, issuer: endpointsOf(CFG).issuer },
      { token: `${POOL.domain}/oauth2/token`, jwks: `${POOL.issuer}/.well-known/jwks.json`, issuer: POOL.issuer }
    );
  });

  it('[H12] the id_token is verified on the pool issuer: aud = the CLI client, token_use id; an access token is refused', () => {
    assert.equal(verifyIdToken(jwt(ID), { jwks: JWKS, cfg: CFG, nonce: 'n-1', nowSec: NOW })['sub'], 'cog-sub');
    const bad: Array<[string, Record<string, unknown>]> = [
      ['issuer', { ...ID, iss: `${POOL.issuer}/` }],
      ['audience', { ...ID, aud: 'web-client' }],
      ['token use', { ...ID, token_use: 'access' }],
      ['nonce', { ...ID, nonce: 'other' }],
    ];
    for (const [why, claims] of bad) {
      assert.throws(
        () => verifyIdToken(jwt(claims), { jwks: JWKS, cfg: CFG, nonce: 'n-1', nowSec: NOW }),
        (e) => e instanceof RevitionCliError && e.message.includes(why),
        why
      );
    }
  });

  it('[H12-AC6] --device uses the API RFC 8628 routes: the code, slow_down / pending, then one rvd_ token', async () => {
    const seen: Array<{ path: string; form: Record<string, string> }> = [];
    let polls = 0;
    const server = http.createServer((req: IncomingMessage, res) => {
      let raw = '';
      req.on('data', (c: Buffer) => (raw += c.toString()));
      req.on('end', () => {
        const form = Object.fromEntries(new URLSearchParams(raw).entries());
        seen.push({ path: req.url ?? '', form });
        res.setHeader('content-type', 'application/json');
        if (req.url === '/auth/device/code') {
          res.end(JSON.stringify({ device_code: 'dc', user_code: 'ABCD-EFGH', verification_uri: 'https://staging.revition.com/device', expires_in: 600, interval: 5 }));
          return;
        }
        polls += 1;
        if (polls === 1) {
          res.statusCode = 400;
          res.end(JSON.stringify({ error: 'authorization_pending' }));
        } else if (polls === 2) {
          res.statusCode = 400;
          res.end(JSON.stringify({ error: 'slow_down' }));
        } else {
          res.end(JSON.stringify({ access_token: 'rvd_token', token_type: 'Bearer', expires_in: 300 }));
        }
      });
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
    try {
      const port = (server.address() as AddressInfo).port;
      const cfg = hallmarkAuthConfig(HOST, { REVITION_API_BASE: `http://127.0.0.1:${port}` }, POOL) as AuthConfig;
      const code = await requestDeviceCode(cfg, {});
      assert.equal(code.userCode, 'ABCD-EFGH');
      const sleeps: number[] = [];
      const tokens = await pollForTokens(code, {
        sleep: async (ms) => {
          sleeps.push(ms);
        },
        now: () => 0,
        attempt: deviceTokenAttempt(cfg, code.deviceCode, {}),
      });
      assert.equal(tokens.accessToken, 'rvd_token');
      assert.equal(tokens.idToken, null);
      assert.equal(tokens.refreshToken, null);
      assert.deepEqual(sleeps, [5000, 5000, 10000]);
      assert.deepEqual(seen[0], { path: '/auth/device/code', form: { client_id: POOL.clientId } });
      assert.deepEqual(seen.slice(1).map((s) => s.path), ['/auth/device/token', '/auth/device/token', '/auth/device/token']);
      assert.equal(seen[1]?.form['grant_type'], 'urn:ietf:params:oauth:grant-type:device_code');
    } finally {
      server.close();
    }
  });

  it('[H12] a device sign-in (no refresh token) asks for a new sign-in when it needs renewal; no refresh is tried', async () => {
    const key = { profile: 'default', host: HOST };
    const store = new MemoryStore();
    const stored: StoredCredential = {
      credential: `rvs_${'a'.repeat(40)}`,
      auth0RefreshToken: '',
      devicePrivateKey: 'k',
      sessionId: 's-1',
      authFreshUntil: Date.now() - 1000,
      method: 'device',
      email: null,
      hallmark: POOL,
    };
    await store.set(key, stored);
    let refreshed = 0;
    await assert.rejects(
      ensureFresh({
        store,
        key,
        stateDir: await mkdtemp(join(tmpdir(), 'revlock-')),
        now: Date.now,
        sleep: async () => undefined,
        warn: () => undefined,
        skew: () => null,
        refresh: async () => {
          refreshed += 1;
          throw new Error('never');
        },
        reauthCall: async () => Date.now(),
      }),
      (e) => e instanceof RevitionCliError && e.exitCode === 3
    );
    assert.equal(refreshed, 0);
  });

  it('[H12] the profile schema takes a Hallmark sign-in and refuses a non-Cognito one', () => {
    assert.deepEqual(ProfileSchema.parse({ hallmark: POOL }).hallmark, POOL);
    assert.throws(() => ProfileSchema.parse({ hallmark: { ...POOL, domain: 'https://revition.us.auth0.com' } }));
    assert.throws(() => ProfileSchema.parse({ hallmark: { ...POOL, extra: 1 } }));
  });
});
