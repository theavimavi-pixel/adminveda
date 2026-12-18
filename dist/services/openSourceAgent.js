"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.assertOpenSourceOnly = assertOpenSourceOnly;
exports.getOpenSourceAgentStatus = getOpenSourceAgentStatus;
exports.runOpenSourceScriptureAgent = runOpenSourceScriptureAgent;
/**
 * VedaFlow Open-Source Scripture Agent (v24)
 *
 * Strictly Open-Source Small/Lightweight AI Models ONLY (NO Gemini, NO OpenAI GPT, NO Claude):
 *   1. Cloudflare Workers AI Open-Source Models (10,000 Neurons/day FREE using existing CF_ACCOUNT_ID + CF_API_TOKEN)
 *      -> Qwen 2.5 7B (`@cf/qwen/qwen2.5-7b-instruct-fp8`) with fallback Llama 3.1 8B (`@cf/meta/llama-3.1-8b-instruct-fast`)
 *   2. Ollama Local (100% Free & Offline on Laptop/PC — e.g. `qwen2.5:3b` or `llama3.2:3b` at `http://localhost:11434/v1`)
 *   3. Groq Free Open-Source Cloud (`https://api.groq.com/openai/v1` — `llama-3.1-8b-instant` / `llama-3.3-70b-versatile`)
 *   4. Hugging Face Inference Router (`https://router.huggingface.co/v1` — `Qwen/Qwen2.5-7B-Instruct`)
 *   5. OpenRouter Free Open-Source (`https://openrouter.ai/api/v1` — `qwen/qwen-2.5-7b-instruct:free`)
 *
 * Tasks supported before pushing books from Google Drive to Cloudflare R2 + D1 + KV:
 *   - `matra_and_bhavarth` : Repairs broken OCR matras AND extracts accurate Hindi Bhavarth + English Meaning + Bhasha/Chhanda/Shaili
 *   - `bhavarth_only`      : Keeps original verse verbatim and extracts Hindi Bhavarth + English Meaning + Bhasha/Chhanda/Shaili
 *   - `matra_only`         : Repairs ONLY broken OCR Devanagari matras & conjuncts (no translation)
 */
const env_1 = require("../config/env");
const matraRepairAgent_1 = require("./matraRepairAgent");
const BLOCKED_PROPRIETARY_HOSTS = [
    'generativelanguage.googleapis.com',
    'aiplatform.googleapis.com',
    'api.openai.com',
    'api.anthropic.com',
];
const BLOCKED_PROPRIETARY_MODEL_RE = /(?:^|\/)(?:gemini|gpt-|o1-|o3-|o4-|claude-)/i;
/**
 * Hard Guardrail: ensures Admin's Pre-Sync Agent ONLY ever talks to Open-Source AI models.
 */
function assertOpenSourceOnly(baseUrl, model) {
    const lowUrl = String(baseUrl || '').toLowerCase();
    for (const host of BLOCKED_PROPRIETARY_HOSTS) {
        if (lowUrl.includes(host)) {
            throw new Error(`Blocked proprietary endpoint "${host}". Admin agent only allows Open-Source AI (Ollama, Cloudflare Workers AI Llama/Qwen, Groq, HuggingFace, or OpenRouter OSS).`);
        }
    }
    if (BLOCKED_PROPRIETARY_MODEL_RE.test(String(model || '').trim())) {
        throw new Error(`Blocked proprietary model "${model}". Use an Open-Source model such as Qwen 2.5 (3B/7B), Llama 3.1/3.2 (3B/8B), or Mistral.`);
    }
}
function resolveOpenSourceConfig() {
    const pref = env_1.env.OSS_AI_PROVIDER;
    if (pref === 'disabled')
        return null;
    const customBase = env_1.env.OSS_AI_BASE_URL.trim();
    const apiKey = env_1.env.OSS_AI_API_KEY.trim();
    const customModel = env_1.env.OSS_AI_MODEL.trim();
    const hasCf = Boolean(env_1.env.CF_ACCOUNT_ID.trim() && env_1.env.CF_API_TOKEN.trim());
    const makeOpenAiCompat = (provider, defaultBase, defaultModels, requireKey) => {
        const baseUrl = customBase || defaultBase;
        if (requireKey && !apiKey)
            return null;
        const models = customModel ? [customModel, ...defaultModels.filter((m) => m !== customModel)] : defaultModels;
        assertOpenSourceOnly(baseUrl, models[0]);
        return {
            provider,
            endpointType: 'openai_compatible_oss',
            baseUrl: baseUrl.replace(/\/+$/, ''),
            apiKey,
            models,
        };
    };
    if (pref === 'ollama') {
        return makeOpenAiCompat('ollama', 'http://localhost:11434/v1', ['qwen2.5:3b', 'qwen2.5:7b', 'llama3.2:3b'], false);
    }
    if (pref === 'groq') {
        return makeOpenAiCompat('groq', 'https://api.groq.com/openai/v1', ['llama-3.1-8b-instant', 'llama-3.3-70b-versatile'], true);
    }
    if (pref === 'openrouter') {
        return makeOpenAiCompat('openrouter', 'https://openrouter.ai/api/v1', ['qwen/qwen-2.5-7b-instruct:free', 'meta-llama/llama-3.3-70b-instruct:free'], true);
    }
    if (pref === 'huggingface') {
        return makeOpenAiCompat('huggingface', 'https://router.huggingface.co/v1', ['Qwen/Qwen2.5-7B-Instruct', 'meta-llama/Llama-3.1-8B-Instruct'], true);
    }
    if (pref === 'custom_oss') {
        if (!customBase)
            return null;
        return makeOpenAiCompat('custom_oss', customBase, [customModel || 'qwen2.5:3b'], false);
    }
    if (pref === 'cloudflare_ai') {
        if (!hasCf)
            return null;
        const primary = env_1.env.CF_WORKERS_AI_MODEL.trim() || '@cf/qwen/qwen2.5-7b-instruct-fp8';
        assertOpenSourceOnly('https://api.cloudflare.com', primary);
        return {
            provider: 'cloudflare_ai',
            endpointType: 'cloudflare_workers_ai',
            baseUrl: `https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(env_1.env.CF_ACCOUNT_ID.trim())}/ai/run`,
            apiKey: env_1.env.CF_API_TOKEN.trim(),
            models: [...new Set([primary, '@cf/meta/llama-3.1-8b-instruct-fast'])],
        };
    }
    // pref === 'auto':
    // 1. Explicit OSS_AI_BASE_URL (e.g. local Ollama or Groq/HuggingFace)
    if (customBase) {
        const inferred = customBase.includes('localhost') || customBase.includes('127.0.0.1')
            ? 'ollama'
            : customBase.includes('groq.com')
                ? 'groq'
                : customBase.includes('huggingface.co')
                    ? 'huggingface'
                    : customBase.includes('openrouter.ai')
                        ? 'openrouter'
                        : 'custom_oss';
        const fallbackModels = inferred === 'ollama'
            ? ['qwen2.5:3b', 'llama3.2:3b']
            : inferred === 'groq'
                ? ['llama-3.1-8b-instant', 'llama-3.3-70b-versatile']
                : ['Qwen/Qwen2.5-7B-Instruct'];
        return makeOpenAiCompat(inferred, customBase, fallbackModels, false);
    }
    // 2. Explicit OSS_AI_API_KEY without URL -> default to Groq Free Open-Source
    if (apiKey) {
        return makeOpenAiCompat('groq', 'https://api.groq.com/openai/v1', ['llama-3.1-8b-instant', 'llama-3.3-70b-versatile'], true);
    }
    // 3. Existing Cloudflare Account + API Token -> Cloudflare Workers AI Open-Source (Qwen 2.5 7B / Llama 3.1 8B)
    if (hasCf) {
        const primary = env_1.env.CF_WORKERS_AI_MODEL.trim() || '@cf/qwen/qwen2.5-7b-instruct-fp8';
        assertOpenSourceOnly('https://api.cloudflare.com', primary);
        return {
            provider: 'cloudflare_ai',
            endpointType: 'cloudflare_workers_ai',
            baseUrl: `https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(env_1.env.CF_ACCOUNT_ID.trim())}/ai/run`,
            apiKey: env_1.env.CF_API_TOKEN.trim(),
            models: [...new Set([primary, '@cf/meta/llama-3.1-8b-instruct-fast'])],
        };
    }
    return null;
}
function getOpenSourceAgentStatus() {
    try {
        const cfg = resolveOpenSourceConfig();
        if (!cfg) {
            return {
                ready: false,
                provider: 'none',
                model: '',
                endpointType: 'none',
                note: 'Set OSS_AI_PROVIDER=ollama (local qwen2.5:3b) or groq/huggingface/cloudflare_ai. ₹0 Instant Matra Engine works offline anytime.',
            };
        }
        return {
            ready: true,
            provider: cfg.provider,
            model: cfg.models[0],
            endpointType: cfg.endpointType,
            note: cfg.provider === 'cloudflare_ai'
                ? 'Open-Source Qwen 2.5 / Llama 3.1 on Cloudflare Workers AI (Free 10k Neurons/day)'
                : cfg.provider === 'ollama'
                    ? '100% Local Offline Open-Source Ollama Model'
                    : `Open-Source AI via ${cfg.provider}`,
        };
    }
    catch (err) {
        return {
            ready: false,
            provider: 'blocked',
            model: '',
            endpointType: 'none',
            note: err.message,
        };
    }
}
function buildOpenSourcePrompt(items, task) {
    const system = 'You are an accurate open-source Devanagari OCR Matra & Sanskrit/Hindi/Awadhi/Prakrit Bhavarth assistant. ' +
        'Never fabricate verse numbers, never invent commentary quotes, and return ONLY valid JSON.';
    const taskSpec = task === 'matra_only'
        ? 'TASK: Fix ONLY broken OCR matras (टूटी मात्राएँ), inverted छोटी इ (ि), split vowels/conjuncts, and dandas (।/॥). Keep hindi/english empty strings.'
        : task === 'bhavarth_only'
            ? 'TASK: Keep the original verse text verbatim in `repaired`, and provide a faithful, clear Hindi Bhavarth (`hindi` in Devanagari), concise English meaning (`english`), and compact `bhasha`, `chhanda`, `shaili`.'
            : 'TASK: (1) Repair broken OCR Devanagari matras/conjuncts in `repaired` without changing authentic words; AND (2) Extract faithful, simple Hindi Bhavarth (`hindi` in Devanagari), concise English meaning (`english`), plus compact `bhasha` (e.g. संस्कृत / अवधी / प्राकृत / हिन्दी), `chhanda` (e.g. अनुष्टुप् / चौपाई / दोहा / गद्य), and `shaili` (e.g. शास्त्र श्लोक / स्तोत्र / संवाद).';
    const user = [
        taskSpec,
        'Return ONLY a JSON object with this exact shape (no markdown fences):',
        '{"items":[{"index":0,"repaired":"...","hindi":"सरल हिंदी भावार्थ","english":"Clear English meaning","bhasha":"संस्कृत","chhanda":"अनुष्टुप्","shaili":"शास्त्र श्लोक","note":"short fix note"}]}',
        '',
        'INPUT SHLOKAS:',
        JSON.stringify(items),
    ].join('\n');
    return { system, user };
}
function parseJsonObject(raw) {
    const clean = String(raw || '')
        .trim()
        .replace(/^```(?:json)?\s*/i, '')
        .replace(/\s*```$/i, '')
        .trim();
    const s = clean.indexOf('{');
    const e = clean.lastIndexOf('}');
    if (s === -1 || e <= s)
        return null;
    try {
        return JSON.parse(clean.slice(s, e + 1));
    }
    catch {
        return null;
    }
}
async function fetchWithTimeout(url, init, timeoutMs = 28000) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
        return await fetch(url, { ...init, signal: controller.signal });
    }
    finally {
        clearTimeout(timer);
    }
}
async function runOpenSourceScriptureAgent(params) {
    const task = params.task === 'matra_only' || params.task === 'bhavarth_only' ? params.task : 'matra_and_bhavarth';
    const cfg = resolveOpenSourceConfig();
    if (!cfg) {
        throw new Error('Open-Source AI Agent configure nahi hai. Render/local env mein OSS_AI_PROVIDER (cloudflare_ai / ollama / groq / huggingface / openrouter) set karein — ya bina AI ke Instant Matra Fix (₹0) use karein.');
    }
    // Cap at 10 shlokas per call so small open-source models (3B–8B) stay fast & accurate
    const slice = params.items.slice(0, 10);
    const preparedInput = slice.map((it) => ({
        index: it.index,
        text: task === 'bhavarth_only' ? it.text.normalize('NFC').trim() : (0, matraRepairAgent_1.repairDevanagariMatras)(it.text).repaired,
    }));
    const { system, user } = buildOpenSourcePrompt(preparedInput, task);
    const errors = [];
    let parsed = null;
    let usedModel = cfg.models[0];
    for (const model of cfg.models) {
        assertOpenSourceOnly(cfg.baseUrl, model);
        try {
            let rawText = '';
            if (cfg.endpointType === 'cloudflare_workers_ai') {
                const url = `${cfg.baseUrl}/${model}`;
                const res = await fetchWithTimeout(url, {
                    method: 'POST',
                    headers: {
                        'Content-Type': 'application/json',
                        Authorization: `Bearer ${cfg.apiKey}`,
                    },
                    body: JSON.stringify({
                        messages: [
                            { role: 'system', content: system },
                            { role: 'user', content: user },
                        ],
                        temperature: 0.15,
                        max_tokens: 2400,
                    }),
                });
                if (!res.ok) {
                    const body = await res.text().catch(() => '');
                    errors.push(`CF Workers AI [${model}] HTTP ${res.status}: ${body.slice(0, 120)}`);
                    continue;
                }
                const data = (await res.json());
                const resp = data?.result?.response;
                rawText =
                    typeof resp === 'string'
                        ? resp
                        : resp && typeof resp === 'object'
                            ? JSON.stringify(resp)
                            : String(data?.result?.choices?.[0]?.message?.content || '');
            }
            else {
                const url = `${cfg.baseUrl}/chat/completions`;
                const headers = { 'Content-Type': 'application/json' };
                if (cfg.apiKey)
                    headers.Authorization = `Bearer ${cfg.apiKey}`;
                if (cfg.provider === 'openrouter') {
                    headers['HTTP-Referer'] = 'https://admin.vedaflow.me';
                    headers['X-Title'] = 'VedaFlow Admin Open-Source Agent';
                }
                const res = await fetchWithTimeout(url, {
                    method: 'POST',
                    headers,
                    body: JSON.stringify({
                        model,
                        temperature: 0.15,
                        max_tokens: 2400,
                        messages: [
                            { role: 'system', content: system },
                            { role: 'user', content: user },
                        ],
                    }),
                });
                if (!res.ok) {
                    const body = await res.text().catch(() => '');
                    errors.push(`${cfg.provider} [${model}] HTTP ${res.status}: ${body.slice(0, 120)}`);
                    continue;
                }
                const data = (await res.json());
                rawText = String(data?.choices?.[0]?.message?.content || '');
            }
            const maybe = parseJsonObject(rawText);
            if (maybe && Array.isArray(maybe.items)) {
                parsed = maybe;
                usedModel = model;
                break;
            }
            errors.push(`${cfg.provider} [${model}] returned non-JSON output`);
        }
        catch (err) {
            errors.push(`${cfg.provider} [${model}]: ${err.message}`);
        }
    }
    if (!parsed || !Array.isArray(parsed.items)) {
        throw new Error(`Open-Source AI Agent error (${cfg.provider}): ${errors.join(' | ').slice(0, 260)}. ` +
            (cfg.provider === 'cloudflare_ai'
                ? 'Check karein ki aapke CF_API_TOKEN mein "Workers AI: Read" permission enabled ho, ya OSS_AI_PROVIDER=groq / ollama set karein.'
                : 'Check karein ki aapka Open-Source endpoint/key active ho.'));
    }
    const byIndex = new Map();
    for (const row of parsed.items) {
        const idx = Number(row.index);
        if (Number.isInteger(idx))
            byIndex.set(idx, row);
    }
    const processed = slice.map((orig, pos) => {
        const hit = byIndex.get(orig.index) ?? parsed?.items?.[pos];
        const preClean = task === 'bhavarth_only' ? orig.text.normalize('NFC').trim() : (0, matraRepairAgent_1.repairDevanagariMatras)(orig.text).repaired;
        const repaired = task === 'bhavarth_only'
            ? orig.text.normalize('NFC').trim()
            : typeof hit?.repaired === 'string' && hit.repaired.trim().length > 0
                ? hit.repaired.normalize('NFC').trim()
                : preClean;
        return {
            index: orig.index,
            verse: String(orig.verse ?? orig.index + 1),
            before: orig.text,
            after: repaired,
            changed: repaired !== orig.text.trim(),
            hindi: task === 'matra_only' ? '' : String(hit?.hindi || '').normalize('NFC').trim().slice(0, 1200),
            english: task === 'matra_only' ? '' : String(hit?.english || '').trim().slice(0, 1200),
            bhasha: task === 'matra_only' ? '' : String(hit?.bhasha || '').trim().slice(0, 80),
            chhanda: task === 'matra_only' ? '' : String(hit?.chhanda || '').trim().slice(0, 80),
            shaili: task === 'matra_only' ? '' : String(hit?.shaili || '').trim().slice(0, 80),
            note: String(hit?.note || (repaired !== orig.text.trim() ? 'Open-source matra/bhavarth processed' : 'Processed')).trim().slice(0, 180),
        };
    });
    return {
        provider: cfg.provider,
        model: usedModel,
        task,
        items: processed,
    };
}
