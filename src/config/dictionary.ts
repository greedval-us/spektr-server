import { DictionaryUpdates } from '../modules/dictionary/dictionary-updates.ts';
import { readFile } from 'node:fs/promises';
import { WikiUpdates } from '../modules/dictionary/wiki-updates.ts';
import { Dictionaries } from '../modules/dictionary/dictionaries.ts';

export const primary = await DictionaryUpdates.bundled();
export const wiki = new WikiUpdates(await readFile(new URL('../contracts/wiktionary.gz', import.meta.url)));
export const dictionaries = new Dictionaries(primary, wiki);
