import fs from 'node:fs/promises';
import os from 'node:os';
import { Router, type Request, type Response } from 'express';
import multer from 'multer';
import { packBook, unpackBook } from '../services/bookVault';

export function createBookVaultRouter(
  secret: string,
  extract: (buf: Buffer, name: string, mime: string) => Promise<string>,
): Router {
  const router = Router();
  const upload = multer({ dest: os.tmpdir(), limits: { fileSize: 500 * 1024 * 1024, files: 1 } }).single('file');
  const handle = (run: (buf: Buffer, name: string, res: Response, mime: string) => Promise<void>) =>
    async (req: Request, res: Response) => {
      try {
        if (!req.file) throw new Error('Choose a file');
        const name = Buffer.from(req.file.originalname, 'latin1').toString('utf8'); // keeps Hindi names
        await run(await fs.readFile(req.file.path), name, res, req.file.mimetype);
      } catch (err) {
        res.status(400).json({ error: (err as Error).message });
      } finally {
        if (req.file) await fs.unlink(req.file.path).catch(() => undefined);
      }
    };
  router.post('/pack', upload, handle(async (buf, name, res) => {
    const { pack, sha256 } = await packBook(buf, name, secret);
    res.setHeader('X-Original-SHA256', sha256);
    res.attachment(`${name}.vbk`).type('application/octet-stream').send(pack);
  }));
  router.post('/restore', upload, handle(async (buf, _name, res) => {
    const book = await unpackBook(buf, secret);
    res.attachment(book.name).type('application/octet-stream').send(book.data);
  }));
  // Small text copy for search. OCR can misread, so it never replaces the original .vbk.
  router.post('/textcopy', upload, handle(async (buf, name, res, mime) => {
    if (!/\.(pdf|docx|txt|md)$/i.test(name)) throw new Error('Use PDF, DOCX, TXT or MD');
    const text = await extract(buf, name, mime);
    if (!text.trim()) throw new Error('No text found');
    const { pack } = await packBook(Buffer.from(text, 'utf8'), `${name}.search-copy.txt`, secret);
    res.attachment(`${name}.text.vbk`).type('application/octet-stream').send(pack);
  }));
  return router;
}
