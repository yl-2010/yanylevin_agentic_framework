/**
 * Private-only module. Not part of the public framework.
 * Imports resolve. There is no personal policy in this file.
 */
export function gradeWatchesDir(...args) { return args[0]; }
export function submissionIsPosted(...args) { return args[0]; }
export function gradeWatchContext(...args) { return args[0]; }
export function fillGradeWatchText(...args) { return args[0]; }
export function sortGradeWatchesNewestFirst(...args) { return args[0]; }
export function matchMappedAssignment(...args) { return args[0]; }
export function publicGradeWatchEntry(...args) { return args[0]; }
export function startGradeWatchScheduler(...args) { return args[0]; }
export async function listGradeWatchRecords(...args) { return args[0]; }
export async function listPublicGradeWatches(...args) { return args[0]; }
export async function deliverGradeWatch(...args) { return args[0]; }
export async function createGradeWatch(...args) { return args[0]; }
export async function cancelGradeWatch(...args) { return args[0]; }
export async function pollGradeWatchesOnce(...args) { return args[0]; }
export const GRADE_WATCH_INTERVAL_MS = undefined;
export const GRADE_WATCH_BACKOFF_MS = undefined;
