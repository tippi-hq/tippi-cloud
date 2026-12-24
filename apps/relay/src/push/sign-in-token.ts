import { toBase64Url } from '@tippi/relay-protocol';

const ALGORITHMS = {
  ES256: { name: 'ECDSA', namedCurve: 'P-256', hash: 'SHA-256' },
  RS256: { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' },
} as const;

const encode = (value: object) => toBase64Url(new TextEncoder().encode(JSON.stringify(value)));

/** Signs a JSON Web Token, which is how Apple and Google know who is asking. */
export async function signInToken(
  pem: string,
  header: { alg: keyof typeof ALGORITHMS; kid: string },
  claims: object,
): Promise<string> {
  const algorithm = ALGORITHMS[header.alg];
  const body = pem.replace(/-----[A-Z ]+-----|\s/g, '');
  const der = Uint8Array.from(atob(body), (char) => char.charCodeAt(0));
  const key = await crypto.subtle.importKey('pkcs8', der, algorithm, false, ['sign']);
  const signed = `${encode(header)}.${encode(claims)}`;
  const signature = await crypto.subtle.sign(algorithm, key, new TextEncoder().encode(signed));
  return `${signed}.${toBase64Url(new Uint8Array(signature))}`;
}
