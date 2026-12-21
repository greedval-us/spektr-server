import { readPositiveInteger } from './integer.ts';
import { DictionaryUpdates } from '../modules/dictionary/dictionary-updates.ts';
import { readFile } from 'node:fs/promises';
import { WikiUpdates } from '../modules/dictionary/wiki-updates.ts';
import { Dictionaries } from '../modules/dictionary/dictionaries.ts';

const wikiHeapMb = readPositiveInteger(process.env, 'WIKI_WORKER_HEAP_MB', 768, 65536);
export const primary = await DictionaryUpdates.bundled();
export const wiki = new WikiUpdates(await readFile(new URL('../contracts/wiktionary.gz', import.meta.url)), wikiHeapMb);
export const dictionaries = new Dictionaries(primary, wiki);
