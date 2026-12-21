class HttpError extends Error {
  constructor(status, code, message, extra) {
    super(message);
    this.status = status;
    this.code = code;
    this.extra = extra;
  }
}

/** Every error response has the same shape: { error: { code, message } } */
function errorHandler(err, _req, res, _next) {
  if (err.type === 'entity.parse.failed') err = new HttpError(400, 'invalid_json', 'Body must be valid JSON');
  if (err.type === 'entity.too.large') err = new HttpError(413, 'too_large', 'Body too large');
  const status = err.status || 500;
  if (status >= 500) console.error('[http]', err);
  res.status(status).json({
    error: { code: err.code || 'internal', message: status >= 500 ? 'Something went wrong' : err.message, ...(err.extra || {}) },
  });
}

module.exports = { HttpError, errorHandler };
