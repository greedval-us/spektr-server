export class MonitorError extends Error {
  /** @param {'ALREADY_EXISTS' | 'ABORTED' | 'UNAVAILABLE' | 'FAILED_PRECONDITION'} code @param {string} message */
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

export function stoppingError() {
  return new MonitorError('UNAVAILABLE', 'The Telegram monitor is stopping.');
}

export function invalidSession() {
  return Object.assign(new MonitorError('FAILED_PRECONDITION', 'A valid authorized personal Telegram session is required.'),
    { authorizationRequired: true });
}
