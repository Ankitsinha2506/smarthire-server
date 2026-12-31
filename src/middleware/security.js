// Lightweight, zero-dependency security middleware for SmartHire API.
// Preserves all existing live API flows while addressing SEC-02.

export function securityHeaders(req, res, next) {
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("X-Frame-Options", "DENY");
  res.setHeader("Referrer-Policy", "strict-origin-when-cross-origin");
  res.setHeader("Permissions-Policy", "camera=(), microphone=(), geolocation=()");
  res.setHeader("Cross-Origin-Resource-Policy", "cross-origin");
  if (req.secure || req.headers["x-forwarded-proto"] === "https") {
    res.setHeader("Strict-Transport-Security", "max-age=31536000; includeSubDomains");
  }
  next();
}

const BLOCKED_PROTO_KEYS = new Set(["__proto__", "constructor", "prototype"]);

function stripUnsafeKeys(target) {
  if (!target || typeof target !== "object") return;
  if (Array.isArray(target)) {
    for (const item of target) stripUnsafeKeys(item);
    return;
  }
  for (const key of Object.keys(target)) {
    if (key.startsWith("$") || key.includes(".") || BLOCKED_PROTO_KEYS.has(key)) {
      delete target[key];
      continue;
    }
    stripUnsafeKeys(target[key]);
  }
}

export function sanitizeNoSql(req, _res, next) {
  stripUnsafeKeys(req.body);
  stripUnsafeKeys(req.query);
  stripUnsafeKeys(req.params);
  next();
}

export function createRateLimiter({
  windowMs = 15 * 60 * 1000,
  max = 30,
  message = "Too many requests. Please try again later.",
} = {}) {
  const hits = new Map();

  const cleanup = setInterval(() => {
    const now = Date.now();
    for (const [key, entry] of hits.entries()) {
      if (entry.resetAt <= now) hits.delete(key);
    }
  }, Math.min(windowMs, 5 * 60 * 1000));
  if (typeof cleanup.unref === "function") cleanup.unref();

  return (req, res, next) => {
    const now = Date.now();
    const key = req.ip || req.socket?.remoteAddress || "unknown";
    let entry = hits.get(key);
    if (!entry || entry.resetAt <= now) {
      entry = { count: 0, resetAt: now + windowMs };
      hits.set(key, entry);
    }
    entry.count += 1;

    const remaining = Math.max(0, max - entry.count);
    res.setHeader("RateLimit-Limit", String(max));
    res.setHeader("RateLimit-Remaining", String(remaining));
    res.setHeader("RateLimit-Reset", String(Math.ceil((entry.resetAt - now) / 1000)));

    if (entry.count > max) {
      return res.status(429).json({ message });
    }
    next();
  };
}

export function escapeSearchRegex(value, maxLength = 120) {
  return String(value ?? "")
    .trim()
    .slice(0, maxLength)
    .replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}
