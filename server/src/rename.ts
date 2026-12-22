import { CancellationToken, Position, Range, TextEdit } from "vscode-languageserver";
import { TextDocument } from "vscode-languageserver-textdocument";
import { URI, Utils } from "vscode-uri";
import { transformer, validator } from "@openfga/syntax-transformer";
import { ReadExternalFile, toRange } from "./definition";
import {
  FoundOccurrence,
  ModelSource,
  ReferenceFiles,
  SymbolSearch,
  findUsesInOtherStores,
  getPlace,
  normalizeUri,
  searchSymbol,
} from "./references";
import { getAliasedSpans, getModFileContents, getYamlStoreInfo } from "./yaml-utils";

/** Explains to the user why a symbol cannot be renamed. */
export class RenameError extends Error {}

export type RenameFiles = ReferenceFiles & {
  /** Whether a file exists, but could not be read. */
  isUnreadable: (uri: string) => boolean;
};

type RenameTarget = { symbol: string; name: string; origin: FoundOccurrence };

const celReservedWords = new Set(
  (
    "as break const continue else false for function if import in let loop namespace null package return true var void " +
    "while"
  ).split(" "),
);

// Symbols are `type T`, `relation T R`, `condition C`, or `param C P`.
function describeSymbol(symbol: string): string {
  const [kind, first, second] = symbol.split(" ");
  if (kind === "relation") return `relation '${second}' of type '${first}'`;
  if (kind === "param") return `parameter '${second}' of condition '${first}'`;
  return `${kind} '${first}'`;
}

function describeLocation({ document, start }: FoundOccurrence): string {
  return `${basename(document.uri)}:${document.positionAt(start).line + 1}`;
}

const basename = (uri: string) => Utils.basename(URI.parse(uri));

function getTarget({ origin }: SymbolSearch): RenameTarget | undefined {
  if (!origin.length) return undefined;
  const symbols = [...new Set(origin.flatMap(({ declared }) => declared))];
  if (!symbols.length) {
    const [symbol] = origin[0].symbols;
    throw new RenameError(`Cannot rename ${symbol ? describeSymbol(symbol) : "this name"}: it is not defined.`);
  }
  if (symbols.length > 1) {
    throw new RenameError(
      `This name refers to ${symbols.map(describeSymbol).join(" and ")}. Rename them one at a time from their definitions.`,
    );
  }
  const [symbol] = symbols;
  const name = symbol.slice(symbol.lastIndexOf(" ") + 1);
  return { symbol, name, origin: origin.find(({ declared }) => declared.length > 0) ?? origin[0] };
}

// Use the name in a small model, so that the rules are the same as for real models.
function isValidName(kind: string, name: string): boolean {
  if (!/^[A-Za-z_][\w./-]*$/.test(name)) return false;
  if (kind === "param" && (!/^\w+$/.test(name) || celReservedWords.has(name))) return false;
  const prefix = name.startsWith("example") ? "sample" : "example";
  const type = kind === "type" ? name : `${prefix}_type`;
  const relation = kind === "relation" ? name : `${prefix}_relation`;
  const condition = kind === "condition" ? name : `${prefix}_condition`;
  const param = kind === "param" ? name : `${prefix}_param`;
  try {
    validator.validateDSL(
      [
        "model",
        "  schema 1.1",
        `type ${prefix}_user`,
        `type ${type}`,
        "  relations",
        `    define ${relation}: [${prefix}_user with ${condition}, ${type}#${relation}]`,
        `    define ${prefix}_computed: ${relation}`,
        `condition ${condition}(${param}: int) {`,
        `  ${param} > 0`,
        "}",
        "",
      ].join("\n"),
    );
    return true;
  } catch {
    return false;
  }
}

function getOccurrencesToRename({ found }: SymbolSearch, { symbol, name }: RenameTarget): FoundOccurrence[] {
  // The same place can be found through several models or, for a YAML anchor, through several uses.
  const places = new Map<string, FoundOccurrence>();
  for (const item of found) {
    const key = getPlace(item);
    const place = places.get(key);
    places.set(key, place ? { ...place, declared: [...new Set([...place.declared, ...item.declared])] } : item);
  }

  const occurrences = [...places.values()].filter(({ declared }) => declared.includes(symbol));
  for (const item of occurrences) {
    const other = item.declared.find((declared) => declared !== symbol);
    if (other) {
      throw new RenameError(
        `Cannot rename ${describeSymbol(symbol)}: the name at ${describeLocation(item)} also refers to ` +
          `${describeSymbol(other)}.`,
      );
    }
    if (item.document.getText(toRange(item.document, item)) !== name) {
      throw new RenameError(
        `Cannot rename ${describeSymbol(symbol)}: the name at ${describeLocation(item)} is written with escapes.`,
      );
    }
  }
  return occurrences;
}

// References in a definition with syntax errors may not be found.
function checkSyntax(sources: ModelSource[]): void {
  for (const { document, slice } of sources) {
    const text = document.getText().slice(slice.start, slice.end);
    // A model inside a store is indented
    const indent = /^[ \t]*(?=\S)/m.exec(text)?.[0] ?? "";
    const model = text.replace(/^[ \t]+/gm, (spaces) => (spaces.startsWith(indent) ? spaces.slice(indent.length) : ""));
    if (transformer.parseDSL(model).errorListener.errors.length) {
      throw new RenameError(`Cannot rename: the model in ${basename(document.uri)} has syntax errors.`);
    }
  }
}

// The text of a YAML anchor is also used where its aliases are, even as plain data.
function checkAliases(occurrences: FoundOccurrence[]): void {
  const spans = new Map<TextDocument, ReturnType<typeof getAliasedSpans>>();
  for (const item of occurrences) {
    if (!/\.ya?ml$/i.test(URI.parse(item.document.uri).path)) continue;
    const documentSpans = spans.get(item.document) ?? getAliasedSpans(item.document.getText());
    spans.set(item.document, documentSpans);
    if (documentSpans.some(({ start, end }) => item.start < end && item.end > start)) {
      throw new RenameError(`Cannot rename: the name at ${describeLocation(item)} is shared through a YAML alias.`);
    }
  }
}

// Stores with other models are not updated, so the edited text must not mean something to them. Returns the stores.
async function checkOtherStores(
  { symbol }: RenameTarget,
  occurrences: FoundOccurrence[],
  { stores }: SymbolSearch,
  files: ReferenceFiles,
  token: CancellationToken,
): Promise<string[]> {
  const places = new Set(occurrences.map(getPlace));
  const editedUris = new Set(occurrences.map(({ document }) => normalizeUri(document.uri)));
  const otherStores = await findUsesInOtherStores(editedUris, stores, files, token);
  for (const { storeUri, hasModel, occurrences: uses } of otherStores) {
    if (!hasModel) {
      throw new RenameError(
        `Cannot rename ${describeSymbol(symbol)}: ${basename(storeUri)} uses the same files, and its model cannot be read.`,
      );
    }
    const use = uses.find((item) => item.declared.length > 0 && places.has(getPlace(item)));
    if (use) {
      throw new RenameError(
        `Cannot rename ${describeSymbol(symbol)}: ${basename(storeUri)} has another model, and also uses the name at ` +
          `${describeLocation(use)}.`,
      );
    }
  }
  return otherStores.map(({ storeUri }) => storeUri);
}

type FailedRead = { uri: string; baseUri: string };

// Files that could not be read may use the old name. Ignore the ones that only belong to unrelated models.
async function checkFailedReads(
  failedReads: FailedRead[],
  occurrences: FoundOccurrence[],
  relatedStores: string[],
  { readExternalFile, listStoreFiles, isUnreadable }: RenameFiles,
): Promise<void> {
  if (!failedReads.length) return;
  const editedUris = new Set(occurrences.map(({ document }) => normalizeUri(document.uri)));
  const storeUris = new Set((await listStoreFiles()).map(normalizeUri));
  const read = async (fileUri: string) => {
    const uri = URI.parse(fileUri);
    return (await readExternalFile(uri, Utils.basename(uri)))?.document.getText() ?? "";
  };
  const resolve = (baseUri: string, path: string) =>
    normalizeUri(Utils.resolvePath(URI.parse(baseUri), "..", path.replace(/\\/g, "/")).toString());

  const relatedFiles = new Set(relatedStores);
  for (const storeUri of relatedStores) {
    const { modelFile } = getYamlStoreInfo(await read(storeUri));
    if (modelFile) relatedFiles.add(resolve(storeUri, modelFile));
  }
  const isRelated = async ({ uri, baseUri }: FailedRead) => {
    if (relatedFiles.has(baseUri) || storeUris.has(uri)) return true;
    // Folders are searched for an `fga.mod` file, and it is normal that most do not have one
    if (uri.endsWith("/fga.mod")) return baseUri.endsWith("/_") && isUnreadable(uri);
    if (!baseUri.endsWith("/fga.mod")) return false;
    return getModFileContents(await read(baseUri)).some((path) => editedUris.has(resolve(baseUri, path)));
  };
  for (const failedRead of failedReads) {
    if (await isRelated(failedRead)) {
      throw new RenameError(`Cannot rename: ${basename(failedRead.uri)} cannot be read, and may use the old name.`);
    }
  }
}

// Search for the new name in the edited files. It must have the meaning of the old one, and be in the same places.
async function checkRenamed(
  document: TextDocument,
  { symbol, name, origin }: RenameTarget,
  newName: string,
  occurrences: FoundOccurrence[],
  files: ReferenceFiles,
  token: CancellationToken,
): Promise<void> {
  const newSymbol = symbol.slice(0, symbol.lastIndexOf(" ") + 1) + newName;
  const byDocument = new Map<string, FoundOccurrence[]>();
  for (const item of occurrences) {
    const uri = normalizeUri(item.document.uri);
    const items = byDocument.get(uri);
    if (items) items.push(item);
    else byDocument.set(uri, [item]);
  }

  const expected = new Set<string>();
  const editedDocuments = new Map<string, TextDocument>();
  let newOffset = 0;
  for (const [uri, items] of byDocument) {
    items.sort((a, b) => a.start - b.start);
    const text = items[0].document.getText();
    const parts: string[] = [];
    let end = 0;
    items.forEach((item, index) => {
      const start = item.start + index * (newName.length - name.length);
      expected.add(`${uri}#${start}-${start + newName.length}`);
      if (uri === normalizeUri(document.uri) && item.start === origin.start) newOffset = start;
      parts.push(text.slice(end, item.start), newName);
      end = item.end;
    });
    parts.push(text.slice(end));
    const { languageId, version } = items[0].document;
    editedDocuments.set(uri, TextDocument.create(items[0].document.uri, languageId, version, parts.join("")));
  }

  const readEdited =
    (read: ReadExternalFile): ReadExternalFile =>
    async (baseUri, relativePath) => {
      const file = await read(baseUri, relativePath);
      return file && { ...file, document: editedDocuments.get(normalizeUri(file.uri.toString())) ?? file.document };
    };
  const editedDocument = editedDocuments.get(normalizeUri(document.uri)) ?? document;
  const { found } = await searchSymbol(
    editedDocument,
    editedDocument.positionAt(newOffset),
    {
      readExternalFile: readEdited(files.readExternalFile),
      readTupleFile: readEdited(files.readTupleFile),
      listStoreFiles: files.listStoreFiles,
      isTemporary: true,
    },
    token,
  );

  const missing = new Set(expected);
  for (const item of found) {
    const key = getPlace(item);
    missing.delete(key);
    const other = item.declared.find((declared) => declared !== newSymbol);
    if (other) {
      throw new RenameError(
        `Cannot rename ${describeSymbol(symbol)} to '${newName}': at ${describeLocation(item)} it would also refer to ` +
          `${describeSymbol(other)}.`,
      );
    }
    if (!expected.has(key)) {
      throw new RenameError(
        `Cannot rename ${describeSymbol(symbol)} to '${newName}': the name is already used at ${describeLocation(item)}.`,
      );
    }
  }
  if (missing.size) {
    throw new RenameError(
      `Cannot rename ${describeSymbol(symbol)} to '${newName}': the new name would have another meaning in some places.`,
    );
  }
}

/** Returns the range and the current name of the symbol at `position`. Throws a `RenameError` if it is ambiguous. */
export async function prepareRename(
  document: TextDocument,
  position: Position,
  files: ReferenceFiles,
  token: CancellationToken = CancellationToken.None,
): Promise<{ range: Range; placeholder: string } | undefined> {
  // Only the symbol at the cursor matters here, so there is no need to search other stores.
  const search = await searchSymbol(document, position, { ...files, listStoreFiles: async () => [] }, token);
  const target = getTarget(search);
  return target && { range: toRange(document, target.origin), placeholder: target.name };
}

/**
 * Renames the symbol at `position` in its model, and in the stores that use the model together with their tuple files.
 * Returns the edits of each file. Throws a `RenameError` if the name is not valid, if a file cannot be checked, or if the
 * rename would change what the model or the tuples mean.
 */
export async function renameSymbol(
  document: TextDocument,
  position: Position,
  newName: string,
  files: RenameFiles,
  token: CancellationToken = CancellationToken.None,
): Promise<Record<string, TextEdit[]> | undefined> {
  const failedReads: FailedRead[] = [];
  const trackFailures =
    (read: ReadExternalFile): ReadExternalFile =>
    async (baseUri, relativePath) => {
      const file = await read(baseUri, relativePath);
      if (!file) {
        const uri = normalizeUri(Utils.resolvePath(baseUri, "..", relativePath).toString());
        failedReads.push({ uri, baseUri: normalizeUri(baseUri.toString()) });
      }
      return file;
    };
  let storeFiles: Promise<string[]> | undefined;
  const trackedFiles: RenameFiles = {
    readExternalFile: trackFailures(files.readExternalFile),
    readTupleFile: trackFailures(files.readTupleFile),
    listStoreFiles: () => (storeFiles ??= files.listStoreFiles()),
    isUnreadable: files.isUnreadable,
  };
  const search = await searchSymbol(document, position, trackedFiles, token);
  const target = getTarget(search);
  if (!target) return undefined;
  if (newName === target.name) return {};

  const kind = target.symbol.split(" ")[0];
  if (!isValidName(kind, newName)) {
    throw new RenameError(`'${newName}' is not a valid name for a ${kind === "param" ? "condition parameter" : kind}.`);
  }
  checkSyntax(search.sources);
  const occurrences = getOccurrencesToRename(search, target);
  checkAliases(occurrences);
  const otherStores = await checkOtherStores(target, occurrences, search, trackedFiles, token);
  await checkFailedReads([...failedReads], occurrences, [...search.stores, ...otherStores], trackedFiles);
  await checkRenamed(document, target, newName, occurrences, files, token);

  const changes: Record<string, TextEdit[]> = {};
  for (const item of occurrences) {
    (changes[item.document.uri] ??= []).push(TextEdit.replace(toRange(item.document, item), newName));
  }
  return changes;
}
