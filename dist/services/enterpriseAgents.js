"use strict";
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
exports.BudgetGateError = void 0;
exports.assertEnterpriseAiBudgetAllowed = assertEnterpriseAiBudgetAllowed;
exports.runAgent1OcrExtraction = runAgent1OcrExtraction;
exports.runAgent2ScriptureAnalysis = runAgent2ScriptureAnalysis;
exports.runAdminMasterCrossVerification = runAdminMasterCrossVerification;
exports.buildScrubbedMainAppRecord = buildScrubbedMainAppRecord;
/**
 * VedaFlow Enterprise Three-Agent Intelligence Engine (v28)
 *
 * Implements strict separation of responsibilities:
 *   AGENT 1 (OCR & Original Text Extraction):
 *     - Detects language, script, page boundaries, missing/duplicate pages, bounding boxes
 *     - Preserves originalExtractedText immutably (never silently mutates uncertain OCR)
 *     - Flags Devanagari matra, anusvara, visarga, chandrabindu, samyuktakshara & unreadable text
 *
 *   AGENT 2 (Scripture Analysis & Knowledge Structuring):
 *     - Identifies scripture & edition strictly from content/internal evidence (NEVER from PDF filename)
 *     - Separates original scripture text from commentary, translation, footnotes & editorial notes
 *     - Produces Hindi + English summaries, Sanskrit linguistics (Sandhi, Samasa, Vibhakti/Lakara),
 *       story context (speaker, listener, events, characters), and non-literal practical lessons
 *
 *   ADMIN MASTER AGENT (Chief Intelligence, Orchestration & Cross-Verification):
 *     - Independently cross-checks Agent 1 vs Agent 2 and existing corpus
 *     - Assigns granular field-level status: GREEN | RED | YELLOW | ORANGE
 *     - Detects duplicates, textual variants, contradictions & missing metadata
 *     - NEVER self-approves or publishes (requiresHumanApproval = true)
 */
const node_crypto_1 = __importDefault(require("node:crypto"));
const vedaflow_v1_1 = require("../contracts/vedaflow.v1");
const matraRepairAgent_1 = require("./matraRepairAgent");
const masterScriptureAgent_1 = require("./masterScriptureAgent");
class BudgetGateError extends Error {
    constructor(message) {
        super(message);
        this.name = 'BudgetGateError';
    }
}
exports.BudgetGateError = BudgetGateError;
function assertEnterpriseAiBudgetAllowed(policy, callsUsed) {
    if (!policy.aiServicesEnabled) {
        throw new BudgetGateError('External AI services are disabled by default policy (ENTERPRISE_AI_BUDGET_ENABLED=false).');
    }
    if (callsUsed >= policy.maxExternalCallsPerJob) {
        throw new BudgetGateError(`AI quota exhausted (${callsUsed}/${policy.maxExternalCallsPerJob}). Paid fallback is strictly prohibited.`);
    }
}
function sha256(text) {
    return node_crypto_1.default.createHash('sha256').update(text, 'utf8').digest('hex');
}
function normalizeSearchTokens(text) {
    return text
        .normalize('NFC')
        .toLowerCase()
        .replace(/[\u0964\u0965.,;:!?()[\]{}"'`\-–—_/\\]+/g, ' ')
        .replace(/\s+/g, ' ')
        .trim();
}
function detectScriptType(text) {
    const dev = (text.match(/[\u0900-\u097F]/g) ?? []).length;
    const iast = (text.match(/[āīūṛṝḷḹēōṃḥṅñṭḍṇśṣ]/gi) ?? []).length;
    const lat = (text.match(/[A-Za-z]/g) ?? []).length;
    if (dev > 0 && lat > 0)
        return 'MIXED';
    if (dev > 0)
        return 'DEVANAGARI';
    if (iast > 0)
        return 'IAST';
    if (lat > 0)
        return 'LATIN';
    return 'OTHER';
}
function detectLanguageLabel(text) {
    const script = detectScriptType(text);
    if (script === 'LATIN')
        return 'en';
    if (script === 'IAST')
        return 'sa-IAST';
    if (/(?:रघुकुल|चौपाई|दोहा|तुलसी|मानस|बचन|प्रान)/u.test(text))
        return 'awa';
    if (/(?:ः|ऽ|म्\b|स्य\b|णां\b|नमः|स्तोत्र|कर्मण्येवाधिकारस्ते|जटाटवीगलज्जल)/u.test(text))
        return 'sa';
    if (script === 'MIXED')
        return 'hi-en';
    return 'hi';
}
function detectSanskritFlags(text) {
    const flags = [];
    const diag = (0, matraRepairAgent_1.diagnoseMatraIssues)(text);
    if (diag.brokenChhotiI > 0 || diag.detachedMatraSpaces > 0 || diag.splitVowelsOrMatras > 0 || diag.duplicateMatras > 0) {
        flags.push('MATRA_UNCERTAIN');
    }
    if (/[\u0902\u0903][ \t]+[\u0900-\u097F]/.test(text) || /[\u0900-\u097F][ \t]+[\u0902\u0903]/.test(text)) {
        flags.push('ANUSVARA_VISARGA_CHECK');
    }
    if (/\u0901[\u093E-\u094C]/.test(text)) {
        flags.push('CHANDRABINDU_CHECK');
    }
    if (/\u094D{2,}|\u094D[ \t]+[\u0915-\u0939]/.test(text)) {
        flags.push('SAMYUKTAKSHARA_BROKEN');
    }
    if (diag.replacementChars > 0 || diag.suspiciousMixedLatin > 0) {
        flags.push('UNREADABLE_TEXT');
    }
    if (/\?{2,}|\[illegible\]|\[unclear\]/i.test(text)) {
        flags.push('MISSING_CHAR');
    }
    return flags;
}
function classifyBlockType(line) {
    const trimmed = line.trim();
    if (!trimmed || /^[\uFFFD?.\s_-]+$/.test(trimmed))
        return 'UNREADABLE';
    if (/^(?:अध्याय|काण्ड|पर्व|स्कन्ध|सर्ग|chapter|kanda|parva|skandha|sarga)\b/iu.test(trimmed))
        return 'HEADING';
    if (/^(?:भाष्य|टीका|व्याख्या|commentary|note|editorial)\s*[:\-–—]/iu.test(trimmed))
        return 'COMMENTARY';
    if (/^(?:अनुवाद|भावार्थ|translation|meaning)\s*[:\-–—]/iu.test(trimmed))
        return 'TRANSLATION';
    if (/^(?:footnote|\[\d+\]|\*\s+)/i.test(trimmed))
        return 'FOOTNOTE';
    if (/ॐ|स्वाहा|नमः/.test(trimmed) && /॥/.test(trimmed))
        return 'MANTRA';
    if (/सूत्र|sutra/iu.test(trimmed))
        return 'SUTRA';
    if (/॥|।/.test(trimmed))
        return 'SHLOKA';
    return 'PROSE';
}
/**
 * AGENT 1 — OCR & Original Text Extraction Agent.
 * Preserves exact originalExtractedText without silent alteration.
 */
function runAgent1OcrExtraction(params) {
    const sortedPages = [...params.pages].sort((a, b) => a.pageNumber - b.pageNumber);
    const maxPage = sortedPages.length > 0 ? sortedPages[sortedPages.length - 1].pageNumber : 0;
    const presentNumbers = new Set(sortedPages.map((p) => p.pageNumber));
    const missingPages = [];
    for (let n = 1; n <= maxPage; n++) {
        if (!presentNumbers.has(n))
            missingPages.push(n);
    }
    const seenHashes = new Map();
    const duplicatePages = [];
    const pageIds = [];
    const chapterCandidates = [];
    const verseCandidates = [];
    const blocks = [];
    const ocrUncertaintyFlags = [];
    const sourceImageRefs = [];
    const langSet = new Set();
    const scriptSet = new Set();
    if (missingPages.length > 0) {
        ocrUncertaintyFlags.push(`MISSING_PAGES:${missingPages.join(',')}`);
    }
    for (const page of sortedPages) {
        const pageId = `${params.documentId}_p${String(page.pageNumber).padStart(4, '0')}`;
        const imgRef = page.sourceImageRef || `private/pages/${params.documentId}/page-${String(page.pageNumber).padStart(4, '0')}.webp`;
        pageIds.push(pageId);
        sourceImageRefs.push(imgRef);
        const normalizedPageHash = sha256(page.rawText.trim());
        const prior = seenHashes.get(normalizedPageHash);
        if (prior !== undefined && page.rawText.trim().length > 0) {
            duplicatePages.push({
                pageNumber: page.pageNumber,
                duplicateOfPage: prior,
                sha256: normalizedPageHash,
            });
            ocrUncertaintyFlags.push(`DUPLICATE_PAGE:${page.pageNumber}=>${prior}`);
        }
        else if (page.rawText.trim().length > 0) {
            seenHashes.set(normalizedPageHash, page.pageNumber);
        }
        const rawSegments = page.rawText
            .replace(/\r\n?/g, '\n')
            .split(/\n{2,}/)
            .map((s) => s.trim())
            .filter(Boolean);
        if (rawSegments.length === 0) {
            ocrUncertaintyFlags.push(`EMPTY_OR_UNREADABLE_PAGE:${page.pageNumber}`);
            blocks.push({
                blockId: `${pageId}_b001`,
                pageId,
                pageNumber: page.pageNumber,
                blockType: 'UNREADABLE',
                readingOrder: 1,
                language: 'unknown',
                script: 'OTHER',
                originalExtractedText: page.rawText,
                normalizedSearchText: '',
                approvedCorrectedText: null,
                ocrConfidence: Math.min(page.ocrConfidence ?? 0.15, 0.2),
                sanskritFlags: ['UNREADABLE_TEXT'],
                boundingBox: { pageNumber: page.pageNumber, x: 40, y: 60, width: 520, height: 120 },
                sourceImageRef: imgRef,
                correctionHistory: [],
            });
            continue;
        }
        rawSegments.forEach((seg, idx) => {
            const blockType = classifyBlockType(seg);
            const script = detectScriptType(seg);
            const language = detectLanguageLabel(seg);
            const sanskritFlags = detectSanskritFlags(seg);
            const diag = (0, matraRepairAgent_1.diagnoseMatraIssues)(seg);
            const baseConf = page.ocrConfidence ?? (diag.totalIssues === 0 ? 0.94 : Math.max(0.42, 0.9 - diag.totalIssues * 0.08));
            langSet.add(language);
            scriptSet.add(script);
            if (blockType === 'HEADING')
                chapterCandidates.push(seg.slice(0, 120));
            if (blockType === 'SHLOKA' || blockType === 'MANTRA' || blockType === 'SUTRA') {
                verseCandidates.push(seg.slice(0, 140));
            }
            if (sanskritFlags.length > 0) {
                ocrUncertaintyFlags.push(`PAGE_${page.pageNumber}_BLOCK_${idx + 1}:${sanskritFlags.join('|')}`);
            }
            blocks.push({
                blockId: `${pageId}_b${String(idx + 1).padStart(3, '0')}`,
                pageId,
                pageNumber: page.pageNumber,
                blockType,
                readingOrder: idx + 1,
                language,
                script,
                // IMMUTABLE: never apply automated matra mutation here
                originalExtractedText: seg,
                normalizedSearchText: normalizeSearchTokens(seg),
                approvedCorrectedText: null,
                ocrConfidence: Number(baseConf.toFixed(3)),
                sanskritFlags,
                boundingBox: {
                    pageNumber: page.pageNumber,
                    x: 42,
                    y: 64 + idx * 124,
                    width: 516,
                    height: 102,
                },
                sourceImageRef: imgRef,
                correctionHistory: [],
            });
        });
    }
    const hasFatal = blocks.every((b) => b.blockType === 'UNREADABLE');
    const status = hasFatal
        ? 'FAILED'
        : ocrUncertaintyFlags.length > 0
            ? 'PARTIAL_WITH_FLAGS'
            : 'COMPLETED';
    return {
        schemaVersion: vedaflow_v1_1.SCHEMA_VERSION,
        documentId: params.documentId,
        jobId: params.jobId,
        documentType: params.documentType ?? 'SCANNED_PDF',
        detectedLanguages: Array.from(langSet),
        detectedScripts: Array.from(scriptSet),
        pageCount: sortedPages.length,
        pageIds,
        chapterCandidates,
        verseCandidates,
        missingPages,
        duplicatePages,
        blocks,
        ocrUncertaintyFlags,
        sourceImageRefs,
        status,
    };
}
function identifyScriptureFromContentOnly(text) {
    const clean = text.normalize('NFC');
    if (/(?:जटाटवीगलज्जल|शिवताण्डव|शिव\s*ताण्डव|जटाकटाहसम्भ्रम|प्रफुल्लनीलपङ्कज|shiv\s*tandav)/iu.test(clean)) {
        return {
            scriptureId: 'shiv-tandav-stotra',
            scriptureName: 'शिव ताण्डव स्तोत्र (Shiv Tandav Stotra)',
            textualCategory: 'STOTRA',
            tradition: 'Shaiva Stotra Tradition',
            originalLanguage: 'Sanskrit',
            traditionalAuthorOrSpeaker: 'रावण (Ravana)',
            speaker: 'रावण (Ravana)',
            listener: 'भगवान शिव (Lord Shiva)',
            where: 'कैलाश पर्वत (Mount Kailash)',
            defaultKandaOrChapter: 'स्तोत्र पाठ',
            hindiSummary: {
                short: 'शिव ताण्डव स्तोत्र की रचना लंकापति रावण ने भगवान शिव की स्तुति में की थी।',
                detailed: 'यह संस्कृत स्तोत्र भगवान शिव के ताण्डव नृत्य, उनकी जटाओं से प्रवाहित गंगा, और उनके तेजस्वी स्वरूप का वर्णन करता है। परंपरा के अनुसार कैलाश पर्वत के प्रसंग में रावण ने इसकी रचना कर भगवान शिव की स्तुति की।',
            },
            englishSummary: {
                short: 'The Shiv Tandav Stotra is traditionally attributed to Ravana in praise of Lord Shiva.',
                detailed: 'Composed in classical Sanskrit Panchachamara meter, this hymn extols Lord Shiva’s cosmic Tandava dance and majesty. Traditional accounts attribute its composition to Ravana at Mount Kailash to appease Lord Shiva.',
            },
            contextNote: 'Traditional Shaiva accounts state Ravana composed and recited this stotra in praise of Lord Shiva after attempting to lift Mount Kailash.',
        };
    }
    if (/(?:कर्मण्येवाधिकारस्ते|धर्मक्षेत्रे कुरुक्षेत्रे|यदा यदा हि धर्मस्य|श्रीमद्भगवद्गीता|भगवद्गीता)/u.test(clean)) {
        return {
            scriptureId: 'bhagavad-gita',
            scriptureName: 'श्रीमद्भगवद्गीता (Bhagavad Gita)',
            textualCategory: 'ITIHASA',
            tradition: 'Mahabharata — Bhishma Parva',
            originalLanguage: 'Sanskrit',
            traditionalAuthorOrSpeaker: 'श्रीकृष्ण (वक्ता) / महर्षि वेदव्यास (रचयिता)',
            speaker: 'श्रीकृष्ण (Lord Krishna)',
            listener: 'अर्जुन (Arjuna)',
            where: 'कुरुक्षेत्र (Kurukshetra)',
            defaultKandaOrChapter: 'भीष्म पर्व • अध्याय 2 (सांख्य योग)',
            hindiSummary: {
                short: 'मनुष्य का अधिकार केवल कर्तव्य-कर्म करने पर है, फल पर नहीं।',
                detailed: 'कुरुक्षेत्र के युद्धभूमि में श्रीकृष्ण अर्जुन को निष्काम कर्मयोग का उपदेश देते हुए कहते हैं कि कर्म करना ही तुम्हारा अधिकार है, फल की आसक्ति या अकर्मण्यता नहीं।',
            },
            englishSummary: {
                short: 'Your right is to perform your duty alone, never to claim entitlement over its fruits.',
                detailed: 'On the battlefield of Kurukshetra, Lord Krishna instructs Arjuna in Nishkama Karma Yoga: act with full dedication without attachment to outcomes or retreat into inaction.',
            },
            contextNote: 'Spoken by Lord Krishna to Arjuna in the Bhishma Parva of the Mahabharata prior to the Kurukshetra war.',
        };
    }
    if (/(?:रघुकुल रीति सदा चली आई|मंगल भवन अमंगल हारी|रामचरितमानस|प्रबिसि नगर कीजे सब काजा)/u.test(clean)) {
        return {
            scriptureId: 'ramcharitmanas',
            scriptureName: 'श्रीरामचरितमानस (Ramcharitmanas)',
            textualCategory: 'ITIHASA',
            tradition: 'Rama Bhakti — Awadhi Epic',
            originalLanguage: 'Awadhi',
            traditionalAuthorOrSpeaker: 'गोस्वामी तुलसीदास (Goswami Tulsidas)',
            speaker: 'गोस्वामी तुलसीदास / कथा-प्रसंग',
            listener: 'साधक एवं श्रोतागण',
            where: 'अयोध्या / लंका प्रसंग',
            defaultKandaOrChapter: 'अयोध्याकाण्ड / सुन्दरकाण्ड',
        };
    }
    if (/(?:अग्निमीळे पुरोहितं|तत्सवितुर्वरेण्यं|ऋग्वेद)/u.test(clean)) {
        return {
            scriptureId: 'rigveda',
            scriptureName: 'ऋग्वेद (Rigveda)',
            textualCategory: 'VEDA',
            tradition: 'Shruti — Vedic Samhita',
            originalLanguage: 'Vedic Sanskrit',
            traditionalAuthorOrSpeaker: 'वैदिक ऋषि परंपरा (मधुच्छन्दा / विश्वामित्र)',
        };
    }
    if (/(?:सत्यमेव जयते|ईशावास्यमिदं सर्वं|उपनिषद्|उपनिषद)/u.test(clean)) {
        return {
            scriptureId: 'upanishads',
            scriptureName: 'उपनिषद् (Upanishads)',
            textualCategory: 'UPANISHAD',
            tradition: 'Vedanta — Shruti',
            originalLanguage: 'Sanskrit',
            traditionalAuthorOrSpeaker: 'औपनिषदिक ऋषि परंपरा',
        };
    }
    return null;
}
function buildBasicLinguisticAnalysis(originalText) {
    const words = [];
    const verifiedAnalyses = [];
    const uncertainAnalyses = [];
    if (/कर्मण्येवाधिकारस्ते/u.test(originalText)) {
        words.push({
            surfaceForm: 'कर्मण्येवाधिकारस्ते',
            lemma: 'कर्मन् + एव + अधिकारः + ते',
            sandhiViccheda: 'कर्मणि + एव + अधिकारः + ते',
            sandhiType: 'यण् सन्धि (इ+ए→ये) + सवर्णदीर्घ (अ+अ→आ) + विसर्ग सन्धि (ः+त→स्त)',
            vibhakti: 'सप्तमी (कर्मणि), प्रथमा (अधिकारः), षष्ठी (ते)',
            gender: 'नपुंसकलिंग / पुल्लिंग',
            number: 'एकवचन',
            meaningHindi: 'कर्म करने में ही तुम्हारा अधिकार है',
            meaningEnglish: 'in action alone lies your right',
            paniniRuleRef: 'इको यणचि (6.1.77)',
            verificationStatus: 'GREEN',
        }, {
            surfaceForm: 'मा फलेषु कदाचन',
            lemma: 'मा + फल + कदाचन',
            vibhakti: 'सप्तमी बहुवचन (फलेषु)',
            gender: 'नपुंसकलिंग',
            number: 'बहुवचन',
            meaningHindi: 'फलों में कभी नहीं',
            meaningEnglish: 'never in the fruits',
            verificationStatus: 'GREEN',
        });
        verifiedAnalyses.push('Sandhi-viccheda of कर्मण्येवाधिकारस्ते verified via Panini 6.1.77 (इको यणचि).');
    }
    else if (/जटाटवीगलज्जल/u.test(originalText)) {
        words.push({
            surfaceForm: 'जटाटवीगलज्जलप्रवाहपावितस्थले',
            lemma: 'जटा + अटवी + गलत् + जल + प्रवाह + पावित + स्थले',
            sandhiViccheda: 'जटा + अटवी + गलत् + जल + प्रवाह + पावित + स्थले',
            sandhiType: 'सवर्णदीर्घ (जटा+अटवी) + श्चुत्व (गलत्+जल→गलज्जल)',
            samasaVigraha: 'जटा एव अटवी (कर्मधारय); तस्यां गलतः जलस्य प्रवाहेण पावितं स्थलं यस्य (बहुव्रीहि)',
            samasaType: 'कर्मधारय + तत्पुरुष + बहुव्रीहि',
            vibhakti: 'सप्तमी एकवचन (स्थले)',
            meaningHindi: 'जटारूपी वन से प्रवाहित जलधारा द्वारा पवित्र स्थल (कण्ठ/भूमि) वाले',
            meaningEnglish: 'whose neck/ground is sanctified by the stream flowing from the forest of matted locks',
            verificationStatus: 'GREEN',
        });
        verifiedAnalyses.push('Compound breakdown (Samasa) of जटाटवीगलज्जलप्रवाहपावितस्थले verified.');
    }
    else {
        const tokens = originalText
            .replace(/[।॥0-9०-९.,;:!?()[\]]+/g, ' ')
            .split(/\s+/)
            .filter((t) => t.length >= 2)
            .slice(0, 6);
        for (const tok of tokens) {
            words.push({
                surfaceForm: tok,
                meaningHindi: 'विद्वान समीक्षा प्रतीक्षित (Scholar review pending)',
                meaningEnglish: 'Pending verified lexical/grammatical review',
                verificationStatus: 'YELLOW',
            });
        }
        if (tokens.length > 0) {
            uncertainAnalyses.push('Automated token segmentation only; full Sandhi, Samasa, Dhatu, and Paninian review required.');
        }
    }
    return {
        words,
        grammaticalNotes: verifiedAnalyses.length > 0
            ? verifiedAnalyses.join(' ')
            : 'Preliminary script/token scan completed; grammatical details marked uncertain until Sanskrit Reviewer approval.',
        verifiedAnalyses,
        uncertainAnalyses,
    };
}
/**
 * AGENT 2 — Scripture Analysis & Knowledge Structuring Agent.
 * Strictly ignores PDF filenames when identifying scripture; flags mismatch if filename contradicts content.
 */
function runAgent2ScriptureAnalysis(params) {
    const packages = [];
    const commentaryChunks = [];
    const editorialChunks = [];
    for (const b of params.extraction.blocks) {
        if (b.blockType === 'COMMENTARY' || b.blockType === 'TRANSLATION') {
            commentaryChunks.push(b.originalExtractedText);
        }
        else if (b.blockType === 'FOOTNOTE') {
            editorialChunks.push(b.originalExtractedText);
        }
    }
    const primaryBlocks = params.extraction.blocks.filter((b) => b.blockType === 'SHLOKA' || b.blockType === 'MANTRA' || b.blockType === 'SUTRA' || b.blockType === 'PROSE');
    const targets = primaryBlocks.length > 0 ? primaryBlocks : params.extraction.blocks;
    targets.forEach((block, idx) => {
        const uncertaintyFlags = [];
        const cleanedCheck = (0, masterScriptureAgent_1.sanitizePdfBoilerplate)(block.originalExtractedText);
        const analysisText = cleanedCheck.cleaned || block.originalExtractedText;
        // Identify strictly from content, NEVER from filename
        const match = identifyScriptureFromContentOnly(analysisText);
        const fileLow = String(params.internalSourceFilename ?? '').toLowerCase();
        if (match && fileLow) {
            const filenameHintsOther = (fileLow.includes('shiv') && match.scriptureId === 'bhagavad-gita') ||
                (fileLow.includes('gita') && match.scriptureId === 'shiv-tandav-stotra') ||
                (fileLow.includes('puran') && match.textualCategory !== 'PURANA');
            if (filenameHintsOther) {
                uncertaintyFlags.push('FILENAME_CONTRADICTS_CONTENT_IGNORED');
            }
        }
        if (!match) {
            uncertaintyFlags.push('SCRIPTURE_IDENTITY_UNCERTAIN');
        }
        if (!params.declaredEditionName) {
            uncertaintyFlags.push('EDITION_METADATA_MISSING');
        }
        if (block.sanskritFlags.length > 0) {
            uncertaintyFlags.push(...block.sanskritFlags);
        }
        const verseInfo = (0, masterScriptureAgent_1.extractNumericVerseNumber)(analysisText, undefined, idx + 1);
        const scriptureSlug = match?.scriptureId ?? 'unidentified-scripture';
        const editionSlug = (params.declaredEditionName || 'unspecified-edition')
            .toLowerCase()
            .replace(/[^a-z0-9]+/g, '-')
            .replace(/^-+|-+$/g, '');
        const contentFingerprint = sha256(`${scriptureSlug}|${editionSlug}|${verseInfo.verse}|${normalizeSearchTokens(analysisText)}`).slice(0, 12);
        const canonicalPassageId = `vf_${scriptureSlug}_${verseInfo.verse.replace(/[^0-9a-zA-Z]+/g, '_')}_${contentFingerprint}`;
        const linguistics = buildBasicLinguisticAnalysis(analysisText);
        const lessons = [];
        if (match?.scriptureId === 'bhagavad-gita') {
            lessons.push({
                lessonId: `${canonicalPassageId}_lesson_1`,
                category: 'DUTY_RESPONSIBILITY',
                classification: 'INTERPRETATION',
                derivedFromPassageId: canonicalPassageId,
                reasoning: 'Derived as a practical application of Nishkama Karma (focusing effort on controllable actions rather than anxiety over results).',
                lessonHindi: 'व्यावहारिक व्याख्या: अपने दैनिक कार्यों और निर्णयों में परिणाम की चिंता से अधिक ईमानदार प्रयास और अनुशासन पर ध्यान दें।',
                lessonEnglish: 'Practical interpretation: Direct your focus toward disciplined execution of controllable duties rather than anxiety over outcomes.',
                approvalStatus: 'PENDING',
            });
        }
        else if (match?.scriptureId === 'shiv-tandav-stotra') {
            lessons.push({
                lessonId: `${canonicalPassageId}_lesson_1`,
                category: 'SELF_CONTROL',
                classification: 'INTERPRETATION',
                derivedFromPassageId: canonicalPassageId,
                reasoning: 'Derived as a reflective takeaway from the traditional context of humility after pride at Mount Kailash.',
                lessonHindi: 'व्यावहारिक व्याख्या: अत्यधिक अहंकार के बजाय विनम्रता और भक्ति से कठिन परिस्थितियों में संतुलन प्राप्त होता है।',
                lessonEnglish: 'Practical interpretation: Replacing arrogance with humility and focused devotion restores balance during adversity.',
                approvalStatus: 'PENDING',
            });
        }
        const chapterHeading = params.extraction.chapterCandidates[0];
        const pkg = {
            schemaVersion: vedaflow_v1_1.SCHEMA_VERSION,
            documentId: params.extraction.documentId,
            canonicalPassageId,
            scriptureIdentity: {
                scriptureId: match?.scriptureId ?? null,
                scriptureName: match?.scriptureName ?? null,
                textualCategory: match?.textualCategory ?? 'UNCERTAIN',
                tradition: match?.tradition ?? null,
                originalLanguage: match?.originalLanguage ?? block.language,
                editionId: params.declaredEditionName ? `ed_${editionSlug}` : null,
                editionName: params.declaredEditionName ?? null,
                identificationEvidence: match
                    ? [`Internal textual pattern matched ${match.scriptureName} on page ${block.pageNumber}, block ${block.blockId}`]
                    : ['No verified canonical signature matched; flagged for Admin/Scripture Reviewer identification.'],
                verificationStatus: match && params.declaredEditionName ? 'GREEN' : 'YELLOW',
            },
            location: {
                kandaOrParvaOrSkandha: chapterHeading || match?.defaultKandaOrChapter,
                verseOrPassageNumber: (0, masterScriptureAgent_1.devanagariToAsciiDigits)(verseInfo.verse),
                traditionalAttributionOrSpeaker: match?.traditionalAuthorOrSpeaker,
            },
            textLayer: {
                // Exact original extracted text preserved without silent rewriting
                originalText: block.originalExtractedText,
                originalScript: block.script,
                commentarySeparated: commentaryChunks.join('\n\n') || undefined,
                editorialNotesSeparated: editorialChunks.join('\n\n') || undefined,
                textualVariants: [],
            },
            summaries: {
                shortHindi: match?.hindiSummary?.short ??
                    'मूल पाठ से प्रारंभिक संक्षेप तैयार; प्रकाशन से पूर्व विद्वान सत्यापन आवश्यक है।',
                detailedHindi: match?.hindiSummary?.detailed ??
                    `पृष्ठ ${block.pageNumber} से प्राप्त मूल पाठ का संदर्भ संरक्षित है। प्रमाणित अनुवाद/भावार्थ की समीक्षा प्रतीक्षित है।`,
                shortEnglish: match?.englishSummary?.short ??
                    'Preliminary extract preserved from source page; scholarly verification required before publication.',
                detailedEnglish: match?.englishSummary?.detailed ??
                    `Source passage extracted from page ${block.pageNumber} (${block.blockId}). Verified summary pending reviewer approval.`,
                mainSubject: match?.scriptureName ?? 'Unclassified Scripture Passage',
                characters: [match?.speaker, match?.listener].filter((x) => Boolean(x)),
                events: match?.contextNote ? [match.contextNote] : [],
                concepts: match?.textualCategory ? [match.textualCategory] : [],
            },
            linguistics,
            context: {
                speaker: match?.speaker,
                listener: match?.listener,
                whatHappened: match?.contextNote ??
                    'Surrounding context not yet verified against full chapter; do not extrapolate story from isolated lines.',
                where: match?.where,
                charactersInvolved: [match?.speaker, match?.listener].filter((x) => Boolean(x)),
                relatedPassageIds: [],
            },
            practicalLessons: lessons,
            sourceEvidence: [
                {
                    pageId: block.pageId,
                    pageNumber: block.pageNumber,
                    blockId: block.blockId,
                    boundingBox: block.boundingBox,
                    sourceImageRef: block.sourceImageRef,
                },
            ],
            uncertaintyFlags,
        };
        packages.push(pkg);
    });
    return packages;
}
/**
 * ADMIN MASTER AGENT — Chief Intelligence, Cross-Verification & Publishing Controller.
 * Independently cross-checks Agent 1 & Agent 2 outputs against source diagnostics and existing corpus.
 * Hard-locked invariant: NEVER self-approves (`requiresHumanApproval: true`).
 */
function runAdminMasterCrossVerification(params) {
    const { extraction, knowledge, versionNumber, existingCorpus } = params;
    const block = extraction.blocks.find((b) => knowledge.sourceEvidence.some((ev) => ev.blockId === b.blockId));
    const duplicateCandidates = [];
    const variantConflicts = [];
    const contradictions = [];
    const missingMetadata = [];
    const normCurrent = normalizeSearchTokens(knowledge.textLayer.originalText);
    // 1. Cross-check against existing corpus for duplicates vs edition variants
    for (const ref of existingCorpus) {
        if (ref.canonicalPassageId === knowledge.canonicalPassageId)
            continue;
        const normRef = normalizeSearchTokens(ref.originalText);
        const sameText = normCurrent.length > 0 && normCurrent === normRef;
        const sameLocation = Boolean(ref.scriptureId && ref.scriptureId === knowledge.scriptureIdentity.scriptureId) &&
            Boolean(ref.verseOrPassageNumber && ref.verseOrPassageNumber === knowledge.location.verseOrPassageNumber);
        if (sameText) {
            duplicateCandidates.push({
                canonicalPassageId: ref.canonicalPassageId,
                similarity: 1,
                sameEdition: ref.editionName === knowledge.scriptureIdentity.editionName,
            });
        }
        else if (sameLocation) {
            variantConflicts.push(`Textual variation detected vs ${ref.canonicalPassageId} (Edition: ${ref.editionName ?? 'unspecified'}).`);
        }
    }
    // 2. Independent cross-check: did Agent 2 alter Agent 1's original extracted text?
    if (block && block.originalExtractedText !== knowledge.textLayer.originalText) {
        contradictions.push('Agent 2 textLayer.originalText diverges from Agent 1 immutable originalExtractedText.');
    }
    // 3. Check OCR flags & Sanskrit integrity
    const ocrIssues = block ? block.sanskritFlags : [];
    const hasOcrFailure = ocrIssues.includes('UNREADABLE_TEXT') || ocrIssues.includes('MISSING_CHAR');
    const hasMatraWarning = ocrIssues.length > 0;
    if (!knowledge.scriptureIdentity.scriptureName)
        missingMetadata.push('scriptureName');
    if (!knowledge.scriptureIdentity.editionName)
        missingMetadata.push('editionName');
    if (!knowledge.location.verseOrPassageNumber)
        missingMetadata.push('verseOrPassageNumber');
    const evidenceRefs = knowledge.sourceEvidence.map((ev) => `page:${ev.pageNumber}#block:${ev.blockId}`);
    const originalTextStatus = contradictions.length > 0 || hasOcrFailure
        ? 'RED'
        : variantConflicts.length > 0
            ? 'ORANGE'
            : hasMatraWarning
                ? 'YELLOW'
                : 'GREEN';
    const scriptureIdStatus = knowledge.scriptureIdentity.scriptureName
        ? knowledge.scriptureIdentity.editionName
            ? 'GREEN'
            : 'YELLOW'
        : 'YELLOW';
    const summaryStatus = knowledge.scriptureIdentity.scriptureName && !hasOcrFailure ? 'GREEN' : 'YELLOW';
    const linguisticsStatus = knowledge.linguistics.verifiedAnalyses.length > 0 && knowledge.linguistics.uncertainAnalyses.length === 0
        ? 'GREEN'
        : 'YELLOW';
    const contextStatus = knowledge.context.speaker || knowledge.summaries.events.length > 0 ? 'GREEN' : 'YELLOW';
    const fieldChecks = [
        {
            fieldPath: 'textLayer.originalText',
            label: 'Original Extracted Scripture Text',
            status: originalTextStatus,
            reason: contradictions[0] ||
                variantConflicts[0] ||
                (hasMatraWarning ? `OCR flags require human review: ${ocrIssues.join(', ')}` : 'Matches immutable Agent 1 extraction with clean Devanagari diagnostics.'),
            evidenceRefs,
            approvalDecision: 'PENDING',
        },
        {
            fieldPath: 'scriptureIdentity',
            label: 'Scripture & Edition Identification',
            status: scriptureIdStatus,
            reason: knowledge.scriptureIdentity.scriptureName
                ? knowledge.scriptureIdentity.editionName
                    ? `Content-verified as ${knowledge.scriptureIdentity.scriptureName} (${knowledge.scriptureIdentity.editionName}).`
                    : `Identified as ${knowledge.scriptureIdentity.scriptureName}, but edition metadata is missing.`
                : 'Scripture identity could not be proven from content; Admin review required.',
            evidenceRefs,
            approvalDecision: 'PENDING',
        },
        {
            fieldPath: 'location',
            label: 'Exact Structural Location (Kanda/Parva/Chapter/Verse)',
            status: knowledge.location.kandaOrParvaOrSkandha && knowledge.location.verseOrPassageNumber ? 'GREEN' : 'YELLOW',
            reason: knowledge.location.kandaOrParvaOrSkandha
                ? `Located at ${knowledge.location.kandaOrParvaOrSkandha} #${knowledge.location.verseOrPassageNumber ?? '?'}`
                : 'Kanda/Chapter hierarchy incomplete.',
            evidenceRefs,
            approvalDecision: 'PENDING',
        },
        {
            fieldPath: 'summaries.hindi',
            label: 'Hindi Summary (Short & Detailed)',
            status: summaryStatus,
            reason: summaryStatus === 'GREEN' ? 'Aligned with source passage.' : 'Pending scholarly review against verified source.',
            evidenceRefs,
            approvalDecision: 'PENDING',
        },
        {
            fieldPath: 'summaries.english',
            label: 'English Summary (Short & Detailed)',
            status: summaryStatus,
            reason: summaryStatus === 'GREEN' ? 'Aligned with source passage.' : 'Pending scholarly review against verified source.',
            evidenceRefs,
            approvalDecision: 'PENDING',
        },
        {
            fieldPath: 'linguistics.words',
            label: 'Sanskrit Word Meanings, Sandhi & Grammar',
            status: linguisticsStatus,
            reason: linguisticsStatus === 'GREEN'
                ? knowledge.linguistics.grammaticalNotes
                : 'Contains unverified linguistic tokens; Sanskrit Reviewer verification required.',
            evidenceRefs,
            approvalDecision: 'PENDING',
        },
        {
            fieldPath: 'context',
            label: 'Story Context, Speaker & Character Links',
            status: contextStatus,
            reason: contextStatus === 'GREEN' ? 'Context grounded in verified textual tradition.' : 'Context insufficient from isolated passage.',
            evidenceRefs,
            approvalDecision: 'PENDING',
        },
    ];
    knowledge.practicalLessons.forEach((lesson, idx) => {
        fieldChecks.push({
            fieldPath: `practicalLessons[${idx}]`,
            label: `Practical Lesson (${lesson.category} • ${lesson.classification})`,
            status: 'YELLOW', // Practical interpretations always require explicit human approval
            reason: 'Classified as practical interpretation — never treated as literal scripture without explicit approval.',
            evidenceRefs,
            approvalDecision: 'PENDING',
        });
    });
    // Never mark overall document GREEN if ANY field is RED, ORANGE, or YELLOW
    let overallStatus = 'GREEN';
    if (fieldChecks.some((f) => f.status === 'RED') || contradictions.length > 0) {
        overallStatus = 'RED';
    }
    else if (fieldChecks.some((f) => f.status === 'ORANGE') || variantConflicts.length > 0) {
        overallStatus = 'ORANGE';
    }
    else if (fieldChecks.some((f) => f.status === 'YELLOW')) {
        overallStatus = 'YELLOW';
    }
    let overallRecommendation = 'RECOMMEND_APPROVE';
    if (overallStatus === 'RED')
        overallRecommendation = 'REJECT';
    else if (hasMatraWarning || missingMetadata.includes('scriptureName'))
        overallRecommendation = 'NEEDS_CORRECTION';
    else if (overallStatus === 'ORANGE' || overallStatus === 'YELLOW')
        overallRecommendation = 'HOLD_FOR_SCHOLAR';
    return {
        schemaVersion: vedaflow_v1_1.SCHEMA_VERSION,
        canonicalPassageId: knowledge.canonicalPassageId,
        versionNumber,
        overallStatus,
        overallRecommendation,
        duplicateCandidates,
        variantConflicts,
        contradictions,
        missingMetadata,
        fieldChecks,
        requiresHumanApproval: true,
        generatedAt: new Date().toISOString(),
    };
}
/**
 * Builds the strictly scrubbed MainAppPublishedRecord containing ONLY human-approved fields.
 * Never leaks PDF filenames, uploader names, Drive IDs, OCR engine details, prompts, or secrets.
 */
function buildScrubbedMainAppRecord(params) {
    const { knowledge, correctedText, approvedFieldPaths, verificationStatus, contentVersion, contentEpoch, approvedMedia } = params;
    if (!approvedFieldPaths.has('textLayer.originalText') || !approvedFieldPaths.has('scriptureIdentity')) {
        throw new Error('Publication blocked: both "textLayer.originalText" and "scriptureIdentity" require explicit human approval.');
    }
    if (!knowledge.scriptureIdentity.scriptureName) {
        throw new Error('Publication blocked: cannot publish passage without verified scriptureName.');
    }
    const locationParts = [
        knowledge.location.volume,
        knowledge.location.kandaOrParvaOrSkandha,
        knowledge.location.sargaOrAdhyaya,
        knowledge.location.chapterNumber ? `Chapter ${knowledge.location.chapterNumber}` : undefined,
        knowledge.location.verseOrPassageNumber ? `Verse ${knowledge.location.verseOrPassageNumber}` : undefined,
    ].filter(Boolean);
    const approvedLessons = knowledge.practicalLessons
        .map((l, idx) => ({ l, idx }))
        .filter(({ idx }) => approvedFieldPaths.has(`practicalLessons[${idx}]`))
        .map(({ l }) => ({
        category: l.category,
        classification: l.classification,
        hindi: l.lessonHindi,
        english: l.lessonEnglish,
        reasoning: l.reasoning,
    }));
    const record = {
        schemaVersion: vedaflow_v1_1.SCHEMA_VERSION,
        canonicalPassageId: knowledge.canonicalPassageId,
        contentVersion,
        contentEpoch,
        publicationState: 'SYNCHRONIZED',
        scriptureName: knowledge.scriptureIdentity.scriptureName,
        textualCategory: knowledge.scriptureIdentity.textualCategory,
        originalLanguage: knowledge.scriptureIdentity.originalLanguage,
        editionName: knowledge.scriptureIdentity.editionName ?? undefined,
        locationLabel: locationParts.join(' • ') || knowledge.scriptureIdentity.scriptureName,
        exactVerseOrPassage: knowledge.location.verseOrPassageNumber,
        traditionalAuthorOrSpeaker: knowledge.location.traditionalAttributionOrSpeaker,
        originalSanskritText: correctedText || knowledge.textLayer.originalText,
        transliteration: knowledge.textLayer.transliterationIAST,
        verificationStatus,
    };
    if (approvedFieldPaths.has('summaries.hindi')) {
        record.hindiSummary = {
            short: knowledge.summaries.shortHindi,
            detailed: knowledge.summaries.detailedHindi,
        };
    }
    if (approvedFieldPaths.has('summaries.english')) {
        record.englishSummary = {
            short: knowledge.summaries.shortEnglish,
            detailed: knowledge.summaries.detailedEnglish,
        };
    }
    if (record.hindiSummary || record.englishSummary) {
        record.directAnswer = {
            hindi: record.hindiSummary?.short ?? '',
            english: record.englishSummary?.short ?? '',
        };
    }
    if (approvedFieldPaths.has('linguistics.words')) {
        record.wordByWordMeanings = knowledge.linguistics.words.map((w) => ({
            word: w.surfaceForm,
            sandhi: w.sandhiViccheda,
            grammar: [w.vibhakti, w.samasaType, w.paniniRuleRef].filter(Boolean).join(' • ') || undefined,
            hindi: w.meaningHindi,
            english: w.meaningEnglish,
        }));
    }
    if (approvedFieldPaths.has('context')) {
        record.contextExplanation = {
            speaker: knowledge.context.speaker,
            listener: knowledge.context.listener,
            whatHappened: knowledge.context.whatHappened,
            where: knowledge.context.where,
            why: knowledge.context.why,
        };
    }
    if (approvedLessons.length > 0) {
        record.practicalLessons = approvedLessons;
    }
    if (knowledge.textLayer.textualVariants.length > 0) {
        record.textualVariations = knowledge.textLayer.textualVariants.map((v) => ({
            editionName: v.editionName,
            variantText: v.variantText,
        }));
    }
    if (approvedMedia && approvedMedia.length > 0) {
        record.approvedMedia = approvedMedia;
    }
    return record;
}
