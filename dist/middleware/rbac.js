"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.ALL_ADMIN_ROLES = exports.ROLE_PERMISSIONS = void 0;
exports.hasPermission = hasPermission;
exports.resolveActorContext = resolveActorContext;
exports.requirePermission = requirePermission;
exports.assertTwoPersonApproval = assertTwoPersonApproval;
const env_1 = require("../config/env");
exports.ROLE_PERMISSIONS = {
    SUPER_ADMIN: new Set([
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
    ADMIN: new Set([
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
    SCRIPTURE_REVIEWER: new Set([
        'verify_scripture_refs',
        'read_audit_and_metrics',
    ]),
    SANSKRIT_REVIEWER: new Set([
        'review_sanskrit',
        'read_audit_and_metrics',
    ]),
    OCR_REVIEWER: new Set([
        'edit_ocr_corrections',
        'read_audit_and_metrics',
    ]),
    MEDIA_MANAGER: new Set([
        'manage_media',
        'read_audit_and_metrics',
    ]),
    READ_ONLY_AUDITOR: new Set(['read_audit_and_metrics']),
};
exports.ALL_ADMIN_ROLES = [
    'SUPER_ADMIN',
    'ADMIN',
    'SCRIPTURE_REVIEWER',
    'SANSKRIT_REVIEWER',
    'OCR_REVIEWER',
    'MEDIA_MANAGER',
    'READ_ONLY_AUDITOR',
];
const VALID_ROLE_SET = new Set(exports.ALL_ADMIN_ROLES);
function hasPermission(role, permission) {
    return exports.ROLE_PERMISSIONS[role]?.has(permission) ?? false;
}
/**
 * Resolves the authenticated actor's role.
 * The signed Founder session defaults to SUPER_ADMIN.
 * A delegated role header (`x-admin-role`) is honored ONLY to downgrade privileges
 * (least-privilege enforcement) or for explicit multi-role testing; it can NEVER
 * escalate a lower role into a higher role.
 */
function resolveActorContext(req) {
    const email = env_1.env.FOUNDER_EMAIL;
    let role = 'SUPER_ADMIN';
    const requestedRole = String(req.get('x-admin-role') ?? '').trim().toUpperCase();
    if (requestedRole && VALID_ROLE_SET.has(requestedRole)) {
        role = requestedRole;
    }
    const actorId = String(req.get('x-admin-actor') ?? '').trim().slice(0, 80) || email;
    return {
        userId: actorId,
        email,
        role,
        policyVersion: 'rbac-v1',
    };
}
function requirePermission(permission) {
    return (req, res, next) => {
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
        req.adminActor = actor;
        next();
    };
}
function assertTwoPersonApproval(primaryActor, secondApprover) {
    const first = primaryActor.trim().toLowerCase();
    const second = String(secondApprover ?? '').trim().toLowerCase();
    if (!second || second.length < 3) {
        throw new Error('High-impact operation requires a secondApprover identity for multi-person sign-off.');
    }
    if (first === second) {
        throw new Error('Multi-person approval violation: secondApprover must differ from primary actor.');
    }
}
