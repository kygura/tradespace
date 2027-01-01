// What a browser is told about the built page, wherever it is served: this server, and Vercel, whose vercel.json holds the
// same list (test/page-headers.test.ts keeps them equal). Nobody may frame the page. The full policy only reports to the
// browser's console for now: nothing is blocked by it. Its hash is of the one inline script in web/index.html.
const REPORT_ONLY = [
  "default-src 'self'",
  "script-src 'self' 'sha256-a2ndOgJIin/30h2QUkM+Ud/T1WWXuyFs5qZq6rnfYQM='",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: blob:",
  "connect-src 'self' https://api.hyperliquid.xyz wss://api.hyperliquid.xyz",
  "object-src 'none'",
  "base-uri 'none'",
  "form-action 'self'",
].join("; ");

export const PAGE_HEADERS: Record<string, string> = {
  "X-Content-Type-Options": "nosniff",
  "X-Frame-Options": "DENY",
  "Referrer-Policy": "same-origin",
  "Content-Security-Policy": "frame-ancestors 'none'",
  "Content-Security-Policy-Report-Only": REPORT_ONLY,
};
