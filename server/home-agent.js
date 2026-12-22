/**
 * Private-only module. Not part of the public framework.
 * Imports resolve. There is no personal policy in this file.
 */
export function vacuumStatePath(...args) { return args[0]; }
export function lightsStatePath(...args) { return args[0]; }
export function homeAgentModelSpec(...args) { return args[0]; }
export function msUntilNextHomeAgentTick(...args) { return args[0]; }
export function vacuumIsDue(...args) { return args[0]; }
export function bellWindowMinutes(...args) { return args[0]; }
export function schoolInSessionAt(...args) { return args[0]; }
export function houseAsleepAt(...args) { return args[0]; }
export function vacuumOverlapsFamilySleep(...args) { return args[0]; }
export function familyWarnWindowOpen(...args) { return args[0]; }
export function vacuumStampOnDate(...args) { return args[0]; }
export function vacuumZonesFromState(...args) { return args[0]; }
export function normalizeVacuumZone(...args) { return ""; }
export function pendingConfirmBlocks(...args) { return args[0]; }
export function vacuumConfirmPlan(...args) { return args[0]; }
export function classifyVacuumLocation(...args) { return args[0]; }
export function pickVacuumZone(...args) { return args[0]; }
export function homeVacuumGate(...args) { return args[0]; }
export function lightsPinMaxAgeMs(...args) { return args[0]; }
export function classifyLightsPresence(...args) { return args[0]; }
export function normalizeHomeRoomName(...args) { return ""; }
export function isYanRoomLight(...args) { return args[0]; }
export function yanRoomLightsToTurnOff(...args) { return args[0]; }
export function buildHomeAgentPrompt(...args) { return args[0]; }
export function buildVacuumConfirmPrompt(...args) { return args[0]; }
export function familyVacuumWarningText(...args) { return args[0]; }
export function startHomeAgentScheduler(...args) { return args[0]; }
export async function readLightsState(...args) { return args[0]; }
export async function recordLightsCheck(...args) { return args[0]; }
export async function turnOffYanRoomLightsIfAway(...args) { return args[0]; }
export async function readVacuumState(...args) { return args[0]; }
export async function recordVacuumStart(...args) { return args[0]; }
export async function recordVacuumWarn(...args) { return args[0]; }
export async function warnFamilyVacuumZone(...args) { return args[0]; }
export async function recordVacuumDeny(...args) { return args[0]; }
export async function clearVacuumPending(...args) { return args[0]; }
export async function recordVacuumSkip(...args) { return args[0]; }
export async function isHomeAgentBusy(...args) { return args[0]; }
export async function armVacuumConfirmTimer(...args) { return args[0]; }
export async function runHomeAgent(...args) { return args[0]; }
export async function runVacuumConfirm(...args) { return args[0]; }
export const HOME_AGENT_INTERVAL_MS = undefined;
export const VACUUM_DUE_MS = undefined;
export const FAMILY_VACUUM_DUE_MS = undefined;
export const VACUUM_WARN_LEAD_MS = undefined;
export const VACUUM_CONFIRM_GRACE_MS = undefined;
export const FAMILY_SLEEP_START_MIN = undefined;
export const FAMILY_SLEEP_END_MIN = undefined;
export const VACUUM_AWAKE_BUFFER_MS = undefined;
export const VACUUM_SCENE = undefined;
export const SECOND_VACUUM_SCENE = undefined;
export const MASTER_VACUUM_SCENE = undefined;
export const VACUUM_SCENE_FORBIDDEN = undefined;
export const FAMILY_VACUUM_CHAT = undefined;
export const VACUUM_ZONE_SPECS = undefined;
export const LIGHTS_LOCATION_FRESH_MS = undefined;
export const LIGHTS_LIFE_STATE_FRESH_MS = undefined;
export const HOME_AGENT_MODEL_SPEC = undefined;
