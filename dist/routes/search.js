"use strict";
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
exports.createSearchRouter = createSearchRouter;
const node_crypto_1 = __importDefault(require("node:crypto"));
const express_1 = require("express");
const approval_1 = require("../services/approval");
const searchIndex_1 = require("../services/searchIndex");
const vedaPackCodec_1 = require("../services/vedaPackCodec");
const digest = (s) => node_crypto_1.default.createHash('sha256').update(s).digest();
function createSearchRouter(apiKey, store, secret, watch = false) {
    const index = new searchIndex_1.SearchIndex();
    let version = '';
    let checkedAt = 0;
    const hot = new Map(); // answered questions stay in memory, so repeats cost microseconds
    let ready = Promise.resolve();
    const refresh = () => {
        if (Date.now() - checkedAt < 1000)
            return ready;
        checkedAt = Date.now();
        if (watch)
            store.reloadIfChanged();
        const now = `${store.getAuditLog()[0]?.hash}:${store.getAllPacks().length}`;
        if (now === version)
            return ready;
        version = now;
        ready = ready.catch(() => undefined).then(() => {
            const log = store.getAuditLog();
            const valid = store.verifyAuditChain().valid;
            return index.rebuild(store.getAllPacks()
                .filter(([, p]) => (0, approval_1.isApproved)(p, log, valid))
                .map(([, p]) => ({
                key: (0, approval_1.fingerprint)(p),
                // Scrub internal PDF filenames & Drive file IDs so they never become user-facing scripture citations.
                info: { title: p.metadata.title, author: p.metadata.author, category: p.metadata.epistemologicalCategory,
                    sha256: p.sha256 },
                load: async () => (await (0, vedaPackCodec_1.decompressFromVedaPack)(p.token, secret)).text,
            })));
        }).catch((err) => { version = ''; throw err; });
        return ready;
    };
    refresh().catch((err) => console.error(err)); // warm up before the first question
    const router = (0, express_1.Router)();
    router.post('/search', async (req, res) => {
        if (apiKey.length < 32) {
            res.status(503).json({ error: 'Search API is not configured' });
            return;
        }
        if (!node_crypto_1.default.timingSafeEqual(digest(req.get('x-api-key') ?? ''), digest(apiKey))) {
            res.status(401).json({ error: 'Invalid API key' });
            return;
        }
        const given = Array.isArray(req.body?.queries) ? req.body.queries : [req.body?.query];
        const queries = given.slice(0, 8).filter((q) => typeof q === 'string' && !!q.trim()).map((q) => q.slice(0, 500));
        if (!queries.length) {
            res.status(400).json({ error: 'query is required' });
            return;
        }
        try {
            await refresh();
            const limit = Math.min(Math.max(Math.trunc(Number(req.body?.limit)) || 5, 1), 20);
            const key = `${version}|${limit}|${queries.join('\u0001')}`;
            let body = hot.get(key);
            if (!body) {
                const results = index.searchAll(queries, limit);
                body = JSON.stringify({ found: results.length > 0, results });
                hot.set(key, body);
                if (hot.size > 5000)
                    hot.delete(hot.keys().next().value);
            }
            res.type('json').send(body);
        }
        catch {
            res.status(500).json({ error: 'Search unavailable' });
        }
    });
    return router;
}
