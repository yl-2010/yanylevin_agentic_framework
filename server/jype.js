/**
 * Private-only module. Not part of the public framework.
 * Imports resolve. There is no personal policy in this file.
 */
export function jypeRootAbs(...args) { return args[0]; }
export function normalizeJypeWorkspace(...args) { return ""; }
export function canonicalizeJypeEmail(...args) { return args[0]; }
export function isJypeMember(...args) { return args[0]; }
export function jypeMember(...args) { return args[0]; }
export function jypeGivenName(...args) { return args[0]; }
export function jypeEmailForSlug(...args) { return args[0]; }
export function originIsJypeThread(...args) { return args[0]; }
export const JYPE_WORKSPACE = undefined;
export const JYPE_ROOT_REL = undefined;
export const JYPE_MEMBERS = undefined;
export const JYPE_EMAILS = undefined;
export const JYPE_EMAIL_ALIASES = undefined;
