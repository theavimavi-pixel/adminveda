"use strict";
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
const node_cluster_1 = __importDefault(require("node:cluster"));
const pino_1 = __importDefault(require("pino"));
const env_1 = require("./config/env");
const logger = (0, pino_1.default)({ name: 'vedaflow-founder-admin' });
let shuttingDown = false;
function registerShutdown(server, label) {
    const handle = (signal) => {
        if (shuttingDown)
            return;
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
function spawnSearchWorker() {
    if (shuttingDown)
        return;
    const worker = node_cluster_1.default.fork({ SEARCH_WORKER: '1' });
    worker.on('exit', () => {
        if (!shuttingDown)
            setTimeout(spawnSearchWorker, 2000);
    });
}
if (process.env.SEARCH_WORKER === '1') {
    // Fast lane: read-only search copies that all share SEARCH_PORT.
    void import('./searchWorker.js').then(({ createSearchApp }) => {
        const server = createSearchApp().listen(env_1.env.SEARCH_PORT, () => logger.info({ port: env_1.env.SEARCH_PORT, pid: process.pid }, 'search worker ready'));
        registerShutdown(server, 'search-worker');
    });
}
else {
    void import('./server.js').then(({ createFounderAdminApp }) => {
        const server = createFounderAdminApp().listen(env_1.env.PORT, () => {
            logger.info({ port: env_1.env.PORT, founderEmail: env_1.env.FOUNDER_EMAIL, demoMode: env_1.env.DEMO_MODE, searchWorkers: env_1.env.SEARCH_WORKERS }, `VedaFlow Founder Admin Command Center running at http://localhost:${env_1.env.PORT}`);
        });
        registerShutdown(server, 'primary-admin');
        for (let i = 0; i < env_1.env.SEARCH_WORKERS; i++)
            spawnSearchWorker();
    });
}
