"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.hasText = void 0;
exports.ocrPages = ocrPages;
const hasText = (s = '') => s.replace(/\s/g, '').length >= 50;
exports.hasText = hasText;
/** OCRs only the pages without real text, up to `size` at once, keeping page order. */
async function ocrPages(images, native, makeWorker, size) {
    const pages = [];
    const all = [];
    const idle = [];
    const running = new Set();
    let failure;
    let total = 0;
    let ocrCount = 0;
    try {
        for await (const image of images) {
            const i = total++;
            const typed = (native[i] ?? '').trim();
            if ((0, exports.hasText)(typed)) {
                pages[i] = typed;
                continue;
            }
            if (!idle.length && all.length < size) {
                const created = await makeWorker();
                all.push(created);
                idle.push(created);
            }
            while (!idle.length)
                await Promise.race(running);
            if (failure)
                break;
            const worker = idle.pop();
            ocrCount++;
            const job = worker
                .recognize(image)
                .then(({ data }) => {
                const seen = data.text.trim();
                pages[i] = seen.length > typed.length ? seen : typed;
            })
                .catch((err) => {
                failure ??= err;
            })
                .finally(() => {
                idle.push(worker);
                running.delete(job);
            });
            running.add(job);
        }
        await Promise.all(running);
        if (failure)
            throw failure; // never return a book with a silently missing page
    }
    finally {
        await Promise.allSettled(running);
        await Promise.all(all.map((w) => w.terminate()));
    }
    return { pages, total, ocrCount };
}
