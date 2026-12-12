// One error type for every failure the collector reports.
// `code` is short and stable, `message` is for people.
export class CollectorError extends Error {
  constructor(code, message, details = []) {
    super(message);
    this.name = 'CollectorError';
    this.code = code;
    this.details = details;
  }
}
