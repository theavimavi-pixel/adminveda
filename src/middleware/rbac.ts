import type { NextFunction, Request, Response } from 'express';
import { env } from '../config/env';
import type { AdminRole } from '../contracts/vedaflow.v1';

export type AdminPermission =
  | 'manage_security_and_budgets'
  | 'ingest_documents'
  | 'edit_ocr_corrections'
  | 'review_sanskrit'
  | 'verify_scripture_refs'
  | 'approve_passages'
  | 'publish_passages'
  | 'revoke_passages'
  | 'manage_media'
  | 'approve_media'
  | 'control_agents'
  | 'read_audit_and_metrics';

export const ROLE_PERMISSIONS: Record<AdminRole, ReadonlySet<AdminPermission>> = {
  SUPER_ADMIN: new Set<AdminPermission>([
    'manage_security_and_budgets',
    'ingest_documents',
    'edit_ocr_corrections',
    'review_sanskrit',
    'verify_scripture_refs',
    'approve_passages',
    'publish_passages',
    'revoke_passages',
    'manage_media',
    'approve_media',
    'control_agents',
    'read_audit_and_metrics',
  ]),
  ADMIN: new Set<AdminPermission>([
    'ingest_documents',
    'edit_ocr_corrections',
    'review_sanskrit',
    'verify_scripture_refs',
    'approve_passages',
    'publish_passages',
    'revoke_passages',
    'manage_media',
    'approve_media',
    'control_agents',
    'read_audit_and_metrics',
  ]),
  SCRIPTURE_REVIEWER: new Set<AdminPermission>([
    'verify_scripture_refs',
    'read_audit_and_metrics',
  ]),
  SANSKRIT_REVIEWER: new Set<AdminPermission>([
    'review_sanskrit',
    'read_audit_and_metrics',
  ]),
  OCR_REVIEWER: new Set<AdminPermission>([
    'edit_ocr_corrections',
    'read_audit_and_metrics',
  ]),
  MEDIA_MANAGER: new Set<AdminPermission>([
    'manage_media',
    'read_audit_and_metrics',
  ]),
  READ_ONLY_AUDITOR: new Set<AdminPermission>(['read_audit_and_metrics']),
};

export const ALL_ADMIN_ROLES: AdminRole[] = [
  'SUPER_ADMIN',
  'ADMIN',
  'SCRIPTURE_REVIEWER',
  'SANSKRIT_REVIEWER',
  'OCR_REVIEWER',
  'MEDIA_MANAGER',
  'READ_ONLY_AUDITOR',
];

export interface AdminActorContext {
  userId: string;
  email: string;
  role: AdminRole;
  policyVersion: string;
}

const VALID_ROLE_SET = new Set<string>(ALL_ADMIN_ROLES);

export function hasPermission(role: AdminRole, permission: AdminPermission): boolean {
  return ROLE_PERMISSIONS[role]?.has(permission) ?? false;
}

/**
 * Resolves the authenticated actor's role.
 * The signed Founder session defaults to SUPER_ADMIN.
 * A delegated role header (`x-admin-role`) is honored ONLY to downgrade privileges
 * (least-privilege enforcement) or for explicit multi-role testing; it can NEVER
 * escalate a lower role into a higher role.
 */
export function resolveActorContext(req: Request): AdminActorContext {
  const email = env.FOUNDER_EMAIL;
  let role: AdminRole = 'SUPER_ADMIN';
  const requestedRole = String(req.get('x-admin-role') ?? '').trim().toUpperCase();
  if (requestedRole && VALID_ROLE_SET.has(requestedRole)) {
    role = requestedRole as AdminRole;
  }
  const actorId = String(req.get('x-admin-actor') ?? '').trim().slice(0, 80) || email;
  return {
    userId: actorId,
    email,
    role,
    policyVersion: 'rbac-v1',
  };
}

export function requirePermission(permission: AdminPermission) {
  return (req: Request, res: Response, next: NextFunction): void => {
    const actor = resolveActorContext(req);
    if (!hasPermission(actor.role, permission)) {
      res.status(403).json({
        ok: false,
        error: `Role "${actor.role}" lacks required permission "${permission}".`,
        role: actor.role,
        requiredPermission: permission,
      });
      return;
    }
    (req as Request & { adminActor?: AdminActorContext }).adminActor = actor;
    next();
  };
}

export function assertTwoPersonApproval(primaryActor: string, secondApprover?: string): void {
  const first = primaryActor.trim().toLowerCase();
  const second = String(secondApprover ?? '').trim().toLowerCase();
  if (!second || second.length < 3) {
    throw new Error('High-impact operation requires a secondApprover identity for multi-person sign-off.');
  }
  if (first === second) {
    throw new Error('Multi-person approval violation: secondApprover must differ from primary actor.');
  }
}
