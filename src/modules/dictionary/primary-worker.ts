import { createHash } from 'node:crypto';
import { parentPort, workerData } from 'node:worker_threads';
import { dictionaryFromWheel } from '../../contracts/russian-lemmatizer.ts';

const { wheel, sha256 } = workerData as { wheel: Uint8Array; sha256: string };
if (createHash('sha256').update(wheel).digest('hex') !== sha256) throw new Error('Dictionary checksum mismatch');
const { archive, files } = dictionaryFromWheel(wheel);
const checksum = createHash('sha256').update(archive).digest();
const buffers = [archive, ...Object.values(files)].map(bytes => bytes.buffer as ArrayBuffer);
parentPort?.postMessage({ archive, files, checksum }, buffers);
