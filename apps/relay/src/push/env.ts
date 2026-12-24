/** What tippi's own relay needs to wake phones. A relay without them can't. */
export interface PushSecrets {
  /** From Apple: a key for push notifications, as the `.p8` file's text, and its ID. */
  APNS_KEY?: string;
  APNS_KEY_ID?: string;
  APPLE_TEAM_ID?: string;
  /** From Google: a service account that may send with Firebase and read Play Integrity, as JSON. */
  GOOGLE_SERVICE_ACCOUNT?: string;
}

/** The app's ID in both stores. */
export const APP_ID = 'dev.tippi.mobile';

/**
 * - `sent`: Apple or Google took it
 * - `gone`: the phone deleted the app, or has a new token
 * - `failed`: neither. Trying again later may work
 */
export type PushResult = 'sent' | 'gone' | 'failed';
