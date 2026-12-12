export function hasFileError(error: unknown, code: 'ENOENT' | 'EEXIST') {
  return error instanceof Error && 'code' in error && error.code === code;
}
