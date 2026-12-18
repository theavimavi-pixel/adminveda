"use strict";
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
exports.unpackBook = unpackBook;
exports.packBook = packBook;
const node_crypto_1 = __importDefault(require("node:crypto"));
const node_util_1 = require("node:util");
const node_zlib_1 = __importDefault(require("node:zlib"));
// File: "VBK1" | salt(16) | iv(12) | tag(16) | AES-256-GCM( metaLen(4) | meta JSON | brotli(original bytes) )
const MAGIC = Buffer.from('VBK1');
const MAX_BYTES = 600 * 1024 * 1024;
const compress = (0, node_util_1.promisify)(node_zlib_1.default.brotliCompress);
const decompress = (0, node_util_1.promisify)(node_zlib_1.default.brotliDecompress);
const scrypt = (0, node_util_1.promisify)(node_crypto_1.default.scrypt);
const sha256 = (b) => node_crypto_1.default.createHash('sha256').update(b).digest('hex');
async function unpackBook(pack, secret) {
    if (pack.length < 48 || !pack.subarray(0, 4).equals(MAGIC))
        throw new Error('Not a .vbk file');
    const d = node_crypto_1.default.createDecipheriv('aes-256-gcm', await scrypt(secret, pack.subarray(4, 20), 32), pack.subarray(20, 32), { authTagLength: 16 });
    d.setAAD(pack.subarray(0, 20));
    d.setAuthTag(pack.subarray(32, 48));
    const plain = Buffer.concat([d.update(pack.subarray(48)), d.final()]); // throws if 1 bit changed
    const n = plain.readUInt32BE(0);
    const meta = JSON.parse(plain.subarray(4, 4 + n).toString('utf8'));
    const data = await decompress(plain.subarray(4 + n), { maxOutputLength: MAX_BYTES });
    if (sha256(data) !== meta.sha256)
        throw new Error('SHA-256 mismatch');
    return { data, ...meta };
}
async function packBook(data, name, secret) {
    if (data.length > MAX_BYTES)
        throw new Error('File too large');
    // PDFs full of scans barely shrink: sample the middle and skip slow settings if so.
    const mid = Math.max(0, (data.length >> 1) - (1 << 19));
    const sample = data.subarray(mid, mid + (1 << 20));
    const dense = sample.length > 65536 &&
        (await compress(sample, { params: { [node_zlib_1.default.constants.BROTLI_PARAM_QUALITY]: 1 } })).length > sample.length * 0.95;
    const body = await compress(data, {
        params: {
            [node_zlib_1.default.constants.BROTLI_PARAM_QUALITY]: dense ? 1 : data.length > 8 * 1024 * 1024 ? 9 : 11,
            [node_zlib_1.default.constants.BROTLI_PARAM_LGWIN]: 24,
            [node_zlib_1.default.constants.BROTLI_PARAM_SIZE_HINT]: data.length,
        },
    });
    const hash = sha256(data);
    const meta = Buffer.from(JSON.stringify({ name, sha256: hash }));
    const len = Buffer.alloc(4);
    len.writeUInt32BE(meta.length);
    const salt = node_crypto_1.default.randomBytes(16);
    const iv = node_crypto_1.default.randomBytes(12);
    const c = node_crypto_1.default.createCipheriv('aes-256-gcm', await scrypt(secret, salt, 32), iv);
    c.setAAD(Buffer.concat([MAGIC, salt]));
    const enc = Buffer.concat([c.update(Buffer.concat([len, meta, body])), c.final()]);
    const pack = Buffer.concat([MAGIC, salt, iv, c.getAuthTag(), enc]);
    // Never hand out a pack that has not been restored and compared byte for byte.
    if (!(await unpackBook(pack, secret)).data.equals(data))
        throw new Error('Round-trip check failed');
    return { pack, sha256: hash };
}
