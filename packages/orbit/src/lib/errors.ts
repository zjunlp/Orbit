// Errors every module may raise; the daemon maps them to HTTP 400 and 404 (daemon/http.ts).
export class UserError extends Error {}

export class NotFoundError extends Error {}
