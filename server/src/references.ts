import { Location, Position } from "vscode-languageserver";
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
import { StoreSymbolRefs, getStoreReferenceInfo, getTupleFileRefs } from "./yaml-utils";

type ModelSource = { document: TextDocument; slice: TextSlice };

/**
 * A place where a symbol is written. It can stand for several symbols: `viewer` in `viewer from parent` is a relation
 * of every type that `parent` allows.
 */
type Occurrence = Span & { document: TextDocument; symbols: string[]; isDeclaration: boolean };

type ModelOccurrences = {
  occurrences: Occurrence[];
  /** Conditions that declare each parameter name. */
  paramConditions: Map<string, string[]>;
};

// Names cannot contain whitespace, so it is safe as a separator.
const typeSymbol = (name: string) => `type ${name}`;
const relationSymbol = (type: string, name: string) => `relation ${type} ${name}`;
const conditionSymbol = (name: string) => `condition ${name}`;
const paramSymbol = (condition: string, name: string) => `param ${condition} ${name}`;

function normalizeUri(uri: string): string {
  return URI.parse(uri).toString();
}

function wholeDocument(document: TextDocument): ModelSource {
  return { document, slice: { start: 0, end: document.getText().length } };
}

// Find where the parameters of a condition are used in its CEL expression.
function findParamUsages(source: string, blockEnd: number, paramNames: string[], paramsEnd: number) {
  if (!paramNames.length) return [];
  const code = maskStringsAndComments(source.slice(0, blockEnd));
  const bodyStart = code.indexOf("{", paramsEnd);
  if (bodyStart < 0) return [];
  const names = new Set(paramNames);
  // Skip field accesses (`other.name`) and function calls (`name(...)`).
  return [...code.slice(bodyStart).matchAll(/(?<![\w]|\.\s*)[A-Za-z_]\w*(?!\w|\s*\()/g)]
    .filter(([name]) => names.has(name))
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
    for (const reference of blocks.flatMap(({ references }) => references)) {
      const { name } = reference.identifier;
      if (reference.kind === "type") {
        add(reference.identifier, [typeSymbol(name)]);
      } else if (reference.kind === "condition") {
        add(reference.identifier, [conditionSymbol(name)]);
      } else {
        const ownerTypes = reference.tupleset
          ? (directTypes.get(relationSymbol(reference.type, reference.tupleset)) ?? [])
          : [reference.type];
        add(
          reference.identifier,
          ownerTypes.map((type) => relationSymbol(type, name)),
        );
      }
    }
  }
  return { occurrences, paramConditions };
}

function getStoreOccurrences(
  document: TextDocument,
  refs: StoreSymbolRefs,
  { paramConditions }: ModelOccurrences,
): Occurrence[] {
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
    // The context of a query is shared by every condition that it evaluates.
    ...refs.contextParamRefs.map((ref) =>
      toOccurrence(
        ref,
        (ref.condition ? [ref.condition] : (paramConditions.get(ref.param) ?? [])).map((condition) =>
          paramSymbol(condition, ref.param),
        ),
      ),
    ),
  ];
}

async function loadStoreOccurrences(
  document: TextDocument,
  model: ModelOccurrences,
  readExternalFile: ReadExternalFile,
): Promise<Occurrence[]> {
  const text = document.getText();
  const info = getStoreReferenceInfo(text, getCachedYamlStoreInfo(document, text));
  const tupleFiles = await Promise.all(
    info.tupleFiles.map((path) => readExternalFile(URI.parse(document.uri), normalizeRelativePath(path))),
  );
  return [
    ...getStoreOccurrences(document, info, model),
    ...tupleFiles.flatMap((file) =>
      file ? getStoreOccurrences(file.document, getTupleFileRefs(file.uri.path, file.document.getText()), model) : [],
    ),
  ];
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

/**
 * Finds the references to the symbol at `position` in its model, and in the store files that use the model together
 * with their tuple files. `listStoreFiles` returns the URIs of the store files to search.
 */
export async function findReferences(
  document: TextDocument,
  position: Position,
  includeDeclaration: boolean,
  readExternalFile: ReadExternalFile,
  listStoreFiles: () => Promise<string[]>,
): Promise<Location[]> {
  // Stores usually share a model, so parse each one only once per request.
  const models = new Map<string, ModelOccurrences>();
  const getModel = (sources: ModelSource[]): ModelOccurrences => {
    const key = JSON.stringify(sources.map((source) => normalizeUri(source.document.uri)).sort());
    const model = models.get(key) ?? getModelOccurrences(sources);
    models.set(key, model);
    return model;
  };

  const model = getModel(await loadModelSources(document, readExternalFile));
  const isStore = document.languageId === "yaml-store-openfga";
  const occurrences = model.occurrences.concat(
    isStore ? await loadStoreOccurrences(document, model, readExternalFile) : [],
  );

  const offset = document.offsetAt(position);
  const documentUri = normalizeUri(document.uri);
  const selected = new Set(
    occurrences
      .filter((item) => normalizeUri(item.document.uri) === documentUri && spanContains(item, offset, true))
      .flatMap(({ symbols }) => symbols),
  );
  const matches = (item: Occurrence) => item.symbols.some((symbol) => selected.has(symbol));
  let found = occurrences.filter(matches);
  const declarationUris = new Set(
    found.filter(({ isDeclaration }) => isDeclaration).map((item) => normalizeUri(item.document.uri)),
  );
  if (!declarationUris.size) return [];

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
        const storeInfo = getCachedYamlStoreInfo(store.document, store.document.getText());
        const sources = await loadYamlModelSources(store.document, storeInfo, readExternalFile);
        if (!sources.some((source) => declarationUris.has(normalizeUri(source.document.uri)))) return [];
        const storeModel = getModel(sources);
        const modelOccurrences = searchedModels.has(storeModel) ? [] : storeModel.occurrences;
        searchedModels.add(storeModel);
        const storeOccurrences = await loadStoreOccurrences(store.document, storeModel, readExternalFile);
        return modelOccurrences.concat(storeOccurrences).filter(matches);
      }),
    );
    found = found.concat(foundInStores.flat());
  }

  const locations = new Map<string, Location>();
  for (const item of found) {
    if (item.isDeclaration && !includeDeclaration) continue;
    const uri = normalizeUri(item.document.uri);
    locations.set(`${uri}#${item.start}`, { uri: item.document.uri, range: toRange(item.document, item) });
  }
  return [...locations.values()];
}
