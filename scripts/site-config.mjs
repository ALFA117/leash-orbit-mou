// Vercel settings of the landing. scripts/build-site.mjs writes them to site/vercel.json; tests read them here.

/**
 * Longest a call to the try box may run, in seconds. A real send answers within 55 s at the latest
 * (REAL_ANSWER_WITHIN_MS in src/live/try.ts), so the function is never cut before it says what happened.
 */
export const TRY_MAX_DURATION_S = 60;

/**
 * No other site may show the landing in a frame, so nobody can trick a visitor into tapping "Send it for real".
 * The policy is frame-ancestors only: the page uses inline scripts and styles, so a wider policy would need a hash
 * for each of them or 'unsafe-inline', which stops very little.
 */
export const SITE_HEADERS = {
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "strict-origin-when-cross-origin",
  "Content-Security-Policy": "frame-ancestors 'none'",
  "X-Frame-Options": "DENY",
};

export const vercelConfig = {
  cleanUrls: true,
  functions: { "api/try.js": { maxDuration: TRY_MAX_DURATION_S } },
  headers: [{ source: "/(.*)", headers: Object.entries(SITE_HEADERS).map(([key, value]) => ({ key, value })) }],
};
