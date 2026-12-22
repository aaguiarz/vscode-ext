import { CancellationToken, Location, Position } from "vscode-languageserver";
import { TextDocument } from "vscode-languageserver-textdocument";
import { URI, Utils } from "vscode-uri";
import {
  ReadExternalFile,
  Span,
  TextSlice,
  conditionBlocks,
  getCachedYamlStoreInfo,
  loadSiblingModuleDocuments,
  loadYamlModelSources,
  maskStringsAndComments,
  normalizeRelativePath,
  parseBlock,
  parseConditionBlock,
  spanContains,
  stripComments,
  toRange,
  typeBlocks,
} from "./definition";
import {
  StoreReferenceInfo,
  StoreSymbolRefs,
  YamlContextParamRef,
  getStoreReferenceInfo,
  getTupleFileRefs,
} from "./yaml-utils";

export type ModelSource = { document: TextDocument; slice: TextSlice };

/**
 * A place where a symbol is written. It can stand for several symbols: `viewer` in `viewer from parent` is a relation
 * of every type that `parent` allows.
 */
export type Occurrence = Span & { document: TextDocument; symbols: string[]; isDeclaration: boolean };

type ModelOccurrences = {
  occurrences: Occurrence[];
  /** Conditions that declare each parameter name. */
  paramConditions: Map<string, string[]>;
  /** Symbols that the definition of each relation refers to. */
  dependencies: Map<string, string[]>;
  declared: Set<string>;
};

/** `declared` has the symbols of the occurrence that its model declares. */
export type FoundOccurrence = Occurrence & { declared: string[] };

export type SymbolSearch = {
  /** What the document has at the searched position. */
  origin: FoundOccurrence[];
  /** The matching occurrences, and others that are written in the same place but have another meaning. */
  found: FoundOccurrence[];
  /** Sources of every model that was searched. */
  sources: ModelSource[];
  /** URIs of the stores that use these models. */
  stores: Set<string>;
};

// Names cannot contain whitespace, so it is safe as a separator.
const typeSymbol = (name: string) => `type ${name}`;
const relationSymbol = (type: string, name: string) => `relation ${type} ${name}`;
const conditionSymbol = (name: string) => `condition ${name}`;
const paramSymbol = (condition: string, name: string) => `param ${condition} ${name}`;

export function normalizeUri(uri: string): string {
  return URI.parse(uri).toString();
}

function wholeDocument(document: TextDocument): ModelSource {
  return { document, slice: { start: 0, end: document.getText().length } };
}

// Find the scopes of variables that CEL macros declare, such as `item` in `list.exists(item, item > 0)`.
function findMacroScopes(code: string): (Span & { name: string })[] {
  const macros = code.matchAll(/\.\s*(?:all|exists|exists_one|filter|map)\s*\(\s*([A-Za-z_]\w*)\s*,/g);
  return [...macros].map((match) => {
    const start = match.index + match[0].indexOf("(");
    let end = start;
    let depth = 0;
    do {
      if (code[end] === "(") depth++;
      else if (code[end] === ")") depth--;
      end++;
    } while (depth > 0 && end < code.length);
    return { name: match[1], start, end };
  });
}

// Find where the parameters of a condition are used in its CEL expression.
function findParamUsages(source: string, blockEnd: number, paramNames: string[], paramsEnd: number) {
  if (!paramNames.length) return [];
  const code = maskStringsAndComments(source.slice(paramsEnd, blockEnd));
  const bodyIndex = code.indexOf("{");
  if (bodyIndex < 0) return [];
  const bodyStart = paramsEnd + bodyIndex;
  const names = new Set(paramNames);
  const body = code.slice(bodyIndex);
  const macroScopes = findMacroScopes(body);
  // Skip function calls (`name(...)`).
  return [...body.matchAll(/(?<!\w)[A-Za-z_]\w*(?!\w|\s*\()/g)]
    .filter(({ 0: name, index }) => {
      if (!names.has(name)) return false;
      const before = body.slice(0, index).trimEnd();
      // After a value, a dot is a field access (`other.name`). Otherwise, it skips the variables of macros (`.name`).
      if (before.endsWith(".")) return /(?:\bin|[^\w)\]}\s])\s*\.$/.test(before);
      return !macroScopes.some((scope) => scope.name === name && index >= scope.start && index < scope.end);
    })
    .map((match) => ({
      name: match[0],
      start: bodyStart + match.index,
      end: bodyStart + match.index + match[0].length,
    }));
}

function getModelOccurrences(sources: ModelSource[]): ModelOccurrences {
  const occurrences: Occurrence[] = [];
  const paramConditions = new Map<string, string[]>();
  const directTypes = new Map<string, string[]>();
  const dependencies = new Map<string, string[]>();
  const parsedSources = sources.map(({ document, slice }) => {
    const source = stripComments(document.getText().slice(slice.start, slice.end));
    const blocks = typeBlocks(source).map((block) => parseBlock(source, block));
    const add = (span: Span, symbols: string[], isDeclaration = false) =>
      occurrences.push({
        document,
        start: span.start + slice.start,
        end: span.end + slice.start,
        symbols,
        isDeclaration,
      });
    return { source, blocks, add };
  });

  for (const { source, blocks, add } of parsedSources) {
    for (const { declaration, relations } of blocks.flatMap(({ types }) => types)) {
      // The name in `extend type name` is a reference to the type.
      if (!declaration.isExtension) add(declaration.selection, [typeSymbol(declaration.name)], true);
      for (const relation of relations) {
        const symbol = relationSymbol(declaration.name, relation.declaration.name);
        add(relation.declaration.selection, [symbol], true);
        dependencies.set(symbol, []);
        directTypes.set(symbol, [...(directTypes.get(symbol) ?? []), ...relation.directTypes]);
      }
    }
    for (const block of conditionBlocks(source)) {
      for (const { declaration, parameters } of parseConditionBlock(source, block)) {
        add(declaration.selection, [conditionSymbol(declaration.name)], true);
        for (const { name, selection } of parameters) {
          add(selection, [paramSymbol(declaration.name, name)], true);
          paramConditions.set(name, [...(paramConditions.get(name) ?? []), declaration.name]);
        }
        const names = parameters.map(({ name }) => name);
        const paramsEnd = Math.max(0, ...parameters.map(({ range }) => range.end));
        for (const usage of findParamUsages(source, block.end, names, paramsEnd)) {
          add(usage, [paramSymbol(declaration.name, usage.name)]);
        }
      }
    }
  }

  // Resolved last, because `relation from tupleset` needs the types that `tupleset` allows, even from other modules.
  for (const { blocks, add } of parsedSources) {
    const blockReferences = blocks.flatMap(({ types, references }) =>
      references.map((reference) => ({ ...reference, blockType: types[0]?.declaration.name })),
    );
    for (const reference of blockReferences) {
      const { name } = reference.identifier;
      const addDependent = (symbols: string[]) => {
        add(reference.identifier, symbols);
        if (reference.fromRelation) {
          dependencies.get(relationSymbol(reference.blockType, reference.fromRelation))?.push(...symbols);
        }
      };
      if (reference.kind === "type") {
        add(reference.identifier, [typeSymbol(name)]);
      } else if (reference.kind === "condition") {
        addDependent([conditionSymbol(name)]);
      } else {
        const ownerTypes = reference.tupleset
          ? (directTypes.get(relationSymbol(reference.type, reference.tupleset)) ?? [])
          : [reference.type];
        addDependent(ownerTypes.map((type) => relationSymbol(type, name)));
      }
    }
  }
  const declared = new Set(occurrences.filter((item) => item.isDeclaration).flatMap(({ symbols }) => symbols));
  return { occurrences, paramConditions, dependencies, declared };
}

// Finds the conditions declaring a context parameter that the query can evaluate, directly or through other relations.
function getContextParamConditions(
  { param, condition, queries }: YamlContextParamRef,
  { paramConditions, dependencies }: ModelOccurrences,
): string[] {
  if (condition) return [condition];
  const conditions = paramConditions.get(param) ?? [];
  const reachable = new Set(
    (queries ?? [])
      .map(({ type, relation }) => relationSymbol(type, relation))
      .filter((symbol) => dependencies.has(symbol)),
  );
  // The relation is unknown, for example because the test is incomplete.
  if (!reachable.size) return conditions;
  // Symbols added during the iteration are visited too.
  for (const symbol of reachable) {
    for (const dependency of dependencies.get(symbol) ?? []) reachable.add(dependency);
  }
  return conditions.filter((name) => reachable.has(conditionSymbol(name)));
}

function getStoreOccurrences(document: TextDocument, refs: StoreSymbolRefs, model: ModelOccurrences): Occurrence[] {
  const toOccurrence = ({ start, end }: Span, symbols: string[]) => ({
    document,
    start,
    end,
    symbols,
    isDeclaration: false,
  });
  return [
    ...refs.typeRefs.map((ref) => toOccurrence(ref, [typeSymbol(ref.type)])),
    ...refs.relationRefs.map((ref) => toOccurrence(ref, [relationSymbol(ref.ownerType, ref.relation)])),
    ...refs.conditionRefs.map((ref) => toOccurrence(ref, [conditionSymbol(ref.condition)])),
    // The context of a query is shared by every condition that it can evaluate.
    ...refs.contextParamRefs.map((ref) =>
      toOccurrence(
        ref,
        getContextParamConditions(ref, model).map((condition) => paramSymbol(condition, ref.param)),
      ),
    ),
  ];
}

type LoadTupleFileRefs = (file: { uri: URI; document: TextDocument }) => Promise<StoreSymbolRefs>;

// Refs of the last used tuple files, by URI. They are reused for as long as the text stays the same.
const tupleFileRefsCache = new Map<string, { text: string; refs: StoreSymbolRefs }>();
const maxCachedCharacters = 20_000_000;

function cacheTupleFileRefs(key: string, entry: { text: string; refs: StoreSymbolRefs }): void {
  // A map keeps the insertion order, so the first entries are the ones that were not used for the longest time.
  tupleFileRefsCache.delete(key);
  tupleFileRefsCache.set(key, entry);
  let size = 0;
  for (const { text } of tupleFileRefsCache.values()) size += text.length;
  for (const [oldKey, { text }] of tupleFileRefsCache) {
    if (size <= maxCachedCharacters || oldKey === key) break;
    tupleFileRefsCache.delete(oldKey);
    size -= text.length;
  }
}

/** Forgets the refs of a tuple file that was changed or deleted. */
export function evictTupleFileRefs(uri: string): void {
  tupleFileRefsCache.delete(normalizeUri(uri));
}

// Stores can share a tuple file, so the returned loader parses each one only once per request.
function createTupleFileRefsLoader(pause: () => Promise<void>, isTemporary = false): LoadTupleFileRefs {
  const loading = new Map<string, Promise<StoreSymbolRefs>>();
  const load = async (key: string, path: string, text: string) => {
    const cached = tupleFileRefsCache.get(key);
    if (cached?.text === text) {
      cacheTupleFileRefs(key, cached);
      return cached.refs;
    }
    const refs = await getTupleFileRefs(path, text, pause);
    if (!isTemporary) cacheTupleFileRefs(key, { text, refs });
    return refs;
  };
  return ({ uri, document }) => {
    const key = uri.toString();
    const refs = loading.get(key) ?? load(key, uri.path, document.getText());
    loading.set(key, refs);
    return refs;
  };
}

// Returns a function that lets other requests run when the current one has kept the server busy for a while. It throws
// once the request is cancelled.
function createPause(token: CancellationToken): () => Promise<void> {
  const maxBusyMs = 15;
  let resumedAt = Date.now();
  return async () => {
    if (Date.now() - resumedAt >= maxBusyMs) {
      await new Promise((resolve) => setTimeout(resolve, 0));
      resumedAt = Date.now();
    }
    if (token.isCancellationRequested) throw new CancellationError();
  };
}

/** Thrown when a request is cancelled before it finishes. */
export class CancellationError extends Error {}

const storeReferenceInfoCache = new WeakMap<TextDocument, { text: string; info: StoreReferenceInfo }>();

function getCachedStoreReferenceInfo(document: TextDocument): StoreReferenceInfo {
  const text = document.getText();
  const cached = storeReferenceInfoCache.get(document);
  if (cached?.text === text) return cached.info;
  const info = getStoreReferenceInfo(text, getCachedYamlStoreInfo(document, text));
  storeReferenceInfoCache.set(document, { text, info });
  return info;
}

async function loadStoreOccurrences(
  document: TextDocument,
  model: ModelOccurrences,
  readTupleFile: ReadExternalFile,
  loadTupleFileRefs: LoadTupleFileRefs,
): Promise<Occurrence[]> {
  const info = getCachedStoreReferenceInfo(document);
  const tupleFiles = await Promise.all(
    info.tupleFiles.map((path) => readTupleFile(URI.parse(document.uri), normalizeRelativePath(path))),
  );
  const tupleOccurrences = await Promise.all(
    tupleFiles.map(async (file) =>
      file ? getStoreOccurrences(file.document, await loadTupleFileRefs(file), model) : [],
    ),
  );
  return getStoreOccurrences(document, info, model).concat(...tupleOccurrences);
}

async function loadModelSources(document: TextDocument, readExternalFile: ReadExternalFile): Promise<ModelSource[]> {
  const text = document.getText();
  if (document.languageId === "yaml-store-openfga") {
    return loadYamlModelSources(document, getCachedYamlStoreInfo(document, text), readExternalFile);
  }
  if (document.languageId !== "openfga") return [];
  const isModule = /^\s*(?:module|extend)\s/m.test(stripComments(text));
  const siblings = isModule ? await loadSiblingModuleDocuments(document, readExternalFile) : [];
  return [document, ...siblings].map(wholeDocument);
}

export type ReferenceFiles = {
  readExternalFile: ReadExternalFile;
  /** Reads the current text of a tuple file. These files can be large, so they should not be kept in memory. */
  readTupleFile: ReadExternalFile;
  /** Returns the URIs of the store files to search. */
  listStoreFiles: () => Promise<string[]>;
  /** The files have temporary changes, so what is read from them should not replace the cached references. */
  isTemporary?: boolean;
};

export function getPlace({ document, start, end }: Occurrence): string {
  return `${normalizeUri(document.uri)}#${start}-${end}`;
}

// The same text can have several occurrences, such as an assertion about a list of objects with different types.
function withSamePlace(occurrences: Occurrence[], symbols: Set<string>): Occurrence[] {
  const isMatch = (item: Occurrence) => item.symbols.some((symbol) => symbols.has(symbol));
  const matching = occurrences.filter(isMatch);
  const starts = new Set(matching.map(({ start }) => start));
  const places = new Set(matching.map(getPlace));
  return occurrences.filter((item) => isMatch(item) || (starts.has(item.start) && places.has(getPlace(item))));
}

// Stores usually share a model, so the returned function parses each one only once per request.
function createModelLoader(): (sources: ModelSource[]) => ModelOccurrences {
  const models = new Map<string, ModelOccurrences>();
  return (sources) => {
    const key = JSON.stringify(sources.map((source) => normalizeUri(source.document.uri)).sort());
    const model = models.get(key) ?? getModelOccurrences(sources);
    models.set(key, model);
    return model;
  };
}

function addDeclared(occurrences: Occurrence[], { declared }: ModelOccurrences): FoundOccurrence[] {
  return occurrences.map((item) => ({ ...item, declared: item.symbols.filter((symbol) => declared.has(symbol)) }));
}

/**
 * Finds the symbol at `position` everywhere in its model, and in the store files that use the model together
 * with their tuple files. Throws a `CancellationError` when `token` is cancelled.
 */
export async function searchSymbol(
  document: TextDocument,
  position: Position,
  { readExternalFile, readTupleFile, listStoreFiles, isTemporary }: ReferenceFiles,
  token: CancellationToken,
): Promise<SymbolSearch> {
  const pause = createPause(token);
  const loadTupleFileRefs = createTupleFileRefsLoader(pause, isTemporary);
  const getModel = createModelLoader();
  await pause();

  const modelSources = await loadModelSources(document, readExternalFile);
  await pause();
  const model = getModel(modelSources);
  const isStore = document.languageId === "yaml-store-openfga";
  const occurrences = model.occurrences.concat(
    isStore ? await loadStoreOccurrences(document, model, readTupleFile, loadTupleFileRefs) : [],
  );

  await pause();

  const offset = document.offsetAt(position);
  const documentUri = normalizeUri(document.uri);
  const origin = addDeclared(
    occurrences.filter((item) => spanContains(item, offset, true) && normalizeUri(item.document.uri) === documentUri),
    model,
  );
  const selected = new Set(origin.flatMap(({ symbols }) => symbols));
  let found = addDeclared(withSamePlace(occurrences, selected), model);
  const allSources = [...modelSources];
  const stores = new Set(isStore ? [documentUri] : []);
  const declarations = found
    .filter(({ isDeclaration, symbols }) => isDeclaration && symbols.some((symbol) => selected.has(symbol)))
    .map((item) => ({ uri: normalizeUri(item.document.uri), symbols: item.symbols }));
  const declarationUris = new Set(declarations.map(({ uri }) => uri));
  if (!declarationUris.size) return { origin, found: [], sources: allSources, stores };

  // An inline model can only be used by its own store file.
  const isInlineModel = isStore && declarationUris.has(documentUri);
  if (!isInlineModel) {
    const storeUris = new Set((await listStoreFiles()).map(normalizeUri));
    storeUris.delete(documentUri);
    const searchedModels = new Set([model]);
    const foundInStores = await Promise.all(
      [...storeUris].map(async (storeUri) => {
        const uri = URI.parse(storeUri);
        const store = await readExternalFile(uri, Utils.basename(uri));
        if (!store) return [];
        await pause();
        const storeInfo = getCachedYamlStoreInfo(store.document, store.document.getText());
        const sources = await loadYamlModelSources(store.document, storeInfo, readExternalFile);
        // The store can share only some modules with this model, and declare other symbols with the same names itself.
        const sourceUris = new Set(sources.map((source) => normalizeUri(source.document.uri)));
        const shared = new Set(declarations.flatMap(({ uri, symbols }) => (sourceUris.has(uri) ? symbols : [])));
        const storeSymbols = new Set([...shared].filter((symbol) => selected.has(symbol)));
        if (!storeSymbols.size) return [];
        stores.add(storeUri);
        const storeModel = getModel(sources);
        if (!searchedModels.has(storeModel)) allSources.push(...sources);
        const modelOccurrences = searchedModels.has(storeModel) ? [] : storeModel.occurrences;
        searchedModels.add(storeModel);
        const storeOccurrences = await loadStoreOccurrences(
          store.document,
          storeModel,
          readTupleFile,
          loadTupleFileRefs,
        );
        return addDeclared(withSamePlace(modelOccurrences.concat(storeOccurrences), storeSymbols), storeModel);
      }),
    );
    found = found.concat(foundInStores.flat());
    await pause();
  }
  return { origin, found, sources: allSources, stores };
}

type StoreUses = { storeUri: string; hasModel: boolean; occurrences: FoundOccurrence[] };

/**
 * Finds what the text of `fileUris` means to stores other than `searchedStores`. These have other models, but can share
 * modules or tuple files.
 */
export async function findUsesInOtherStores(
  fileUris: Set<string>,
  searchedStores: Set<string>,
  { readExternalFile, readTupleFile, listStoreFiles }: ReferenceFiles,
  token: CancellationToken,
): Promise<StoreUses[]> {
  const pause = createPause(token);
  const loadTupleFileRefs = createTupleFileRefsLoader(pause);
  const getModel = createModelLoader();
  const uses: StoreUses[] = [];
  for (const storeUri of new Set((await listStoreFiles()).map(normalizeUri))) {
    if (searchedStores.has(storeUri)) continue;
    const uri = URI.parse(storeUri);
    const store = await readExternalFile(uri, Utils.basename(uri));
    await pause();
    if (!store) continue;
    const storeInfo = getCachedYamlStoreInfo(store.document, store.document.getText());
    const sources = await loadYamlModelSources(store.document, storeInfo, readExternalFile);
    const usedFiles = [
      ...sources.map((source) => source.document.uri),
      ...getCachedStoreReferenceInfo(store.document).tupleFiles.map((path) =>
        Utils.resolvePath(uri, "..", normalizeRelativePath(path)).toString(),
      ),
    ];
    if (!usedFiles.some((file) => fileUris.has(normalizeUri(file)))) continue;
    const model = getModel(sources);
    const storeOccurrences = await loadStoreOccurrences(store.document, model, readTupleFile, loadTupleFileRefs);
    const occurrences = model.occurrences
      .concat(storeOccurrences)
      .filter((item) => fileUris.has(normalizeUri(item.document.uri)));
    uses.push({ storeUri, hasModel: sources.length > 0, occurrences: addDeclared(occurrences, model) });
  }
  await pause();
  return uses;
}

/** Finds the references to the symbol at `position`. Throws a `CancellationError` when `token` is cancelled. */
export async function findReferences(
  document: TextDocument,
  position: Position,
  includeDeclaration: boolean,
  files: ReferenceFiles,
  token: CancellationToken = CancellationToken.None,
): Promise<Location[]> {
  const { found } = await searchSymbol(document, position, files, token);
  const locations = new Map<string, Location>();
  for (const item of found) {
    if (item.isDeclaration && !includeDeclaration) continue;
    locations.set(getPlace(item), { uri: item.document.uri, range: toRange(item.document, item) });
  }
  return [...locations.values()];
}
