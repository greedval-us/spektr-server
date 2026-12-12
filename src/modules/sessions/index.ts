import { listAccountNames } from '../../config/index.js';
import { createSessionCommands } from './application/service.ts';
import { sessionFiles } from './infrastructure/files.js';
import type { Credentials, SessionPorts } from './ports/accounts.ts';

type SessionsConfig = Omit<SessionPorts, 'storage'> & Partial<Credentials> & { directory: string };

export function createSessionService({ directory, ...ports }: SessionsConfig) {
  return createSessionCommands({
    ...ports,
    storage: {
      filesFor: name => sessionFiles(directory, name),
      listNames: state => listAccountNames(directory, state),
    },
  });
}
