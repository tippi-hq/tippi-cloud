import { z } from 'zod';

const Environment = z.object({
  PUBLIC_URL: z.url({ protocol: /^wss?$/ }),
  PORT: z.coerce.number().int().min(1).max(65_535).default(8080),
  DATA_FILE: z.string().min(1).default('/data/relay.db'),
  TRUST_PROXY: z.enum(['true', 'false']).default('false'),
});

export interface Config {
  /**
   * The host devices connect to. It comes from the settings and never from a request: devices sign
   * it, and a relay that believed the request could be handed a sign-in meant for another one.
   */
  readonly host: string;
  readonly port: number;
  readonly dataFile: string;
  /** Whether a reverse proxy in front says which address a connection really comes from. */
  readonly trustProxy: boolean;
}

/** Reads the settings from environment variables. Throws a message a person can act on. */
export function readConfig(environment: Record<string, string | undefined>): Config {
  const { data, error } = Environment.safeParse(environment);
  if (error) {
    const problems = error.issues.map((issue) => `  ${issue.path.join('.')}: ${issue.message}`);
    throw new Error(`The settings aren't right:\n${problems.join('\n')}`);
  }
  return {
    host: new URL(data.PUBLIC_URL).host,
    port: data.PORT,
    dataFile: data.DATA_FILE,
    trustProxy: data.TRUST_PROXY === 'true',
  };
}
