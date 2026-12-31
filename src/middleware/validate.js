// Lightweight, zero-dependency runtime request validation utilities (ARC-02).
// Use on Express routes to validate request boundaries without external packages.

const OBJECT_ID_RE = /^[a-f0-9]{24}$/i;

export function requireFields(fields, source = 'body') {
  return (req, res, next) => {
    const data = req[source] || {};
    const missing = fields.filter((field) => {
      const value = data[field];
      return value === undefined || value === null || String(value).trim() === '';
    });
    if (missing.length) {
      return res.status(400).json({
        message: `Missing required field${missing.length > 1 ? 's' : ''}: ${missing.join(', ')}`,
      });
    }
    next();
  };
}

export function validateSchema(schema, source = 'body') {
  return (req, res, next) => {
    const data = req[source] || {};
    for (const [field, rules] of Object.entries(schema)) {
      const value = data[field];
      if (rules.required && (value === undefined || value === null || String(value).trim() === '')) {
        return res.status(400).json({ message: `${field} is required` });
      }
      if (value === undefined || value === null || value === '') continue;
      if (rules.type && typeof value !== rules.type) {
        return res.status(400).json({ message: `${field} must be a ${rules.type}` });
      }
      if (rules.enum && !rules.enum.includes(value)) {
        return res.status(400).json({ message: `${field} must be one of: ${rules.enum.join(', ')}` });
      }
      if (rules.maxLength && String(value).length > rules.maxLength) {
        return res.status(400).json({ message: `${field} must be at most ${rules.maxLength} characters` });
      }
      if (rules.pattern && !rules.pattern.test(String(value))) {
        return res.status(400).json({ message: rules.message || `${field} format is invalid` });
      }
    }
    next();
  };
}

export function isValidObjectId(value) {
  return OBJECT_ID_RE.test(String(value || ''));
}
