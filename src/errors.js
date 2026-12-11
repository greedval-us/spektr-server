export function failure(code, message = code) {
  return Object.assign(new Error(message), { code });
}
