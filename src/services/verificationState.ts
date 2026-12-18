/**
 * VedaFlow v3.1 — Centralized Verification Status Integrity Service (P0)
 *
 * Enforces non-negotiable status rules across all routes, pipelines, and D1 writes:
 *   - GREEN  : ONLY permitted with sufficient approved source evidence, non-Class-G source,
 *              explicit human reviewer approval, and zero unresolved OCR errors.
 *   - RED    : ONLY permitted when positive contradictory evidence is provided.
 *              Missing evidence stays YELLOW — NEVER marked RED.
 *   - YELLOW : Default for automated extraction, AI drafts, incomplete metadata, or uncertainty.
 *              NEVER automatically upgraded to GREEN.
 *   - ORANGE : Recognized textual or traditional variants across editions; never silently overwritten.
 */
import crypto from 'node:crypto';
import type { AdminRole, VerificationStatus } from '../contracts/vedaflow.v1';

export type SourceAuthenticityClass = 'A' | 'B' | 'C' | 'D' | 'E' | 'F' | 'G';

export interface VerificationTransitionRecord {
  transitionId: string;
  targetId: string;
  claimText: string;
  fromStatus: VerificationStatus | null;
  toStatus: VerificationStatus;
  sourceClass: SourceAuthenticityClass;
  supportingEvidence: string | null;
  contradictoryEvidence: string | null;
  variantNote: string | null;
  actor: string;
  actorRole: AdminRole | 'SYSTEM_PIPELINE';
  reason: string;
  timestamp: string;
}

export interface TransitionRequest {
  targetId: string;
  claimText: string;
  currentStatus: VerificationStatus | null;
  requestedStatus: VerificationStatus;
  sourceClass: SourceAuthenticityClass;
  supportingEvidence?: string | null;
  contradictoryEvidence?: string | null;
  variantNote?: string | null;
  hasUnresolvedOcrFlags?: boolean;
  ocrConfidence?: number;
  ocrConfidenceThreshold?: number;
  isHumanReviewer: boolean;
  actor: string;
  actorRole: AdminRole | 'SYSTEM_PIPELINE';
  reason: string;
}

const AUTHORIZED_APPROVAL_ROLES = new Set<string>(['SUPER_ADMIN', 'ADMIN', 'SCRIPTURE_REVIEWER']);

export class VerificationIntegrityError extends Error {
  public readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = 'VerificationIntegrityError';
    this.code = code;
  }
}

/**
 * Determines the initial automated verification status after OCR/AI extraction.
 * Automated processing NEVER returns GREEN.
 */
export function computeInitialAutomatedStatus(params: {
  hasVariantConflict: boolean;
  hasExplicitContradiction: boolean;
}): VerificationStatus {
  if (params.hasExplicitContradiction) return 'RED';
  if (params.hasVariantConflict) return 'ORANGE';
  // Never auto-assign GREEN from automated extraction or AI output.
  return 'YELLOW';
}

/**
 * Centralized transition gate for EVERY verification status change in VedaFlow Admin.
 * Throws VerificationIntegrityError on any forbidden transition.
 */
export function transitionVerificationStatus(req: TransitionRequest): VerificationTransitionRecord {
  const from = req.currentStatus;
  const to = req.requestedStatus;
  const evidence = (req.supportingEvidence ?? '').trim() || null;
  const contra = (req.contradictoryEvidence ?? '').trim() || null;
  const variantNote = (req.variantNote ?? '').trim() || null;
  const reason = (req.reason ?? '').trim();

  if (!reason || reason.length < 3) {
    throw new VerificationIntegrityError(
      'REASON_REQUIRED',
      'Every verification status transition requires an explicit audit reason.',
    );
  }
  if (!req.actor || !req.actor.trim()) {
    throw new VerificationIntegrityError(
      'ACTOR_REQUIRED',
      'Actor identity is mandatory for verification audit trails.',
    );
  }

  // Rule 1: Automated pipelines can NEVER upgrade any record to GREEN
  if (!req.isHumanReviewer && to === 'GREEN') {
    throw new VerificationIntegrityError(
      'FORBIDDEN_AUTO_GREEN',
      'Automated extraction or AI processing cannot set or upgrade verification status to GREEN. Human verification with source evidence is required.',
    );
  }

  // Rule 2: Role authorization check for human upgrades/changes to GREEN, RED, ORANGE
  if (req.isHumanReviewer && to !== 'YELLOW' && !AUTHORIZED_APPROVAL_ROLES.has(req.actorRole)) {
    throw new VerificationIntegrityError(
      'UNAUTHORIZED_REVIEWER',
      `Role "${req.actorRole}" is not authorized to set verification status to ${to}.`,
    );
  }

  // Rule 3: Never silently overwrite ORANGE without explicit human reviewer & explanation
  if (from === 'ORANGE' && to !== 'ORANGE' && !req.isHumanReviewer) {
    throw new VerificationIntegrityError(
      'FORBIDDEN_ORANGE_OVERWRITE',
      'ORANGE (recognized textual/traditional variant) cannot be automatically downgraded or overwritten.',
    );
  }

  // Rule 4: GREEN strict evidence & quality gates
  if (to === 'GREEN') {
    if (req.sourceClass === 'G') {
      throw new VerificationIntegrityError(
        'CLASS_G_CANNOT_BE_GREEN',
        'Source Class G (unverified secondary material) cannot be marked GREEN.',
      );
    }
    if (!evidence || evidence.length < 6) {
      throw new VerificationIntegrityError(
        'GREEN_REQUIRES_EVIDENCE',
        'GREEN status requires explicit, traceable supporting source evidence (edition/archive/citation reference).',
      );
    }
    if (req.hasUnresolvedOcrFlags) {
      throw new VerificationIntegrityError(
        'UNRESOLVED_OCR_BLOCKS_GREEN',
        'Passage has unresolved OCR or Sanskrit matra flags and cannot be marked GREEN until reviewed and corrected.',
      );
    }
    const threshold = req.ocrConfidenceThreshold ?? 0.75;
    if (typeof req.ocrConfidence === 'number' && req.ocrConfidence < threshold) {
      throw new VerificationIntegrityError(
        'LOW_OCR_CONFIDENCE_BLOCKS_GREEN',
        `OCR confidence (${req.ocrConfidence}) is below threshold (${threshold}); cannot mark GREEN without manual verification.`,
      );
    }
  }

  // Rule 5: RED requires positive contradictory evidence (never mark missing evidence as RED)
  if (to === 'RED') {
    if (!contra || contra.length < 6) {
      throw new VerificationIntegrityError(
        'RED_REQUIRES_CONTRADICTION',
        'RED status requires positive contradictory evidence. Missing or insufficient evidence must remain YELLOW.',
      );
    }
  }

  // Rule 6: ORANGE requires explicit variant explanation
  if (to === 'ORANGE' && !variantNote) {
    throw new VerificationIntegrityError(
      'ORANGE_REQUIRES_VARIANT_NOTE',
      'ORANGE status requires a variantNote documenting the recension or textual difference.',
    );
  }

  return {
    transitionId: `vtr_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`,
    targetId: req.targetId,
    claimText: req.claimText,
    fromStatus: from,
    toStatus: to,
    sourceClass: req.sourceClass,
    supportingEvidence: evidence,
    contradictoryEvidence: contra,
    variantNote,
    actor: req.actor.trim(),
    actorRole: req.actorRole,
    reason,
    timestamp: new Date().toISOString(),
  };
}
