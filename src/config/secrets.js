import { randomBytes, randomUUID } from 'node:crypto';
import { link, open, readFile, unlink } from 'node:fs/promises';
import { dirname, join } from 'node:path';

// Publish a fully written secret without replacing another writer's file.
export async function writeNewSecret(path, value) {
  const temporary = join(dirname(path), '.pending-' + randomUUID());
  const handle = await open(temporary, 'wx', 0o600);
  try {
    try {
      await handle.writeFile(value, 'utf8');
    } finally {
      await handle.close();
    }
    await link(temporary, path);
  } finally {
    await unlink(temporary);
  }
}

export async function storedSecret(directory, filename) {
  const path = join(directory, filename);
  try {
    return (await readFile(path, 'utf8')).trim();
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  const value = randomBytes(32).toString('base64url');
  try {
    await writeNewSecret(path, value);
    return value;
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
    return (await readFile(path, 'utf8')).trim();
  }
}

export async function grpcToken(directory, configured) {
  const token = configured || await storedSecret(directory, '.grpc-token');
  if (!/^[\x21-\x7e]{32,256}$/.test(token)) {
    throw new Error('Токен gRPC должен содержать от 32 до 256 печатных ASCII-символов без пробелов');
  }
  return token;
}
