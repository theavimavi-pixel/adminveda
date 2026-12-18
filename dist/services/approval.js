"use strict";
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
exports.APPROVED = void 0;
exports.fingerprint = fingerprint;
exports.isApproved = isApproved;
const node_crypto_1 = __importDefault(require("node:crypto"));
exports.APPROVED = 'PACK_APPROVED';
/** Covers the text and the attribution sent with it. */
function fingerprint({ sha256, metadata: m }) {
    const fields = [sha256, m.title, m.author, m.language, m.epistemologicalCategory];
    return node_crypto_1.default.createHash('sha256').update(JSON.stringify(fields)).digest('hex');
}
/** Fails closed: a broken audit chain means nothing counts as approved. */
function isApproved(pack, log, chainValid) {
    const mark = fingerprint(pack);
    return chainValid && log.some((e) => e.action === exports.APPROVED && e.details.startsWith(mark));
}
