import { Position, Range } from "vscode-languageserver";
import { isInLineComment, stripLineComment } from "./model-index";

export interface YamlTupleEntry {
  user?: string;
  relation?: string;
  object?: string;
}

export interface InlineModelBlock {
  startLine: number;
  endLine: number;
  indent: number;
  text: string;
}

export interface MapKeyFrame {
  kind: "map-key";
  key: string;
  indent: number;
  line: number;
  fields: Map<string, string>;
}

export interface SeqItemFrame {
  kind: "seq-item";
  dashIndent: number;
  itemIndent: number;
  line: number;
  fields: Map<string, string>;
}

export type StackFrame = MapKeyFrame | SeqItemFrame;

export interface YamlCursorContext {
  kind: "key" | "value" | "seq-value";
  /** Ancestor path where sequence items are represented as `[]`. */
  path: string[];
  /** Current mapping key (when `kind === "value"`). */
  key?: string;
  /** Partial text typed at cursor (unquoted for values). */
  prefix: string;
  /** Raw character length of the value/key prefix before cursor (for `textEdit`). */
  rawPrefixLength: number;
  /** Complete key/scalar-content range, including token text after the cursor. */
  replacementRange: Range;
  /** Sibling fields of the enclosing mapping (both above and below cursor). */
  siblingFields: Map<string, string>;
  /** Ancestor frames from root to immediate parent. */
  frames: StackFrame[];
  /** True if text after cursor on the same line already starts with `:`. */
  hasColonAfterCursor: boolean;
}

const YAML_KV_LINE = /^(\s*)([A-Za-z0-9_-]+)\s*:(?:\s+(.*)|\s*)$/;
const YAML_KV_INLINE = /^([A-Za-z0-9_-]+)\s*:(?:\s+(.*)|\s*)$/;

export function unquoteYamlScalar(raw: string): string {
  const trimmed = raw.trim();
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"') && trimmed.length >= 2) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'") && trimmed.length >= 2)
  ) {
    return trimmed.slice(1, -1);
  }
  return trimmed;
}

export function stackToPath(frames: StackFrame[]): string[] {
  return frames.map((f) => (f.kind === "seq-item" ? "[]" : f.key));
}

function popFramesForMapKey(stack: StackFrame[], indent: number): void {
  while (stack.length > 0) {
    const top = stack[stack.length - 1];
    if (top.kind === "map-key" && top.indent >= indent) {
      stack.pop();
    } else if (top.kind === "seq-item" && top.itemIndent > indent) {
      stack.pop();
    } else {
      break;
    }
  }
}

function popFramesForSeqDash(stack: StackFrame[], dashIndent: number): void {
  while (stack.length > 0) {
    const top = stack[stack.length - 1];
    if (top.kind === "seq-item" && top.dashIndent >= dashIndent) {
      stack.pop();
    } else if (top.kind === "map-key" && top.indent > dashIndent) {
      stack.pop();
    } else {
      break;
    }
  }
}

export function isSequenceOfMappingsPath(path: string[]): boolean {
  if (path.length === 1) {
    return path[0] === "tuples" || path[0] === "tests";
  }
  if (path.length === 3 && path[0] === "tests" && path[1] === "[]") {
    return path[2] === "tuples" || path[2] === "check" || path[2] === "list_objects" || path[2] === "list_users";
  }
  if (
    path.length === 5 &&
    path[0] === "tests" &&
    path[1] === "[]" &&
    path[2] === "list_users" &&
    path[3] === "[]" &&
    path[4] === "user_filter"
  ) {
    return true;
  }
  return false;
}

/**
 * Finds the top-level inline `model: |` (or `>`) block scalar in a `.fga.yaml` document,
 * resilient to syntax errors elsewhere in the YAML file.
 */
export function findInlineModelBlock(text: string): InlineModelBlock | undefined {
  const lines = text.split(/\r\n?|\n/);
  for (let i = 0; i < lines.length; i++) {
    const code = stripLineComment(lines[i], "dsl").trimEnd();
    if (/^model\s*:\s*[|>][+-]?\d*\s*$/.test(code)) {
      const startLine = i + 1;
      let indent: number | undefined;
      let endLine = i;

      for (let j = startLine; j < lines.length; j++) {
        const line = lines[j];
        if (!line.trim()) {
          endLine = j;
          continue;
        }
        const leading = /^(\s*)/.exec(line)?.[1].length ?? 0;
        if (leading === 0) {
          break;
        }
        if (indent === undefined) {
          indent = leading;
        } else if (leading < indent) {
          break;
        }
        endLine = j;
      }

      const blockIndent = indent ?? 2;
      const dslLines: string[] = [];
      for (let j = startLine; j <= endLine; j++) {
        const line = lines[j];
        dslLines.push(line.length >= blockIndent ? line.slice(blockIndent) : "");
      }

      return {
        startLine,
        endLine,
        indent: blockIndent,
        text: dslLines.join("\n"),
      };
    }
  }
  return undefined;
}

/**
 * Extracts the top-level `model_file:` path without requiring the whole YAML document to parse.
 */
export function extractModelFilePath(text: string): string | undefined {
  const lines = text.split(/\r\n?|\n/);
  for (const rawLine of lines) {
    const code = stripLineComment(rawLine, "dsl").trimEnd();
    const match = /^model_file\s*:\s*(.+)$/.exec(code);
    if (match) {
      const value = unquoteYamlScalar(match[1]);
      if (value) {
        return value;
      }
    }
  }
  return undefined;
}

interface StackStepResult {
  key?: string;
  value?: string;
}

/**
 * Advances the indentation stack by one non-empty, non-comment YAML line.
 * Shared by context resolution, visible-tuple collection, and scoped `tuple_file` extraction.
 */
export function advanceYamlStack(
  stack: StackFrame[],
  rootFields: Map<string, string>,
  code: string,
  lineIndex: number,
): StackStepResult | undefined {
  const recordFieldOnParent = (key: string, value: string) => {
    const parent = stack[stack.length - 1];
    if (parent) {
      parent.fields.set(key, value);
    } else {
      rootFields.set(key, value);
    }
  };

  // Sequence item line: `- ...`
  const seqMatch = /^(\s*)(-\s+)(.*)$/.exec(code);
  if (seqMatch) {
    const dashIndent = seqMatch[1].length;
    const itemIndent = dashIndent + seqMatch[2].length;
    const rest = seqMatch[3];
    popFramesForSeqDash(stack, dashIndent);
    const parentIsMappingSeq = isSequenceOfMappingsPath(stackToPath(stack));
    const itemFrame: SeqItemFrame = {
      kind: "seq-item",
      dashIndent,
      itemIndent,
      line: lineIndex,
      fields: new Map(),
    };
    stack.push(itemFrame);

    if (parentIsMappingSeq) {
      const kvMatch = YAML_KV_INLINE.exec(rest);
      if (kvMatch) {
        const key = kvMatch[1];
        const value = unquoteYamlScalar(kvMatch[2] ?? "");
        itemFrame.fields.set(key, value);
        if (!value || /^[|>][+-]?\d*$/.test(value)) {
          stack.push({ kind: "map-key", key, indent: itemIndent, line: lineIndex, fields: new Map() });
        }
        return { key, value };
      }
    }
    return undefined;
  }

  // Bare `-` on a line
  const bareDash = /^(\s*)-\s*$/.exec(code);
  if (bareDash) {
    const dashIndent = bareDash[1].length;
    popFramesForSeqDash(stack, dashIndent);
    stack.push({
      kind: "seq-item",
      dashIndent,
      itemIndent: dashIndent + 2,
      line: lineIndex,
      fields: new Map(),
    });
    return undefined;
  }

  // Regular mapping entry: `key: value` or `key:`
  const kvMatch = YAML_KV_LINE.exec(code);
  if (kvMatch) {
    const indent = kvMatch[1].length;
    const key = kvMatch[2];
    const value = unquoteYamlScalar(kvMatch[3] ?? "");
    popFramesForMapKey(stack, indent);
    recordFieldOnParent(key, value);
    if (!value || /^[|>][+-]?\d*$/.test(value)) {
      stack.push({ kind: "map-key", key, indent, line: lineIndex, fields: new Map() });
    }
    return { key, value };
  }

  return undefined;
}

/**
 * Extracts `tuple_file:` paths visible at `positionLine` (root `tuple_file:` plus only the enclosing test's `tuple_file:`).
 */
export function extractVisibleTupleFilePaths(text: string, positionLine: number): string[] {
  const lines = text.split(/\r\n?|\n/);
  const inlineModel = findInlineModelBlock(text);
  const stack: StackFrame[] = [];
  const rootFields = new Map<string, string>();
  const rootTupleFiles: string[] = [];
  const testTupleFiles = new Map<number, string[]>();
  let enclosingTestStartLine: number | undefined;

  for (let i = 0; i < lines.length; i++) {
    if (inlineModel && i >= inlineModel.startLine && i <= inlineModel.endLine) {
      continue;
    }
    const code = stripLineComment(lines[i], "dsl").trimEnd();
    const trimmed = code.trim();
    if (!trimmed || trimmed === "---" || trimmed === "...") {
      if (
        i === positionLine &&
        stack[0]?.kind === "map-key" &&
        stack[0].key === "tests" &&
        stack[1]?.kind === "seq-item"
      ) {
        enclosingTestStartLine = stack[1].line;
      }
      continue;
    }

    const step = advanceYamlStack(stack, rootFields, code, i);
    if (
      i === positionLine &&
      stack[0]?.kind === "map-key" &&
      stack[0].key === "tests" &&
      stack[1]?.kind === "seq-item"
    ) {
      enclosingTestStartLine = stack[1].line;
    }
    if (step?.key === "tuple_file" && step.value) {
      const path = stackToPath(stack);
      if (path.length === 0) {
        if (!rootTupleFiles.includes(step.value)) {
          rootTupleFiles.push(step.value);
        }
      } else if (path.length === 2 && path[0] === "tests" && path[1] === "[]" && stack[1]?.kind === "seq-item") {
        const testLine = stack[1].line;
        const list = testTupleFiles.get(testLine) ?? [];
        if (!list.includes(step.value)) {
          list.push(step.value);
          testTupleFiles.set(testLine, list);
        }
      }
    }
  }

  const result = [...rootTupleFiles];
  if (enclosingTestStartLine !== undefined) {
    for (const file of testTupleFiles.get(enclosingTestStartLine) ?? []) {
      if (!result.includes(file)) {
        result.push(file);
      }
    }
  }
  return result;
}

function parseCsvRow(line: string): string[] {
  const fields: string[] = [];
  let current = "";
  let inQuotes = false;

  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (inQuotes) {
      if (ch === '"') {
        if (line[i + 1] === '"') {
          current += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        current += ch;
      }
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === ",") {
      fields.push(current.trim());
      current = "";
    } else {
      current += ch;
    }
  }
  fields.push(current.trim());
  return fields;
}

/**
 * Parses OpenFGA CSV tuple files (both the CLI 6/8-column `user_type,user_id,user_relation,relation,object_type,object_id`
 * format and the 3-column `user,relation,object` format).
 */
export function parseCsvTuples(contents: string, limit = 1000): YamlTupleEntry[] {
  const lines = contents.split(/\r\n?|\n/).filter((l) => l.trim().length > 0);
  if (lines.length < 2) {
    return [];
  }

  const headers = parseCsvRow(lines[0]).map((h) => h.toLowerCase());
  const col = (name: string) => headers.indexOf(name);

  const userTypeIdx = col("user_type");
  const userIdIdx = col("user_id");
  const userRelIdx = col("user_relation");
  const userIdx = col("user");
  const relIdx = col("relation");
  const objTypeIdx = col("object_type");
  const objIdIdx = col("object_id");
  const objIdx = col("object");

  const hasSplitCols = userTypeIdx >= 0 && userIdIdx >= 0 && objTypeIdx >= 0 && objIdIdx >= 0;
  const hasCombinedCols = userIdx >= 0 && objIdx >= 0;
  if (!hasSplitCols && !hasCombinedCols) {
    return [];
  }

  const tuples: YamlTupleEntry[] = [];
  for (let i = 1; i < lines.length && tuples.length < limit; i++) {
    const row = parseCsvRow(lines[i]);
    let user: string | undefined;
    let object: string | undefined;
    const relation = relIdx >= 0 ? row[relIdx] || undefined : undefined;

    if (hasSplitCols) {
      const ut = row[userTypeIdx];
      const uid = row[userIdIdx];
      const urel = userRelIdx >= 0 ? row[userRelIdx] : "";
      if (ut && uid) {
        user = urel ? `${ut}:${uid}#${urel}` : `${ut}:${uid}`;
      }
      const ot = row[objTypeIdx];
      const oid = row[objIdIdx];
      if (ot && oid) {
        object = `${ot}:${oid}`;
      }
    } else {
      user = row[userIdx] || undefined;
      object = row[objIdx] || undefined;
    }

    if (user || object) {
      tuples.push({ user, relation, object });
    }
  }

  return tuples;
}

function collectForwardSiblingFields(
  lines: string[],
  startLine: number,
  targetIndent: number,
  stopDashIndent: number | undefined,
  fields: Map<string, string>,
): void {
  for (let i = startLine; i < lines.length; i++) {
    const code = stripLineComment(lines[i], "dsl").trimEnd();
    if (!code.trim() || code.trim() === "---") {
      continue;
    }
    const leading = /^(\s*)/.exec(code)?.[1].length ?? 0;
    if (leading < targetIndent) {
      break;
    }
    if (stopDashIndent !== undefined && leading === stopDashIndent && /^\s*-\s/.test(code)) {
      break;
    }
    if (leading === targetIndent) {
      const kv = YAML_KV_LINE.exec(code);
      if (kv && !fields.has(kv[2])) {
        fields.set(kv[2], unquoteYamlScalar(kv[3] ?? ""));
      }
    }
  }
}

interface ScalarCursorInfo {
  prefix: string;
  range: Range;
}

function scalarCursorInfo(fullLine: string, position: Position, valueMarker: number): ScalarCursorInfo {
  let start = valueMarker;
  while (start < fullLine.length && /\s/.test(fullLine[start])) start++;

  let end = fullLine.length;
  let inSingle = false;
  let inDouble = false;
  let escaped = false;
  let quote: '"' | "'" | undefined;

  if (fullLine[start] === '"' || fullLine[start] === "'") {
    quote = fullLine[start] as '"' | "'";
    start++;
    for (let i = start; i < fullLine.length; i++) {
      const ch = fullLine[i];
      if (escaped) {
        escaped = false;
        continue;
      }
      if (ch === "\\") {
        escaped = true;
      } else if (ch === quote) {
        end = i;
        break;
      }
    }
  } else {
    for (let i = start; i < fullLine.length; i++) {
      const ch = fullLine[i];
      if (escaped) {
        escaped = false;
        continue;
      }
      if (ch === "\\" && (inSingle || inDouble)) {
        escaped = true;
      } else if (ch === "'" && !inDouble) {
        inSingle = !inSingle;
      } else if (ch === '"' && !inSingle) {
        inDouble = !inDouble;
      } else if (ch === "#" && !inSingle && !inDouble && (i === 0 || /\s/.test(fullLine[i - 1]))) {
        end = i;
        break;
      }
    }
    while (end > start && /\s/.test(fullLine[end - 1])) end--;
  }

  const cursorOffset = Math.max(start, Math.min(position.character, end));
  return {
    prefix: fullLine.slice(start, cursorOffset),
    range: Range.create(position.line, start, position.line, end),
  };
}

function keyCursorInfo(fullLine: string, position: Position, keyStart: number, keyLength: number): ScalarCursorInfo {
  let end = keyStart + keyLength;
  while (end < fullLine.length && /[A-Za-z0-9_-]/.test(fullLine[end])) end++;
  const cursorOffset = Math.max(keyStart, Math.min(position.character, end));
  return {
    prefix: fullLine.slice(keyStart, cursorOffset),
    range: Range.create(position.line, keyStart, position.line, end),
  };
}

export function buildYamlCursorContext(
  lines: string[],
  position: Position,
  inlineModel: InlineModelBlock | undefined,
): YamlCursorContext | undefined {
  const stack: StackFrame[] = [];
  const rootFields = new Map<string, string>();

  for (let i = 0; i < position.line; i++) {
    if (inlineModel && i >= inlineModel.startLine && i <= inlineModel.endLine) {
      continue;
    }
    const code = stripLineComment(lines[i], "dsl").trimEnd();
    const trimmed = code.trim();
    if (!trimmed || trimmed === "---" || trimmed === "...") {
      continue;
    }

    advanceYamlStack(stack, rootFields, code, i);
  }

  // Analyze cursor line
  const fullLine = lines[position.line];
  const lineBeforeCursor = fullLine.slice(0, position.character);
  const lineAfterCursor = fullLine.slice(position.character);
  if (isInLineComment(lineBeforeCursor, "dsl")) {
    return undefined;
  }

  const hasColonAfterCursor = /^\s*:/.test(lineAfterCursor) || /^[A-Za-z0-9_-]*\s*:/.test(lineAfterCursor);

  // Case 1: Sequence item with key + value on cursor line (`  - user: user:an|`)
  const seqKvValueMatch = /^(\s*)(-\s+)([A-Za-z0-9_-]+):\s+(.*)$/.exec(lineBeforeCursor);
  if (seqKvValueMatch) {
    const dashIndent = seqKvValueMatch[1].length;
    const itemIndent = dashIndent + seqKvValueMatch[2].length;
    const key = seqKvValueMatch[3];
    popFramesForSeqDash(stack, dashIndent);
    const siblingFields = new Map<string, string>();
    collectForwardSiblingFields(lines, position.line + 1, itemIndent, dashIndent, siblingFields);
    const itemFrame: SeqItemFrame = {
      kind: "seq-item",
      dashIndent,
      itemIndent,
      line: position.line,
      fields: siblingFields,
    };
    const frames = [...stack, itemFrame];
    const keyStart = seqKvValueMatch[1].length + seqKvValueMatch[2].length;
    const colon = fullLine.indexOf(":", keyStart + key.length);
    const scalar = scalarCursorInfo(fullLine, position, colon + 1);
    return {
      kind: "value",
      path: stackToPath(frames),
      key,
      prefix: scalar.prefix,
      rawPrefixLength: scalar.prefix.length,
      replacementRange: scalar.range,
      siblingFields,
      frames,
      hasColonAfterCursor,
    };
  }

  // Case 2: Regular mapping key + value (`    relation: ow|`)
  const kvValueMatch = /^(\s*)([A-Za-z0-9_-]+):\s+(.*)$/.exec(lineBeforeCursor);
  if (kvValueMatch) {
    const indent = kvValueMatch[1].length;
    const key = kvValueMatch[2];
    popFramesForMapKey(stack, indent);
    const parent = stack[stack.length - 1];
    const siblingFields = new Map<string, string>(parent ? parent.fields : rootFields);
    const stopDash = parent?.kind === "seq-item" ? parent.dashIndent : undefined;
    collectForwardSiblingFields(lines, position.line + 1, indent, stopDash, siblingFields);
    const keyStart = kvValueMatch[1].length;
    const colon = fullLine.indexOf(":", keyStart + key.length);
    const scalar = scalarCursorInfo(fullLine, position, colon + 1);
    return {
      kind: "value",
      path: stackToPath(stack),
      key,
      prefix: scalar.prefix,
      rawPrefixLength: scalar.prefix.length,
      replacementRange: scalar.range,
      siblingFields,
      frames: [...stack],
      hasColonAfterCursor,
    };
  }

  // Case 3: Sequence item (`  - ` or `  - fol|` or `  - folder:|` or `  - group:eng#|`)
  const seqItemMatch = /^(\s*)(-\s+)(.*)$/.exec(lineBeforeCursor);
  if (seqItemMatch) {
    const dashIndent = seqItemMatch[1].length;
    const itemIndent = dashIndent + seqItemMatch[2].length;
    const rawPrefix = seqItemMatch[3];
    popFramesForSeqDash(stack, dashIndent);
    const parentPath = stackToPath(stack);

    if (isSequenceOfMappingsPath(parentPath)) {
      const fullRest = fullLine.slice(seqItemMatch[1].length + seqItemMatch[2].length);
      const fullKeyMatch = /^([A-Za-z0-9_-]*)/.exec(fullRest);
      const hasColon = /^\s*([A-Za-z0-9_-]+)\s*:/.test(fullRest);
      if (rawPrefix.includes(":") || (hasColon && fullLine.indexOf(":", position.character) < 0)) {
        return undefined;
      }
      const siblingFields = new Map<string, string>();
      collectForwardSiblingFields(lines, position.line + 1, itemIndent, dashIndent, siblingFields);
      const itemFrame: SeqItemFrame = {
        kind: "seq-item",
        dashIndent,
        itemIndent,
        line: position.line,
        fields: siblingFields,
      };
      const frames = [...stack, itemFrame];
      const keyStart = seqItemMatch[1].length + seqItemMatch[2].length;
      const keyInfo = keyCursorInfo(fullLine, position, keyStart, fullKeyMatch?.[1].length ?? rawPrefix.length);
      return {
        kind: "key",
        path: stackToPath(frames),
        prefix: keyInfo.prefix,
        rawPrefixLength: keyInfo.prefix.length,
        replacementRange: keyInfo.range,
        siblingFields,
        frames,
        hasColonAfterCursor,
      };
    }

    const scalar = scalarCursorInfo(fullLine, position, seqItemMatch[1].length + seqItemMatch[2].length);
    const parent = stack[stack.length - 1];
    return {
      kind: "seq-value",
      path: parentPath,
      prefix: scalar.prefix,
      rawPrefixLength: scalar.prefix.length,
      replacementRange: scalar.range,
      siblingFields: new Map(parent ? parent.fields : rootFields),
      frames: [...stack],
      hasColonAfterCursor,
    };
  }

  // Case 4: Mapping key or blank indented line (`        |` or `        can_v|`)
  const keyMatch = /^(\s*)([A-Za-z0-9_-]*)$/.exec(lineBeforeCursor);
  if (keyMatch) {
    const indent = keyMatch[1].length;
    const prefix = keyMatch[2];
    popFramesForMapKey(stack, indent);
    const parent = stack[stack.length - 1];
    const siblingFields = new Map<string, string>(parent ? parent.fields : rootFields);
    const stopDash = parent?.kind === "seq-item" ? parent.dashIndent : undefined;
    collectForwardSiblingFields(lines, position.line + 1, indent, stopDash, siblingFields);
    const keyStart = keyMatch[1].length;
    const keyInfo = keyCursorInfo(fullLine, position, keyStart, prefix.length);
    return {
      kind: "key",
      path: stackToPath(stack),
      prefix: keyInfo.prefix,
      rawPrefixLength: keyInfo.prefix.length,
      replacementRange: keyInfo.range,
      siblingFields,
      frames: [...stack],
      hasColonAfterCursor,
    };
  }

  return undefined;
}

function recordTupleFieldIfVisible(
  stack: StackFrame[],
  key: string,
  value: string,
  enclosingTestStartLine: number | undefined,
  users: Set<string>,
  objects: Set<string>,
): void {
  if ((key !== "user" && key !== "object") || !value.includes(":")) {
    return;
  }
  const path = stackToPath(stack);
  const isGlobalTuple = path.length === 2 && path[0] === "tuples" && path[1] === "[]";
  const isSameTestTuple =
    enclosingTestStartLine !== undefined &&
    path.length === 4 &&
    path[0] === "tests" &&
    path[1] === "[]" &&
    path[2] === "tuples" &&
    path[3] === "[]" &&
    stack[1]?.kind === "seq-item" &&
    stack[1].line === enclosingTestStartLine;

  if (!isGlobalTuple && !isSameTestTuple) {
    return;
  }
  if (key === "user") {
    users.add(value);
  } else {
    objects.add(value);
  }
}

/**
 * Extracts concrete `user` and `object` values from global `tuples:` and (if cursor is inside a test)
 * the enclosing test item's `tuples:`, excluding the line currently being edited.
 */
export function collectVisibleTupleValues(
  lines: string[],
  cursorLine: number,
  enclosingTestStartLine: number | undefined,
  inlineModel: InlineModelBlock | undefined,
  externalTuples: YamlTupleEntry[],
): { users: Set<string>; objects: Set<string> } {
  const users = new Set<string>();
  const objects = new Set<string>();

  for (const t of externalTuples) {
    if (t.user) users.add(t.user);
    if (t.object) objects.add(t.object);
  }

  const stack: StackFrame[] = [];
  const rootFields = new Map<string, string>();
  for (let i = 0; i < lines.length; i++) {
    if (inlineModel && i >= inlineModel.startLine && i <= inlineModel.endLine) {
      continue;
    }
    const code = stripLineComment(lines[i], "dsl").trimEnd();
    const trimmed = code.trim();
    if (!trimmed || trimmed === "---" || trimmed === "...") {
      continue;
    }

    const step = advanceYamlStack(stack, rootFields, code, i);
    if (step?.key && step.value && i !== cursorLine) {
      recordTupleFieldIfVisible(stack, step.key, step.value, enclosingTestStartLine, users, objects);
    }
  }

  return { users, objects };
}

/**
 * Extracts `user_filter` entries defined in the enclosing `list_users` item.
 */
export function collectListUsersFilters(
  lines: string[],
  listUsersItemFrame: SeqItemFrame,
): { type: string; relation?: string }[] {
  const filters: { type: string; relation?: string }[] = [];
  let inUserFilter = false;
  let userFilterIndent = -1;
  let current: { type?: string; relation?: string } | undefined;

  const flush = () => {
    if (current?.type) {
      filters.push({ type: current.type, relation: current.relation });
    }
    current = undefined;
  };

  for (let i = listUsersItemFrame.line; i < lines.length; i++) {
    const code = stripLineComment(lines[i], "dsl").trimEnd();
    if (!code.trim()) continue;
    const leading = /^(\s*)/.exec(code)?.[1].length ?? 0;
    if (i > listUsersItemFrame.line && leading < listUsersItemFrame.itemIndent) {
      if (leading === listUsersItemFrame.dashIndent && /^\s*-\s/.test(code)) {
        break;
      }
      if (leading <= listUsersItemFrame.dashIndent) {
        break;
      }
    }

    if (!inUserFilter) {
      if (
        (i === listUsersItemFrame.line && /^\s*-\s+user_filter\s*:/.test(code)) ||
        (leading === listUsersItemFrame.itemIndent && /^\s*user_filter\s*:/.test(code))
      ) {
        inUserFilter = true;
        userFilterIndent = listUsersItemFrame.itemIndent;
      }
      continue;
    }

    if (leading <= userFilterIndent && !/^\s*-(?:\s|$)/.test(code)) {
      break;
    }

    if (/^\s*-\s*$/.test(code)) {
      flush();
      current = {};
      continue;
    }

    const seqMatch = /^\s*-\s+([A-Za-z0-9_-]+)\s*:(?:\s+(.*)|\s*)$/.exec(code);
    if (seqMatch) {
      flush();
      current = {};
      if (seqMatch[1] === "type") current.type = unquoteYamlScalar(seqMatch[2] ?? "");
      if (seqMatch[1] === "relation") current.relation = unquoteYamlScalar(seqMatch[2] ?? "");
      continue;
    }

    const kvMatch = YAML_KV_LINE.exec(code);
    if (kvMatch && current) {
      if (kvMatch[2] === "type") current.type = unquoteYamlScalar(kvMatch[3] ?? "");
      if (kvMatch[2] === "relation") current.relation = unquoteYamlScalar(kvMatch[3] ?? "");
    }
  }
  flush();
  return filters;
}

/**
 * Collects scalar sequence items (`- value`) directly under `parentFrame`, excluding `excludeLine`.
 */
export function collectSiblingSeqScalars(
  lines: string[],
  parentFrame: StackFrame | undefined,
  excludeLine: number,
): Set<string> {
  const existing = new Set<string>();
  if (!parentFrame) {
    return existing;
  }
  const parentIndent = parentFrame.kind === "map-key" ? parentFrame.indent : parentFrame.itemIndent;
  let seqDashIndent: number | undefined;

  for (let i = parentFrame.line + 1; i < lines.length; i++) {
    const code = stripLineComment(lines[i], "dsl").trimEnd();
    if (!code.trim() || code.trim() === "---") {
      continue;
    }
    const leading = /^(\s*)/.exec(code)?.[1].length ?? 0;
    const isDash = /^\s*-\s+(.+)$/.exec(code);
    const isBareDash = /^\s*-\s*$/.test(code);

    if (leading < parentIndent) {
      break;
    }
    if (seqDashIndent !== undefined && leading < seqDashIndent) {
      break;
    }
    if (leading === parentIndent && !isDash && !isBareDash) {
      break;
    }
    if (seqDashIndent === undefined && (isDash || isBareDash)) {
      seqDashIndent = leading;
    }
    if (isBareDash) {
      continue;
    }
    if (isDash && leading === seqDashIndent && i !== excludeLine) {
      existing.add(unquoteYamlScalar(isDash[1]));
    }
  }
  return existing;
}

export function getFrameField(frame: StackFrame | undefined, lines: string[], key: string): string | undefined {
  if (!frame) {
    return undefined;
  }
  const existing = frame.fields.get(key);
  if (existing !== undefined) {
    return existing || undefined;
  }

  let targetIndent: number | undefined;
  let stopDash: number | undefined;
  if (frame.kind === "seq-item") {
    targetIndent = frame.itemIndent;
    stopDash = frame.dashIndent;
  } else {
    // Detect actual child indentation (supports 2-space, 4-space, and tab-indented YAML)
    for (let i = frame.line + 1; i < lines.length; i++) {
      const code = stripLineComment(lines[i], "dsl").trimEnd();
      if (!code.trim() || code.trim() === "---") {
        continue;
      }
      const leading = /^(\s*)/.exec(code)?.[1].length ?? 0;
      if (leading <= frame.indent) {
        return undefined;
      }
      targetIndent = leading;
      break;
    }
  }

  if (targetIndent === undefined) {
    return undefined;
  }

  const fields = new Map<string, string>();
  collectForwardSiblingFields(lines, frame.line + 1, targetIndent, stopDash, fields);
  return fields.get(key) || undefined;
}
