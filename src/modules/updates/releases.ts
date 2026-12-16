import { createReadStream } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { failure, errorCode } from '../../errors.js';

export class ClientReleases {
  readonly #directory: string;

  constructor(directory: string) {
    this.#directory = directory;
  }

  #base(variant?: string) {
    if (variant !== 'portable' && variant !== 'setup') {
      throw failure('INVALID_ARGUMENT');
    }
    return join(this.#directory, variant);
  }

  async latest(variant?: string) {
    const path = this.#base(variant) + '.json';
    try {
      const { manifest, signature } = JSON.parse(await readFile(path, 'utf8')) as { manifest: string; signature: string };
      return { manifest: Buffer.from(manifest, 'base64'), signature: Buffer.from(signature, 'base64') };
    } catch (error) {
      if (errorCode(error) === 'ENOENT') return {};
      throw error;
    }
  }

  open(variant?: string, version?: string) {
    const base = this.#base(variant);
    if (!version || !/^\d{1,8}\.\d{1,8}\.\d{1,8}$/.test(version)) {
      throw failure('INVALID_ARGUMENT');
    }
    return createReadStream(base + '-' + version + '.exe', { highWaterMark: 256 * 1024 });
  }
}
