/**
 * Private-only module. Not part of the public framework.
 * Imports resolve. There is no personal policy in this file.
 */
export function teamsMessageKey(...args) { return args[0]; }
export function shouldTriggerTeamsAgent(...args) { return args[0]; }
export function teamsPeopleInChat(...args) { return args[0]; }
export function normalizeTeamsOrigin(...args) { return ""; }
export function formatTeamsThreadPreview(...args) { return ""; }
export function formatTeamsOriginBlock(...args) { return ""; }
export function jypeComposerScheduleLine(...args) { return args[0]; }
export const JYPE_TEAMS_CHAT_ID = undefined;
export const stripAgentSentFooter = undefined;
