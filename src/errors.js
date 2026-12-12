/** @param {string} code */
export function failure(code, message = code) {
  return Object.assign(new Error(message), { code });
}

/** @param {unknown} error */
export function errorCode(error) {
  return error && typeof error === 'object' && 'code' in error && typeof error.code === 'string'
    ? error.code : undefined;
}
