import type { RelayErrorCode } from '@tippi/relay-protocol';

/** Why something couldn't be done, as a code the app can act on. */
export type LinkErrorCode =
  | RelayErrorCode
  | 'closed'
  | 'timeout'
  | 'session_lost'
  | 'too_large'
  | 'sign_in_failed'
  | 'pairing_code_invalid'
  | 'pairing_code_wrong'
  | 'code_withdrawn'
  | 'different_relay';

export class LinkError extends Error {
  constructor(
    readonly code: LinkErrorCode,
    options?: ErrorOptions,
  ) {
    super(`tippi link: ${code}`, options);
    this.name = 'LinkError';
  }
}
