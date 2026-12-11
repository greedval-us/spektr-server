export class MonitorError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

export function stoppingError() {
  return new MonitorError('UNAVAILABLE', 'The Telegram monitor is stopping.');
}

export function invalidSession() {
  return new MonitorError('FAILED_PRECONDITION', 'A valid authorized personal Telegram session is required.');
}
