import { CompletionItem, CompletionItemKind, Position, Range, TextEdit } from "vscode-languageserver";
import { getDslCompletions } from "./dsl-completion";
import {
  ConditionInfo,
  DirectUserType,
  ModelIndex,
  formatDirectUserType,
  getRelationReachableSubjects,
} from "./model-index";
import {
  YamlCursorContext,
  YamlTupleEntry,
  buildYamlCursorContext,
  collectListUsersFilters,
  collectSiblingSeqScalars,
  collectVisibleTupleValues,
  findInlineModelBlock,
  getFrameField,
  unquoteYamlScalar,
} from "./yaml-context";

export type { InlineModelBlock, YamlTupleEntry } from "./yaml-context";
export {
  extractModelFilePath,
  extractVisibleTupleFilePaths,
  findInlineModelBlock,
  parseCsvTuples,
} from "./yaml-context";

interface ParsedUserRef {
  type: string;
  id?: string;
  relation?: string;
  wildcard: boolean;
}

interface ParsedObjectRef {
  type: string;
  id?: string;
}

interface AssertionUserFilter {
  type: string;
  relation?: string;
}

interface SchemaKeyDef {
  key: string;
  detail: string;
  /** True if the value is a nested block/list rather than a scalar on the same line. */
  isBlock?: boolean;
}

const ROOT_KEYS: SchemaKeyDef[] = [
  { key: "name", detail: "Store name (optional)" },
  { key: "model_file", detail: "Path to external authorization model file" },
  { key: "model", detail: "Inline authorization model (DSL)", isBlock: true },
  { key: "tuple_file", detail: "Path to external global tuples file" },
  { key: "tuples", detail: "Global relationship tuples", isBlock: true },
  { key: "tests", detail: "Test cases", isBlock: true },
];

const TEST_KEYS: SchemaKeyDef[] = [
  { key: "name", detail: "Test name" },
  { key: "description", detail: "Test description (optional)" },
  { key: "tuple_file", detail: "Additional tuple file for this test" },
  { key: "tuples", detail: "Additional relationship tuples for this test", isBlock: true },
  { key: "check", detail: "Check assertions", isBlock: true },
  { key: "list_objects", detail: "ListObjects assertions", isBlock: true },
  { key: "list_users", detail: "ListUsers assertions", isBlock: true },
];

const TUPLE_KEYS: SchemaKeyDef[] = [
  { key: "user", detail: "User (<type>:<id>, <type>:*, or <type>:<id>#<relation>)" },
  { key: "relation", detail: "Directly assignable relation name" },
  { key: "object", detail: "Object (<type>:<id>)" },
  { key: "condition", detail: "Optional relationship condition", isBlock: true },
];

const TUPLE_CONDITION_KEYS: SchemaKeyDef[] = [
  { key: "name", detail: "Condition name defined in the model" },
  { key: "context", detail: "Condition parameter values", isBlock: true },
];

const CHECK_KEYS: SchemaKeyDef[] = [
  { key: "user", detail: "User to check" },
  { key: "object", detail: "Object to check" },
  { key: "assertions", detail: "Expected boolean results per relation", isBlock: true },
  { key: "context", detail: "Condition evaluation context", isBlock: true },
];

const LIST_OBJECTS_KEYS: SchemaKeyDef[] = [
  { key: "user", detail: "User to list objects for" },
  { key: "type", detail: "Target object type" },
  { key: "assertions", detail: "Expected object lists per relation", isBlock: true },
  { key: "context", detail: "Condition evaluation context", isBlock: true },
];

const LIST_USERS_KEYS: SchemaKeyDef[] = [
  { key: "object", detail: "Target object (<type>:<id>)" },
  { key: "user_filter", detail: "User type/relation filters", isBlock: true },
  { key: "assertions", detail: "Expected users per relation", isBlock: true },
  { key: "context", detail: "Condition evaluation context", isBlock: true },
];

const USER_FILTER_KEYS: SchemaKeyDef[] = [
  { key: "type", detail: "User type to filter" },
  { key: "relation", detail: "Optional userset relation on the user type" },
];

function parseUserRef(raw: string): ParsedUserRef | undefined {
  const trimmed = unquoteYamlScalar(raw);
  const colonIdx = trimmed.indexOf(":");
  if (colonIdx <= 0) {
    return undefined;
  }
  const type = trimmed.slice(0, colonIdx);
  const rest = trimmed.slice(colonIdx + 1);
  if (rest === "*") {
    return { type, wildcard: true };
  }
  const hashIdx = rest.indexOf("#");
  if (hashIdx >= 0) {
    return {
      type,
      id: rest.slice(0, hashIdx),
      relation: rest.slice(hashIdx + 1),
      wildcard: false,
    };
  }
  return { type, id: rest, wildcard: false };
}

function parseObjectRef(raw: string): ParsedObjectRef | undefined {
  const trimmed = unquoteYamlScalar(raw);
  const colonIdx = trimmed.indexOf(":");
  if (colonIdx <= 0) {
    return undefined;
  }
  return {
    type: trimmed.slice(0, colonIdx),
    id: trimmed.slice(colonIdx + 1),
  };
}

function directUserTypeMatchesUser(ref: DirectUserType, user: ParsedUserRef): boolean {
  if (ref.type !== user.type) {
    return false;
  }
  if (user.wildcard) {
    return Boolean(ref.wildcard);
  }
  if (user.relation !== undefined) {
    // Trailing `#` with no relation typed yet matches any userset restriction on `user.type`
    return user.relation === "" ? Boolean(ref.relation) : ref.relation === user.relation;
  }
  // Bare `<type>:` prefix (empty id) matches any restriction on `user.type`
  if (user.id === "") {
    return true;
  }
  return !ref.wildcard && !ref.relation;
}

function formatConditionSignature(cond: ConditionInfo): string {
  const params = [...cond.parameters.values()].map((p) => `${p.name}: ${p.type}`);
  return `(${params.join(", ")})`;
}

function applyValueTextEdit(
  items: CompletionItem[],
  position: Position,
  rawPrefixLength: number,
  replacementRange?: Range,
): CompletionItem[] {
  if (rawPrefixLength === 0 && !replacementRange) {
    return items;
  }
  const range =
    replacementRange ??
    Range.create(position.line, Math.max(0, position.character - rawPrefixLength), position.line, position.character);
  return items.map((item) => ({
    ...item,
    textEdit: TextEdit.replace(range, item.insertText ?? item.label),
  }));
}

function makeSequenceStarterItems(
  defs: SchemaKeyDef[],
  position: Position,
  rawPrefixLength: number,
  replacementRange?: Range,
): CompletionItem[] {
  const items = defs.map((d) => ({
    label: `- ${d.key}`,
    kind: CompletionItemKind.Field,
    detail: d.detail,
    insertText: d.isBlock ? `- ${d.key}:` : `- ${d.key}: `,
  }));
  return applyValueTextEdit(items, position, rawPrefixLength, replacementRange);
}

function makeSchemaKeyItems(
  defs: SchemaKeyDef[],
  existingKeys: Map<string, string>,
  hasColonAfterCursor: boolean,
  position: Position,
  rawPrefixLength: number,
  replacementRange?: Range,
): CompletionItem[] {
  const items = defs
    .filter((d) => !existingKeys.has(d.key))
    .map((d) => ({
      label: d.key,
      kind: CompletionItemKind.Field,
      detail: d.detail,
      insertText: hasColonAfterCursor
        ? d.key
        : d.key === "model"
          ? `${d.key}: |\n  `
          : d.isBlock
            ? `${d.key}:`
            : `${d.key}: `,
    }));
  return applyValueTextEdit(items, position, rawPrefixLength, replacementRange);
}

function getAllAssignableUserTypes(modelIndex: ModelIndex): DirectUserType[] {
  const refs: DirectUserType[] = [];
  for (const typeInfo of modelIndex.types.values()) {
    for (const rel of typeInfo.relations.values()) {
      refs.push(...rel.directUserTypes);
    }
  }
  return refs;
}

function getAllowedTupleUserTypes(
  modelIndex: ModelIndex,
  objectType: string | undefined,
  relationName: string | undefined,
): DirectUserType[] {
  const refs: DirectUserType[] = [];
  for (const typeInfo of modelIndex.types.values()) {
    if (objectType && typeInfo.name !== objectType) {
      continue;
    }
    for (const rel of typeInfo.relations.values()) {
      if (relationName && rel.name !== relationName) {
        continue;
      }
      refs.push(...rel.directUserTypes);
    }
  }
  return refs;
}

function getTupleUserCompletions(
  ctx: YamlCursorContext,
  position: Position,
  modelIndex: ModelIndex,
  visibleUsers: Set<string>,
): CompletionItem[] {
  const objectRef = ctx.siblingFields.get("object") ? parseObjectRef(ctx.siblingFields.get("object")!) : undefined;
  const relationName = ctx.siblingFields.get("relation") || undefined;
  const allowedRefs = getAllowedTupleUserTypes(modelIndex, objectRef?.type, relationName);

  // Sub-case 1: typing userset relation after `#` (e.g. `group:eng#` or `group:eng#me`)
  const hashIdx = ctx.prefix.indexOf("#");
  if (hashIdx > 0) {
    const colonIdx = ctx.prefix.indexOf(":");
    const userType = colonIdx > 0 ? ctx.prefix.slice(0, colonIdx) : "";
    const relPrefix = ctx.prefix.slice(hashIdx + 1);
    const allowedUsersetRels = new Set(
      allowedRefs.filter((r) => r.type === userType && r.relation).map((r) => r.relation!),
    );
    const candidateRels =
      allowedUsersetRels.size > 0
        ? [...allowedUsersetRels]
        : [...(modelIndex.types.get(userType)?.relations.keys() ?? [])];

    const items: CompletionItem[] = candidateRels.map((rel) => ({
      label: rel,
      kind: CompletionItemKind.Property,
      detail: `${userType}#${rel}`,
    }));
    return applyValueTextEdit(
      items,
      position,
      relPrefix.length,
      Range.create(
        position.line,
        position.character - relPrefix.length,
        position.line,
        ctx.replacementRange.end.character,
      ),
    );
  }

  const items: CompletionItem[] = [];
  const seenLabels = new Set<string>();

  // 1. Existing concrete users from global + test tuples that satisfy the allowed type restrictions
  const sortedUsers = [...visibleUsers].sort();
  for (const existingUser of sortedUsers) {
    const parsed = parseUserRef(existingUser);
    if (!parsed) continue;
    if (allowedRefs.length > 0 && !allowedRefs.some((ref) => directUserTypeMatchesUser(ref, parsed))) {
      continue;
    }
    if (!seenLabels.has(existingUser)) {
      seenLabels.add(existingUser);
      items.push({
        label: existingUser,
        kind: CompletionItemKind.Value,
        detail: "existing user",
        sortText: `0_${existingUser}`,
      });
    }
  }

  // 2. Model type prefixes (`user:`, `user:*`, userset `<type>:`)
  const typeDetails = new Map<string, Set<string>>();
  for (const ref of allowedRefs) {
    const label = ref.wildcard ? `${ref.type}:*` : `${ref.type}:`;
    let details = typeDetails.get(label);
    if (!details) {
      details = new Set();
      typeDetails.set(label, details);
    }
    details.add(formatDirectUserType(ref));
  }

  for (const [label, details] of typeDetails) {
    if (seenLabels.has(label)) continue;
    seenLabels.add(label);
    items.push({
      label,
      kind: label.endsWith(":*") ? CompletionItemKind.Constant : CompletionItemKind.Class,
      detail: [...details].join(", "),
      sortText: `1_${label}`,
    });
  }

  return applyValueTextEdit(items, position, ctx.rawPrefixLength, ctx.replacementRange);
}

function getTupleRelationCompletions(
  ctx: YamlCursorContext,
  position: Position,
  modelIndex: ModelIndex,
): CompletionItem[] {
  const objectRef = ctx.siblingFields.get("object") ? parseObjectRef(ctx.siblingFields.get("object")!) : undefined;
  const userRef = ctx.siblingFields.get("user") ? parseUserRef(ctx.siblingFields.get("user")!) : undefined;

  const matchingRelations = new Map<string, Set<string>>();
  for (const typeInfo of modelIndex.types.values()) {
    if (objectRef?.type && typeInfo.name !== objectRef.type) {
      continue;
    }
    for (const rel of typeInfo.relations.values()) {
      if (rel.directUserTypes.length === 0) {
        // Tuples only allow directly assignable relations
        continue;
      }
      if (userRef && !rel.directUserTypes.some((ref) => directUserTypeMatchesUser(ref, userRef))) {
        continue;
      }
      let objTypes = matchingRelations.get(rel.name);
      if (!objTypes) {
        objTypes = new Set();
        matchingRelations.set(rel.name, objTypes);
      }
      objTypes.add(typeInfo.name);
    }
  }

  const items: CompletionItem[] = [...matchingRelations.entries()].map(([relName, objTypes]) => ({
    label: relName,
    kind: CompletionItemKind.Property,
    detail: `on ${[...objTypes].join(", ")}`,
    sortText: `0_${relName}`,
  }));

  return applyValueTextEdit(items, position, ctx.rawPrefixLength, ctx.replacementRange);
}

function getTupleObjectCompletions(
  ctx: YamlCursorContext,
  position: Position,
  modelIndex: ModelIndex,
  visibleObjects: Set<string>,
): CompletionItem[] {
  const userRef = ctx.siblingFields.get("user") ? parseUserRef(ctx.siblingFields.get("user")!) : undefined;
  const relationName = ctx.siblingFields.get("relation") || undefined;

  const matchingTypes = new Set<string>();
  for (const typeInfo of modelIndex.types.values()) {
    for (const rel of typeInfo.relations.values()) {
      if (rel.directUserTypes.length === 0) {
        continue;
      }
      if (relationName && rel.name !== relationName) {
        continue;
      }
      if (userRef && !rel.directUserTypes.some((ref) => directUserTypeMatchesUser(ref, userRef))) {
        continue;
      }
      matchingTypes.add(typeInfo.name);
    }
  }

  const items: CompletionItem[] = [];
  const seenLabels = new Set<string>();

  for (const existingObj of [...visibleObjects].sort()) {
    const parsed = parseObjectRef(existingObj);
    if (!parsed || !matchingTypes.has(parsed.type)) {
      continue;
    }
    seenLabels.add(existingObj);
    items.push({
      label: existingObj,
      kind: CompletionItemKind.Value,
      detail: "existing object",
      sortText: `0_${existingObj}`,
    });
  }

  for (const typeName of [...matchingTypes].sort()) {
    const label = `${typeName}:`;
    if (seenLabels.has(label)) continue;
    seenLabels.add(label);
    items.push({
      label,
      kind: CompletionItemKind.Class,
      detail: "object type",
      sortText: `1_${label}`,
    });
  }

  return applyValueTextEdit(items, position, ctx.rawPrefixLength, ctx.replacementRange);
}

function getTupleConditionNameCompletions(
  ctx: YamlCursorContext,
  lines: string[],
  position: Position,
  modelIndex: ModelIndex,
): CompletionItem[] {
  // Enclosing tuple item is the seq-item frame right before `condition`
  const tupleFrame = ctx.frames.length >= 2 ? ctx.frames[ctx.frames.length - 2] : undefined;
  const objectVal = getFrameField(tupleFrame, lines, "object");
  const relationName = getFrameField(tupleFrame, lines, "relation");
  const userVal = getFrameField(tupleFrame, lines, "user");
  const objectRef = objectVal ? parseObjectRef(objectVal) : undefined;
  const userRef = userVal ? parseUserRef(userVal) : undefined;

  const allowedRefs = getAllowedTupleUserTypes(modelIndex, objectRef?.type, relationName).filter(
    (ref) => !userRef || directUserTypeMatchesUser(ref, userRef),
  );
  const matchingCondNames = new Set(allowedRefs.map((r) => r.condition).filter((c): c is string => Boolean(c)));

  const candidates =
    matchingCondNames.size > 0
      ? [...matchingCondNames]
          .map((name) => modelIndex.conditions.get(name))
          .filter((c): c is ConditionInfo => Boolean(c))
      : [...modelIndex.conditions.values()];

  const items: CompletionItem[] = candidates.map((cond) => ({
    label: cond.name,
    kind: CompletionItemKind.Function,
    detail: `condition ${cond.name}${formatConditionSignature(cond)}`,
  }));

  return applyValueTextEdit(items, position, ctx.rawPrefixLength, ctx.replacementRange);
}

function getConditionContextKeyCompletions(
  ctx: YamlCursorContext,
  position: Position,
  modelIndex: ModelIndex,
  specificConditionName?: string,
): CompletionItem[] {
  const paramMap = new Map<string, Set<string>>();

  const conditions = specificConditionName
    ? [modelIndex.conditions.get(specificConditionName)].filter((c): c is ConditionInfo => Boolean(c))
    : [...modelIndex.conditions.values()];

  for (const cond of conditions) {
    for (const param of cond.parameters.values()) {
      if (ctx.siblingFields.has(param.name)) {
        continue;
      }
      let types = paramMap.get(param.name);
      if (!types) {
        types = new Set();
        paramMap.set(param.name, types);
      }
      types.add(`${param.type} (${cond.name})`);
    }
  }

  const items: CompletionItem[] = [...paramMap.entries()].map(([name, details]) => ({
    label: name,
    kind: CompletionItemKind.Variable,
    detail: [...details].join(", "),
    insertText: ctx.hasColonAfterCursor ? name : `${name}: `,
  }));

  return applyValueTextEdit(items, position, ctx.rawPrefixLength, ctx.replacementRange);
}

function relationMatchesAssertionUserFilters(
  modelIndex: ModelIndex,
  targetTypeName: string,
  relName: string,
  userFilters: AssertionUserFilter[],
): boolean {
  if (userFilters.length === 0) {
    return true;
  }
  const reachable = getRelationReachableSubjects(modelIndex, targetTypeName, relName);
  if (reachable.subjectTypes.size === 0 && reachable.usersetRefs.size === 0) {
    return true;
  }
  return userFilters.some((f) =>
    f.relation ? reachable.usersetRefs.has(`${f.type}#${f.relation}`) : reachable.subjectTypes.has(f.type),
  );
}

function getAssertionRelationKeyCompletions(
  targetTypeName: string | undefined,
  userFilters: AssertionUserFilter[],
  existingAssertions: Map<string, string>,
  hasColonAfterCursor: boolean,
  isBlockValue: boolean,
  position: Position,
  rawPrefixLength: number,
  replacementRange: Range | undefined,
  modelIndex: ModelIndex,
): CompletionItem[] {
  if (!targetTypeName) {
    return [];
  }
  const typeInfo = modelIndex.types.get(targetTypeName);
  if (!typeInfo) {
    return [];
  }

  const remaining = [...typeInfo.relations.values()].filter((rel) => !existingAssertions.has(rel.name));
  let candidates = remaining;
  if (userFilters.length > 0) {
    const matching = remaining.filter((rel) =>
      relationMatchesAssertionUserFilters(modelIndex, targetTypeName, rel.name, userFilters),
    );
    if (matching.length > 0) {
      candidates = matching;
    }
  }

  const items: CompletionItem[] = candidates.map((rel) => {
    const directSummary =
      rel.directUserTypes.length > 0 ? `[${rel.directUserTypes.map(formatDirectUserType).join(", ")}]` : "computed";
    return {
      label: rel.name,
      kind: CompletionItemKind.Property,
      detail: `${typeInfo.name}#${rel.name} (${directSummary})`,
      insertText: hasColonAfterCursor ? rel.name : isBlockValue ? `${rel.name}:` : `${rel.name}: `,
    };
  });

  return applyValueTextEdit(items, position, rawPrefixLength, replacementRange);
}

function getTestUserValueCompletions(
  ctx: YamlCursorContext,
  position: Position,
  modelIndex: ModelIndex,
  visibleUsers: Set<string>,
): CompletionItem[] {
  // Handle `#` userset relation completion (e.g. `group:eng#`)
  const hashIdx = ctx.prefix.indexOf("#");
  if (hashIdx > 0) {
    const colonIdx = ctx.prefix.indexOf(":");
    const userType = colonIdx > 0 ? ctx.prefix.slice(0, colonIdx) : "";
    const relPrefix = ctx.prefix.slice(hashIdx + 1);
    const rels = [...(modelIndex.types.get(userType)?.relations.keys() ?? [])];
    return applyValueTextEdit(
      rels.map((rel) => ({
        label: rel,
        kind: CompletionItemKind.Property,
        detail: `${userType}#${rel}`,
      })),
      position,
      relPrefix.length,
      Range.create(
        position.line,
        position.character - relPrefix.length,
        position.line,
        ctx.replacementRange.end.character,
      ),
    );
  }

  const items: CompletionItem[] = [];
  const seen = new Set<string>();

  for (const user of [...visibleUsers].sort()) {
    seen.add(user);
    items.push({
      label: user,
      kind: CompletionItemKind.Value,
      detail: "from tuples",
      sortText: `0_${user}`,
    });
  }

  // Prefer types that appear as assignable user types, then all remaining types
  const userTypes = new Set<string>();
  const wildcardTypes = new Set<string>();
  for (const ref of getAllAssignableUserTypes(modelIndex)) {
    userTypes.add(ref.type);
    if (ref.wildcard) {
      wildcardTypes.add(ref.type);
    }
  }
  for (const t of modelIndex.types.keys()) {
    userTypes.add(t);
  }

  for (const t of [...userTypes].sort()) {
    const label = `${t}:`;
    if (!seen.has(label)) {
      seen.add(label);
      items.push({
        label,
        kind: CompletionItemKind.Class,
        detail: "user type",
        sortText: `1_${label}`,
      });
    }
    if (wildcardTypes.has(t)) {
      const wildcardLabel = `${t}:*`;
      if (!seen.has(wildcardLabel)) {
        seen.add(wildcardLabel);
        items.push({
          label: wildcardLabel,
          kind: CompletionItemKind.Constant,
          detail: "wildcard user",
          sortText: `1_${wildcardLabel}`,
        });
      }
    }
  }

  return applyValueTextEdit(items, position, ctx.rawPrefixLength, ctx.replacementRange);
}

function getTestObjectValueCompletions(
  ctx: YamlCursorContext,
  position: Position,
  modelIndex: ModelIndex,
  visibleObjects: Set<string>,
  filterType?: string,
  excludeValues?: Set<string>,
): CompletionItem[] {
  const items: CompletionItem[] = [];
  const seen = new Set<string>();

  for (const obj of [...visibleObjects].sort()) {
    if (excludeValues?.has(obj)) {
      continue;
    }
    const parsed = parseObjectRef(obj);
    if (filterType && parsed?.type !== filterType) {
      continue;
    }
    seen.add(obj);
    items.push({
      label: obj,
      kind: CompletionItemKind.Value,
      detail: "from tuples",
      sortText: `0_${obj}`,
    });
  }

  const candidateTypes = filterType
    ? modelIndex.types.has(filterType)
      ? [filterType]
      : []
    : [...modelIndex.types.keys()].sort();

  for (const t of candidateTypes) {
    const label = `${t}:`;
    if (!seen.has(label)) {
      seen.add(label);
      items.push({
        label,
        kind: CompletionItemKind.Class,
        detail: "object type",
        sortText: `1_${label}`,
      });
    }
  }

  return applyValueTextEdit(items, position, ctx.rawPrefixLength, ctx.replacementRange);
}

function getModelTypeCompletions(ctx: YamlCursorContext, position: Position, modelIndex: ModelIndex): CompletionItem[] {
  const items: CompletionItem[] = [...modelIndex.types.values()].map((t) => ({
    label: t.name,
    kind: CompletionItemKind.Class,
    detail: t.relations.size > 0 ? `type (${t.relations.size} relations)` : "type",
  }));
  return applyValueTextEdit(items, position, ctx.rawPrefixLength, ctx.replacementRange);
}

function isTupleItemPath(path: string[]): boolean {
  return (
    (path.length === 2 && path[0] === "tuples" && path[1] === "[]") ||
    (path.length === 4 && path[0] === "tests" && path[1] === "[]" && path[2] === "tuples" && path[3] === "[]")
  );
}

function isTupleConditionPath(path: string[]): boolean {
  return path.length >= 3 && path[path.length - 1] === "condition" && isTupleItemPath(path.slice(0, -1));
}

function isTupleConditionContextPath(path: string[]): boolean {
  return path.length >= 4 && path[path.length - 1] === "context" && isTupleConditionPath(path.slice(0, -1));
}

export function getYamlCompletions(
  text: string,
  position: Position,
  modelIndex: ModelIndex,
  externalTuples: YamlTupleEntry[] = [],
): CompletionItem[] {
  const lines = text.split(/\r\n?|\n/);
  if (position.line < 0 || position.line >= lines.length) {
    return [];
  }

  // 1. Delegate to DSL completions when cursor is inside inline `model: |`
  const inlineModel = findInlineModelBlock(text);
  if (inlineModel && position.line >= inlineModel.startLine && position.line <= inlineModel.endLine) {
    const currentLine = lines[position.line];
    const leading = /^(\s*)/.exec(currentLine)?.[1].length ?? 0;
    const insideBlockIndent =
      currentLine.trim() === "" ? position.character >= inlineModel.indent : leading >= inlineModel.indent;
    if (insideBlockIndent) {
      const dslPosition = Position.create(
        position.line - inlineModel.startLine,
        Math.max(0, position.character - inlineModel.indent),
      );
      const dslItems = getDslCompletions(inlineModel.text, dslPosition, modelIndex);
      return dslItems.map((item) => {
        if (!item.textEdit || !("range" in item.textEdit)) {
          return item;
        }
        return {
          ...item,
          textEdit: {
            ...item.textEdit,
            range: Range.create(
              item.textEdit.range.start.line + inlineModel.startLine,
              item.textEdit.range.start.character + inlineModel.indent,
              item.textEdit.range.end.line + inlineModel.startLine,
              item.textEdit.range.end.character + inlineModel.indent,
            ),
          },
        };
      });
    }
  }

  // 2. Build YAML cursor context
  const ctx = buildYamlCursorContext(lines, position, inlineModel);
  if (!ctx) {
    return [];
  }

  const enclosingTestFrame = ctx.path[0] === "tests" && ctx.frames[1]?.kind === "seq-item" ? ctx.frames[1] : undefined;
  const { users: visibleUsers, objects: visibleObjects } = collectVisibleTupleValues(
    lines,
    position.line,
    enclosingTestFrame?.line,
    inlineModel,
    externalTuples,
  );

  const p = ctx.path;

  // --- KEY COMPLETIONS ---
  if (ctx.kind === "key") {
    // Root level
    if (p.length === 0) {
      return makeSchemaKeyItems(
        ROOT_KEYS,
        ctx.siblingFields,
        ctx.hasColonAfterCursor,
        position,
        ctx.rawPrefixLength,
        ctx.replacementRange,
      );
    }

    // Test item (`tests[]`)
    if (p.length === 2 && p[0] === "tests" && p[1] === "[]") {
      return makeSchemaKeyItems(
        TEST_KEYS,
        ctx.siblingFields,
        ctx.hasColonAfterCursor,
        position,
        ctx.rawPrefixLength,
        ctx.replacementRange,
      );
    }

    // Tuple item (`tuples[]` or `tests[].tuples[]`)
    if (isTupleItemPath(p)) {
      return makeSchemaKeyItems(
        TUPLE_KEYS,
        ctx.siblingFields,
        ctx.hasColonAfterCursor,
        position,
        ctx.rawPrefixLength,
        ctx.replacementRange,
      );
    }

    // Tuple `condition:`
    if (isTupleConditionPath(p)) {
      return makeSchemaKeyItems(
        TUPLE_CONDITION_KEYS,
        ctx.siblingFields,
        ctx.hasColonAfterCursor,
        position,
        ctx.rawPrefixLength,
        ctx.replacementRange,
      );
    }

    // Sequence-of-mappings parent paths (indented blank line right under `tuples:`, `tests:`, `check:`, etc.)
    if (p.length === 1 && p[0] === "tuples") {
      return makeSequenceStarterItems(TUPLE_KEYS, position, ctx.rawPrefixLength, ctx.replacementRange);
    }
    if (p.length === 1 && p[0] === "tests") {
      return makeSequenceStarterItems(TEST_KEYS, position, ctx.rawPrefixLength, ctx.replacementRange);
    }
    if (p.length === 3 && p[0] === "tests" && p[1] === "[]") {
      if (p[2] === "tuples") {
        return makeSequenceStarterItems(TUPLE_KEYS, position, ctx.rawPrefixLength, ctx.replacementRange);
      }
      if (p[2] === "check") {
        return makeSequenceStarterItems(CHECK_KEYS, position, ctx.rawPrefixLength, ctx.replacementRange);
      }
      if (p[2] === "list_objects") {
        return makeSequenceStarterItems(LIST_OBJECTS_KEYS, position, ctx.rawPrefixLength, ctx.replacementRange);
      }
      if (p[2] === "list_users") {
        return makeSequenceStarterItems(LIST_USERS_KEYS, position, ctx.rawPrefixLength, ctx.replacementRange);
      }
    }
    if (p.length === 5 && p[0] === "tests" && p[2] === "list_users" && p[4] === "user_filter") {
      return makeSequenceStarterItems(USER_FILTER_KEYS, position, ctx.rawPrefixLength, ctx.replacementRange);
    }

    // Tuple `condition.context:`
    if (isTupleConditionContextPath(p)) {
      const condFrame = ctx.frames[ctx.frames.length - 2];
      const condName = getFrameField(condFrame, lines, "name");
      return getConditionContextKeyCompletions(ctx, position, modelIndex, condName);
    }

    // `tests[].check[]`
    if (p.length === 4 && p[0] === "tests" && p[2] === "check" && p[3] === "[]") {
      return makeSchemaKeyItems(
        CHECK_KEYS,
        ctx.siblingFields,
        ctx.hasColonAfterCursor,
        position,
        ctx.rawPrefixLength,
        ctx.replacementRange,
      );
    }

    // `tests[].check[].assertions`
    if (p.length === 5 && p[0] === "tests" && p[2] === "check" && p[4] === "assertions") {
      const objectVal = getFrameField(ctx.frames[3], lines, "object");
      const userVal = getFrameField(ctx.frames[3], lines, "user");
      const objectRef = objectVal ? parseObjectRef(objectVal) : undefined;
      const userRef = userVal ? parseUserRef(userVal) : undefined;
      const userFilters: AssertionUserFilter[] = userRef
        ? [{ type: userRef.type, relation: userRef.relation || undefined }]
        : [];
      return getAssertionRelationKeyCompletions(
        objectRef?.type,
        userFilters,
        ctx.siblingFields,
        ctx.hasColonAfterCursor,
        false,
        position,
        ctx.rawPrefixLength,
        ctx.replacementRange,
        modelIndex,
      );
    }

    // `tests[].list_objects[]`
    if (p.length === 4 && p[0] === "tests" && p[2] === "list_objects" && p[3] === "[]") {
      return makeSchemaKeyItems(
        LIST_OBJECTS_KEYS,
        ctx.siblingFields,
        ctx.hasColonAfterCursor,
        position,
        ctx.rawPrefixLength,
        ctx.replacementRange,
      );
    }

    // `tests[].list_objects[].assertions`
    if (p.length === 5 && p[0] === "tests" && p[2] === "list_objects" && p[4] === "assertions") {
      const targetType = getFrameField(ctx.frames[3], lines, "type");
      const userVal = getFrameField(ctx.frames[3], lines, "user");
      const userRef = userVal ? parseUserRef(userVal) : undefined;
      const userFilters: AssertionUserFilter[] = userRef
        ? [{ type: userRef.type, relation: userRef.relation || undefined }]
        : [];
      return getAssertionRelationKeyCompletions(
        targetType,
        userFilters,
        ctx.siblingFields,
        ctx.hasColonAfterCursor,
        true,
        position,
        ctx.rawPrefixLength,
        ctx.replacementRange,
        modelIndex,
      );
    }

    // `tests[].list_users[]`
    if (p.length === 4 && p[0] === "tests" && p[2] === "list_users" && p[3] === "[]") {
      return makeSchemaKeyItems(
        LIST_USERS_KEYS,
        ctx.siblingFields,
        ctx.hasColonAfterCursor,
        position,
        ctx.rawPrefixLength,
        ctx.replacementRange,
      );
    }

    // `tests[].list_users[].user_filter[]`
    if (p.length === 6 && p[0] === "tests" && p[2] === "list_users" && p[4] === "user_filter" && p[5] === "[]") {
      return makeSchemaKeyItems(
        USER_FILTER_KEYS,
        ctx.siblingFields,
        ctx.hasColonAfterCursor,
        position,
        ctx.rawPrefixLength,
        ctx.replacementRange,
      );
    }

    // `tests[].list_users[].assertions`
    if (p.length === 5 && p[0] === "tests" && p[2] === "list_users" && p[4] === "assertions") {
      const listUsersFrame = ctx.frames[3];
      const objectVal = getFrameField(listUsersFrame, lines, "object");
      const objectRef = objectVal ? parseObjectRef(objectVal) : undefined;
      const userFilters = listUsersFrame?.kind === "seq-item" ? collectListUsersFilters(lines, listUsersFrame) : [];
      return getAssertionRelationKeyCompletions(
        objectRef?.type,
        userFilters,
        ctx.siblingFields,
        ctx.hasColonAfterCursor,
        true,
        position,
        ctx.rawPrefixLength,
        ctx.replacementRange,
        modelIndex,
      );
    }

    // `tests[].list_users[].assertions.<rel>` -> `users:`
    if (p.length === 6 && p[0] === "tests" && p[2] === "list_users" && p[4] === "assertions") {
      return makeSchemaKeyItems(
        [{ key: "users", detail: "Expected list of users", isBlock: true }],
        ctx.siblingFields,
        ctx.hasColonAfterCursor,
        position,
        ctx.rawPrefixLength,
        ctx.replacementRange,
      );
    }

    // `tests[].(check|list_objects|list_users)[].context`
    if (
      p.length === 5 &&
      p[0] === "tests" &&
      (p[2] === "check" || p[2] === "list_objects" || p[2] === "list_users") &&
      p[4] === "context"
    ) {
      return getConditionContextKeyCompletions(ctx, position, modelIndex);
    }

    return [];
  }

  // --- MAPPING VALUE COMPLETIONS ---
  if (ctx.kind === "value" && ctx.key) {
    // Tuple fields (order-independent!)
    if (isTupleItemPath(p)) {
      if (ctx.key === "user") {
        return getTupleUserCompletions(ctx, position, modelIndex, visibleUsers);
      }
      if (ctx.key === "relation") {
        return getTupleRelationCompletions(ctx, position, modelIndex);
      }
      if (ctx.key === "object") {
        return getTupleObjectCompletions(ctx, position, modelIndex, visibleObjects);
      }
      return [];
    }

    // Tuple `condition.name`
    if (isTupleConditionPath(p) && ctx.key === "name") {
      return getTupleConditionNameCompletions(ctx, lines, position, modelIndex);
    }

    // `tests[].check[]` fields
    if (p.length === 4 && p[0] === "tests" && p[2] === "check" && p[3] === "[]") {
      if (ctx.key === "user") {
        return getTestUserValueCompletions(ctx, position, modelIndex, visibleUsers);
      }
      if (ctx.key === "object") {
        return getTestObjectValueCompletions(ctx, position, modelIndex, visibleObjects);
      }
      return [];
    }

    // `tests[].check[].assertions.<rel>: true | false`
    if (p.length === 5 && p[0] === "tests" && p[2] === "check" && p[4] === "assertions") {
      return applyValueTextEdit(
        [
          { label: "true", kind: CompletionItemKind.Value, detail: "Expected allowed" },
          { label: "false", kind: CompletionItemKind.Value, detail: "Expected denied" },
        ],
        position,
        ctx.rawPrefixLength,
        ctx.replacementRange,
      );
    }

    // `tests[].list_objects[]` fields
    if (p.length === 4 && p[0] === "tests" && p[2] === "list_objects" && p[3] === "[]") {
      if (ctx.key === "user") {
        return getTestUserValueCompletions(ctx, position, modelIndex, visibleUsers);
      }
      if (ctx.key === "type") {
        return getModelTypeCompletions(ctx, position, modelIndex);
      }
      return [];
    }

    // `tests[].list_users[]` fields
    if (p.length === 4 && p[0] === "tests" && p[2] === "list_users" && p[3] === "[]") {
      if (ctx.key === "object") {
        return getTestObjectValueCompletions(ctx, position, modelIndex, visibleObjects);
      }
      return [];
    }

    // `tests[].list_users[].user_filter[]` fields
    if (p.length === 6 && p[0] === "tests" && p[2] === "list_users" && p[4] === "user_filter" && p[5] === "[]") {
      if (ctx.key === "type") {
        return getModelTypeCompletions(ctx, position, modelIndex);
      }
      if (ctx.key === "relation") {
        const filterType = ctx.siblingFields.get("type");
        const typeInfo = filterType ? modelIndex.types.get(filterType) : undefined;
        if (!typeInfo) {
          return [];
        }
        return applyValueTextEdit(
          [...typeInfo.relations.values()].map((r) => ({
            label: r.name,
            kind: CompletionItemKind.Property,
            detail: `${typeInfo.name}#${r.name}`,
          })),
          position,
          ctx.rawPrefixLength,
          ctx.replacementRange,
        );
      }
      return [];
    }

    return [];
  }

  // --- SEQUENCE SCALAR VALUE COMPLETIONS (`- <value>`) ---
  if (ctx.kind === "seq-value") {
    const seqParentFrame = ctx.frames[ctx.frames.length - 1];
    const existingSeqValues = collectSiblingSeqScalars(lines, seqParentFrame, position.line);

    // `tests[].list_objects[].assertions.<rel>` -> objects of `list_objects.type`
    if (p.length === 6 && p[0] === "tests" && p[2] === "list_objects" && p[4] === "assertions") {
      const targetType = getFrameField(ctx.frames[3], lines, "type");
      return getTestObjectValueCompletions(ctx, position, modelIndex, visibleObjects, targetType, existingSeqValues);
    }

    // `tests[].list_users[].assertions.<rel>.users` -> users matching `user_filter`
    if (p.length === 7 && p[0] === "tests" && p[2] === "list_users" && p[4] === "assertions" && p[6] === "users") {
      const listUsersFrame = ctx.frames[3];
      const filters = listUsersFrame?.kind === "seq-item" ? collectListUsersFilters(lines, listUsersFrame) : [];

      // Handle `#` userset relation completion (e.g. `- group:eng#`)
      const hashIdx = ctx.prefix.indexOf("#");
      if (hashIdx > 0) {
        const colonIdx = ctx.prefix.indexOf(":");
        const userType = colonIdx > 0 ? ctx.prefix.slice(0, colonIdx) : "";
        const relPrefix = ctx.prefix.slice(hashIdx + 1);
        const filteredRels = new Set(filters.filter((f) => f.type === userType && f.relation).map((f) => f.relation!));
        const relationPrefix = ctx.prefix.slice(0, hashIdx + 1);
        const candidateRels =
          filteredRels.size > 0 ? [...filteredRels] : [...(modelIndex.types.get(userType)?.relations.keys() ?? [])];
        const availableRels = candidateRels.filter((rel) => !existingSeqValues.has(`${relationPrefix}${rel}`));
        return applyValueTextEdit(
          availableRels.map((rel) => ({
            label: rel,
            kind: CompletionItemKind.Property,
            detail: `${userType}#${rel}`,
          })),
          position,
          relPrefix.length,
          Range.create(
            position.line,
            position.character - relPrefix.length,
            position.line,
            ctx.replacementRange.end.character,
          ),
        );
      }

      if (filters.length === 0) {
        const unfilteredUsers = new Set([...visibleUsers].filter((u) => !existingSeqValues.has(u)));
        return getTestUserValueCompletions(ctx, position, modelIndex, unfilteredUsers);
      }

      const wildcardTypes = new Set(
        getAllAssignableUserTypes(modelIndex)
          .filter((r) => r.wildcard)
          .map((r) => r.type),
      );

      const items: CompletionItem[] = [];
      const seen = new Set<string>();
      for (const user of [...visibleUsers].sort()) {
        if (existingSeqValues.has(user)) continue;
        const parsed = parseUserRef(user);
        if (!parsed) continue;
        const matchesFilter = filters.some(
          (f) => f.type === parsed.type && (f.relation ? parsed.relation === f.relation : !parsed.relation),
        );
        if (!matchesFilter) continue;
        seen.add(user);
        items.push({
          label: user,
          kind: CompletionItemKind.Value,
          detail: "from tuples",
          sortText: `0_${user}`,
        });
      }
      for (const f of filters) {
        const label = `${f.type}:`;
        if (!seen.has(label)) {
          seen.add(label);
          items.push({
            label,
            kind: CompletionItemKind.Class,
            detail: f.relation ? `userset (${f.type}:<id>#${f.relation})` : "user type",
            sortText: `1_${label}`,
          });
        }
        if (!f.relation && wildcardTypes.has(f.type)) {
          const wildcardLabel = `${f.type}:*`;
          if (!seen.has(wildcardLabel) && !existingSeqValues.has(wildcardLabel)) {
            seen.add(wildcardLabel);
            items.push({
              label: wildcardLabel,
              kind: CompletionItemKind.Constant,
              detail: "wildcard user",
              sortText: `1_${wildcardLabel}`,
            });
          }
        }
      }
      return applyValueTextEdit(items, position, ctx.rawPrefixLength, ctx.replacementRange);
    }
  }

  return [];
}
