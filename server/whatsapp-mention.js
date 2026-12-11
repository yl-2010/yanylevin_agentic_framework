/**
 * Private-only module. Not part of the public framework.
 * Imports resolve. There is no personal policy in this file.
 */
export function shouldTriggerWhatsAppAgent(...args) { return args[0]; }
export function whatsAppMessageKey(...args) { return args[0]; }
export function normalizeWhatsAppOrigin(...args) { return ""; }
export function formatWhatsAppOriginBlock(...args) { return ""; }
export const WHATSAPP_AGENT_ENABLED = false;
