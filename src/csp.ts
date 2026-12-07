// This lives in its own module rather than in index.ts so the manage_pages help
// text can quote the value the server actually sends. Duplicating the string in
// the help text would silently drift from the real policy.
export const CSP_HEADER_VALUE =
  "default-src 'self'; " +
  "script-src 'self' https://cdn.jsdelivr.net 'unsafe-inline'; " +
  "style-src 'self' 'unsafe-inline'; " +
  "font-src 'self'; " +
  "img-src 'self' data:; " +
  "connect-src 'self'; " +
  // 'self' rather than 'none' because pages frame other pages. Pages share this
  // origin with the authenticated app, so another site framing it to trick the owner
  // is what this rules out.
  "frame-ancestors 'self'";
