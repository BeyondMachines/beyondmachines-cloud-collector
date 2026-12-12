// Structured logging that never prints secrets.
//
// Every line is JSON. Before a line is written it is scrubbed twice:
// 1. every secret registered with addSecret() is replaced, and
// 2. known secret shapes (collector keys, AWS keys, Google tokens, JWEs)
//    are replaced even if nobody registered them.
// Logs should carry counts, resource IDs and status only. The scrubbing
// is a safety net, not a licence to log credentials.

const REDACTED = '[redacted]';

const PATTERNS = [
  /bm_(?:live|test)_[A-Za-z0-9_-]+/g, // collector API keys
  /\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/g, // AWS access key IDs
  /ya29\.[A-Za-z0-9._-]+/g, // Google OAuth access tokens
  /eyJ[A-Za-z0-9_-]*\.[A-Za-z0-9_-]*\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/g, // JWE compact
];

const MIN_SECRET_LENGTH = 8;

export function createLogger({ write = (line) => console.log(line) } = {}) {
  const secrets = new Set();

  function scrub(text) {
    let out = String(text);
    for (const secret of secrets) {
      out = out.split(secret).join(REDACTED);
      // The same secret inside a JSON string has some characters escaped.
      const escaped = JSON.stringify(secret).slice(1, -1);
      if (escaped !== secret) out = out.split(escaped).join(REDACTED);
    }
    for (const pattern of PATTERNS) out = out.replace(pattern, REDACTED);
    return out;
  }

  function emit(level, msg, fields = {}) {
    const line = JSON.stringify({ level, msg, ...fields });
    write(scrub(line));
  }

  return {
    // Register a secret. Strings and plain objects (all string values) work.
    addSecret(value) {
      if (value == null) return;
      if (typeof value === 'object') {
        for (const v of Object.values(value)) this.addSecret(v);
        return;
      }
      const s = String(value);
      if (s.length >= MIN_SECRET_LENGTH) secrets.add(s);
    },
    scrub,
    info: (msg, fields) => emit('info', msg, fields),
    warn: (msg, fields) => emit('warn', msg, fields),
    error: (msg, fields) => emit('error', msg, fields),
  };
}
