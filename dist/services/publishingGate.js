"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.isFabricatedPlaceholder = isFabricatedPlaceholder;
exports.evaluatePublishingGate = evaluatePublishingGate;
const rbac_1 = require("../middleware/rbac");
const FABRICATED_PLACEHOLDER_PATTERNS = [
    /^vedaflow\s+verified\s+archive$/i,
    /^verified\s+corpus$/i,
    /^प्रमाणित\s+शास्त्र\s+संस्करण$/u,
    /^unknown$/i,
    /^n\/a$/i,
];
function isFabricatedPlaceholder(value) {
    const s = (value ?? '').trim();
    if (!s)
        return false;
    return FABRICATED_PLACEHOLDER_PATTERNS.some((rx) => rx.test(s));
}
function evaluatePublishingGate(input) {
    const reasons = [];
    // 1. Authorization & Human Review
    if (!input.hasHumanReview || !input.reviewerId || !input.reviewerId.trim()) {
        reasons.push('Explicit human review and reviewer identity are mandatory before publishing.');
    }
    if (!(0, rbac_1.hasPermission)(input.reviewerRole, 'publish_passages')) {
        reasons.push(`Role "${input.reviewerRole}" lacks "publish_passages" permission.`);
    }
    // 2. Source Identity & Integrity Hash
    if (!input.sourceId || !input.sourceId.trim()) {
        reasons.push('Mandatory sourceId is missing.');
    }
    if (!input.sourceSha256 || !/^[a-f0-9]{64}$/i.test(input.sourceSha256)) {
        reasons.push('Mandatory 64-character SHA-256 source integrity hash is missing or invalid.');
    }
    // 3. Edition & Metadata Provenance (Block fabricated defaults!)
    if (!input.scriptureTitle || !input.scriptureTitle.trim()) {
        reasons.push('Mandatory scriptureTitle is missing.');
    }
    if (!input.editionTitle || !input.editionTitle.trim() || isFabricatedPlaceholder(input.editionTitle)) {
        reasons.push('Mandatory authentic editionTitle is missing or uses a forbidden placeholder.');
    }
    if (input.editionPublisher.value &&
        isFabricatedPlaceholder(input.editionPublisher.value)) {
        reasons.push('Fabricated publisher placeholder detected; supply authentic publisher or leave explicitly unknown.');
    }
    if (input.editionPublisher.provenance === 'missing' && input.sourceClass === 'A') {
        reasons.push('Class A critical edition requires confirmed publisher/institution provenance.');
    }
    // 4. Exact Location & Original Text
    if (!input.originalText || input.originalText.replace(/\s+/g, '').length < 2) {
        reasons.push('Original scripture text is missing.');
    }
    if ((!input.divisionPath || !input.divisionPath.trim()) && (!input.verseNumber || !input.verseNumber.trim())) {
        reasons.push('Exact scripture location (divisionPath or verseNumber) is required.');
    }
    if (!Number.isInteger(input.physicalPdfPageIndex) || (input.physicalPdfPageIndex ?? 0) < 1) {
        reasons.push('Page-level source reference (physicalPdfPageIndex >= 1) is required.');
    }
    // 5. Required Translations / Annotations
    if (!input.hasHindiOrEnglishMeaning) {
        reasons.push('At least one verified Hindi or English meaning/translation is required before publication.');
    }
    // 6. Claim-Level Evidence & Verification Status Rules
    if (!input.citationEvidence || input.citationEvidence.trim().length < 6) {
        reasons.push('Traceable claim-level citationEvidence is required before publication.');
    }
    if (input.verificationStatus === 'YELLOW') {
        reasons.push('YELLOW (uncertain/insufficient evidence) cannot be published as verified knowledge.');
    }
    else if (input.verificationStatus === 'RED') {
        reasons.push('RED (contradicted) cannot be published as verified positive knowledge.');
    }
    else if (input.verificationStatus === 'GREEN') {
        if (input.sourceClass === 'G') {
            reasons.push('Source Class G cannot be published with GREEN verification status.');
        }
    }
    else if (input.verificationStatus === 'ORANGE') {
        if (!input.hasVariantRepresentation) {
            reasons.push('ORANGE status requires explicit variant representation and review notes before publishing.');
        }
    }
    // 7. Conflicts, Duplicates & OCR Quality Threshold
    if (input.hasDuplicateConflict) {
        reasons.push('Unresolved duplicate or edition conflict blocks publishing.');
    }
    if (input.hasUnresolvedMandatoryIssues) {
        reasons.push('Unresolved mandatory OCR/validation issues must be cleared before publishing.');
    }
    const threshold = input.ocrConfidenceThreshold ?? 0.75;
    if (typeof input.ocrConfidence === 'number' && input.ocrConfidence < threshold && !input.hasHumanReview) {
        reasons.push(`OCR confidence (${input.ocrConfidence}) is below threshold (${threshold}).`);
    }
    if (reasons.length > 0) {
        return { allowed: false, reasons, publishableAs: 'BLOCKED' };
    }
    return {
        allowed: true,
        reasons: [],
        publishableAs: input.verificationStatus === 'ORANGE' ? 'VARIANT_ORANGE' : 'VERIFIED_GREEN',
    };
}
