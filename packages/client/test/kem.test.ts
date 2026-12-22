import { ml_kem768_x25519 as xwing } from '@noble/post-quantum/hybrid.js';
import { expect, it } from 'vitest';
import {
  decapsulate,
  encapsulate,
  generateKemKeyPair,
  KEM_CIPHERTEXT_BYTES,
  KEM_PUBLIC_KEY_BYTES,
} from '../src/kem.js';

// Phones will use another X-Wing library, so ours has to match the standard and not just itself.
it('agrees a secret with an independent X-Wing implementation, both ways', async () => {
  const ours = await generateKemKeyPair();
  expect(ours.publicKey.length).toBe(KEM_PUBLIC_KEY_BYTES);
  const fromThem = xwing.encapsulate(ours.publicKey);
  const opened = await decapsulate(ours.privateKey, new Uint8Array(fromThem.cipherText));
  expect(opened).toEqual(new Uint8Array(fromThem.sharedSecret));

  const theirs = xwing.keygen();
  const fromUs = await encapsulate(new Uint8Array(theirs.publicKey));
  expect(fromUs.ciphertext.length).toBe(KEM_CIPHERTEXT_BYTES);
  expect(new Uint8Array(xwing.decapsulate(fromUs.ciphertext, theirs.secretKey))).toEqual(
    fromUs.secret,
  );
});
