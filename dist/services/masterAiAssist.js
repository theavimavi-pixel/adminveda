"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.getMasterAiStatus = getMasterAiStatus;
exports.runMasterAiAssist = runMasterAiAssist;
/**
 * VedaFlow Admin Master Agent — Dual AI Helper (OpenAI + Groq) (v29)
 *
 * Explicitly supports BOTH OpenAI (ChatGPT) and Groq so the Founder can plug in
 * either or both API keys (OPENAI_API_KEY / GROQ_API_KEY) and select provider
 * via MASTER_AI_PROVIDER (`auto` | `groq` | `openai` | `disabled`) or per-request.
 *
 * Produces the EXACT Main App (`vedaflow.me`) Shloka + Shastra Preservation JSON
 * structure rendered by `public/js/ui.js` (`renderShlokaCard`).
 */
const env_1 = require("../config/env");
function getMasterAiStatus() {
    const groqConfigured = Boolean(env_1.env.GROQ_API_KEY.trim());
    const openaiConfigured = Boolean(env_1.env.OPENAI_API_KEY.trim());
    const pref = env_1.env.MASTER_AI_PROVIDER;
    let activeDefaultProvider = 'offline_deterministic';
    if (pref === 'groq' && groqConfigured)
        activeDefaultProvider = 'groq';
    else if (pref === 'openai' && openaiConfigured)
        activeDefaultProvider = 'openai';
    else if (pref === 'auto') {
        if (groqConfigured)
            activeDefaultProvider = 'groq';
        else if (openaiConfigured)
            activeDefaultProvider = 'openai';
    }
    return {
        providerPreference: pref,
        groqConfigured,
        openaiConfigured,
        activeDefaultProvider,
        groqModels: [env_1.env.GROQ_MODEL, env_1.env.GROQ_FALLBACK_MODEL].filter(Boolean),
        openaiModels: [env_1.env.OPENAI_MODEL, env_1.env.OPENAI_FALLBACK_MODEL].filter(Boolean),
        ready: activeDefaultProvider !== 'offline_deterministic',
    };
}
function parseJsonStrict(raw) {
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
async function callOpenAiCompatible(params) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), params.timeoutMs ?? 9_000);
    try {
        const res = await fetch(`${params.baseUrl.replace(/\/+$/, '')}/chat/completions`, {
            method: 'POST',
            signal: controller.signal,
            headers: {
                'Content-Type': 'application/json',
                Authorization: `Bearer ${params.apiKey}`,
            },
            body: JSON.stringify({
                model: params.model,
                temperature: 0.15,
                max_tokens: 2200,
                response_format: { type: 'json_object' },
                messages: [
                    { role: 'system', content: params.system },
                    { role: 'user', content: params.user },
                ],
            }),
        });
        if (!res.ok) {
            const txt = await res.text().catch(() => '');
            throw new Error(`HTTP ${res.status}: ${txt.slice(0, 180)}`);
        }
        const data = (await res.json());
        return String(data?.choices?.[0]?.message?.content || '');
    }
    finally {
        clearTimeout(timer);
    }
}
function buildProviderChain(requested) {
    const pref = requested && requested !== 'auto' ? requested : env_1.env.MASTER_AI_PROVIDER;
    if (pref === 'disabled')
        return [];
    const geminiEntry = (env_1.env.GEMINI_API_KEY || '').trim()
        ? {
            provider: 'gemini',
            baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai',
            apiKey: (env_1.env.GEMINI_API_KEY || '').trim(),
            models: [...new Set([(env_1.env.GEMINI_MODEL || '').trim() || 'gemini-3.8-flash', (env_1.env.GEMINI_FALLBACK_MODEL || '').trim() || 'gemini-3.5-flash', 'gemini-3.1-flash-lite'])],
        }
        : null;
    const groqEntry = env_1.env.GROQ_API_KEY.trim()
        ? {
            provider: 'groq',
            baseUrl: env_1.env.GROQ_BASE_URL.trim() || 'https://api.groq.com/openai/v1',
            apiKey: env_1.env.GROQ_API_KEY.trim(),
            models: [...new Set([env_1.env.GROQ_MODEL.trim() || 'llama-3.3-70b-versatile', env_1.env.GROQ_FALLBACK_MODEL.trim() || 'llama-3.1-8b-instant'])],
        }
        : null;
    const openaiEntry = env_1.env.OPENAI_API_KEY.trim()
        ? {
            provider: 'openai',
            baseUrl: env_1.env.OPENAI_BASE_URL.trim() || 'https://api.openai.com/v1',
            apiKey: env_1.env.OPENAI_API_KEY.trim(),
            models: [...new Set([env_1.env.OPENAI_MODEL.trim() || 'gpt-4o-mini', env_1.env.OPENAI_FALLBACK_MODEL.trim() || 'gpt-4.1-mini'])],
        }
        : null;
    if (pref === 'gemini')
        return [geminiEntry, groqEntry, openaiEntry].filter((x) => Boolean(x));
    if (pref === 'groq')
        return [geminiEntry, groqEntry, openaiEntry].filter((x) => Boolean(x));
    if (pref === 'openai')
        return [openaiEntry, groqEntry].filter((x) => Boolean(x));
    // auto: Groq first (fast millisecond-class LPU inference), automatic fallback to OpenAI
    return [geminiEntry, groqEntry, openaiEntry].filter((x) => Boolean(x));
}
/**
 * Assists the Admin Master Agent using OpenAI or Groq to format a passage into the
 * exact Main App (`vedaflow.me`) display structure. Gracefully falls back to
 * offline deterministic enrichment if no API key is set yet.
 */
async function runMasterAiAssist(params) {
    const t0 = performance.now();
    const chain = buildProviderChain(params.preferredProvider);
    const warnings = [];
    if (chain.length === 0) {
        return {
            usedExternalAi: false,
            provider: 'offline_deterministic',
            model: 'local-master-rules-v29',
            durationMs: Number((performance.now() - t0).toFixed(2)),
            howAiAssisted: 'No GROQ_API_KEY or OPENAI_API_KEY configured yet — Admin Master Agent completed instant deterministic Main-App structuring locally. Add GROQ_API_KEY or OPENAI_API_KEY in .env to activate live Groq/OpenAI assistance.',
            structured: {},
            warnings: ['Configure GROQ_API_KEY and/or OPENAI_API_KEY to enable live Groq/OpenAI Master Agent enrichment.'],
        };
    }
    const system = [
        'You are the VedaFlow Admin Master Agent AI Assistant (aligned 100% with VedaFlow Main App v5.2.4).',
        'Never alter authentic original Sanskrit/Awadhi scripture text silently; preserve `sanskrit` verbatim.',
        'Never invent fake verse numbers, chapters, or citations. If uncertain, state clearly.',
        'Never include PDF filenames or uploader names.',
        'Return ONLY a valid JSON object matching the exact Main App card schema.',
    ].join(' ');
    const user = [
        'Transform the Minor Agent 1 & Minor Agent 2 extraction into the exact Main App User Card JSON:',
        'Required JSON keys:',
        '{',
        '  "scriptureTitle": "Canonical Granth name (Hindi + English)",',
        '  "traditionCategory": "Veda / Upanishad / Itihasa / Purana / Stotra / Shastra",',
        '  "editionTitle": "Edition name if supported by content",',
        '  "divisionPath": "Kanda / Parva / Skandha / Adhyaya",',
        '  "verse": "Math numerals e.g. 2.47 or 1",',
        '  "transliteration": "Accurate IAST transliteration",',
        '  "bhasha": "संस्कृत (Sanskrit) / अवधी (Awadhi) / वैदिक संस्कृत",',
        '  "chhanda": "Meter e.g. अनुष्टुप् / चौपाई / पञ्चचामर",',
        '  "shaili": "Style e.g. शास्त्र श्लोक / भक्ति स्तोत्र",',
        '  "provenance": "Granth • Section • #Verse",',
        '  "hindi": "सरल और स्पष्ट हिन्दी अर्थ (2-3 वाक्य)",',
        '  "english": "Clear and accurate English meaning (2-3 sentences)",',
        '  "detailedHindi": "विस्तृत हिन्दी भावार्थ एवं शास्त्रीय व्याख्या",',
        '  "detailedEnglish": "Detailed scholarly English commentary",',
        '  "commentatorsNote": "पारंपरिक आचार्य भाष्य या परंपरागत संदर्भ (यदि ज्ञात हो)",',
        '  "takeaway": "✦ मुख्य जीवन सूत्र (व्यावहारिक शिक्षा — स्पष्ट व्याख्या के रूप में)",',
        '  "contextIntelligence": {',
        '    "speakerName": "वक्ता / रचयिता",',
        '    "speakerRole": "भूमिका",',
        '    "addressedTo": "किसको कहा गया / किसकी स्तुति",',
        '    "placeLocation": "स्थान",',
        '    "beforeEvent": "इससे पहले क्या हुआ",',
        '    "causeOrQuestion": "क्यों बोला गया / मुख्य कारण",',
        '    "intendedSubject": "मुख्य विषय",',
        '    "afterEvent": "इसके बाद क्या हुआ",',
        '    "connectedCharacters": ["..."],',
        '    "connectedConcepts": ["..."]',
        '  },',
        '  "padachheda": [{"word":"...","transliteration":"...","meaningHi":"...","meaningEn":"...","grammar":"...","dhatu":"","vibhakti":""}],',
        '  "searchAliases": ["Hindi, English, Hinglish, Romanized search aliases for instant Main App lookup"],',
        '  "howAiAssisted": "Short Hindi+English explanation of how AI verified/enriched this for the Master Agent"',
        '}',
        '',
        `ORIGINAL TEXT (PRESERVE VERBATIM): ${params.originalText}`,
        `MINOR AGENT 1 SUMMARY: ${params.minorAgent1Summary}`,
        `MINOR AGENT 2 DRAFT: ${JSON.stringify(params.minorAgent2Draft)}`,
        params.founderFeedback
            ? `FOUNDER DENIAL FEEDBACK (MUST ADDRESS THOROUGHLY IN THIS RE-CHECK): ${params.founderFeedback}`
            : '',
    ]
        .filter(Boolean)
        .join('\n');
    for (const entry of chain) {
        for (const model of entry.models) {
            try {
                const raw = await callOpenAiCompatible({
                    baseUrl: entry.baseUrl,
                    apiKey: entry.apiKey,
                    model,
                    system,
                    user,
                });
                const parsed = parseJsonStrict(raw);
                if (parsed) {
                    const howAiAssisted = typeof parsed.howAiAssisted === 'string' && parsed.howAiAssisted.trim()
                        ? parsed.howAiAssisted.trim()
                        : `${entry.provider.toUpperCase()} (${model}) structured bilingual meanings, context, padachheda, and Main-App search aliases for Master Agent cross-check.`;
                    return {
                        usedExternalAi: true,
                        provider: entry.provider,
                        model,
                        durationMs: Number((performance.now() - t0).toFixed(2)),
                        howAiAssisted,
                        structured: parsed,
                        warnings,
                    };
                }
                warnings.push(`${entry.provider}/${model} returned non-JSON output`);
            }
            catch (err) {
                warnings.push(`${entry.provider}/${model}: ${err.message}`);
            }
        }
    }
    return {
        usedExternalAi: false,
        provider: 'offline_deterministic',
        model: 'local-master-fallback-v29',
        durationMs: Number((performance.now() - t0).toFixed(2)),
        howAiAssisted: `External AI call fallback triggered (${warnings.join(' | ').slice(0, 180)}). Master Agent completed deterministic Main-App structuring.`,
        structured: {},
        warnings,
    };
}
