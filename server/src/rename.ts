import { CancellationToken, Position, Range, TextEdit, WorkspaceEdit } from "vscode-languageserver";
import { TextDocument } from "vscode-languageserver-textdocument";
import { URI, Utils } from "vscode-uri";
import { validator } from "@openfga/syntax-transformer";
import { ReadExternalFile, toRange } from "./definition";
import { FoundOccurrence, ReferenceFiles, SymbolSearch, normalizeUri, searchSymbol } from "./references";

/** Explains to the user why a symbol cannot be renamed. */
export class RenameError extends Error {}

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
  return `${Utils.basename(URI.parse(document.uri))}:${document.positionAt(start).line + 1}`;
}

const occurrenceKey = (uri: string, start: number) => `${normalizeUri(uri)}#${start}`;

function getTarget({ origin }: SymbolSearch): RenameTarget | undefined {
  if (!origin.length) return undefined;
  const symbols = [...new Set(origin.flatMap(({ declared }) => declared))];
  if (!symbols.length) {
    throw new RenameError(`Cannot rename ${describeSymbol(origin[0].symbols[0] ?? "symbol")}: it is not defined.`);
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
  const type = kind === "type" ? name : "example_type";
  const relation = kind === "relation" ? name : "example_relation";
  const condition = kind === "condition" ? name : "example_condition";
  const param = kind === "param" ? name : "example_param";
  try {
    validator.validateDSL(
      [
        "model",
        "  schema 1.1",
        "type example_user",
        `type ${type}`,
        "  relations",
        `    define ${relation}: [example_user with ${condition}, ${type}#${relation}]`,
        `    define example_computed: ${relation}`,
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
    const key = occurrenceKey(item.document.uri, item.start);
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
    byDocument.set(uri, [...(byDocument.get(uri) ?? []), item]);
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
      expected.add(occurrenceKey(uri, start));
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
    },
    token,
  );

  const missing = new Set(expected);
  for (const item of found) {
    const key = occurrenceKey(item.document.uri, item.start);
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
 * Throws a `RenameError` if the name is not valid, or if the rename would change what the model or the tuples mean.
 */
export async function renameSymbol(
  document: TextDocument,
  position: Position,
  newName: string,
  files: ReferenceFiles,
  token: CancellationToken = CancellationToken.None,
): Promise<WorkspaceEdit | undefined> {
  const search = await searchSymbol(document, position, files, token);
  const target = getTarget(search);
  if (!target) return undefined;
  if (newName === target.name) return { changes: {} };

  const kind = target.symbol.split(" ")[0];
  if (!isValidName(kind, newName)) {
    throw new RenameError(`'${newName}' is not a valid name for a ${kind === "param" ? "condition parameter" : kind}.`);
  }
  const occurrences = getOccurrencesToRename(search, target);
  await checkRenamed(document, target, newName, occurrences, files, token);

  const changes: Record<string, TextEdit[]> = {};
  for (const item of occurrences) {
    (changes[item.document.uri] ??= []).push(TextEdit.replace(toRange(item.document, item), newName));
  }
  return { changes };
}
