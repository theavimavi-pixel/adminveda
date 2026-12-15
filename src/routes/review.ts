import { Router, urlencoded } from 'express';
import { env } from '../config/env';
import { APPROVED, fingerprint, isApproved } from '../services/approval';
import { decompressFromVedaPack } from '../services/vedaPackCodec';
import type { VaultStore } from '../services/vaultStore';

const esc = (s: unknown) => String(s ?? '').replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
const HEAD = `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="referrer" content="same-origin"><title>Review books</title><style>:root{color-scheme:light dark}body{font:16px system-ui;max-width:34rem;margin:2rem auto;padding:0 1rem}input,button,label{display:block;margin:.5rem 0;font:inherit}label input{display:inline}</style><h1>Review books</h1>`;

export function createReviewRouter(store: VaultStore, secret: string): Router {
  const router = Router();
  const find = (id: unknown) => (/^vp_[a-f0-9]{12}$/.test(String(id)) ? store.getPack(String(id)) : undefined);

  router.get('/', (_req, res) => {
    const log = store.getAuditLog();
    const ok = store.verifyAuditChain().valid;
    const items = store.getAllPacks().map(([id, p]) => {
      const m = p.metadata;
      const action = isApproved(p, log, ok)
        ? '<p><b>Approved</b></p>'
        : `<p><a href="/api/bookvault/review/${esc(id)}">Read full text</a></p><form method="post" action="/api/bookvault/review"><input type="hidden" name="id" value="${esc(id)}"><input type="hidden" name="mark" value="${fingerprint(p)}"><input name="reviewer" placeholder="Reviewer name" required maxlength="80"><label><input type="checkbox" name="checked" required> I compared the text and details with the original</label><button>Approve</button></form>`;
      return `<section><h2>${esc(m.title)}</h2><p>Author: ${esc(m.author)}<br>Category: ${esc(m.epistemologicalCategory)}<br>Language: ${esc(m.language)}</p>${action}</section>`;
    });
    res.type('html').send(HEAD + (items.join('') || '<p>No books yet.</p>'));
  });

  router.get('/:id', async (req, res) => {
    try {
      const pack = find(req.params.id);
      if (!pack) throw new Error('Book not found');
      const { text } = await decompressFromVedaPack(pack.token, secret);
      res.type('text/plain; charset=utf-8').send(text);
    } catch (err) {
      res.status(400).json({ error: (err as Error).message });
    }
  });

  router.post('/', urlencoded({ extended: false, limit: '10kb' }), (req, res) => {
    const { id, mark, reviewer, checked } = req.body ?? {};
    const pack = find(id);
    if (!pack || mark !== fingerprint(pack) || !String(reviewer ?? '').trim() || checked !== 'on') {
      res.status(400).json({ error: 'Approval incomplete or book changed' });
      return;
    }
    store.appendAudit(APPROVED, env.FOUNDER_EMAIL, `${mark} ${id} reviewer=${String(reviewer).slice(0, 80)}`);
    res.redirect(303, '/api/bookvault/review');
  });
  return router;
}
