"use strict";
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
Object.defineProperty(exports, "__esModule", { value: true });
exports.SCHEMA_VERSION = void 0;
exports.SCHEMA_VERSION = '1.0.0';
