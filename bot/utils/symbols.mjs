// File: bot/utils/symbols.mjs
//
// Robust symbol sanitizer + helpers.
// - Preserves original behavior (NFKC, trim, collapse spaces) but adds:
//   • Removal of invisibles (ZWSP, bidi controls), variation selectors
//   • Strips control chars, most emojis/pictographs, and combining marks (zalgo)
//   • Optional ASCII-only filtering and uppercasing
//   • Length clamp & separator normalization
// - Backward-compatible: sanitizeSym(s) still returns a cleaned string.
// - Extras exported: normalizeSymbol(), isLikelyTicker(), toTicker()
//
// NOTE: Keep this conservative — some venues allow dots/underscores/hyphens and
//       the occasional leading "$". We allow those by default.

const CTRL_RE = /[\u0000-\u001F\u007F-\u009F]/g;
// ZWSP/ZWJ/NO-BREAK and bidi/invisible range commonly abused in spam
const INVISIBLES_RE = /[\u200B-\u200D\u2060\uFEFF\u200E\u200F\u202A-\u202E\u2066-\u2069]/g;
// Emoji & pictographs (Extended_Pictographic covers most modern emoji),
// plus variation selectors that toggle emoji/text presentation
const EMOJI_RE = /\p{Extended_Pictographic}|\uFE0E|\uFE0F/gu;
// Combining diacritical marks (helps remove zalgo-like noise)
const COMBINING_MARKS_RE = /\p{Mn}+/gu;

// Allowed printable set for tickers/symbol-ish strings.
// Keep letters/digits plus . _ - space and an optional leading $.
const DEFAULT_ALLOWED_CLASS = "A-Za-z0-9._\\- $";

// Collapse any run of space/underscore/dash to a single separator (keeps style tidy)
const SEP_RUN_RE = /[ \-_]{2,}/g;

/**
 * Core sanitize (compatible with previous export).
 * - NFKC normalize
 * - Strip control chars
 * - Collapse whitespace to single spaces
 * - Trim
 */
export const sanitizeSym = (s = "") =>
  String(s)
    .normalize("NFKC")
    .replace(CTRL_RE, "")
    .replace(INVISIBLES_RE, "")
    .replace(EMOJI_RE, "")
    .replace(COMBINING_MARKS_RE, "")
    .replace(/\s+/g, " ")
    .replace(SEP_RUN_RE, " ")
    .trim();

/**
 * Normalize a symbol/ticker with stricter rules.
 * @param {string} s
 * @param {object} [opts]
 * @param {boolean} [opts.upper=false]       Uppercase result
 * @param {boolean} [opts.asciiOnly=false]   Keep only ASCII from the allowed set
 * @param {number}  [opts.maxLen=40]         Length clamp (post-clean)
 * @param {string}  [opts.allowed=DEFAULT_ALLOWED_CLASS]  Extra allowed class
 * @param {boolean} [opts.dropSpaces=false]  Remove spaces after cleanup
 * @returns {string}
 */
export function normalizeSymbol(
  s = "",
  {
    upper = false,
    asciiOnly = false,
    maxLen = 40,
    allowed = DEFAULT_ALLOWED_CLASS,
    dropSpaces = false,
  } = {},
) {
  let out = sanitizeSym(s);

  // Replace anything outside allowed class with space (then collapse)
  const disallowRe = new RegExp(`[^${allowed}]`, "g");
  out = out.replace(disallowRe, " ").replace(SEP_RUN_RE, " ").trim();

  if (dropSpaces) out = out.replace(/ +/g, "");
  if (asciiOnly) out = out.replace(/[^\x20-\x7E]/g, ""); // keep basic printable ASCII
  if (upper) out = out.toUpperCase();

  if (Number.isFinite(maxLen) && maxLen > 0 && out.length > maxLen) {
    out = out.slice(0, maxLen);
  }
  return out;
}

/**
 * Quick heuristic: is this string a plausible ticker symbol?
 * - ASCII letters/digits/._- (optional leading $)
 * - No internal spaces (unless allowSpaces)
 * - Length 2..16 after trimming a leading $
 */
export function isLikelyTicker(s = "", { allowSpaces = false } = {}) {
  const t = normalizeSymbol(s, {
    upper: false,
    asciiOnly: true,
    dropSpaces: !allowSpaces,
    maxLen: 64,
  });

  // strip optional leading $
  const body = t.startsWith("$") ? t.slice(1) : t;

  if (body.length < 2 || body.length > 16) return false;
  // A–Z / 0–9 / dot / underscore / hyphen (and optionally space if allowed)
  const re = allowSpaces ? /^[A-Za-z0-9._\- ]+$/ : /^[A-Za-z0-9._\-]+$/;
  return re.test(body);
}

/**
 * Convenience: enforce a standard, uppercase ticker with no spaces and max 16 chars.
 * Keeps A–Z0–9._- and optional leading $, returns empty string if nothing valid.
 */
export function toTicker(s = "", { maxLen = 16 } = {}) {
  let t = normalizeSymbol(s, {
    upper: true,
    asciiOnly: true,
    dropSpaces: true,
    maxLen,
  });
  // Keep at most one leading $
  if (t.startsWith("$")) {
    t = "$" + t.slice(1).replace(/\$/g, "");
  } else {
    t = t.replace(/\$/g, "");
  }
  // Final validity check
  if (!/^\$?[A-Z0-9._\-]+$/.test(t)) return "";
  if ((t.startsWith("$") ? t.slice(1) : t).length < 2) return "";
  return t;
}

export default {
  sanitizeSym,
  normalizeSymbol,
  isLikelyTicker,
  toTicker,
};
