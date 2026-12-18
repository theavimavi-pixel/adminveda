"use strict";
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
exports.createSearchApp = createSearchApp;
const express_1 = __importDefault(require("express"));
const express_rate_limit_1 = __importDefault(require("express-rate-limit"));
const env_1 = require("./config/env");
const search_1 = require("./routes/search");
const vaultStore_1 = require("./services/vaultStore");
/** Read-only search server. It never writes the vault, so any number of copies can run side by side. */
function createSearchApp(dataDir) {
    const app = (0, express_1.default)();
    app.disable('x-powered-by');
    app.use('/v1', (0, express_rate_limit_1.default)({ windowMs: 60_000, max: env_1.env.SEARCH_RATE_PER_MIN }), express_1.default.json({ limit: '64kb' }), (0, search_1.createSearchRouter)(env_1.env.MAIN_APP_API_KEY, new vaultStore_1.VaultStore(dataDir), env_1.env.VEDAPACK_SECRET_KEY, true));
    app.get('/health', (_req, res) => res.json({ status: 'ok', pid: process.pid }));
    app.use((_err, _req, res, _next) => {
        res.status(400).json({ error: 'Bad request' });
    });
    return app;
}
