import cluster from 'node:cluster';
import type { Server } from 'node:http';
import pino from 'pino';
import { env } from './config/env';

const logger = pino({ name: 'vedaflow-founder-admin' });
let shuttingDown = false;

function registerShutdown(server: Server, label: string): void {
  const handle = (signal: NodeJS.Signals) => {
    if (shuttingDown) return;
    shuttingDown = true;
    logger.info({ signal, label }, 'graceful shutdown started');
    server.close(() => {
      logger.info({ label }, 'server closed cleanly');
      process.exit(0);
    });
    setTimeout(() => process.exit(1), 10_000).unref();
  };
  process.on('SIGTERM', handle);
  process.on('SIGINT', handle);
}

function spawnSearchWorker(): void {
  if (shuttingDown) return;
  const worker = cluster.fork({ SEARCH_WORKER: '1' });
  worker.on('exit', () => {
    if (!shuttingDown) setTimeout(spawnSearchWorker, 2000);
  });
}

if (process.env.SEARCH_WORKER === '1') {
  // Fast lane: read-only search copies that all share SEARCH_PORT.
  void import('./searchWorker.js').then(({ createSearchApp }) => {
    const server = createSearchApp().listen(env.SEARCH_PORT, () =>
      logger.info({ port: env.SEARCH_PORT, pid: process.pid }, 'search worker ready')
    );
    registerShutdown(server, 'search-worker');
  });
} else {
  void import('./server.js').then(({ createFounderAdminApp }) => {
    const server = createFounderAdminApp().listen(env.PORT, () => {
      logger.info(
        { port: env.PORT, founderEmail: env.FOUNDER_EMAIL, demoMode: env.DEMO_MODE, searchWorkers: env.SEARCH_WORKERS },
        `VedaFlow Founder Admin Command Center running at http://localhost:${env.PORT}`
      );
    });
    registerShutdown(server, 'primary-admin');
    for (let i = 0; i < env.SEARCH_WORKERS; i++) spawnSearchWorker();
  });
}
