// usage: API_KEY=... node scripts/loadtest.mjs [url] [concurrent] [sockets]
import http from 'node:http';
const u = new URL(process.argv[2] ?? 'http://localhost:4050/v1/search');
const N = Number(process.argv[3] ?? 1000);
const agent = new http.Agent({ keepAlive: true, maxSockets: Number(process.argv[4] ?? 100) }); // like a real main app: pooled connections
const words = ['integrity', 'devanagari', 'sanskrit', 'verify', 'compression', 'philosophy'];
const post = (query) => new Promise((resolve, reject) => {
  const r = http.request({ host: u.hostname, port: u.port, path: u.pathname, method: 'POST', agent,
    headers: { 'content-type': 'application/json', 'x-api-key': process.env.API_KEY } }, (res) => {
    let d = ''; res.on('data', (c) => (d += c)); res.on('end', () => resolve(res.statusCode === 200 && d.includes('"found"')));
  });
  r.on('error', reject); r.end(JSON.stringify({ query }));
});
const pct = (a, p) => a[Math.min(a.length - 1, Math.floor(a.length * p))].toFixed(1);
async function run(label, make, parallel) {
  const lat = []; let bad = 0; const t0 = performance.now();
  const one = async (i) => { const s = performance.now(); try { if (!(await post(make(i)))) bad++; } catch { bad++; } lat.push(performance.now() - s); };
  if (parallel) await Promise.all(Array.from({ length: N }, (_, i) => one(i)));
  else for (let i = 0; i < 200; i++) await one(i);
  lat.sort((a, b) => a - b);
  console.log(`${label}: ${lat.length} req | wall ${(performance.now() - t0).toFixed(0)} ms | p50 ${pct(lat, 0.5)} p95 ${pct(lat, 0.95)} p99 ${pct(lat, 0.99)} ms | errors ${bad}`);
}
await run('1 user, one by one      ', (i) => words[i % 6] + ' check', false);
await run('1000 at once, repeat Qs ', (i) => words[i % 6] + ' check', true);
await run('1000 at once, all unique', (i) => `${words[i % 6]} zq${i}`, true);
