import { hkdfSync } from 'node:crypto';
import { ml_kem768_x25519 as xwing } from '@noble/post-quantum/hybrid.js';
import {
  CIPHERTEXT_BYTES,
  type Device,
  device,
  envelope,
  fixed,
  flip,
  HEADER_BYTES,
  join,
  KIND,
  prove,
  refusals,
  seal,
  sha256,
  text,
  utf8,
} from './vector-tools.ts';

/** Everything two devices send and work out in one handshake, and what each must refuse. */
export function handshake(
  purpose: 1 | 2,
  sharedSecret: Buffer,
  initiator: Device,
  responder: Device,
) {
  const name = purpose === 1 ? 'pairing' : 'session';
  const sessionId = fixed(`${name} session`, 16);
  const kemSeed = fixed(`${name} kem key`, 32);
  const encapsulationSeed = fixed(`${name} encapsulation`, 64);
  const { publicKey } = xwing.keygen(kemSeed);
  const { cipherText, sharedSecret: kemSecret } = xwing.encapsulate(publicKey, encapsulationSeed);
  const helloBody = join(Uint8Array.of(purpose), publicKey);
  const transcript = sha256(
    utf8('tippi v1 handshake\0'),
    Uint8Array.of(purpose),
    initiator.id,
    responder.id,
    sessionId,
    helloBody,
    cipherText,
  );
  const derive = (label: string, shared: Uint8Array = sharedSecret) =>
    Buffer.from(
      hkdfSync('sha256', join(kemSecret, shared), transcript, utf8(`tippi v1 ${label}\0`), 32),
    );
  const toResponder = derive('initiator to responder');
  const toInitiator = derive('responder to initiator');
  const nothing = Buffer.alloc(0);

  const reply = (proof: Buffer) => envelope(KIND.reply, sessionId, join(cipherText, proof));
  const finish = (proof: Buffer, key = toResponder) => seal(KIND.finish, key, sessionId, 0, proof);
  const hello = (body: Buffer) => envelope(KIND.hello, sessionId, body);
  const goodReply = reply(prove('responder', responder, transcript));
  const goodFinish = finish(prove('initiator', initiator, transcript));
  const goodWelcome = seal(KIND.welcome, toInitiator, sessionId, 0, nothing);

  const stranger = device('stranger');
  const wrongSecret = fixed('wrong shared secret', 32);
  const refused = {
    hellos: [
      ['its purpose is unknown', hello(join(Uint8Array.of(3), publicKey))],
      ['it is cut short', hello(helloBody.subarray(0, -1))],
      ['it is too long', hello(join(helloBody, Buffer.alloc(1)))],
      // ML-KEM's numbers are below 3329. Twelve bits that are all set make 4095.
      [
        'its public key is not valid',
        hello(join(helloBody.subarray(0, 1), Buffer.alloc(3, 0xff), helloBody.subarray(4))),
      ],
    ],
    replies: [
      ['the ciphertext was changed', flip(goodReply, HEADER_BYTES)],
      ['the signature was changed', flip(goodReply, goodReply.length - 1)],
      ['another device signed it', reply(prove('responder', stranger, transcript))],
      ['it is signed as the initiator', reply(prove('initiator', responder, transcript))],
      [
        'it is signed for another handshake',
        reply(prove('responder', responder, sha256(transcript))),
      ],
      ['it is cut short', goodReply.subarray(0, HEADER_BYTES + CIPHERTEXT_BYTES)],
      ['it is too long', join(goodReply, Buffer.alloc(1))],
    ],
    finishes: [
      ['it was changed', flip(goodFinish, goodFinish.length - 1)],
      ['another device signed it', finish(prove('initiator', stranger, transcript))],
      ['it is signed as the responder', finish(prove('responder', initiator, transcript))],
      [
        'the sender has another shared secret',
        finish(
          prove('initiator', initiator, transcript),
          derive('initiator to responder', wrongSecret),
        ),
      ],
      [
        'it uses the key for the other direction',
        finish(prove('initiator', initiator, transcript), toInitiator),
      ],
      [
        'something follows the signature',
        finish(join(prove('initiator', initiator, transcript), Buffer.alloc(1))),
      ],
      ['it is empty', finish(nothing)],
    ],
    welcomes: [
      ['it was changed', flip(goodWelcome, goodWelcome.length - 1)],
      [
        'the sender has another shared secret',
        seal(KIND.welcome, derive('responder to initiator', wrongSecret), sessionId, 0, nothing),
      ],
      [
        'it uses the key for the other direction',
        seal(KIND.welcome, toResponder, sessionId, 0, nothing),
      ],
      ['it holds something', seal(KIND.welcome, toInitiator, sessionId, 0, Buffer.alloc(1))],
      [
        'it was encrypted as a record',
        envelope(
          KIND.welcome,
          sessionId,
          seal(KIND.record, toInitiator, sessionId, 0, nothing).subarray(HEADER_BYTES),
        ),
      ],
    ],
  } satisfies Record<string, [string, Buffer][]>;

  const pairSecret = derive('pair secret');
  return {
    keys: { sessionId, toResponder, toInitiator, pairSecret },
    vector: {
      purpose,
      sharedSecret: text(sharedSecret),
      sessionId: text(sessionId),
      kemSeed: text(kemSeed),
      kemPublicKey: text(publicKey),
      encapsulationSeed: text(encapsulationSeed),
      ciphertext: text(cipherText),
      kemSecret: text(kemSecret),
      transcript: text(transcript),
      initiatorToResponderKey: text(toResponder),
      responderToInitiatorKey: text(toInitiator),
      pairSecret: text(pairSecret),
      hello: text(hello(helloBody)),
      reply: text(goodReply),
      finish: text(goodFinish),
      welcome: text(goodWelcome),
      refusedHellos: refusals(refused.hellos),
      refusedReplies: refusals(refused.replies),
      refusedFinishes: refusals(refused.finishes),
      refusedWelcomes: refusals(refused.welcomes),
    },
  };
}
