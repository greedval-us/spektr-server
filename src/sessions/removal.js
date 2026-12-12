import { listAccountNames } from '../config/index.js';
import { failure } from '../errors.js';

// A confirmation belongs to a single saved file, including while that file
// is staged for recovery. The key itself never leaves the server.
export class SessionRemoval {
  #directory;
  #prepare;
  #withLock;
  #removeData;

  constructor({ directory, prepareRemoval, withRemovalLock, removeData }) {
    this.#directory = directory;
    this.#prepare = prepareRemoval;
    this.#withLock = withRemovalLock;
    this.#removeData = removeData;
  }

  async execute(accountName, files, removing, expectedRevision) {
    const saved = await files.snapshot(removing);
    if (!saved) throw failure('NOT_FOUND');
    if (saved.revision !== expectedRevision) throw failure('ABORTED');
    // An offline client may still own the key. Release it before taking the lock.
    await this.#prepare(accountName);
    return this.#withLock(saved.session, async checkLock => {
      if ((await files.snapshot(removing))?.revision !== expectedRevision ||
          (!removing && await files.pendingRemoval())) throw failure('ABORTED');
      checkLock();
      if (!removing) await files.markRemoval();
      const remaining = (await listAccountNames(this.#directory)).filter(name => name !== accountName);
      checkLock();
      const counts = await this.#removeData(accountName, remaining);
      // Preserve the marker if ownership was lost during the database commit.
      checkLock();
      await files.finishRemoval();
      return { accountName, ...counts };
    });
  }
}
