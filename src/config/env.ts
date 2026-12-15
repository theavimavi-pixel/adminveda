import 'dotenv/config';
import { z } from 'zod';

const envSchema = z.object({
  PORT: z.coerce.number().int().positive().default(4050),
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),

  // Founder Passcode (9-digit default: 202620206; override via FOUNDER_PASSCODE env var on Render)
  FOUNDER_PASSCODE: z
    .string()
    .regex(/^\d{8,12}$/, 'FOUNDER_PASSCODE must be 8 to 12 digits')
    .default('202620206'),

  // Personal Gmail ya koi bhi email jo aap Founder Audit / Legacy Login ke liye use karna chahein
  FOUNDER_EMAIL: z.string().email().default('founder@gmail.com'),
  FOUNDER_PASSWORD: z.string().min(8).default('ChangeMeToStrongFounderPassword123!'),
  SESSION_SECRET: z.string().min(16).default('dev-founder-session-secret-change-me-32'),

  VEDAPACK_SECRET_KEY: z.string().min(16).default('dev-vedapack-aes256-secret-key-32ch'),

  // Personal @gmail.com + Personal Google Drive OAuth 2.0 (FREE — No Google Workspace required!)
  GOOGLE_CLIENT_ID: z.string().optional().default(''),
  GOOGLE_CLIENT_SECRET: z.string().optional().default(''),
  GOOGLE_REDIRECT_URI: z.string().default('http://localhost:4050/api/google/callback'),
  GOOGLE_DRIVE_FOLDER_ID: z.string().optional().default(''),
  GOOGLE_REFRESH_TOKEN: z.string().optional().default(''),

  // Personal Gmail Inbox Filter (taaki aapke personal/bank/shopping emails dashboard mein na aayein)
  GMAIL_SUPPORT_QUERY: z
    .string()
    .default('label:VedaFlow-Support OR subject:("VedaFlow" AND (support OR help OR billing OR query))'),
  GMAIL_REPORT_QUERY: z
    .string()
    .default('label:VedaFlow-Report OR subject:("VedaFlow" AND (report OR bug OR citation OR flag))'),

  VEDAFLOW_MAIN_API_URL: z.string().default('http://localhost:4000/api/v1'),
  VEDAFLOW_ADMIN_API_KEY: z.string().optional().default(''),
  MAIN_APP_API_KEY: z.string().optional().default(''),
  SEARCH_RATE_PER_MIN: z.coerce.number().int().min(60).default(120000),
  PROXY_SECRET: z.string().default('').refine((v) => v === '' || v.length >= 32, 'PROXY_SECRET must be 32+ characters'),
  SEARCH_WORKERS: z.coerce.number().int().min(0).max(64).default(0),
  SEARCH_PORT: z.coerce.number().int().positive().default(4051),
  DRIVE_AUTO_SYNC_MINUTES: z.coerce.number().int().min(0).max(1440).default(0),

  // Comma-separated extra origins allowed to call the API with cookies (default: same-origin only)
  ALLOWED_ORIGINS: z.string().optional().default(''),

  // VedaCipher v1 + Cloudflare Edge (R2 + KV + D1) Stateless Sync
  VEDA_MASTER_KEY: z.string().optional().default(''),
  VEDA_INDEX_KEY: z.string().optional().default(''),
  VEDA_ACTIVE_KEY_ID: z.string().optional().default('k1'),
  CF_ACCOUNT_ID: z.string().optional().default(''),
  CF_API_TOKEN: z.string().optional().default(''),
  CF_R2_BUCKET: z.string().optional().default(''),
  CF_KV_NAMESPACE_ID: z.string().optional().default(''),
  CF_D1_DATABASE_ID: z.string().optional().default(''),
  // Protects Cloudflare Free Tier KV 1,000 writes/day limit (0 = D1 blind-index + R2 only)
  CF_KV_WRITE_CAP: z.coerce.number().int().min(0).max(10000).default(500),

  // Open-Source Lightweight AI Agent (Pre-Sync Matra Repair + Hindi/English Bhavarth Extraction)
  // Strictly Open-Source only (NO Gemini / NO OpenAI GPT). ₹0 Instant Matra Agent always works offline.
  OSS_AI_PROVIDER: z
    .enum(['auto', 'cloudflare_ai', 'ollama', 'groq', 'openrouter', 'huggingface', 'custom_oss', 'disabled'])
    .default('auto'),
  OSS_AI_BASE_URL: z.string().optional().default(''),
  OSS_AI_API_KEY: z.string().optional().default(''),
  OSS_AI_MODEL: z.string().optional().default(''),
  CF_WORKERS_AI_MODEL: z.string().optional().default('@cf/qwen/qwen2.5-7b-instruct-fp8'),

  DEMO_MODE: z
    .string()
    .default('true')
    .transform((v) => v !== 'false'),
});

const parsedEnv = envSchema.parse(process.env);

if (parsedEnv.NODE_ENV === 'production') {
  const insecure = (
    [
      ['FOUNDER_PASSCODE', '202620206'],
      ['FOUNDER_PASSWORD', 'ChangeMeToStrongFounderPassword123!'],
      ['SESSION_SECRET', 'dev-founder-session-secret-change-me-32'],
      ['VEDAPACK_SECRET_KEY', 'dev-vedapack-aes256-secret-key-32ch'],
    ] as const
  ).filter(([key, def]) => parsedEnv[key] === def);
  if (insecure.length > 0) {
    throw new Error(
      `Refusing to start in production with default secrets. Set: ${insecure.map(([k]) => k).join(', ')}`
    );
  }
}

export type FounderAdminEnv = z.infer<typeof envSchema>;
export const env: FounderAdminEnv = parsedEnv;
