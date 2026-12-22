import {
  TextDocuments,
  Diagnostic,
  InitializeParams,
  TextDocumentSyncKind,
  InitializeResult,
  _Connection,
  HoverParams,
  Hover,
  MarkupContent,
  MarkupKind,
  CodeActionParams,
  CodeAction,
  CompletionItem,
  CompletionParams,
  DocumentUri,
  DocumentDiagnosticReport,
  DocumentDiagnosticParams,
  LSPErrorCodes,
  ResponseError,
  TextDocumentEdit,
  WorkspaceEdit,
} from "vscode-languageserver";

import { TextDocument } from "vscode-languageserver-textdocument";

import { errors, transformer, validator } from "@openfga/syntax-transformer";

import { defaultDocumentationMap } from "./documentation";
import { getDuplicationFix, getMissingDefinitionFix, getReservedTypeNameFix } from "./code-action";
import { LineCounter, YAMLSeq, isScalar, parseDocument, visitAsync, Document } from "yaml";
import {
  YAMLSourceMap,
  YamlStoreValidateResults,
  getTooManyTuplesException,
  rangeFromLinePos,
  validateYamlStore,
  getFieldPosition,
  getRangeFromToken,
} from "./yaml-utils";
import { getRangeOfWord } from "./helpers";
import { createDiagnostics } from "./dsl-utils";
import { getDocumentSymbols } from "./document-symbols";
import { getDslCompletions } from "./dsl-completion";
import {
  YamlTupleEntry,
  extractModelFilePath,
  extractVisibleTupleFilePaths,
  findInlineModelBlock,
  getYamlCompletions,
  parseCsvTuples,
} from "./yaml-completion";
import {
  ModelIndex,
  buildModelIndexFromAuthorizationModel,
  buildModelIndexFromDslTolerant,
  createEmptyModelIndex,
  mergeModelIndexes,
} from "./model-index";
import { ReadExternalFile, getDefinitionLocations, getDocumentLinks, getSymbolHover } from "./definition";
import { CancellationError, evictTupleFileRefs, findReferences } from "./references";
import { RenameError, RenameFiles, prepareRename, renameSymbol } from "./rename";
import { URI, Utils } from "vscode-uri";

import { MissingFileError, clientUtils } from "./client-utils";
import { AuthorizationModel } from "@openfga/sdk";

export function startServer(connection: _Connection) {
  console.log = connection.console.log.bind(connection.console);
  console.error = connection.console.error.bind(connection.console);

  // Create a simple text document manager.
  const documents: TextDocuments<TextDocument> = new TextDocuments(TextDocument);

  // Create utility tool for calls back to the vscode client
  const clientRequests = clientUtils(connection, documents);

  let hasConfigurationCapability = false;
  let hasWorkspaceFolderCapability = false;
  let hasDocumentChangesCapability = false;
  let hasDiagnosticRelatedInformationCapability = false;

  connection.onInitialize((params: InitializeParams) => {
    console.log("Initialize openfga language server");

    const capabilities = params.capabilities;

    // Does the client support the `workspace/configuration` request?
    // If not, we fall back using global settings.
    hasConfigurationCapability = !!(capabilities.workspace && !!capabilities.workspace.configuration);
    hasWorkspaceFolderCapability = !!(capabilities.workspace && !!capabilities.workspace.workspaceFolders);
    hasDocumentChangesCapability = !!capabilities.workspace?.workspaceEdit?.documentChanges;
    hasDiagnosticRelatedInformationCapability = !!(
      capabilities.textDocument &&
      capabilities.textDocument.publishDiagnostics &&
      capabilities.textDocument.publishDiagnostics.relatedInformation
    );

    const result: InitializeResult = {
      capabilities: {
        textDocumentSync: TextDocumentSyncKind.Incremental,
        hoverProvider: true,
        documentSymbolProvider: true,
        definitionProvider: true,
        referencesProvider: true,
        renameProvider: capabilities.textDocument?.rename?.prepareSupport ? { prepareProvider: true } : true,
        documentLinkProvider: {
          resolveProvider: false,
        },
        codeActionProvider: true,
        completionProvider: {
          triggerCharacters: [":", "#", "[", " ", ",", "<", "."],
        },
        diagnosticProvider: {
          identifier: "openfga",
          documentSelector: null,
          interFileDependencies: true,
          workspaceDiagnostics: false,
        },
      },
    };
    if (hasWorkspaceFolderCapability) {
      result.capabilities.workspace = {
        workspaceFolders: {
          supported: true,
        },
      };
    }

    console.log("hasConfigurationCapability: " + hasConfigurationCapability);
    console.log("hasWorkspaceFolderCapability: " + hasWorkspaceFolderCapability);
    console.log("hasDiagnosticRelatedInformationCapability: " + hasDiagnosticRelatedInformationCapability);

    return result;
  });

  // Caches for modular model completions to avoid repeated filesystem/RPC walks on every keystroke
  const fgaModDirCache = new Map<string, URI | null>();
  const fileContentsCache = new Map<string, string>();
  // Files read through the client for definitions and hovers, including misses, keyed by URI.
  // Evicted on document close and cleared whenever a watched model file changes on disk.
  const externalFileCache = new Map<string, ReturnType<ReadExternalFile>>();

  function clearCompletionCaches() {
    fgaModDirCache.clear();
    fileContentsCache.clear();
  }

  documents.onDidClose((event) => {
    const uriKey = URI.parse(event.document.uri).toString();
    fileContentsCache.delete(uriKey);
    externalFileCache.delete(uriKey);
  });

  connection.onDidChangeConfiguration(() => {
    // Revalidate all open text documents
    connection.languages.diagnostics.refresh();
  });

  connection.onDidChangeWatchedFiles(({ changes }) => {
    // The client watches every JSON, YAML, and CSV file, because any of them can hold tuples.
    if (!changes.some(({ uri }) => clientRequests.isRelevantFile(uri))) return;
    clearCompletionCaches();
    externalFileCache.clear();
    for (const { uri } of changes) evictTupleFileRefs(uri);
    // Revalidate all open text documents
    connection.languages.diagnostics.refresh();
  });

  // Validate YAML store file
  async function validateYamlSyntaxAndModel(textDocument: TextDocument): Promise<YamlStoreValidateResults> {
    const lineCounter = new LineCounter();
    const yamlDoc = parseDocument(textDocument.getText(), {
      lineCounter,
      keepSourceTokens: true,
    });

    // Dont validate if a document contains over a 1000 tuples.
    if (yamlDoc.has("tuples") && (yamlDoc.get("tuples") as YAMLSeq)?.items?.length > 1000) {
      const location = (yamlDoc.get("tuples") as YAMLSeq).range;
      if (location !== null && location !== undefined) {
        return { diagnostics: [getTooManyTuplesException(location, textDocument)] };
      }
      console.error("Tuple limit of 1,000 has been reached. Validation is disabled.");
    }

    const diagnostics: Diagnostic[] = [];
    const modelDiagnostics: Diagnostic[] = [];

    // Basic syntax errors
    for (const err of yamlDoc.errors) {
      diagnostics.push({ message: err.message, range: rangeFromLinePos(err.linePos) });
    }

    await visitAsync(yamlDoc, {
      async Pair(_, pair) {
        if (pair.key && isScalar(pair.key) && pair.key.value === "tuple_file" && isScalar(pair.value)) {
          const fileName = pair.value;
          try {
            await clientRequests.getFileContents(URI.parse(textDocument.uri), fileName.value as string);
          } catch (err) {
            diagnostics.push({
              range: getRangeFromToken(fileName.range, textDocument),
              message: "error with external file: " + (err as Error).message,
              source: "ParseError",
            });
          }
        }
      },
    });

    const map = new YAMLSourceMap();
    map.doMap(yamlDoc.contents);

    let model,
      modelUri = undefined;

    try {
      // Parse model field
      if (yamlDoc.has("model")) {
        diagnostics.push(...(await parseYamlModel(yamlDoc, lineCounter)));
        diagnostics.push(...validateYamlStore(yamlDoc.get("model") as string, yamlDoc, textDocument, map));
      } else if (yamlDoc.has("model_file")) {
        const position = getFieldPosition(yamlDoc, lineCounter, "model_file");
        const modelFile = yamlDoc.get("model_file") as string;

        try {
          [model, modelUri] = await parseExternalModelFile(URI.parse(textDocument.uri), modelFile);
        } catch (err) {
          diagnostics.push({
            range: rangeFromLinePos([position]),
            message: "error with external file: " + (err as Error).message,
            source: "ParseError",
          });
          return { diagnostics };
        }

        // If we fail model validation, we should return before continuing YAML validation
        modelDiagnostics.push(...(await getDiagnosticsForDsl(model)));
        if (
          modelDiagnostics.some((diagnostic) => {
            return diagnostic.code === errors.ValidationError.InvalidSyntax;
          })
        ) {
          diagnostics.push({ range: rangeFromLinePos([position]), message: "syntax error in model_file" });
          return { diagnostics, modelUri, modelDiagnostics };
        }
        diagnostics.push(...validateYamlStore(model, yamlDoc, textDocument, map));
      }
    } catch (err: any) {
      console.error("Unhandled exception: " + err.message);
      console.error(err.stack);
    }
    return { diagnostics, modelUri, modelDiagnostics };
  }

  // Check for `model` field, and get diagnsotics
  async function parseYamlModel(yamlDoc: Document, lineCounter: LineCounter): Promise<Diagnostic[]> {
    const position = getFieldPosition(yamlDoc, lineCounter, "model");

    // Given model value occurs on the subseqnet line, and at an indent of 2 spaces, we need to compensate
    // by shifting the position of diagnostics to properly align with the model text
    let dslDiagnostics = await getDiagnosticsForDsl(yamlDoc.get("model") as string);
    dslDiagnostics = dslDiagnostics.map((d) => {
      const r = d.range;
      r.start.line += position.line;
      r.start.character += 2;
      r.end.line += position.line;
      r.end.character += 2;
      return d;
    });
    return dslDiagnostics;
  }

  // Retrieve external model file
  async function parseExternalModelFile(modelUri: URI, modelFile: string): Promise<[model: string, modelUri: URI]> {
    // Attempt to get file contents, return error otherwise
    const result = await clientRequests.getFileContents(modelUri, modelFile);
    const path = URI.parse(modelFile).path;

    // If model file doesnt match expected extension
    if (path.match(/.*\.json$/)) {
      result.contents = transformer.transformJSONStringToDSL(result.contents);
    } else if (path.match(/fga.mod$/)) {
      const authModel = await validateFgaMod(result.contents, result.uri.path);

      if (authModel.dsl) {
        result.contents = transformer.transformJSONToDSL(authModel.dsl);
      }
    }
    return [result.contents, result.uri];
  }

  // Parse and validate DSL, whether it is a regular or modular model file
  async function getDiagnosticsForDsl(dsl: string, uri?: string): Promise<Diagnostic[]> {
    try {
      const transform = transformer.transformDSLToJSONObject(dsl);
      if (transform.schema_version) {
        // If regular module
        validator.validateDSL(dsl);
      } else if (uri) {
        // If a modular model & has a URI, validate against the fga.mod file
        // Get the closest fga.mod files
        const fgaModFile = await clientRequests.getFileUp(URI.parse(uri), "fga.mod");
        if (fgaModFile?.contents && fgaModFile.uri) {
          // Get path from URI to match diagnostics
          const modFilePath = fgaModFile.uri.path;
          const filePath = URI.parse(uri).path.replace(modFilePath.substring(0, modFilePath.lastIndexOf("/") + 1), "");
          // Return only diagnostics that match the models file path
          return (await validateFgaMod(fgaModFile.contents, modFilePath)).diagnostics.filter((d) => {
            return d.data.file === filePath;
          });
        }
      }
    } catch (err) {
      if (err instanceof errors.BaseMultiError) {
        return createDiagnostics(err);
      } else {
        console.error("Unhandled Exception: " + err);
      }
    }
    return [];
  }

  // Validate a given fga.mod
  async function validateFgaMod(
    text: string,
    uri: string,
  ): Promise<{
    diagnostics: Diagnostic[];
    dsl: Omit<AuthorizationModel, "id"> | undefined;
    modfile: transformer.ModFile | undefined;
  }> {
    const diagnostics: Diagnostic[] = [];
    let yamlDoc: transformer.ModFile;

    try {
      yamlDoc = transformer.transformModFileToJSON(text);
    } catch (err: any) {
      return {
        modfile: undefined,
        dsl: undefined,
        diagnostics: createDiagnostics(err),
      };
    }

    const files: transformer.ModuleFile[] = [];

    for (const file in yamlDoc.contents.value) {
      const fileValue = yamlDoc.contents.value[file];
      try {
        files.push({
          name: fileValue.value,
          contents: (await clientRequests.getFileContents(URI.parse(uri), fileValue.value)).contents,
        });
      } catch (err: any) {
        diagnostics.push({
          message: `unable to retrieve contents of \`${fileValue.value}\`; ${err.message}`,
          range: {
            start: { line: fileValue.line.start, character: fileValue.column.start },
            end: { line: fileValue.line.end, character: fileValue.column.end },
          },
        });
      }
    }

    if (diagnostics.length) {
      return { modfile: yamlDoc, dsl: undefined, diagnostics };
    }

    try {
      const dsl = transformer.transformModuleFilesToModel(files, yamlDoc.schema.value);

      return { modfile: yamlDoc, dsl: dsl, diagnostics: [] };
    } catch (err: any) {
      return { modfile: yamlDoc, dsl: undefined, diagnostics: [...createDiagnostics(err)] };
    }
  }

  // Respond to request for diagnostics from server
  connection.languages.diagnostics.on(async (params: DocumentDiagnosticParams): Promise<DocumentDiagnosticReport> => {
    try {
      const doc = documents.get(params.textDocument.uri);

      if (!doc) {
        return { items: [], kind: "full" };
      }

      const docName = doc.uri.substring(doc.uri.lastIndexOf("/") + 1);

      if (docName.match("^fga.mod$")) {
        const { modfile, diagnostics } = await validateFgaMod(doc.getText(), doc.uri);

        if (modfile) {
          const fgaDiagnostics: Diagnostic[] = [];

          fgaDiagnostics.push(
            ...diagnostics.filter((diagnostic) => {
              return !(diagnostic.data && diagnostic.data.file);
            }),
          );

          // Map errors from module files to fga manifest
          fgaDiagnostics.push(
            ...diagnostics
              .filter((diagnostic) => {
                return diagnostic.data && diagnostic.data.file;
              })
              .map((diagnostic) => {
                for (const f of modfile?.contents.value || {}) {
                  if (diagnostic?.data?.file === f.value) {
                    diagnostic.message = `error in ${diagnostic.data.file}: ${diagnostic.message}`;
                    diagnostic.range.start.line = f.line.start;
                    diagnostic.range.start.character = f.column.start;
                    diagnostic.range.end.line = f.line.end;
                    diagnostic.range.end.character = f.column.end;
                    return diagnostic;
                  }
                }
                return diagnostic;
              }),
          );

          return { items: fgaDiagnostics, kind: "full" };
        } else {
          return { items: diagnostics, kind: "full" };
        }
      }

      if (docName.match(".(fga|openfga)$")) {
        return { items: await getDiagnosticsForDsl(doc.getText(), doc.uri), kind: "full" };
      }

      if (docName.match(".(fga.yaml|openfga.yaml)$")) {
        const results = await validateYamlSyntaxAndModel(doc);
        return { items: results.diagnostics, kind: "full" };
      }
    } catch (err: any) {
      console.error("Unhandled exception: " + err.message);
      console.error(err.stack);
    }
    return { items: [], kind: "full" };
  });

  const readExternalFile: ReadExternalFile = async (baseUri, relativePath) => {
    const uri = Utils.resolvePath(baseUri, "..", relativePath);
    const openDoc = documents.get(uri.toString());
    if (openDoc) {
      return { uri, document: openDoc };
    }
    let file = externalFileCache.get(uri.toString());
    if (!file) {
      file = clientRequests.getFileContents(baseUri, relativePath).then(
        (result) => ({
          uri: result.uri,
          document: TextDocument.create(result.uri.toString(), "openfga", 0, result.contents),
        }),
        () => undefined,
      );
      externalFileCache.set(uri.toString(), file);
    }
    return file;
  };

  connection.onDocumentSymbol(({ textDocument }) => {
    const doc = documents.get(textDocument.uri);
    return doc?.languageId === "openfga" ? getDocumentSymbols(doc.getText()) : [];
  });

  connection.onDefinition(async ({ textDocument, position }) => {
    const doc = documents.get(textDocument.uri);
    return doc ? getDefinitionLocations(doc, position, readExternalFile) : [];
  });

  const getOpenStores = () =>
    documents
      .all()
      .filter(({ languageId }) => languageId === "yaml-store-openfga")
      .map(({ uri }) => uri);

  // Reads the current text of files. Each one is read only once per request, because stores can share files.
  const createCurrentFileReader = (
    getOpenDocument = (uri: string) => documents.get(uri),
    onUnreadable?: (uri: string) => void,
  ): ReadExternalFile => {
    const files = new Map<string, ReturnType<ReadExternalFile>>();
    return async (baseUri, relativePath) => {
      const key = Utils.resolvePath(baseUri, "..", relativePath).toString();
      const openDoc = getOpenDocument(key);
      if (openDoc) return { uri: URI.parse(key), document: openDoc };
      const file =
        files.get(key) ??
        clientRequests.getCurrentFileContents(baseUri, relativePath).then(
          ({ uri, contents }) => ({ uri, document: TextDocument.create(uri.toString(), "openfga", 0, contents) }),
          (err) => {
            if (!(err instanceof MissingFileError)) onUnreadable?.(key);
            return undefined;
          },
        );
      files.set(key, file);
      return file;
    };
  };

  // Report the expected errors of a symbol search in a way that the client understands.
  const answerSymbolRequest = async <T>(answer: () => Promise<T>): Promise<T | ResponseError> => {
    try {
      return await answer();
    } catch (err) {
      if (err instanceof CancellationError) {
        return new ResponseError(LSPErrorCodes.RequestCancelled, "The request was cancelled");
      }
      if (err instanceof RenameError) return new ResponseError(LSPErrorCodes.RequestFailed, err.message);
      throw err;
    }
  };

  connection.onReferences(async ({ textDocument, position, context }, token) => {
    const doc = documents.get(textDocument.uri);
    if (!doc) return [];
    const files = {
      readExternalFile,
      readTupleFile: createCurrentFileReader(),
      listStoreFiles: async () => {
        const storeFiles = await clientRequests.findStoreFiles().catch((err) => {
          // Open stores are still searched
          console.error(`Unable to list store files: ${err}`);
          return [];
        });
        return [...getOpenStores(), ...storeFiles];
      },
    };
    return answerSymbolRequest(() => findReferences(doc, position, context.includeDeclaration, files, token));
  });

  // Edits need exact positions, so a rename does not use cached files. It works on copies of the open documents, because
  // these can change in the meantime.
  const createRenameFiles = () => {
    const copies = new Map<string, TextDocument>();
    const getCopy = (uri: string): TextDocument | undefined => {
      const doc = documents.get(uri);
      const copy = copies.get(uri) ?? (doc && TextDocument.create(doc.uri, doc.languageId, doc.version, doc.getText()));
      if (copy) copies.set(uri, copy);
      return copy;
    };
    const unreadableFiles = new Set<string>();
    const readFiles = new Set<string>();
    const readFile = createCurrentFileReader(getCopy, (uri) => unreadableFiles.add(uri));
    const trackedReadFile: ReadExternalFile = (baseUri, relativePath) => {
      readFiles.add(Utils.resolvePath(baseUri, "..", relativePath).toString());
      return readFile(baseUri, relativePath);
    };
    const files: RenameFiles = {
      readExternalFile: trackedReadFile,
      readTupleFile: trackedReadFile,
      listStoreFiles: async () => {
        const storeFiles = await clientRequests.findStoreFiles().catch((err) => {
          console.error(`Unable to list store files: ${err}`);
          throw new RenameError("Cannot rename: the stores of the workspace cannot be listed.");
        });
        return [...getOpenStores(), ...storeFiles];
      },
      isUnreadable: (uri) => unreadableFiles.has(uri),
    };
    // Edits are only correct for the text that was searched, so no file can have changed since then.
    const checkUnchanged = (before: Map<string, number>, after: Map<string, number>) => {
      const isChanged = (uri: string) => {
        const copy = copies.get(uri);
        if (copy) return documents.get(uri)?.version !== copy.version;
        // The first version of a document that was just opened has the text of the file
        return after.get(uri) !== before.get(uri) && !(before.get(uri) === undefined && after.get(uri) === 1);
      };
      const changed = [...copies.keys(), ...readFiles].find(isChanged);
      if (changed) {
        throw new RenameError(`${Utils.basename(URI.parse(changed))} changed during the rename. Please try again.`);
      }
    };
    return { files, getCopy, checkUnchanged };
  };

  connection.onPrepareRename(({ textDocument, position }, token) =>
    answerSymbolRequest(async () => {
      const { files, getCopy } = createRenameFiles();
      const doc = getCopy(textDocument.uri);
      return (doc && (await prepareRename(doc, position, files, token))) ?? null;
    }),
  );

  connection.onRenameRequest(({ textDocument, position, newName }, token) =>
    answerSymbolRequest(async (): Promise<WorkspaceEdit | null> => {
      const { files, getCopy, checkUnchanged } = createRenameFiles();
      const doc = getCopy(textDocument.uri);
      const versions = await clientRequests.getOpenVersions();
      const changes = doc && (await renameSymbol(doc, position, newName.trim(), files, token));
      if (!changes) return null;
      const currentVersions = await clientRequests.getOpenVersions();
      checkUnchanged(versions, currentVersions);
      const documentChanges = Object.entries(changes).map(([uri, edits]) =>
        TextDocumentEdit.create({ uri, version: currentVersions.get(uri) ?? null }, edits),
      );
      return hasDocumentChangesCapability ? { documentChanges } : { changes };
    }),
  );

  connection.onDocumentLinks(({ textDocument }) => {
    const doc = documents.get(textDocument.uri);
    return doc ? getDocumentLinks(doc) : [];
  });

  connection.onCodeAction((params: CodeActionParams) => {
    const diagnostics = params.context.diagnostics;

    const codeActions: CodeAction[] = [];

    for (const d of diagnostics) {
      if (d.code) {
        const fix = lookupFixes(params.textDocument.uri, d);
        if (fix) {
          codeActions.push(fix);
        }
      }
    }

    return codeActions;
  });

  function lookupFixes(docUri: DocumentUri, diagnostic: Diagnostic): CodeAction | undefined {
    // If doc doesnt exist, we can exit now.
    const doc = documents.get(docUri);
    if (!doc) {
      return;
    }

    switch (diagnostic.code) {
      case errors.ValidationError.MissingDefinition:
        // Indent configurable, but set to 2 spaces for now
        return getMissingDefinitionFix(
          { docUri, diagnostic },
          "  ",
          getLineContent(docUri, diagnostic.range.start.line) || "",
        );
      case errors.ValidationError.DuplicatedError:
        return getDuplicationFix({ docUri, diagnostic });
      case errors.ValidationError.ReservedTypeKeywords:
        return getReservedTypeNameFix({ docUri, diagnostic });
      default:
        return undefined;
    }
  }

  function getLineContent(doc: DocumentUri, line: number): string | undefined {
    return documents.get(doc)?.getText().split("\n")[line];
  }

  connection.onHover(async (params: HoverParams): Promise<Hover | undefined> => {
    const doc = documents.get(params.textDocument.uri);

    if (doc === undefined) {
      return;
    }

    const symbolHover = await getSymbolHover(doc, params.position, readExternalFile);
    if (symbolHover.handled) {
      return symbolHover.hover;
    }

    const range = getRangeOfWord(doc, params.position);
    const symbol = doc.getText(range);
    const docSummary = defaultDocumentationMap[symbol];

    if (!docSummary) {
      return;
    }

    const contents: MarkupContent = {
      kind: MarkupKind.Markdown,
      value:
        `**${symbol}**  \n${docSummary.summary}` +
        (docSummary.link ? `  \n[Link to documentation](${docSummary.link})` : ""),
    };
    return {
      contents,
      range,
    };
  });

  async function getCachedFileContents(baseUri: URI, relativePath: string): Promise<{ contents: string; uri: URI }> {
    const uri = Utils.resolvePath(baseUri, "..", relativePath);
    const key = uri.toString();
    const openDoc = documents.get(key);
    if (openDoc) {
      return { contents: openDoc.getText(), uri };
    }
    const cached = fileContentsCache.get(key);
    if (cached !== undefined) {
      return { contents: cached, uri };
    }
    const result = await clientRequests.getFileContents(baseUri, relativePath);
    fileContentsCache.set(key, result.contents);
    return result;
  }

  async function findFgaModCached(docUri: URI): Promise<{ contents: string; uri: URI } | undefined> {
    const dirKey = Utils.dirname(docUri).toString();
    if (fgaModDirCache.has(dirKey)) {
      const cachedModUri = fgaModDirCache.get(dirKey);
      if (!cachedModUri) {
        return undefined;
      }
      try {
        return await getCachedFileContents(cachedModUri, Utils.basename(cachedModUri));
      } catch {
        fgaModDirCache.delete(dirKey);
      }
    }

    const found = await clientRequests.getFileUp(docUri, "fga.mod");
    fgaModDirCache.set(dirKey, found?.uri ?? null);
    if (found) {
      fileContentsCache.set(found.uri.toString(), found.contents);
    }
    return found;
  }

  function parseDslToModelIndex(dsl: string): ModelIndex {
    try {
      const parsed = transformer.transformDSLToJSONObject(dsl);
      if (parsed.schema_version) {
        return buildModelIndexFromAuthorizationModel(parsed);
      }
    } catch {
      // Mid-edit syntax error; fall back to tolerant indexing
    }
    return buildModelIndexFromDslTolerant(dsl);
  }

  async function resolveModFileToModelIndex(
    fgaModUri: URI,
    fgaModContents: string,
    currentDoc?: { normalizedUri: string; text: string },
  ): Promise<ModelIndex | undefined> {
    let modFile: transformer.ModFile;
    try {
      modFile = transformer.transformModFileToJSON(fgaModContents);
    } catch {
      return undefined;
    }

    const files: transformer.ModuleFile[] = [];
    let includedCurrentDoc = false;
    for (const file of modFile.contents.value) {
      try {
        const res = await getCachedFileContents(fgaModUri, file.value);
        if (currentDoc && res.uri.toString() === currentDoc.normalizedUri) {
          includedCurrentDoc = true;
        }
        files.push({ name: file.value, contents: res.contents });
      } catch {
        // Ignore unreadable sibling files when building best-effort completions
      }
    }

    if (files.length === 0) {
      return undefined;
    }

    let index: ModelIndex;
    try {
      const model = transformer.transformModuleFilesToModel(files, modFile.schema.value);
      index = buildModelIndexFromAuthorizationModel(model);
    } catch {
      index = createEmptyModelIndex();
      for (const file of files) {
        index = mergeModelIndexes(index, buildModelIndexFromDslTolerant(file.contents));
      }
    }

    if (currentDoc && !includedCurrentDoc) {
      return mergeModelIndexes(index, buildModelIndexFromDslTolerant(currentDoc.text));
    }
    return index;
  }

  async function resolveModularModelIndex(doc: TextDocument): Promise<ModelIndex | undefined> {
    const docUri = URI.parse(doc.uri);
    const fgaModFile = await findFgaModCached(docUri);
    if (!fgaModFile?.contents || !fgaModFile.uri) {
      return undefined;
    }
    return resolveModFileToModelIndex(fgaModFile.uri, fgaModFile.contents, {
      normalizedUri: docUri.toString(),
      text: doc.getText(),
    });
  }

  async function resolveModelIndexForDsl(doc: TextDocument): Promise<ModelIndex> {
    const text = doc.getText();
    try {
      const parsed = transformer.transformDSLToJSONObject(text);
      if (parsed.schema_version) {
        return buildModelIndexFromAuthorizationModel(parsed);
      }
    } catch {
      // Mid-edit syntax error; fall through to modular or tolerant indexing
    }

    if (/^\s*module\b/m.test(text)) {
      const modularIndex = await resolveModularModelIndex(doc);
      if (modularIndex) {
        return modularIndex;
      }
    }

    return buildModelIndexFromDslTolerant(text);
  }

  async function resolveModelIndexForYaml(doc: TextDocument): Promise<ModelIndex> {
    const text = doc.getText();
    const inlineBlock = findInlineModelBlock(text);
    if (inlineBlock && inlineBlock.text.trim().length > 0) {
      return parseDslToModelIndex(inlineBlock.text);
    }

    const modelFile = extractModelFilePath(text);
    if (!modelFile) {
      return createEmptyModelIndex();
    }

    try {
      const result = await getCachedFileContents(URI.parse(doc.uri), modelFile);
      const path = result.uri.path;
      if (path.endsWith(".json")) {
        const parsed = JSON.parse(result.contents) as Omit<AuthorizationModel, "id">;
        return buildModelIndexFromAuthorizationModel(parsed);
      }
      if (/(?:^|\/)fga\.mod$/.test(path)) {
        return (await resolveModFileToModelIndex(result.uri, result.contents)) ?? createEmptyModelIndex();
      }
      return parseDslToModelIndex(result.contents);
    } catch {
      return createEmptyModelIndex();
    }
  }

  async function resolveExternalTuplesForYaml(doc: TextDocument, positionLine: number): Promise<YamlTupleEntry[]> {
    const tupleFiles = extractVisibleTupleFilePaths(doc.getText(), positionLine);
    if (tupleFiles.length === 0) {
      return [];
    }

    const tuples: YamlTupleEntry[] = [];
    const docUri = URI.parse(doc.uri);

    for (const tupleFile of tupleFiles) {
      try {
        const result = await getCachedFileContents(docUri, tupleFile);
        const lowerPath = result.uri.path.toLowerCase();
        if (lowerPath.endsWith(".csv")) {
          const remaining = 1000 - tuples.length;
          if (remaining <= 0) {
            return tuples;
          }
          tuples.push(...parseCsvTuples(result.contents, remaining));
          continue;
        }
        const parsed: unknown = lowerPath.endsWith(".json")
          ? JSON.parse(result.contents)
          : parseDocument(result.contents).toJSON();
        if (Array.isArray(parsed)) {
          for (const item of parsed) {
            if (tuples.length >= 1000) {
              return tuples;
            }
            if (item && typeof item === "object") {
              const rec = item as Record<string, unknown>;
              tuples.push({
                user: typeof rec.user === "string" ? rec.user : undefined,
                relation: typeof rec.relation === "string" ? rec.relation : undefined,
                object: typeof rec.object === "string" ? rec.object : undefined,
              });
            }
          }
        }
      } catch {
        // Ignore unreadable or malformed tuple files
      }
    }

    return tuples;
  }

  connection.onCompletion(async (params: CompletionParams): Promise<CompletionItem[]> => {
    try {
      const doc = documents.get(params.textDocument.uri);
      if (!doc) {
        return [];
      }

      if (doc.languageId === "openfga") {
        const modelIndex = await resolveModelIndexForDsl(doc);
        return getDslCompletions(doc.getText(), params.position, modelIndex);
      }

      if (doc.languageId === "yaml-store-openfga") {
        const [modelIndex, externalTuples] = await Promise.all([
          resolveModelIndexForYaml(doc),
          resolveExternalTuplesForYaml(doc, params.position.line),
        ]);
        return getYamlCompletions(doc.getText(), params.position, modelIndex, externalTuples);
      }
    } catch (err: unknown) {
      if (err instanceof Error) {
        console.error("Unhandled exception in onCompletion: " + err.message);
        console.error(err.stack);
      } else {
        console.error("Unhandled exception in onCompletion: " + String(err));
      }
    }
    return [];
  });

  // Make the text document manager listen on the connection
  // for open, change and close text document events
  documents.listen(connection);

  // Listen on the connection
  connection.listen();
}
