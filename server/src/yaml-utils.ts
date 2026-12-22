import { Range, Position, Diagnostic, DiagnosticSeverity } from "vscode-languageserver";

import {
  Document,
  LineCounter,
  Node,
  Range as TokenRange,
  Scalar,
  isMap,
  isPair,
  isScalar,
  isSeq,
  parseDocument,
  visit,
} from "yaml";
import type { YAMLMap, CST } from "yaml";
import { ErrorObject, ValidateFunction } from "ajv";
import { transformer, validator } from "@openfga/syntax-transformer";
import { TextDocument } from "vscode-languageserver-textdocument";
import { URI } from "vscode-uri";

export type YamlStoreValidateResults = {
  diagnostics: Diagnostic[];
  modelUri?: URI;
  modelDiagnostics?: Diagnostic[];
};

export type YamlFileFIeldContents = { contents: string; contentsUri: string; diagnostic?: Diagnostic };

type LinePos = ReturnType<LineCounter["linePos"]>;

export function isStringValue(str: unknown) {
  return typeof str == "string" || str instanceof String;
}

export function rangeFromLinePos(linePos: [LinePos] | [LinePos, LinePos] | undefined): Range {
  if (linePos === undefined) {
    return { start: { line: 0, character: 0 }, end: { line: 0, character: 0 } };
  }
  // TokenRange and linePos are both 1-based
  const start: Position = { line: linePos[0].line - 1, character: linePos[0].col - 1 };
  const end: Position = linePos.length == 2 ? { line: linePos[1].line - 1, character: linePos[1].col - 1 } : start;
  return { start, end };
}

// Only gets the line of 1st depth. This should be deprecated and replaced.
export function getFieldPosition(
  yamlDoc: Document,
  lineCounter: LineCounter,
  field: string,
): { line: number; col: number } {
  let position: { line: number; col: number } = { line: 0, col: 0 };

  // Get the model token and find its position
  (yamlDoc.contents?.srcToken as CST.BlockMap).items.forEach((i) => {
    if (i.key?.offset !== undefined && (i.key as CST.SourceToken).source === field) {
      position = lineCounter.linePos(i.key?.offset);
    }
  });

  return position;
}

export function validateYamlStore(
  model: string,
  yamlDoc: Document,
  textDocument: TextDocument,
  map: YAMLSourceMap,
): Diagnostic[] {
  const diagnostics: Diagnostic[] = [];
  const schemaValidator: ValidateFunction = validator.YamlStoreValidator();
  const jsonModel = transformer.transformDSLToJSONObject(model);
  let diagnosticRange;

  if (jsonModel && !schemaValidator.call({ jsonModel }, yamlDoc.toJSON())) {
    schemaValidator.errors?.forEach((e: ErrorObject) => {
      let message;
      let severity: DiagnosticSeverity = DiagnosticSeverity.Error;

      if (e.keyword === "valid_store_warning") {
        severity = DiagnosticSeverity.Warning;
        const key = e.instancePath.substring(1).replace(/\//g, ".");
        diagnosticRange = getRangeFromToken(map.nodes.get(key), textDocument);
        message = "warning: " + e.message;
      } else if (e.keyword === "additionalProperties") {
        // If we've got invalid keys, mark them
        let key = e.params["additionalProperty"];
        if (e.instancePath) {
          const path = e.instancePath.substring(1).replace(/\//g, ".");
          key = path.concat(".", key);
        }
        diagnosticRange = getRangeFromToken(map.nodes.get(key), textDocument);
        message = key + " is not a recognized key.";
      } else if (e.keyword === "required" || e.keyword === "valid_tuple") {
        const key = e.instancePath.substring(1).split("/");

        let range;

        if (map.nodes.get(key.join("."))) {
          // If in map, use that range
          range = map.nodes.get(key.join("."));
        } else if (yamlDoc.getIn(key)) {
          // If found in the yaml doc
          range = (yamlDoc.getIn(key) as Node).range;
        } else {
          // If out of options, use parent
          range = map.nodes.get(key.slice(0, -1).join("."));
        }

        diagnosticRange = getRangeFromToken(range, textDocument);
        message = key.join(".") + " " + e.message;
      } else if (e.keyword === "type") {
        const key = e.instancePath.substring(1).split("/");
        diagnosticRange = getRangeFromToken(map.nodes.get(key.join(".")), textDocument);
        message = key.join(".") + " " + e.message;
      } else {
        // All other schema errors
        const key = e.instancePath.substring(1).replace(/\//g, ".");
        diagnosticRange = getRangeFromToken(map.nodes.get(key), textDocument);
        message = key + " " + e.message;
      }
      diagnostics.push({ message: message, range: diagnosticRange, severity, source: "OpenFGAYamlValidationError" });
    });
  }
  return diagnostics;
}

export class YAMLSourceMap {
  public nodes;

  constructor() {
    this.nodes = new Map<string, TokenRange>();
  }

  /* eslint-disable  @typescript-eslint/no-explicit-any */
  public doMap(node: any | null, path: string[] = []) {
    const localPath = [...path];

    if (node === null) {
      return;
    }

    if (isMap(node)) {
      for (const n of node.items) {
        this.doMap(n, localPath);
      }
      return;
    }

    if (isPair(node) && isScalar(node.key) && node.key.source) {
      localPath.push(node.key.source);
      this.doMap(node.key, localPath);

      if (isSeq(node.value)) {
        for (const n in node.value.items) {
          localPath.push(n);
          this.doMap(node.value.items[n], localPath);
          localPath.pop();
        }
      } else if (isMap(node.value)) {
        for (const n of node.value.items) {
          this.doMap(n, localPath);
        }
      }
      return;
    }

    if (isScalar(node) && node.source && node.range) {
      this.nodes.set(localPath.join("."), node.range);
      return;
    }
  }
}

// Exception for too many tuples, notifying validation is disabled
export function getTooManyTuplesException(range: TokenRange, textDocument: TextDocument): Diagnostic {
  return {
    message: "Tuple limit of 1,000 has been reached. Validation is disabled.",
    severity: DiagnosticSeverity.Warning,
    range: getRangeFromToken(range, textDocument),
  };
}

export type YamlFileRef = {
  path: string;
  start: number;
  end: number;
};

export type YamlRelationRef = {
  ownerType: string;
  relation: string;
  start: number;
  end: number;
};

export type YamlConditionRef = {
  condition: string;
  start: number;
  end: number;
};

export type YamlContextParamRef = {
  /** Relations that are queried with this context, when it does not belong to the condition of a tuple. */
  queries?: { type: string; relation: string }[];
  param: string;
  condition?: string;
  start: number;
  end: number;
};

export type YamlStoreInfo = {
  modelSlice?: { start: number; end: number };
  modelFile?: string;
  fileRefs: YamlFileRef[];
  relationRefs: YamlRelationRef[];
  conditionRefs: YamlConditionRef[];
  contextParamRefs: YamlContextParamRef[];
};

export type YamlTypeRef = {
  type: string;
  start: number;
  end: number;
};

// Symbols found in tuples and tests, including the ones Go to Definition does not offer (types and `type:id#relation`).
export type StoreSymbolRefs = {
  typeRefs: YamlTypeRef[];
  relationRefs: YamlRelationRef[];
  conditionRefs: YamlConditionRef[];
  contextParamRefs: YamlContextParamRef[];
};

export type StoreReferenceInfo = StoreSymbolRefs & { tupleFiles: string[] };

function getScalarSpan(node: unknown, text: string): { value: string; start: number; end: number } | undefined {
  if (!isScalar(node) || typeof node.value !== "string" || !node.value.length || !node.range) return undefined;
  let [start, end] = node.range;
  if (
    (node.type === Scalar.QUOTE_DOUBLE || node.type === Scalar.QUOTE_SINGLE) &&
    end - start >= 2 &&
    text.slice(start + 1, end - 1) === node.value
  ) {
    start += 1;
    end -= 1;
  } else if (node.type === Scalar.BLOCK_LITERAL || node.type === Scalar.BLOCK_FOLDED) {
    // The range starts at the header (`|-`), and the value on the next line.
    const valueStart = text.indexOf(node.value, text.indexOf("\n", start) + 1);
    if (valueStart > start && valueStart + node.value.length <= end) {
      start = valueStart;
      end = valueStart + node.value.length;
    }
  }
  if (start < 0 || start >= end || end > text.length) return undefined;
  return { value: node.value, start, end };
}

// Aliases (`*name`) can refer to any earlier part of a file. A wildcard such as `user:*` is not an alias.
const hasAlias = /(?:^|[\s,[{:])\*[^\s*"',\]}]/m;

// Replace aliases (`*name`) with the anchored node, and add the fields of merged maps (`<<: *name`). Nodes keep their own
// position, so the text at the anchor gets the meaning of every place that uses it. Returns the nodes that are shared.
function resolveAliases(doc: Document): Node[] {
  const anchors = new Map<string, Node>();
  const shared = new Set<Node>();
  const mergingMaps: YAMLMap[] = [];
  visit(doc, {
    Pair: (_, pair, path) => {
      const parent = path[path.length - 1];
      if (isScalar(pair.key) && pair.key.value === "<<" && isMap(parent)) mergingMaps.push(parent);
    },
    Value: (_, node) => {
      if (node.anchor) anchors.set(node.anchor, node);
    },
    Alias: (key, node, path) => {
      const target = anchors.get(node.source);
      const parent = path[path.length - 1];
      if (!target) return;
      shared.add(target);
      // Set the node here, because `visit` would continue with a returned one, and that could contain itself.
      if (isPair(parent)) {
        if (key === "key") parent.key = target;
        else parent.value = target;
      } else if ((isMap(parent) || isSeq(parent)) && typeof key === "number") {
        parent.items[key] = target as never;
      }
    },
  });
  for (const map of mergingMaps) {
    const merged = map.items.find(({ key }) => isScalar(key) && key.value === "<<")?.value;
    for (const source of isSeq(merged) ? merged.items : [merged]) {
      if (!isMap(source) || source === map) continue;
      for (const pair of [...source.items]) {
        if (!map.has(pair.key)) map.items.push(pair);
      }
    }
  }
  return [...shared];
}

/** Returns the parts of a YAML text that are also used in other places, through aliases. */
export function getAliasedSpans(text: string): { start: number; end: number }[] {
  if (!hasAlias.test(text)) return [];
  return resolveAliases(parseDocument(text)).flatMap(({ range }) =>
    range ? [{ start: range[0], end: range[1] }] : [],
  );
}

function getStringField(mapNode: unknown, field: string): string | undefined {
  if (!isMap(mapNode)) return undefined;
  const node = mapNode.get(field, true);
  return isScalar(node) && typeof node.value === "string" && node.value.length > 0 ? node.value : undefined;
}

function extractObjectType(objectValue: string | undefined): string | undefined {
  if (!objectValue) return undefined;
  const colon = objectValue.indexOf(":");
  return colon > 0 ? objectValue.slice(0, colon) : undefined;
}

function collectContextParamRefs(
  contextNode: unknown,
  condition: string | undefined,
  text: string,
  refs: YamlContextParamRef[],
): void {
  if (!isMap(contextNode)) return;
  for (const pair of contextNode.items) {
    const key = getScalarSpan(pair.key, text);
    if (!key) continue;
    refs.push({ param: key.value, condition, start: key.start, end: key.end });
  }
}

function collectTupleRefs(
  seqNode: unknown,
  text: string,
  relationRefs: YamlRelationRef[],
  conditionRefs: YamlConditionRef[],
  contextParamRefs: YamlContextParamRef[],
): void {
  if (!isSeq(seqNode)) return;
  for (const item of seqNode.items) {
    if (!isMap(item)) continue;
    const ownerType = extractObjectType(getStringField(item, "object"));
    if (ownerType) {
      const relation = getScalarSpan(item.get("relation", true), text);
      if (relation) {
        relationRefs.push({ ownerType, relation: relation.value, start: relation.start, end: relation.end });
      }
    }
    const conditionNode = item.get("condition", true);
    if (isMap(conditionNode)) {
      const condName = getScalarSpan(conditionNode.get("name", true), text);
      if (condName) {
        conditionRefs.push({ condition: condName.value, start: condName.start, end: condName.end });
        collectContextParamRefs(conditionNode.get("context", true), condName.value, text, contextParamRefs);
      }
    }
  }
}

// Collect the context of a test query, together with the relations that it asserts for `types`.
function collectQueryContextRefs(
  query: YAMLMap,
  types: (string | undefined)[],
  text: string,
  refs: YamlContextParamRef[],
): void {
  const relationRefs: YamlRelationRef[] = [];
  for (const type of new Set(types)) {
    collectAssertionRelationRefs(query.get("assertions", true), type, text, relationRefs);
  }
  const queries = relationRefs.map(({ ownerType, relation }) => ({ type: ownerType, relation }));
  const params: YamlContextParamRef[] = [];
  collectContextParamRefs(query.get("context", true), undefined, text, params);
  for (const param of params) refs.push({ ...param, queries });
}

function collectAssertionRelationRefs(
  assertionsNode: unknown,
  ownerType: string | undefined,
  text: string,
  refs: YamlRelationRef[],
): void {
  if (!ownerType || !isMap(assertionsNode)) return;
  for (const pair of assertionsNode.items) {
    const key = getScalarSpan(pair.key, text);
    if (!key) continue;
    refs.push({ ownerType, relation: key.value, start: key.start, end: key.end });
  }
}

function extractModelSlice(yamlDoc: Document, text: string): { start: number; end: number } | undefined {
  const modelNode = yamlDoc.get("model", true);
  if (!isScalar(modelNode) || (modelNode.type !== Scalar.BLOCK_LITERAL && modelNode.type !== Scalar.BLOCK_FOLDED)) {
    return undefined;
  }

  const srcToken = modelNode.srcToken;
  if (!srcToken || srcToken.type !== "block-scalar" || !modelNode.range) return undefined;

  const end = modelNode.range[1];
  const start = end - srcToken.source.length;
  if (start < 0 || start > end || end > text.length) return undefined;
  if (text.slice(start, end) !== srcToken.source) return undefined;

  return { start, end };
}

function collectFileRef(mapNode: unknown, field: string, text: string, refs: YamlFileRef[]): void {
  if (!isMap(mapNode)) return;
  const span = getScalarSpan(mapNode.get(field, true), text);
  if (span) {
    refs.push({ path: span.value, start: span.start, end: span.end });
  }
}

export function getYamlStoreInfo(text: string): YamlStoreInfo {
  const yamlDoc = parseDocument(text, { keepSourceTokens: true });
  if (hasAlias.test(text)) resolveAliases(yamlDoc);
  if (!isMap(yamlDoc.contents)) return { fileRefs: [], relationRefs: [], conditionRefs: [], contextParamRefs: [] };

  const modelSlice = extractModelSlice(yamlDoc, text);
  const modelFile = !yamlDoc.has("model") ? getStringField(yamlDoc.contents, "model_file") : undefined;
  const fileRefs: YamlFileRef[] = [];
  const relationRefs: YamlRelationRef[] = [];
  const conditionRefs: YamlConditionRef[] = [];
  const contextParamRefs: YamlContextParamRef[] = [];

  collectFileRef(yamlDoc.contents, "model_file", text, fileRefs);
  collectFileRef(yamlDoc.contents, "tuple_file", text, fileRefs);
  collectTupleRefs(yamlDoc.get("tuples", true), text, relationRefs, conditionRefs, contextParamRefs);

  const testsNode = yamlDoc.get("tests", true);
  if (isSeq(testsNode)) {
    for (const testItem of testsNode.items) {
      if (!isMap(testItem)) continue;

      collectFileRef(testItem, "tuple_file", text, fileRefs);
      collectTupleRefs(testItem.get("tuples", true), text, relationRefs, conditionRefs, contextParamRefs);

      const checks = testItem.get("check", true);
      if (isSeq(checks)) {
        for (const checkItem of checks.items) {
          if (!isMap(checkItem)) continue;
          const ownerType = extractObjectType(getStringField(checkItem, "object"));
          collectAssertionRelationRefs(checkItem.get("assertions", true), ownerType, text, relationRefs);
          const objects = getItems(checkItem.get("objects", true));
          const types = objects.map((node) => extractObjectType(getScalarSpan(node, text)?.value));
          collectQueryContextRefs(checkItem, [ownerType, ...types], text, contextParamRefs);
        }
      }

      const listObjects = testItem.get("list_objects", true);
      if (isSeq(listObjects)) {
        for (const listObjItem of listObjects.items) {
          if (!isMap(listObjItem)) continue;
          const ownerType = getStringField(listObjItem, "type");
          collectAssertionRelationRefs(listObjItem.get("assertions", true), ownerType, text, relationRefs);
          collectQueryContextRefs(listObjItem, [ownerType], text, contextParamRefs);
        }
      }

      const listUsers = testItem.get("list_users", true);
      if (isSeq(listUsers)) {
        for (const listUserItem of listUsers.items) {
          if (!isMap(listUserItem)) continue;
          const ownerType = extractObjectType(getStringField(listUserItem, "object"));
          collectAssertionRelationRefs(listUserItem.get("assertions", true), ownerType, text, relationRefs);
          collectQueryContextRefs(listUserItem, [ownerType], text, contextParamRefs);
        }
      }
    }
  }

  return { modelSlice, modelFile, fileRefs, relationRefs, conditionRefs, contextParamRefs };
}

function createStoreSymbolRefs(): StoreSymbolRefs {
  return { typeRefs: [], relationRefs: [], conditionRefs: [], contextParamRefs: [] };
}

// Collect the type and userset relation of `type:id`, `type:*`, and `type:id#relation`. `toOffset` maps an index in
// `value` to its document offset.
function collectEntityRefs(value: string, toOffset: (index: number) => number, refs: StoreSymbolRefs): void {
  const colon = value.indexOf(":");
  if (colon <= 0) return;
  const type = value.slice(0, colon);
  refs.typeRefs.push({ type, start: toOffset(0), end: toOffset(colon - 1) + 1 });
  const hash = value.indexOf("#", colon);
  if (hash < 0 || hash === value.length - 1) return;
  refs.relationRefs.push({
    ownerType: type,
    relation: value.slice(hash + 1),
    start: toOffset(hash + 1),
    end: toOffset(value.length - 1) + 1,
  });
}

function getItems(node: unknown): unknown[] {
  return isSeq(node) ? node.items : [];
}

function collectEntityNodes(nodes: unknown[], text: string, refs: StoreSymbolRefs): void {
  for (const node of nodes) {
    const span = getScalarSpan(node, text);
    if (!span) continue;
    const source = text.slice(span.start, span.end);
    if (source === span.value) {
      collectEntityRefs(span.value, (index) => span.start + index, refs);
      continue;
    }
    // The source has escapes, which are usually in the ID. The type and the relation around it can still be located.
    const quoteLength = /^["']/.test(source) ? 1 : 0;
    const start = span.start + quoteLength;
    const end = span.end - quoteLength;
    const content = text.slice(start, end);
    const prefix = /^[^:]+:/.exec(span.value)?.[0];
    if (!prefix) continue;
    const relation = /^[^#]*(#.+)$/s.exec(span.value.slice(prefix.length))?.[1] ?? "";
    const value = prefix + relation;
    const isTypeEscaped = !content.startsWith(prefix);
    const isRelationEscaped = !content.endsWith(relation);
    const entityRefs = createStoreSymbolRefs();
    collectEntityRefs(
      value,
      (index) => (index < prefix.length ? start + index : end - (value.length - index)),
      entityRefs,
    );
    // A name with escapes has no exact position, so the whole value stands for it.
    const whole = { start: span.start, end: span.end };
    refs.typeRefs.push(...entityRefs.typeRefs.map((ref) => (isTypeEscaped ? { ...ref, ...whole } : ref)));
    refs.relationRefs.push(...entityRefs.relationRefs.map((ref) => (isRelationEscaped ? { ...ref, ...whole } : ref)));
  }
}

function collectTypeNode(node: unknown, text: string, refs: StoreSymbolRefs): string | undefined {
  const span = getScalarSpan(node, text);
  if (span) refs.typeRefs.push({ type: span.value, start: span.start, end: span.end });
  return span?.value;
}

function collectTupleEntityRefs(tuples: unknown, text: string, refs: StoreSymbolRefs): void {
  for (const tuple of getItems(tuples)) {
    if (isMap(tuple)) collectEntityNodes([tuple.get("user", true), tuple.get("object", true)], text, refs);
  }
}

/** Collects every type, relation, condition, and context parameter used by a store file, plus its tuple files. */
export function getStoreReferenceInfo(text: string, storeInfo: YamlStoreInfo): StoreReferenceInfo {
  const refs: StoreSymbolRefs = {
    typeRefs: [],
    relationRefs: [...storeInfo.relationRefs],
    conditionRefs: storeInfo.conditionRefs,
    contextParamRefs: storeInfo.contextParamRefs,
  };
  const tupleFiles = new Set<string>();
  const yamlDoc = parseDocument(text);
  if (hasAlias.test(text)) resolveAliases(yamlDoc);
  if (!isMap(yamlDoc.contents)) return { ...refs, tupleFiles: [] };

  const addTupleFile = (path: string | undefined) => {
    if (path) tupleFiles.add(path);
  };
  addTupleFile(getStringField(yamlDoc.contents, "tuple_file"));
  for (const item of getItems(yamlDoc.get("tuple_files", true))) addTupleFile(getScalarSpan(item, text)?.value);
  collectTupleEntityRefs(yamlDoc.get("tuples", true), text, refs);

  for (const test of getItems(yamlDoc.get("tests", true))) {
    if (!isMap(test)) continue;
    addTupleFile(getStringField(test, "tuple_file"));
    collectTupleEntityRefs(test.get("tuples", true), text, refs);

    for (const check of getItems(test.get("check", true))) {
      if (!isMap(check)) continue;
      const objects = getItems(check.get("objects", true));
      collectEntityNodes(
        [check.get("user", true), ...getItems(check.get("users", true)), check.get("object", true), ...objects],
        text,
        refs,
      );
      // Assertions of grouped `objects` apply to the relation of every listed type.
      const objectTypes = new Set(objects.map((node) => extractObjectType(getScalarSpan(node, text)?.value)));
      for (const type of objectTypes) {
        collectAssertionRelationRefs(check.get("assertions", true), type, text, refs.relationRefs);
      }
    }

    for (const listObjects of getItems(test.get("list_objects", true))) {
      if (!isMap(listObjects)) continue;
      collectEntityNodes([listObjects.get("user", true)], text, refs);
      collectTypeNode(listObjects.get("type", true), text, refs);
      const assertions = listObjects.get("assertions", true);
      for (const pair of isMap(assertions) ? assertions.items : []) {
        collectEntityNodes(getItems(pair.value), text, refs);
      }
    }

    for (const listUsers of getItems(test.get("list_users", true))) {
      if (!isMap(listUsers)) continue;
      collectEntityNodes([listUsers.get("object", true)], text, refs);
      for (const filter of getItems(listUsers.get("user_filter", true))) {
        if (!isMap(filter)) continue;
        const ownerType = collectTypeNode(filter.get("type", true), text, refs);
        const relation = getScalarSpan(filter.get("relation", true), text);
        if (ownerType && relation) {
          refs.relationRefs.push({ ownerType, relation: relation.value, start: relation.start, end: relation.end });
        }
      }
      const assertions = listUsers.get("assertions", true);
      for (const pair of isMap(assertions) ? assertions.items : []) {
        if (isMap(pair.value)) collectEntityNodes(getItems(pair.value.get("users", true)), text, refs);
      }
    }
  }
  return { ...refs, tupleFiles: [...tupleFiles] };
}

type CsvCell = { value: string; offsets: number[] };

// Parse CSV into cells that remember the source offset of each character, so quoted cells still map to exact ranges.
function* parseCsvRows(text: string): Generator<CsvCell[]> {
  let row: CsvCell[] = [];
  let cell: CsvCell = { value: "", offsets: [] };
  let inQuotes = false;

  const endCell = () => {
    const leading = cell.value.length - cell.value.trimStart().length;
    const value = cell.value.trim();
    row.push({ value, offsets: cell.offsets.slice(leading, leading + value.length) });
    cell = { value: "", offsets: [] };
  };
  const endRow = () => {
    endCell();
    const cells = row;
    row = [];
    return cells.some(({ value }) => value) ? [cells] : [];
  };

  for (let i = 0; i < text.length; i++) {
    const char = text[i];
    if (char === '"') {
      if (!inQuotes || text[i + 1] !== '"') {
        inQuotes = !inQuotes;
        continue;
      }
      i++;
    } else if (!inQuotes && char === ",") {
      endCell();
      continue;
    } else if (!inQuotes && (char === "\n" || char === "\r")) {
      yield* endRow();
      continue;
    }
    cell.value += char;
    cell.offsets.push(i);
  }
  yield* endRow();
}

async function getCsvTupleRefs(text: string, pause: () => Promise<void>): Promise<StoreSymbolRefs> {
  const refs = createStoreSymbolRefs();
  let columns: Map<string, number> | undefined;

  for (const row of parseCsvRows(text)) {
    if (!columns) {
      columns = new Map(row.map(({ value }, index) => [value.toLowerCase(), index]));
      continue;
    }
    await pause();
    const columnIndexes = columns;
    const getCell = (column: string): CsvCell | undefined => {
      const cell = row[columnIndexes.get(column) ?? -1];
      return cell?.value ? cell : undefined;
    };
    const span = ({ offsets }: CsvCell) => ({ start: offsets[0], end: offsets[offsets.length - 1] + 1 });

    for (const column of ["user", "object"]) {
      const cell = getCell(column);
      if (cell) collectEntityRefs(cell.value, (index) => cell.offsets[index], refs);
    }
    const userType = getCell("user_type");
    const objectType = getCell("object_type");
    for (const cell of [userType, objectType]) {
      if (cell) refs.typeRefs.push({ type: cell.value, ...span(cell) });
    }
    const userRelation = getCell("user_relation");
    if (userType && userRelation) {
      refs.relationRefs.push({ ownerType: userType.value, relation: userRelation.value, ...span(userRelation) });
    }
    const relation = getCell("relation");
    const ownerType = objectType?.value ?? extractObjectType(getCell("object")?.value);
    if (ownerType && relation) {
      refs.relationRefs.push({ ownerType, relation: relation.value, ...span(relation) });
    }

    const condition = getCell("condition_name");
    if (!condition) continue;
    refs.conditionRefs.push({ condition: condition.value, ...span(condition) });
    const context = getCell("condition_context");
    if (!context) continue;
    const params: YamlContextParamRef[] = [];
    collectContextParamRefs(parseDocument(context.value).contents, condition.value, context.value, params);
    for (const param of params) {
      refs.contextParamRefs.push({
        ...param,
        start: context.offsets[param.start],
        end: context.offsets[param.end - 1] + 1,
      });
    }
  }
  return refs;
}

type TupleChunk = { source: string; offset: number };

const tuplesPerChunk = 50;

// Split a tuple file into small lists of tuples, because the YAML parser is slow and cannot be interrupted. `offset` is
// the position of `source` in the file. Chunks are found one at a time, so that the caller can pause between them. A
// file with an unexpected layout is returned whole.
function* getTupleChunks(path: string, text: string): Generator<TupleChunk> {
  if (/\.jsonl$/i.test(path)) {
    // Each line is a tuple, while the other formats hold a list of them.
    for (const line of text.matchAll(/[^\r\n]+/g)) yield { source: `[${line[0]}]`, offset: line.index - 1 };
  } else if (/\.json$/i.test(path) && /^\s*\[/.test(text)) {
    yield* getJsonTupleChunks(text);
  } else if (
    !/\.json$/i.test(path) &&
    !hasAlias.test(text) &&
    /^\uFEFF?(?:(?:---)?[ \t]*(?:#.*)?\r?\n)*-\s/.test(text)
  ) {
    yield* getYamlTupleChunks(text);
  } else {
    yield { source: text, offset: 0 };
  }
}

function* getJsonTupleChunks(text: string): Generator<TupleChunk> {
  let start = text.indexOf("[") + 1;
  let depth = 0;
  let count = 0;
  const chunk = (end?: number) => ({ source: `[${text.slice(start, end)}]`, offset: start - 1 });

  for (const { 0: token, index } of text.matchAll(/"[^"\\]*(?:\\[^][^"\\]*)*"|[[\]{},]/g)) {
    if (token === "[" || token === "{") {
      depth++;
    } else if (token === "]" || token === "}") {
      if (--depth > 0) continue;
      yield chunk(index);
      return;
    } else if (token === "," && depth === 1 && ++count === tuplesPerChunk) {
      yield chunk(index);
      start = index + 1;
      count = 0;
    }
  }
  // The list is not closed, for example because it is being edited.
  yield chunk();
}

function* getYamlTupleChunks(text: string): Generator<TupleChunk> {
  let start: number | undefined;
  let end = text.length;
  let count = 0;
  // Nothing inside an item can start at the first column, so each dash there starts a tuple.
  for (const { 0: token, index } of text.matchAll(/(?<=^\uFEFF?)(?:-(?=\s)|(?:---|\.\.\.)(?=\s|$))/gm)) {
    if (token !== "-") {
      if (start === undefined) continue;
      // Only the first document of the file holds tuples.
      end = index;
      break;
    }
    start ??= index;
    if (count++ < tuplesPerChunk) continue;
    yield { source: text.slice(start, index), offset: start };
    start = index;
    count = 1;
  }
  if (start !== undefined) yield { source: text.slice(start, end), offset: start };
}

/**
 * Collects the symbols used by an external tuple file, using the same formats as the FGA CLI. `pause` is called
 * regularly, so that a large file does not block other requests.
 */
export async function getTupleFileRefs(
  path: string,
  text: string,
  pause: () => Promise<void>,
): Promise<StoreSymbolRefs> {
  if (/\.csv$/i.test(path)) return getCsvTupleRefs(text, pause);
  const refs = createStoreSymbolRefs();
  if (!/\.(?:json|jsonl|ya?ml)$/i.test(path)) return refs;

  for (const { source, offset } of getTupleChunks(path, text)) {
    await pause();
    const chunkRefs = createStoreSymbolRefs();
    const tupleDoc = parseDocument(source);
    if (hasAlias.test(source)) resolveAliases(tupleDoc);
    const tuples = tupleDoc.contents;
    collectTupleRefs(tuples, source, chunkRefs.relationRefs, chunkRefs.conditionRefs, chunkRefs.contextParamRefs);
    collectTupleEntityRefs(tuples, source, chunkRefs);

    const addTo = <T extends { start: number; end: number }>(target: T[], items: T[]) => {
      for (const item of items) target.push({ ...item, start: item.start + offset, end: item.end + offset });
    };
    addTo(refs.typeRefs, chunkRefs.typeRefs);
    addTo(refs.relationRefs, chunkRefs.relationRefs);
    addTo(refs.conditionRefs, chunkRefs.conditionRefs);
    addTo(refs.contextParamRefs, chunkRefs.contextParamRefs);
  }
  return refs;
}

export function getModFileEntries(text: string): YamlFileRef[] {
  const modDoc = parseDocument(text);
  if (!isMap(modDoc.contents)) return [];
  const contents = modDoc.get("contents", true);
  if (!isSeq(contents)) return [];
  const entries: YamlFileRef[] = [];
  for (const item of contents.items) {
    const span = getScalarSpan(item, text);
    if (span) {
      entries.push({ path: span.value, start: span.start, end: span.end });
    }
  }
  return entries;
}

export function getModFileContents(text: string): string[] {
  return getModFileEntries(text).map((entry) => entry.path);
}

export function getRangeFromToken(range: TokenRange | undefined | null, textDocument: TextDocument): Range {
  let start = { line: 0, character: 0 };
  let end = { line: 0, character: 0 };
  if (range) {
    start = textDocument.positionAt(range?.[0]);
    end = textDocument.positionAt(range?.[1]);
  }
  return { start, end };
}
