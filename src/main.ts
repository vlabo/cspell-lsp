#!/usr/bin/env node

import {
  CodeActionKind,
  createConnection,
  DidChangeConfigurationNotification,
  DidChangeWatchedFilesNotification,
  ExecuteCommandParams,
  FileSystemWatcher,
  InitializeParams,
  InitializeResult,
  ProposedFeatures,
  TextDocuments,
  TextDocumentSyncKind,
} from "vscode-languageserver/node.js";

import * as fs from 'fs';
import * as path from 'path';
import { fileURLToPath } from 'url';

import { TextDocument } from "vscode-languageserver-textdocument";
import {
  constructSettingsForText,
  CSpellSettings,
  CSpellUserSettings,
  getDefaultConfigLoader,
  getDefaultSettings,
  getGlobalSettingsAsync,
  mergeSettings,
  readSettings,
  refreshDictionaryCache,
} from "cspell-lib";

import * as Validator from './validator.js';
import { createOnCodeActionHandler } from "./codeActions.js";
import { addWordToConfigFile, addWordToDictionaryFile } from './configWriter.js';
import commandLineArgs from 'command-line-args';

const optionDefinitions = [
  { name: 'config', alias: 'c', type: String, defaultValue: null },
  { name: 'sortWords', type: Boolean, defaultValue: false },
  { name: 'stdio', type: String },
];

const options = commandLineArgs(optionDefinitions);

let defaultSettings: CSpellUserSettings = {};

const COMMANDS = ['AddToUserWordsConfig', 'AddToWorkspaceWordsConfig', 'AddToCustomDictionary']

// Create a connection for the server, using Node's IPC as a transport.
// Also include all preview / proposed LSP features.
const connection = createConnection(ProposedFeatures.all);

// Create a simple text document manager.
const documents = new TextDocuments(TextDocument);

let hasConfigurationCapability = false;
let hasWorkspaceFolderCapability = false;
let workspaceRoot: string | undefined;

const watchingCustomDictionaries: Set<string> = new Set()

connection.onInitialize((params: InitializeParams) => {
  defaultSettings = params.initializationOptions?.defaultSettings ?? {};

  hasConfigurationCapability = !!(params.capabilities.workspace && !!params.capabilities.workspace.configuration);
  hasWorkspaceFolderCapability = !!(params.capabilities.workspace && !!params.capabilities.workspace.workspaceFolders);

  if (params.workspaceFolders?.length) {
    workspaceRoot = fileURLToPath(params.workspaceFolders[0].uri);
  } else if (params.rootUri) {
    workspaceRoot = fileURLToPath(params.rootUri);
  } else if (params.rootPath) {
    workspaceRoot = params.rootPath;
  }

  const result: InitializeResult = {
    capabilities: {
      textDocumentSync: {
        openClose: true,
        change: TextDocumentSyncKind.Incremental,
        willSave: true,
        save: { includeText: true },
      },
      codeActionProvider: {
        codeActionKinds: [CodeActionKind.QuickFix],
      },
      executeCommandProvider: {
        commands: COMMANDS,
      }
    },
  };
  return result;
});

connection.onInitialized(async () => {
  if (hasConfigurationCapability) {
    // Register for all configuration changes.
    connection.client.register(
      DidChangeConfigurationNotification.type,
      undefined,
    );
  }
  if (hasWorkspaceFolderCapability) {
    connection.workspace.onDidChangeWorkspaceFolders((_event) => {
      connection.console.log("Workspace folder change event received.");
    });
  }

  // Every config file name cspell searches for. See
  // https://cspell.org/docs/Configuration#configuration-file-locations
  const watchers: FileSystemWatcher[] = [
    { globPattern: '**/{.cspell,cspell,.cSpell,cSpell}.{json,jsonc,yaml,yml}' },
    { globPattern: '**/{.cspell,cspell}.config.{json,jsonc,yaml,yml,js,cjs,mjs,toml}' },
    { globPattern: '**/.config/{.cspell,cspell,.cSpell,cSpell}.{json,jsonc,yaml,yml}' },
    { globPattern: '**/.config/{.cspell,cspell}.config.{json,jsonc,yaml,yml,js,cjs,mjs,toml}' },
    { globPattern: '**/package.json' },
  ];
  if (options.config) {
    let baseUri: string;
    let pattern: string;
    if (path.isAbsolute(options.config)) {
      baseUri = 'file://' + path.dirname(options.config);
      pattern = path.basename(options.config);
    } else {
      baseUri = 'file://' + process.cwd();
      pattern = options.config.startsWith('.' + path.sep) ? options.config.substring(2) : options.config;
    }
    watchers.push({ globPattern: { baseUri, pattern } });
  }
  const globalConfig = await getGlobalSettingsAsync();
  // getGlobalSettingsAsync returns with globRoot even if global config doesn't exist
  if (globalConfig.globRoot && fs.existsSync(globalConfig.globRoot)) {
    const baseUri = 'file://' + globalConfig.globRoot;
    // https://github.com/streetsidesoftware/cspell/blob/1bee5f5aa4429a1b1ae0e88934b093c5440b44dc/packages/cspell-lib/src/lib/Settings/cfgStore.ts#L15
    watchers.push({ globPattern: { baseUri, pattern: 'cspell.json' } });
  }
  // Watch for changes in cspell config files
  connection.client.register(DidChangeWatchedFilesNotification.type, { watchers });
});

connection.onDidChangeWatchedFiles((change) => {
    connection.console.log('Configuration file changed. Revalidating all open documents.');
    if (change.changes.some((c) => watchingCustomDictionaries.has(c.uri.substring('file://'.length)))) {
      refreshDictionaryCache(0).then(() => revalidateAllOpenDocuments());
    } else {
      revalidateAllOpenDocuments();
    }
});

connection.onCodeAction(createOnCodeActionHandler(documents));

// This event is emitted when the text document first opened or when its content has changed.
documents.onDidChangeContent((change) => {
  validateTextDocument(change.document);
});

async function validateTextDocument(textDocument: TextDocument): Promise<void> {
  const settings = await getSettingsForDocument(textDocument);
  connection.sendDiagnostics({
    uri: textDocument.uri,
    diagnostics: await Validator.validateTextDocument(textDocument, settings),
  });
}

function revalidateAllOpenDocuments() {
    settingsCache.clear();
    getDefaultConfigLoader().clearCachedSettingsFiles();
    for (const doc of documents.all()) {
        validateTextDocument(doc);
    }
}

const settingsCache: Map<string, CSpellSettings> = new Map();

export async function getSettingsForDocument(textDocument: TextDocument) {
  const cached = settingsCache.get(textDocument.uri);
  if (cached) {
    return cached;
  }
  const docPath = textDocument.uri.startsWith('file:') ? fileURLToPath(textDocument.uri) : undefined;
  let config;
  if (options.config) {
    try {
      config = await readSettings(options.config);
    } catch (e) {
      // The config file might not exist.
      config = undefined;
    }
  } else {
    const configLoader = getDefaultConfigLoader();
    config = docPath ? await configLoader.searchForConfig(docPath) : undefined;
  }

  const settings = mergeSettings(await getDefaultSettings(), await getGlobalSettingsAsync(), defaultSettings, config || {});
  const documentSettings = constructSettingsForText(settings, undefined, textDocument.languageId);

  // Add new custom dictionaries to watchers
  documentSettings
    .dictionaryDefinitions
    ?.filter((dict) => dict.path !== undefined)
    .filter((dict) => !!dict.addWords)
    .filter((dict) => !watchingCustomDictionaries.has(dict.path))
    .forEach((dict) => {
      const baseUri = 'file://' + path.dirname(dict.path);
      const pattern = path.basename(dict.path);
      connection.client.register(DidChangeWatchedFilesNotification.type, { watchers: [{ globPattern: { baseUri, pattern } }] });
      watchingCustomDictionaries.add(dict.path);
    });

  settingsCache.set(textDocument.uri, documentSettings);
  return documentSettings;
}

function reportError(message: string) {
  connection.console.error(message);
  connection.window.showErrorMessage(`cspell: ${message}`);
}

connection.onExecuteCommand(async (params: ExecuteCommandParams) => {
  const { command, arguments: args } = params;
  if (COMMANDS.indexOf(command) < 0) {
    return;
  }

  const { uri, range, name: dictName, path: dictPath } = args?.[0] ?? {};
  const document = documents.get(uri);
  if (!document) {
    return reportError(`Could not find the document ${uri}.`);
  }
  const word = document.getText(range);
  if (!word) {
    return reportError('Could not extract the word to add.');
  }

  let target: string | undefined = dictName;
  try {
    if (command == "AddToUserWordsConfig" || command == "AddToWorkspaceWordsConfig") {
      let configPath: string | undefined = options.config;
      let initial: CSpellUserSettings = {};
      if (!configPath && uri.startsWith('file:')) {
        const config = await getDefaultConfigLoader().searchForConfig(fileURLToPath(uri));
        configPath = config?.source?.filename;
      }
      if (!configPath) {
        if (!workspaceRoot) {
          return reportError('Cannot determine workspace root to create a new cspell.json file.');
        }
        configPath = path.join(workspaceRoot, 'cspell.json');
        initial = defaultSettings;
      }
      target = configPath;

      const key = command == "AddToUserWordsConfig" ? "userWords" : "words";
      addWordToConfigFile(configPath, word, { sort: options.sortWords, key, initial });
      revalidateAllOpenDocuments();
      return;
    }
    if (command == "AddToCustomDictionary") {
      addWordToDictionaryFile(dictPath, word);
      await refreshDictionaryCache(0);
      revalidateAllOpenDocuments();
      return;
    }
  } catch (e) {
    return reportError(`Failed to add "${word}" to ${target ?? 'config'}: ${(e as Error).message}`);
  }
});

// Make the text document manager listen on the connection
// for open, change and close text document events
documents.listen(connection);

// Listen on the connection
connection.listen();
