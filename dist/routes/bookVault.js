"use strict";
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
exports.createBookVaultRouter = createBookVaultRouter;
const promises_1 = __importDefault(require("node:fs/promises"));
const node_os_1 = __importDefault(require("node:os"));
const express_1 = require("express");
const multer_1 = __importDefault(require("multer"));
const bookVault_1 = require("../services/bookVault");
function createBookVaultRouter(secret, extract) {
    const router = (0, express_1.Router)();
    const upload = (0, multer_1.default)({ dest: node_os_1.default.tmpdir(), limits: { fileSize: 500 * 1024 * 1024, files: 1 } }).single('file');
    const handle = (run) => async (req, res) => {
        try {
            if (!req.file)
                throw new Error('Choose a file');
            const name = Buffer.from(req.file.originalname, 'latin1').toString('utf8'); // keeps Hindi names
            await run(await promises_1.default.readFile(req.file.path), name, res, req.file.mimetype);
        }
        catch (err) {
            res.status(400).json({ error: err.message });
        }
        finally {
            if (req.file)
                await promises_1.default.unlink(req.file.path).catch(() => undefined);
        }
    };
    router.post('/pack', upload, handle(async (buf, name, res) => {
        const { pack, sha256 } = await (0, bookVault_1.packBook)(buf, name, secret);
        res.setHeader('X-Original-SHA256', sha256);
        res.attachment(`${name}.vbk`).type('application/octet-stream').send(pack);
    }));
    router.post('/restore', upload, handle(async (buf, _name, res) => {
        const book = await (0, bookVault_1.unpackBook)(buf, secret);
        res.attachment(book.name).type('application/octet-stream').send(book.data);
    }));
    // Small text copy for search. OCR can misread, so it never replaces the original .vbk.
    router.post('/textcopy', upload, handle(async (buf, name, res, mime) => {
        if (!/\.(pdf|docx|txt|md)$/i.test(name))
            throw new Error('Use PDF, DOCX, TXT or MD');
        const text = await extract(buf, name, mime);
        if (!text.trim())
            throw new Error('No text found');
        const { pack } = await (0, bookVault_1.packBook)(Buffer.from(text, 'utf8'), `${name}.search-copy.txt`, secret);
        res.attachment(`${name}.text.vbk`).type('application/octet-stream').send(pack);
    }));
    return router;
}
