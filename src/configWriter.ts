import * as fs from 'fs';
import * as path from 'path';
import { parse as parseJsonc, stringify as stringifyJsonc } from 'comment-json';
import { Document, isMap, isSeq, parseDocument } from 'yaml';

const JSON_EXTENSIONS = new Set(['.json', '.jsonc']);
const YAML_EXTENSIONS = new Set(['.yaml', '.yml']);

export function isWritableConfig(configPath: string): boolean {
  const ext = path.extname(configPath).toLowerCase();
  if (path.basename(configPath) === 'package.json') return false;
  return JSON_EXTENSIONS.has(ext) || YAML_EXTENSIONS.has(ext);
}

function compareWords(a: string, b: string): number {
  return a.localeCompare(b, 'en', { sensitivity: 'base' });
}

export type WordListKey = 'words' | 'userWords';

/**
 * Add a word to a word list (`words` by default) in a cspell config file, creating the file if needed.
 * Comments and formatting are preserved for both JSON(C) and YAML files.
 *
 * @returns true if the word was added, false if it was already present.
 * @throws if the file can't be parsed or isn't a format we know how to write.
 */
export function addWordToConfigFile(
  configPath: string,
  word: string,
  { sort = false, key = 'words', initial = {} }: { sort?: boolean; key?: WordListKey; initial?: object } = {},
): boolean {
  if (!isWritableConfig(configPath)) {
    throw new Error(`Can't add words to ${path.basename(configPath)}. Only JSON and YAML config files are supported.`);
  }

  const exists = fs.existsSync(configPath);
  if (!exists) fs.mkdirSync(path.dirname(configPath), { recursive: true });
  const ext = path.extname(configPath).toLowerCase();

  if (YAML_EXTENSIONS.has(ext)) {
    let doc: Document = exists ? parseDocument(fs.readFileSync(configPath, 'utf-8')) : new Document({ ...initial });
    if (doc.errors.length) {
      throw new Error(`Could not parse ${configPath}: ${doc.errors[0].message}`);
    }
    if (doc.contents === null) {
      // An empty file.
      doc = new Document({ ...initial });
    }
    if (!isMap(doc.contents)) {
      throw new Error(`Expected ${configPath} to contain a mapping at the top level.`);
    }
    let words = doc.get(key, true);
    if (words === undefined || words === null) {
      doc.set(key, doc.createNode([]));
      words = doc.get(key, true);
    }
    if (!isSeq(words)) {
      throw new Error(`Expected "${key}" in ${configPath} to be a list.`);
    }
    if (words.items.some((item) => String((item as { value?: unknown }).value ?? item) === word)) {
      return false;
    }
    words.add(doc.createNode(word));
    if (sort) {
      words.items.sort((a, b) =>
        compareWords(String((a as { value?: unknown }).value ?? a), String((b as { value?: unknown }).value ?? b)),
      );
    }
    fs.writeFileSync(configPath, doc.toString());
    return true;
  }

  let settings: Partial<Record<WordListKey, string[]>> & Record<string, unknown>;
  if (exists) {
    try {
      settings = parseJsonc(fs.readFileSync(configPath, 'utf-8')) as typeof settings;
    } catch (e) {
      throw new Error(`Could not parse ${configPath}: ${(e as Error).message}`);
    }
  } else {
    settings = { ...initial };
  }
  const words = settings[key] ?? [];
  if (words.includes(word)) {
    return false;
  }
  words.push(word);
  if (sort) words.sort(compareWords);
  settings[key] = words;
  fs.writeFileSync(configPath, stringifyJsonc(settings, null, 2) + '\n');
  return true;
}

/** Append a word to a plain-text dictionary file, making sure it lands on its own line. */
export function addWordToDictionaryFile(dictPath: string, word: string): void {
  let prefix = '';
  if (fs.existsSync(dictPath)) {
    const content = fs.readFileSync(dictPath, 'utf-8');
    if (content.length && !content.endsWith('\n')) prefix = '\n';
  } else {
    fs.mkdirSync(path.dirname(dictPath), { recursive: true });
  }
  fs.appendFileSync(dictPath, `${prefix}${word}\n`);
}
