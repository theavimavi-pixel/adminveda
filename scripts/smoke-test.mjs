const base = (process.argv[2] || "http://localhost:4050").replace(/\/+$/, "");

async function check(name, path, expectedStatuses) {
  try {
    const res = await fetch(`${base}${path}`);
    const ok = expectedStatuses.includes(res.status);
    console.log(`${ok ? "PASS" : "FAIL"} [${res.status}] ${name} (${path})`);
    if (!ok) process.exitCode = 1;
  } catch (err) {
    console.error(`FAIL [ERR] ${name} (${path}): ${err.message}`);
    process.exitCode = 1;
  }
}

await check("Health API", "/api/health", [200]);
await check("Login Shell", "/", [200]);
await check("Offline Vault", "/offline.html", [200]);
await check("Local Vault JS", "/local-vault.js", [200]);
await check("Book Vault Page", "/vault.html", [200]);
await check("PWA Manifest", "/manifest.webmanifest", [200]);
await check("Service Worker", "/sw.js", [200]);
await check("Migration Export Auth Guard", "/api/local-migration/export", [401]);
await check("Book Vault Review Auth Guard", "/api/bookvault/review", [401]);
await check("Enterprise Telemetry Auth Guard", "/api/enterprise/telemetry", [401]);
await check("Enterprise Agents Auth Guard", "/api/enterprise/agents", [401]);
await check("Main-Aligned Studio Auth Guard", "/api/main-aligned/status", [401]);
