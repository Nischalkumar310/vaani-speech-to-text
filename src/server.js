import { config } from './config.js';
import { logger } from './logger.js';
import { createPool } from './db/pool.js';
import { migrate } from './db/migrate.js';
import { createServer } from './app.js';

const pool = createPool();

async function main() {
  if (config.sessionSecretEphemeral) logger.warn('SESSION_SECRET not set: workspaces will reset on restart. Set it in production.');
  if (!config.gemini.apiKey) logger.warn('GEMINI_API_KEY not set: live transcription and AI features are disabled.');
  await migrate(pool, logger);
  const { server, realtime } = createServer({ config, pool, logger });
  server.listen(config.port, config.host, () => logger.info(`Vaani listening on http://${config.host}:${config.port}`));

  let shuttingDown = false;
  const shutdown = async (signal) => {
    if (shuttingDown) return;
    shuttingDown = true;
    logger.info({ signal }, 'shutting down');
    const force = setTimeout(() => process.exit(1), 15000);
    force.unref();
    await realtime.close().catch((err) => logger.error({ err }, 'realtime close failed'));
    server.close(async () => {
      await pool.end().catch(() => {});
      process.exit(0);
    });
    server.closeAllConnections?.();
  };
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));
}

main().catch((err) => {
  logger.fatal({ err }, 'failed to start');
  process.exit(1);
});
