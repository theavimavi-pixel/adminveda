import express from 'express';
import rateLimit from 'express-rate-limit';
import { env } from './config/env';
import { createSearchRouter } from './routes/search';
import { VaultStore } from './services/vaultStore';

/** Read-only search server. It never writes the vault, so any number of copies can run side by side. */
export function createSearchApp(dataDir?: string) {
  const app = express();
  app.disable('x-powered-by');
  app.use('/v1', rateLimit({ windowMs: 60_000, max: env.SEARCH_RATE_PER_MIN }), express.json({ limit: '64kb' }),
    createSearchRouter(env.MAIN_APP_API_KEY, new VaultStore(dataDir), env.VEDAPACK_SECRET_KEY, true));
  app.get('/health', (_req, res) => res.json({ status: 'ok', pid: process.pid }));
  app.use((_err: Error, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
    res.status(400).json({ error: 'Bad request' });
  });
  return app;
}
