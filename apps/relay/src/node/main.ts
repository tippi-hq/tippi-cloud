import { readConfig } from './config.js';
import { startServer } from './server.js';

async function main(): Promise<void> {
  const config = readConfig(process.env);
  const stop = await startServer(config);
  console.log(`Relay is ready for ${config.host} on port ${config.port}`);
  for (const signal of ['SIGINT', 'SIGTERM'] as const) process.once(signal, () => void stop());
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
