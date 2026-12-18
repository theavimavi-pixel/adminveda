/**
 * VedaFlow Shared Versioned Data Contracts (v1.0.0)
 *
 * Authoritative schema shared between Admin Control Center and Main App (vedaflow.me).
 * Enforces:
 *   - Immutable original extracted OCR text separate from normalized & approved text
 *   - Four granular verification statuses (GREEN, RED, YELLOW, ORANGE)
 *   - Thirteen explicit publication lifecycle states
 *   - Seven configurable RBAC admin roles
 *   - Strictly scrubbed user-facing MainAppPublishedRecord (zero internal filenames/uploaders/secrets)
 */

export const SCHEMA_VERSION = '1.0.0' as const;

export type VerificationStatus =
  | 'GREEN'   // Verified against primary source evidence
  | 'RED'     // Contradicted by source evidence
  | 'YELLOW'  // Uncertain or insufficient evidence
  | 'ORANGE'; // Valid textual or traditional variation across editions

export type PublicationState =
  | 'DRAFT'
  | 'EXTRACTED'
  | 'ANALYZED'
  | 'CROSS_VERIFICATION_PENDING'
  | 'VERIFICATION_FAILED'
  | 'ADMIN_REVIEW_PENDING'
  | 'APPROVED'
  | 'PUBLISHING_PENDING'
  | 'PUBLISHED'
  | 'SYNC_PENDING'
  | 'SYNCHRONIZED'
  | 'REVOKED'
  | 'ARCHIVED';

export type AdminRole =
  | 'SUPER_ADMIN'
  | 'ADMIN'
  | 'SCRIPTURE_REVIEWER'
  | 'SANSKRIT_REVIEWER'
  | 'OCR_REVIEWER'
  | 'MEDIA_MANAGER'
  | 'READ_ONLY_AUDITOR';

export type DuplicateClassification =
  | 'NEW_BOOK'
  | 'NEW_EDITION'
  | 'REVISED_COPY'
  | 'EXACT_DUPLICATE'
  | 'DIFFERENT_SCAN_SAME_EDITION';

export type AgentName = 'AGENT_1_OCR' | 'AGENT_2_ANALYSIS' | 'ADMIN_MASTER';

export type AgentJobState =
  | 'QUEUED'
  | 'RUNNING'
  | 'PAUSED'
  | 'COMPLETED'
  | 'FAILED'
  | 'CANCELLED'
  | 'DEAD_LETTER';

export type FieldApprovalDecision =
  | 'PENDING'
  | 'APPROVED'
  | 'REJECTED'
  | 'RETURNED_FOR_CORRECTION'
  | 'HOLD_SCHOLAR';

export interface BoundingBox {
  pageNumber: number;
  x: number;
  y: number;
  width: number;
  height: number;
}

export type SanskritOcrFlag =
  | 'MATRA_UNCERTAIN'
  | 'ANUSVARA_VISARGA_CHECK'
  | 'CHANDRABINDU_CHECK'
  | 'SAMYUKTAKSHARA_BROKEN'
  | 'SANDHI_BOUNDARY_UNCERTAIN'
  | 'MISSING_CHAR'
  | 'VERSE_NUM_UNCERTAIN'
  | 'UNREADABLE_TEXT';

export interface TextCorrectionRecord {
  correctionId: string;
  blockId: string;
  previousText: string;
  correctedText: string;
  reason: string;
  correctedBy: string;
  correctedAt: string;
}

export interface Agent1TextBlock {
  blockId: string;
  pageId: string;
  pageNumber: number;
  blockType:
    | 'HEADING'
    | 'SHLOKA'
    | 'MANTRA'
    | 'SUTRA'
    | 'PROSE'
    | 'COMMENTARY'
    | 'TRANSLATION'
    | 'FOOTNOTE'
    | 'UNREADABLE';
  readingOrder: number;
  language: string;
  script: 'DEVANAGARI' | 'IAST' | 'LATIN' | 'MIXED' | 'OTHER';
  /** Immutable original OCR extraction. Never silently overwritten. */
  originalExtractedText: string;
  /** Separate search-normalized text. */
  normalizedSearchText: string;
  /** Human-approved corrected text, stored separately from original. */
  approvedCorrectedText: string | null;
  /** Diagnostic metric only — never proof of textual authenticity. */
  ocrConfidence: number;
  sanskritFlags: SanskritOcrFlag[];
  boundingBox: BoundingBox;
  sourceImageRef: string;
  correctionHistory: TextCorrectionRecord[];
}

export interface Agent1ExtractionPackage {
  schemaVersion: typeof SCHEMA_VERSION;
  documentId: string;
  jobId: string;
  documentType: 'TEXT_PDF' | 'SCANNED_PDF' | 'IMAGE_SET' | 'MANUSCRIPT' | 'DIGITAL_TEXT';
  detectedLanguages: string[];
  detectedScripts: string[];
  pageCount: number;
  pageIds: string[];
  chapterCandidates: string[];
  verseCandidates: string[];
  missingPages: number[];
  duplicatePages: Array<{ pageNumber: number; duplicateOfPage: number; sha256: string }>;
  blocks: Agent1TextBlock[];
  ocrUncertaintyFlags: string[];
  sourceImageRefs: string[];
  status: 'COMPLETED' | 'PARTIAL_WITH_FLAGS' | 'FAILED';
}

export interface WordAnalysis {
  surfaceForm: string;
  lemma?: string;
  sandhiViccheda?: string;
  sandhiType?: string;
  samasaVigraha?: string;
  samasaType?: string;
  dhatu?: string;
  pratyaya?: string;
  vibhakti?: string;
  gender?: string;
  number?: string;
  person?: string;
  lakara?: string;
  meaningHindi: string;
  meaningEnglish: string;
  paniniRuleRef?: string;
  verificationStatus: VerificationStatus;
}

export interface PracticalLesson {
  lessonId: string;
  category:
    | 'DAILY_LIFE'
    | 'ETHICAL'
    | 'LEADERSHIP'
    | 'BEHAVIOURAL'
    | 'DECISION_MAKING'
    | 'FAMILY_RELATIONSHIP'
    | 'FINANCIAL_DISCIPLINE'
    | 'DUTY_RESPONSIBILITY'
    | 'SELF_CONTROL'
    | 'SOCIAL_PROFESSIONAL';
  classification: 'INTERPRETATION' | 'EXPLICIT_TEXTUAL_TEACHING';
  derivedFromPassageId: string;
  reasoning: string;
  lessonHindi: string;
  lessonEnglish: string;
  approvalStatus: FieldApprovalDecision;
}

export interface Agent2KnowledgePackage {
  schemaVersion: typeof SCHEMA_VERSION;
  documentId: string;
  canonicalPassageId: string;
  scriptureIdentity: {
    scriptureId: string | null;
    scriptureName: string | null;
    textualCategory:
      | 'VEDA'
      | 'UPANISHAD'
      | 'ITIHASA'
      | 'PURANA'
      | 'STOTRA'
      | 'SHASTRA'
      | 'OTHER'
      | 'UNCERTAIN';
    tradition: string | null;
    originalLanguage: string;
    editionId: string | null;
    editionName: string | null;
    identificationEvidence: string[];
    verificationStatus: VerificationStatus;
  };
  location: {
    volume?: string;
    kandaOrParvaOrSkandha?: string;
    sargaOrAdhyaya?: string;
    chapterNumber?: string;
    section?: string;
    storyOrTopic?: string;
    verseOrPassageNumber?: string;
    traditionalAttributionOrSpeaker?: string;
  };
  textLayer: {
    originalText: string;
    originalScript: string;
    transliterationIAST?: string;
    commentarySeparated?: string;
    editorialNotesSeparated?: string;
    textualVariants: Array<{ editionName: string; variantText: string; note: string }>;
  };
  summaries: {
    shortHindi: string;
    detailedHindi: string;
    shortEnglish: string;
    detailedEnglish: string;
    mainSubject: string;
    characters: string[];
    events: string[];
    concepts: string[];
  };
  linguistics: {
    words: WordAnalysis[];
    grammaticalNotes: string;
    verifiedAnalyses: string[];
    uncertainAnalyses: string[];
  };
  context: {
    speaker?: string;
    listener?: string;
    whatHappened: string;
    where?: string;
    why?: string;
    beforeContext?: string;
    afterContext?: string;
    charactersInvolved: string[];
    relatedPassageIds: string[];
  };
  practicalLessons: PracticalLesson[];
  sourceEvidence: Array<{
    pageId: string;
    pageNumber: number;
    blockId: string;
    boundingBox: BoundingBox;
    sourceImageRef: string;
  }>;
  uncertaintyFlags: string[];
}

export interface FieldVerificationRecord {
  fieldPath: string;
  label: string;
  status: VerificationStatus;
  reason: string;
  evidenceRefs: string[];
  approvalDecision: FieldApprovalDecision;
  approvedBy?: string;
  secondApprovedBy?: string;
  reviewerNote?: string;
  decidedAt?: string;
}

export interface MasterVerificationReport {
  schemaVersion: typeof SCHEMA_VERSION;
  canonicalPassageId: string;
  versionNumber: number;
  overallStatus: VerificationStatus;
  overallRecommendation: 'RECOMMEND_APPROVE' | 'NEEDS_CORRECTION' | 'HOLD_FOR_SCHOLAR' | 'REJECT';
  duplicateCandidates: Array<{ canonicalPassageId: string; similarity: number; sameEdition: boolean }>;
  variantConflicts: string[];
  contradictions: string[];
  missingMetadata: string[];
  fieldChecks: FieldVerificationRecord[];
  /** Hard architectural invariant: AI Master Agent may recommend, never self-approve or publish. */
  requiresHumanApproval: true;
  generatedAt: string;
}

export interface MediaAssetRecord {
  mediaId: string;
  sha256: string;
  mediaType: 'IMAGE' | 'VIDEO';
  mimeType: string;
  byteSize: number;
  r2PrivateKey: string;
  r2PublicKey: string | null;
  thumbnailKey: string | null;
  caption: string;
  language: string;
  rightsStatus: 'VERIFIED_OWNED' | 'LICENSED' | 'PUBLIC_DOMAIN' | 'PENDING_CHECK' | 'RESTRICTED';
  approvalStatus: 'PENDING' | 'APPROVED' | 'REJECTED' | 'REVOKED';
  version: number;
  links: Array<{
    targetType: 'SCRIPTURE' | 'PASSAGE' | 'STORY' | 'CHARACTER';
    targetId: string;
    linkedBy: string;
    linkedAt: string;
  }>;
  approvedBy?: string;
  createdAt: string;
  updatedAt: string;
}

/**
 * STRICT USER-FACING CONTRACT FOR MAIN APP (vedaflow.me)
 * Contains ZERO internal PDF filenames, uploader names, internal folder paths,
 * temporary processing IDs, OCR engine details, agent prompts, or secret keys.
 */
export interface MainAppPublishedRecord {
  schemaVersion: typeof SCHEMA_VERSION;
  canonicalPassageId: string;
  contentVersion: number;
  contentEpoch: number;
  publicationState: 'SYNCHRONIZED';
  directAnswer?: { hindi: string; english: string };
  scriptureName: string;
  textualCategory: string;
  originalLanguage: string;
  editionName?: string;
  locationLabel: string;
  exactVerseOrPassage?: string;
  traditionalAuthorOrSpeaker?: string;
  originalSanskritText?: string;
  transliteration?: string;
  hindiSummary?: { short: string; detailed: string };
  englishSummary?: { short: string; detailed: string };
  wordByWordMeanings?: Array<{
    word: string;
    sandhi?: string;
    grammar?: string;
    hindi: string;
    english: string;
  }>;
  contextExplanation?: {
    speaker?: string;
    listener?: string;
    whatHappened: string;
    where?: string;
    why?: string;
  };
  practicalLessons?: Array<{
    category: string;
    classification: 'INTERPRETATION' | 'EXPLICIT_TEXTUAL_TEACHING';
    hindi: string;
    english: string;
    reasoning: string;
  }>;
  verificationStatus: VerificationStatus;
  textualVariations?: Array<{ editionName: string; variantText: string }>;
  approvedMedia?: Array<{
    mediaId: string;
    mediaType: 'IMAGE' | 'VIDEO';
    publicKey: string;
    thumbnailKey?: string;
    caption: string;
    language: string;
  }>;
}
