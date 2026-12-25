export class ApiError extends Error {
  constructor(status, code, message, details) {
    super(message);
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

export const badRequest = (msg, details) => new ApiError(400, 'VALIDATION_ERROR', msg, details);
export const forbidden = (msg = 'You are not allowed to do this') => new ApiError(403, 'FORBIDDEN', msg);
export const notFound = (what) => new ApiError(404, 'NOT_FOUND', `${what} not found`);
export const conflict = (code, msg) => new ApiError(409, code, msg);

export const errorBody = (code, message, details) => ({ error: { code, message, ...(details && { details }) } });

export function errorHandler(err, req, reply) {
  if (err instanceof ApiError) {
    return reply.code(err.status).send(errorBody(err.code, err.message, err.details));
  }
  if (err.validation) {
    const details = err.validation.map((v) => ({ path: `${err.validationContext}${v.instancePath}`, message: v.message }));
    return reply.code(400).send(errorBody('VALIDATION_ERROR', 'Request validation failed', details));
  }
  if (err.statusCode === 429) return reply.code(429).send(errorBody('RATE_LIMITED', err.message));
  if (err.statusCode >= 400 && err.statusCode < 500) {
    return reply.code(err.statusCode).send(errorBody('BAD_REQUEST', err.message));
  }
  req.log.error(err);
  return reply.code(500).send(errorBody('INTERNAL_ERROR', 'Something went wrong'));
}
