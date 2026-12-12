import type { SessionFiles, SessionStorage, SessionRemovalPorts } from '../ports/accounts.ts';
import { failure } from '../../../errors.js';

// A confirmation belongs to a single saved file, including while that file
// is staged for recovery. The key itself never leaves the server.
export class SessionRemoval {
  readonly #ports: SessionRemovalPorts & Pick<SessionStorage, 'listNames'>;

  constructor(ports: SessionRemovalPorts & Pick<SessionStorage, 'listNames'>) {
    this.#ports = ports;
  }

  async execute(accountName: string, files: SessionFiles, removing: boolean, expectedRevision: string) {
    const saved = await files.snapshot(removing);
    if (!saved) throw failure('NOT_FOUND');
    if (saved.revision !== expectedRevision) throw failure('ABORTED');
    // An offline client may still own the key. Release it before taking the lock.
    await this.#ports.prepareRemoval(accountName);
    return this.#ports.withRemovalLock(saved.session, async checkLock => {
      if ((await files.snapshot(removing))?.revision !== expectedRevision ||
          (!removing && await files.pendingRemoval())) throw failure('ABORTED');
      checkLock();
      if (!removing) await files.markRemoval();
      const remaining = (await this.#ports.listNames()).filter(name => name !== accountName);
      checkLock();
      const counts = await this.#ports.removeData(accountName, remaining);
      // Preserve the marker if ownership was lost during the database commit.
      checkLock();
      await files.finishRemoval();
      return { accountName, ...counts };
    });
  }
}
