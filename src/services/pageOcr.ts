export interface OcrWorker {
  recognize(image: Buffer): Promise<{ data: { text: string } }>;
  terminate(): Promise<unknown>;
}

export const hasText = (s = '') => s.replace(/\s/g, '').length >= 50;

/** OCRs only the pages without real text, up to `size` at once, keeping page order. */
export async function ocrPages(
  images: AsyncIterable<Buffer>,
  native: string[],
  makeWorker: () => Promise<OcrWorker>,
  size: number,
) {
  const pages: string[] = [];
  const all: OcrWorker[] = [];
  const idle: OcrWorker[] = [];
  const running = new Set<Promise<void>>();
  let failure: Error | undefined;
  let total = 0;
  let ocrCount = 0;
  try {
    for await (const image of images) {
      const i = total++;
      const typed = (native[i] ?? '').trim();
      if (hasText(typed)) {
        pages[i] = typed;
        continue;
      }
      if (!idle.length && all.length < size) {
        const created = await makeWorker();
        all.push(created);
        idle.push(created);
      }
      while (!idle.length) await Promise.race(running);
      if (failure) break;
      const worker = idle.pop() as OcrWorker;
      ocrCount++;
      const job: Promise<void> = worker
        .recognize(image)
        .then(({ data }) => {
          const seen = data.text.trim();
          pages[i] = seen.length > typed.length ? seen : typed;
        })
        .catch((err: Error) => {
          failure ??= err;
        })
        .finally(() => {
          idle.push(worker);
          running.delete(job);
        });
      running.add(job);
    }
    await Promise.all(running);
    if (failure) throw failure; // never return a book with a silently missing page
  } finally {
    await Promise.allSettled(running);
    await Promise.all(all.map((w) => w.terminate()));
  }
  return { pages, total, ocrCount };
}
