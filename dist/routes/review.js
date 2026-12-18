"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.createReviewRouter = createReviewRouter;
const express_1 = require("express");
const env_1 = require("../config/env");
const approval_1 = require("../services/approval");
const vedaPackCodec_1 = require("../services/vedaPackCodec");
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
const HEAD = `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="referrer" content="same-origin"><title>Review books</title><style>:root{color-scheme:light dark}body{font:16px system-ui;max-width:34rem;margin:2rem auto;padding:0 1rem}input,button,label{display:block;margin:.5rem 0;font:inherit}label input{display:inline}</style><h1>Review books</h1>`;
function createReviewRouter(store, secret) {
    const router = (0, express_1.Router)();
    const find = (id) => (/^vp_[a-f0-9]{12}$/.test(String(id)) ? store.getPack(String(id)) : undefined);
    router.get('/', (_req, res) => {
        const log = store.getAuditLog();
        const ok = store.verifyAuditChain().valid;
        const items = store.getAllPacks().map(([id, p]) => {
            const m = p.metadata;
            const action = (0, approval_1.isApproved)(p, log, ok)
                ? '<p><b>Approved</b></p>'
                : `<p><a href="/api/bookvault/review/${esc(id)}">Read full text</a></p><form method="post" action="/api/bookvault/review"><input type="hidden" name="id" value="${esc(id)}"><input type="hidden" name="mark" value="${(0, approval_1.fingerprint)(p)}"><input name="reviewer" placeholder="Reviewer name" required maxlength="80"><label><input type="checkbox" name="checked" required> I compared the text and details with the original</label><button>Approve</button></form>`;
            return `<section><h2>${esc(m.title)}</h2><p>Author: ${esc(m.author)}<br>Category: ${esc(m.epistemologicalCategory)}<br>Language: ${esc(m.language)}</p>${action}</section>`;
        });
        res.type('html').send(HEAD + (items.join('') || '<p>No books yet.</p>'));
    });
    router.get('/:id', async (req, res) => {
        try {
            const pack = find(req.params.id);
            if (!pack)
                throw new Error('Book not found');
            const { text } = await (0, vedaPackCodec_1.decompressFromVedaPack)(pack.token, secret);
            res.type('text/plain; charset=utf-8').send(text);
        }
        catch (err) {
            res.status(400).json({ error: err.message });
        }
    });
    router.post('/', (0, express_1.urlencoded)({ extended: false, limit: '10kb' }), (req, res) => {
        const { id, mark, reviewer, checked } = req.body ?? {};
        const pack = find(id);
        if (!pack || mark !== (0, approval_1.fingerprint)(pack) || !String(reviewer ?? '').trim() || checked !== 'on') {
            res.status(400).json({ error: 'Approval incomplete or book changed' });
            return;
        }
        store.appendAudit(approval_1.APPROVED, env_1.env.FOUNDER_EMAIL, `${mark} ${id} reviewer=${String(reviewer).slice(0, 80)}`);
        res.redirect(303, '/api/bookvault/review');
    });
    return router;
}
