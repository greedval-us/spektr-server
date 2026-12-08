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

export async function grpcToken(directory, configured) {
  let token = configured;
  if (!token) {
    const path = join(directory, '.grpc-token');
    try {
      token = (await readFile(path, 'utf8')).trim();
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
      token = randomBytes(32).toString('base64url');
      try {
        await writeNewSecret(path, token);
      } catch (writeError) {
        if (writeError.code !== 'EEXIST') throw writeError;
        token = (await readFile(path, 'utf8')).trim();
      }
    }
  }
  if (!/^[\x21-\x7e]{32,256}$/.test(token)) {
    throw new Error('Токен gRPC должен содержать от 32 до 256 печатных ASCII-символов без пробелов');
  }
  return token;
}
