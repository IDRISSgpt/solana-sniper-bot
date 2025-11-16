// File: scripts/test-env.mjs
// ─────────────────────────────────────────────────────────────────────────────
// Purpose: Verify .env integrity and Jupiter Pro↔Ultra configuration.
// Usage:   node -r dotenv/config scripts/test-env.mjs
// Output:  Summarizes environment tier, base URLs, keys, and DRY_RUN status.
// ─────────────────────────────────────────────────────────────────────────────

import '../bot/utils/env.mjs';
import { getActiveJupTier, getJupBaseUrl, getJupHeaders } from '../bot/utils/env.mjs';
import os from 'os';
import path from 'path';

const banner = (title) => {
  const line = '─'.repeat(title.length + 4);
  console.log(`\n${line}\n  ${title}\n${line}`);
};

banner('🔧 Environment Diagnostic Summary');

console.log(`Node version:       ${process.version}`);
console.log(`OS:                 ${os.platform()} ${os.release()}`);
console.log(`ROOT:               ${globalThis.ROOT_ENV_CACHE?.ROOT || '(unknown)'}`);
console.log(`NODE_ENV:           ${process.env.NODE_ENV || '(unset)'}`);
console.log(`DRY_RUN:            ${process.env.DRY_RUN}`);
console.log(`FORCE_REAL:         ${process.env.FORCE_REAL}`);
console.log(`ENV_WATCHDOG:       ${process.env.ENV_WATCHDOG}`);
console.log(`DOTENV_OVERRIDE:    ${process.env.DOTENV_OVERRIDE}`);
console.log(`DEBUG_ENV:          ${process.env.DEBUG_ENV}`);
console.log(`Loaded env files:   ${(globalThis.ROOT_ENV_CACHE?.loadedFiles || []).join(', ') || '(none)'}`);

banner('🌐 Jupiter / Ultra Configuration');

const tier = getActiveJupTier();
const base = getJupBaseUrl(tier);
const headers = getJupHeaders(tier);

console.log(`Active Tier:        ${tier}`);
console.log(`Base URL:           ${base}`);
console.log(`ALLOW_JUP_FALLBACK: ${process.env.ALLOW_JUP_FALLBACK}`);
console.log(`ULTRA_ENABLED:      ${process.env.ULTRA_ENABLED}`);
console.log(`JUP_ENABLED:        ${process.env.JUP_ENABLED}`);
console.log(`USE_ULTRA_LITE:     ${process.env.USE_ULTRA_LITE}`);
console.log(`ULTRA_API_KEY:      ${process.env.ULTRA_API_KEY ? '[set]' : '(missing)'}`);
console.log(`JUP_API_KEY:        ${process.env.JUP_API_KEY ? '[set]' : '(missing)'}`);
console.log(`PRO_API_KEY:        ${process.env.PRO_API_KEY ? '[set]' : '(missing)'}`);
console.log(`Auth Header Mode:   ${headers['x-api-key'] ? 'x-api-key' : 'X-API-KEY'}`);

banner('🧩 Header Preview');
console.log(headers);

banner('📈 Rate Limit / Telemetry Config');
console.log(`RL_AUTO_ROTATE_401: ${process.env.RL_AUTO_ROTATE_401}`);
console.log(`RL_AUTO_ROTATE_403: ${process.env.RL_AUTO_ROTATE_403}`);
console.log(`RL_DECAY_FACTOR:    ${process.env.RL_DECAY_FACTOR}`);
console.log(`RL_RECOVERY_MS:     ${process.env.RL_RECOVERY_MS}`);
console.log(`RL_TELEMETRY_MS:    ${process.env.RL_TELEMETRY_MS}`);

banner('🩺 Watchdog / Doctor Checks');
console.log(`WATCHDOG_LABEL:     ${process.env.WATCHDOG_LABEL}`);
console.log(`WATCHDOG_THRESHOLD: ${process.env.WATCHDOG_THRESHOLD_MS}`);
console.log(`DOCTOR_DRYRUN:      ${process.env.DOCTOR_DRYRUN}`);
console.log(`DOCTOR_PORT:        ${process.env.DOCTOR_PORT}`);

banner('✅ Summary');
console.log(`Jupiter tier active: ${tier}`);
console.log(`Base URL validated:  ${base.startsWith('http') ? 'yes' : 'no'}`);
console.log(`Headers valid:       ${Object.keys(headers).length > 0}`);
console.log(`FORCE_REAL enforced: ${process.env.__FORCE_REAL_ENFORCED ? 'yes' : 'no'}`);
console.log(`Env Watchdog active: ${process.env.ENV_WATCHDOG === '1' ? 'yes' : 'no'}`);

console.log('\nAll checks complete.\n');
