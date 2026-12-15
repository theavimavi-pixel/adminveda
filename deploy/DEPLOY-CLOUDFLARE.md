# Cloudflare par deploy (Worker + Tunnel)

**Kaun kya chalata hai**
- **Cloudflare Worker** (`worker.js`): login (passcode / fingerprint), dashboard UI, aur `/api` ko backend tak pahunchana.
- **Node backend** (Docker): Gmail, Drive, Vault, search. Ye Workers par nahi chal sakta, isliye kisi hamesha-on machine
  (VPS ya ghar ka PC) par Docker me chalta hai. **Cloudflare Tunnel** se internet par aata hai, koi port kholna nahi padta.

Neeche `example.com` ko apne domain se badlo.

## 1. Backend chalao
```
cp .env.production.example .env      # har CHANGE_ME badlo
docker compose up -d --build app
docker compose logs -f app           # "running at http://localhost:4050" dikhna chahiye
```

## 2. Tunnel
1. Cloudflare Zero Trust > Networks > Tunnels > Create tunnel (Cloudflared) > token copy karo.
2. `.env` me `TUNNEL_TOKEN=...` daalo, phir `docker compose up -d`.
3. Tunnel me Public hostnames jodo:
   - `api.example.com` > HTTP > `app:4050`   (sirf Worker ke liye, PROXY_SECRET ke bina /api band rehta hai)
   - `search.example.com` > HTTP > `app:4051`   (main app ke liye; `SEARCH_WORKERS` 1 ya zyada chahiye)

## 3. Worker
1. `wrangler.toml` me `[vars]` ki lines kholo: `FOUNDER_EMAIL` (backend jaisa) aur `BACKEND_URL = "https://api.example.com"`.
2. `npm install` phir `npx wrangler login`.
3. Secrets (backend `.env` wali values hi): `npx wrangler secret put SESSION_SECRET`, `FOUNDER_PASSCODE`, `PROXY_SECRET`.
4. `npx wrangler deploy`
5. Cloudflare > Workers > admin > Settings > Domains > Custom domain: `admin.example.com`.

## 4. Google (ek baar)
1. console.cloud.google.com: **Gmail API** aur **Google Drive API** enable karo.
2. OAuth client (Web application). Redirect URI: `https://admin.example.com/api/google/callback`. Admin Gmail ko Test user banao.
3. Client ID aur Secret `.env` me daalo, `docker compose up -d`.
4. Dashboard kholo > Connect Google. Ye ek hi baar hota hai, token encrypted save rehta hai.

## 5. Baaki 5 drives
Har drive me ek folder banao aur admin Gmail ke saath **Editor** share karo. Ek minute me "Connected Drives" me 6 drives dikhenge.

## 6. Main app
```
POST https://search.example.com/v1/search
x-api-key: <MAIN_APP_API_KEY>
{"query": "..."}
```
Book search me tabhi aati hai jab dashboard me approve ho chuki ho.

## Check
- `https://admin.example.com` par login hota hai.
- `https://api.example.com/api/drives` **403** deta hai (band hona chahiye).
- Connected Drives tab me 6 drives online.

## Dhyan rakho
- `vault-data` volume aur `VEDAPACK_SECRET_KEY` ka backup rakho.
- Drives se recovery ke baad books ko dobara approve karna padta hai.
- Sirf ek backend instance chalao.
