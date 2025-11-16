// File: bot/config.mjs
// Centralized knobs for AI + bandit + safety with fallbacks to your actual .env keys.

const num = (k, d) => {
  const v = process.env[k];
  const n = v == null ? NaN : Number(v);
  return Number.isFinite(n) ? n : d;
};
const bool = (k, d = false) => {
  const v = process.env[k];
  if (v == null) return d;
  const s = String(v).trim().toLowerCase();
  return s === 'true' || s === '1' || s === 'yes';
};
const str = (k, d = '') => {
  const v = process.env[k];
  return v == null ? d : String(v);
};
const csv = (k, d = '') =>
  str(k, d)
    .split(',')
    .map(s => s.trim())
    .filter(Boolean);

// ---- Fallback helpers (map legacy/alt env names to a single cfg value) ----
const firstNum = (keys, d) => {
  for (const k of keys) {
    const n = Number(process.env[k]);
    if (Number.isFinite(n)) return n;
  }
  return d;
};
const firstBool = (keys, d) => {
  for (const k of keys) {
    if (process.env[k] != null) return bool(k, d);
  }
  return d;
};
const firstStr = (keys, d) => {
  for (const k of keys) {
    const v = process.env[k];
    if (v != null && String(v).trim() !== '') return String(v);
  }
  return d;
};
const firstCsv = (keys, d = '') => {
  const v = firstStr(keys, d);
  return v
    .split(',')
    .map(s => s.trim())
    .filter(Boolean);
};

// ---- Derived defaults from your repo’s .env style ----
const MIN_LP_SOL = firstNum(['MIN_LP_SOL', 'LP_MIN_SOL', 'POOL_MIN_LP_SOL'], 0.20);
const REQUIRE_ROUTE = firstBool(['REQUIRE_ROUTE', 'JUP_TRADABLE_HARD_GATE'], false);
const VENUE_ALLOW = firstCsv(['VENUE_ALLOW', 'BUY_VENUE_PREFERENCE'], 'raydium,meteora,orca,pump');

// Scoring thresholds (prefer explicit MIN_BUY_SCORE, else your gate scores)
const MIN_BUY_SCORE = firstNum(['MIN_BUY_SCORE', 'MINT_GATE_MIN_SCORE', 'SAFETY_MIN_SCORE'], 0.55);

// Bandit/Exploration (map BANDIT_EPSILON → EXPLORE_RATE fallback)
const EXPLORE_RATE = firstNum(['EXPLORE_RATE', 'BANDIT_EPSILON'], 0.10);

// Per-mint/global spend caps (fallback to BUY_BUDGET_SOL if the bandit caps aren’t set)
const BANDIT_MAX_PER_MINT_SOL = firstNum(['BANDIT_MAX_PER_MINT_SOL', 'BUY_AMOUNT_SOL', 'BUY_BUDGET_SOL'], 0.03);
const BANDIT_GLOBAL_CAP_SOL   = firstNum(['BANDIT_GLOBAL_CAP_SOL'], 0.50);

// Optional safety knobs wired to your env
const SAFETY_SOFT = firstBool(['SAFETY_SOFT'], true);
const SAFETY_DENYLIST_HARD = firstBool(['SAFETY_DENYLIST_HARD'], true);

// Weights / refs (keep your existing names, allow overrides)
const W_LP           = num('W_LP', 0.30);
const W_LP_VEL       = num('W_LP_VEL', 0.20);
const W_AGE          = num('W_AGE', 0.10);
const W_ROUTE        = num('W_ROUTE', 0.25);
const W_VENUE        = num('W_VENUE', 0.10);
const W_SIDE         = num('W_SIDE', 0.05);
const LP_SOL_REF     = num('LP_SOL_REF', 2);
const LP_VEL_REF     = num('LP_VEL_REF', 1);
const AGE_REF_S      = num('AGE_REF_S', 600);
const SPREAD_REF_BPS = num('SPREAD_REF_BPS', 150);

// Feature flags (match your .env)
const AI_ENABLED     = bool('AI_ENABLED', true);
const BANDIT_ENABLED = bool('BANDIT_ENABLED', true);

// Telegram render
const TG_AI_SUMMARY  = bool('TG_AI_SUMMARY', true);

// Useful hint TTL (align with your listener env)
const HINT_ROUTE_READY_TTL_MS = firstNum(['HINT_ROUTE_READY_TTL_MS'], 120_000);

// 🧩 PATCH — Watchdog & Doctor telemetry configuration
const WATCHDOG_THRESHOLD_MS = firstNum(['WATCHDOG_THRESHOLD_MS'], 120_000);
const WATCHDOG_JSON         = firstBool(['WATCHDOG_JSON'], false);
const WATCHDOG_JITTER_PCT   = firstNum(['WATCHDOG_JITTER_PCT'], 0.15);
const WATCHDOG_ALERT_TG     = firstBool(['WATCHDOG_ALERT_TG'], true);
const WATCHDOG_LABEL        = firstStr(['WATCHDOG_LABEL'], '');
const DOCTOR_PORT           = firstNum(['DOCTOR_PORT'], 3030);
const DOCTOR_ALERT_TG       = firstBool(['DOCTOR_ALERT_TG'], true);
const DOCTOR_ALERT_EVERY_MIN= firstNum(['DOCTOR_ALERT_EVERY_MIN'], 10);

// Export a single, normalized config object
export const cfg = {
  // feature flags
  AI_ENABLED,
  BANDIT_ENABLED,

  // safety / gating
  MIN_LP_SOL,
  MIN_TOKEN_AGE_S: num('MIN_TOKEN_AGE_S', 0),
  REQUIRE_ROUTE,
  SAFETY_SOFT,
  SAFETY_DENYLIST_HARD,
  VENUE_ALLOW,

  // scoring weights / refs
  W_LP,
  W_LP_VEL,
  W_AGE,
  W_ROUTE,
  W_VENUE,
  W_SIDE,
  LP_SOL_REF,
  LP_VEL_REF,
  AGE_REF_S,
  SPREAD_REF_BPS,

  // bandit / budget
  MIN_BUY_SCORE,
  BANDIT_MAX_PER_MINT_SOL,
  BANDIT_GLOBAL_CAP_SOL,
  EXPLORE_RATE,

  // misc
  TG_AI_SUMMARY,
  HINT_ROUTE_READY_TTL_MS,

  // 🧩 PATCH — watchdog / doctor
  WATCHDOG_THRESHOLD_MS,
  WATCHDOG_JSON,
  WATCHDOG_JITTER_PCT,
  WATCHDOG_ALERT_TG,
  WATCHDOG_LABEL,
  DOCTOR_PORT,
  DOCTOR_ALERT_TG,
  DOCTOR_ALERT_EVERY_MIN,
};

export default cfg;
