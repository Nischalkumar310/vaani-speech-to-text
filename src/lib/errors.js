export class HttpError extends Error {
  constructor(status, code, message, details) {
    super(message);
    this.status = status;
    this.code = code;
    this.details = details;
  }
}
export const badRequest = (msg, details) => new HttpError(400, 'bad_request', msg, details);
export const notFound = (msg = 'Not found') => new HttpError(404, 'not_found', msg);
export const unavailable = (msg) => new HttpError(503, 'unavailable', msg);
