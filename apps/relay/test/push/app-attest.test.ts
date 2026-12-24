import { describe, expect, it } from 'vitest';
import { attestedEnvironment } from '../../src/push/app-attest.js';
import sample from './apple-sample.json' with { type: 'json' };
import { idOf, makeAttestation, makeKeys } from './made-attestation.js';

/** Has the same name as Apple's, and another key. */
const LOOKALIKE_ROOT = `-----BEGIN CERTIFICATE-----
MIICFzCCAZ2gAwIBAgIUKgZSvnP/MmRYQhfnq27mrVu6VoUwCgYIKoZIzj0EAwIw
UjEmMCQGA1UEAwwdQXBwbGUgQXBwIEF0dGVzdGF0aW9uIFJvb3QgQ0ExEzARBgNV
BAoMCkFwcGxlIEluYy4xEzARBgNVBAgMCkNhbGlmb3JuaWEwIBcNMjYxMjI0MTAz
OTU3WhgPMjEyNjExMzAxMDM5NTdaMFIxJjAkBgNVBAMMHUFwcGxlIEFwcCBBdHRl
c3RhdGlvbiBSb290IENBMRMwEQYDVQQKDApBcHBsZSBJbmMuMRMwEQYDVQQIDApD
YWxpZm9ybmlhMHYwEAYHKoZIzj0CAQYFK4EEACIDYgAE4Epfbf+fYTS3xsCV5YvO
DJyDpdehEDPJht1Hus/JLBDbsC71kfguok7S6G7aNbIXWZ0L7LmbjSLJmcYZJ8lI
V8BWXKQVJbee8J86i91dqpW57xXUmrK2dHT+3q1MKMyPozIwMDAdBgNVHQ4EFgQU
m+KGaDCg8kTqMjFt5vrds6ubjSowDwYDVR0TAQH/BAUwAwEB/zAKBggqhkjOPQQD
AgNoADBlAjAc7RUZ1WU+pYXcUtJIp98BLCNa1bNK3bKtQt80CcFkrr30DcWB5fyz
zAvkYXJ8cGwCMQDEmfiW2aeElD2FlzLkY6ReKW65u31u6Mvfhfy6G81AKxf/FmCA
I59sJQ/0wy8TROQ=
-----END CERTIFICATE-----`;

const bytes = (base64: string) => Uint8Array.from(atob(base64), (char) => char.charCodeAt(0));
const real = {
  teamId: sample.teamId,
  keyId: bytes(sample.keyId),
  proof: bytes(sample.attestation),
  // Apple's sample signs the challenge as it is, where an app signs a hash.
  hash: new TextEncoder().encode(sample.challenge),
  appId: sample.appId,
  now: Date.parse(sample.validOn),
};
const check = (change: Partial<typeof real & { root: string }> = {}) => {
  const { teamId, keyId, proof, hash, ...options } = { ...real, ...change };
  return attestedEnvironment(teamId, { keyId, proof }, hash, options);
};
/** The first place where these bytes are in the attestation. */
function find(part: string): number {
  const text = String.fromCharCode(...real.proof);
  return text.indexOf(part);
}
const changedAt = (at: number, to?: number) => {
  const proof = real.proof.slice();
  proof[at] = to ?? (proof[at] ?? 0) ^ 1;
  return proof;
};

it('believes Apple’s own sample', async () => {
  expect(await check()).toBe('production');
});

it.each([
  ['another registration', { hash: new TextEncoder().encode('another_challenge') }],
  ['another key', { keyId: real.keyId.map((byte, at) => (at === 0 ? byte ^ 1 : byte)) }],
  ['another team', { teamId: '0987654321' }],
  ['another app', { appId: 'com.example.other' }],
  ['a time before the certificate', { now: Date.parse('2026-04-19T00:00:00Z') }],
  ['a time after it', { now: Date.parse('2026-04-24T00:00:00Z') }],
  ['something that isn’t CBOR', { proof: new TextEncoder().encode('proof') }],
  ['nothing', { proof: new Uint8Array(0) }],
  ['a proof that stops halfway', { proof: real.proof.slice(0, 2000) }],
])('refuses %s', async (_what, change) => {
  expect(await check(change)).toBeUndefined();
});

it('refuses a chain that only looks as if it leads to Apple', async () => {
  expect(await check({ root: LOOKALIKE_ROOT })).toBeUndefined();
});

it.each([
  ['the app’s certificate', () => find('Apple App Attestation CA 1')],
  ['the counter', () => find('authData') + 10 + 36],
  ['the environment', () => find('appattest\0') + 8],
])('refuses one with %s changed', async (_what, at) => {
  expect(await check({ proof: changedAt(at()) })).toBeUndefined();
});

describe('with one thing wrong and everything else right', () => {
  const { teamId, appId, hash } = real;
  const make = (change?: Parameters<typeof makeAttestation>[2]) =>
    makeAttestation(`${teamId}.${appId}`, hash, change);
  const judge = ({ keyId, proof, root }: Awaited<ReturnType<typeof make>>) =>
    attestedEnvironment(teamId, { keyId, proof }, hash, { appId, root });

  it('believes one with nothing wrong', async () => {
    expect(await judge(await make())).toBe('development');
  });

  it('refuses a certificate that the root didn’t sign, though the names fit', async () => {
    expect(await judge(await make({ rootThatSigns: await makeKeys() }))).toBeUndefined();
  });

  it('refuses a key that was used before', async () => {
    expect(await judge(await make({ counter: 1 }))).toBeUndefined();
  });

  it('refuses one that names another key than its certificate', async () => {
    const other = await idOf(await makeKeys());
    const made = await make({ keyIdInside: other });
    expect(await judge(made)).toBeUndefined();
    expect(await judge({ ...made, keyId: other })).toBeUndefined();
  });
});
