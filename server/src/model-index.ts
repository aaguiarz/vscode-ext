import type { AuthorizationModel, ConditionParamTypeRef, Userset } from "@openfga/sdk";

export interface DirectUserType {
  type: string;
  relation?: string;
  wildcard?: boolean;
  condition?: string;
}

export interface TupleToUsersetRef {
  relation: string;
  tupleset: string;
}

export interface RelationInfo {
  name: string;
  directUserTypes: DirectUserType[];
  /** Sibling relations directly referenced in this relation's expression (computed usersets). */
  computedRelations: string[];
  /** `<relation> from <tupleset>` references in this relation's expression. */
  tupleToUsersets: TupleToUsersetRef[];
  /** True when the relation is solely `[...]` with no union, intersection, exclusion, or computed rewrite. */
  isPureDirect: boolean;
  /** True when the relation can be used on the right-hand side of `<rel> from <tupleset>`. */
  isValidTupleset: boolean;
  /** Distinct target object types when `isValidTupleset` is true. */
  tuplesetTargetTypes: string[];
}

export interface TypeInfo {
  name: string;
  relations: Map<string, RelationInfo>;
}

export interface ConditionParamInfo {
  name: string;
  type: string;
}

export interface ConditionInfo {
  name: string;
  parameters: Map<string, ConditionParamInfo>;
}

export interface ModelIndex {
  types: Map<string, TypeInfo>;
  conditions: Map<string, ConditionInfo>;
}

export const CONDITION_SCALAR_PARAM_TYPES = [
  "string",
  "int",
  "uint",
  "double",
  "bool",
  "timestamp",
  "duration",
  "ipaddress",
  "any",
] as const;

export const CONDITION_CONTAINER_PARAM_TYPES = ["list", "map"] as const;

export const CONDITION_PARAM_TYPES = [...CONDITION_SCALAR_PARAM_TYPES, ...CONDITION_CONTAINER_PARAM_TYPES] as const;

const TYPE_NAME_TO_DSL: Record<string, string> = {
  TYPE_NAME_ANY: "any",
  TYPE_NAME_BOOL: "bool",
  TYPE_NAME_STRING: "string",
  TYPE_NAME_INT: "int",
  TYPE_NAME_UINT: "uint",
  TYPE_NAME_DOUBLE: "double",
  TYPE_NAME_DURATION: "duration",
  TYPE_NAME_TIMESTAMP: "timestamp",
  TYPE_NAME_MAP: "map",
  TYPE_NAME_LIST: "list",
  TYPE_NAME_IPADDRESS: "ipaddress",
};

export function createEmptyModelIndex(): ModelIndex {
  return {
    types: new Map(),
    conditions: new Map(),
  };
}

export function formatConditionParamType(ref: ConditionParamTypeRef): string {
  const base = TYPE_NAME_TO_DSL[ref.type_name] ?? ref.type_name.toLowerCase();
  if (ref.generic_types && ref.generic_types.length > 0) {
    return `${base}<${ref.generic_types.map(formatConditionParamType).join(", ")}>`;
  }
  return base;
}

export function formatDirectUserType(ref: DirectUserType): string {
  let result = ref.type;
  if (ref.wildcard) {
    result += ":*";
  } else if (ref.relation) {
    result += `#${ref.relation}`;
  }
  if (ref.condition) {
    result += ` with ${ref.condition}`;
  }
  return result;
}

function isPureDirectUserset(userset: Userset | undefined): boolean {
  if (!userset) {
    return false;
  }
  return (
    userset.this !== undefined &&
    userset.union === undefined &&
    userset.intersection === undefined &&
    userset.difference === undefined &&
    userset.computedUserset === undefined &&
    userset.tupleToUserset === undefined
  );
}

function collectUsersetRefs(
  userset: Userset | undefined,
  computed: Set<string>,
  ttus: Map<string, TupleToUsersetRef>,
): void {
  if (!userset) {
    return;
  }
  if (userset.computedUserset?.relation) {
    computed.add(userset.computedUserset.relation);
  }
  if (userset.tupleToUserset?.tupleset?.relation && userset.tupleToUserset.computedUserset?.relation) {
    const ref: TupleToUsersetRef = {
      relation: userset.tupleToUserset.computedUserset.relation,
      tupleset: userset.tupleToUserset.tupleset.relation,
    };
    ttus.set(`${ref.relation}\0${ref.tupleset}`, ref);
  }
  for (const child of userset.union?.child ?? []) {
    collectUsersetRefs(child, computed, ttus);
  }
  for (const child of userset.intersection?.child ?? []) {
    collectUsersetRefs(child, computed, ttus);
  }
  if (userset.difference) {
    collectUsersetRefs(userset.difference.base, computed, ttus);
    collectUsersetRefs(userset.difference.subtract, computed, ttus);
  }
}

function createRelationInfo(
  name: string,
  directUserTypes: DirectUserType[],
  isPureDirect: boolean,
  computedRelations: string[] = [],
  tupleToUsersets: TupleToUsersetRef[] = [],
): RelationInfo {
  const isValidTupleset =
    isPureDirect && directUserTypes.length > 0 && directUserTypes.every((ref) => !ref.wildcard && !ref.relation);
  const tuplesetTargetTypes = isValidTupleset ? [...new Set(directUserTypes.map((ref) => ref.type))] : [];
  return {
    name,
    directUserTypes,
    computedRelations,
    tupleToUsersets,
    isPureDirect,
    isValidTupleset,
    tuplesetTargetTypes,
  };
}

export function buildModelIndexFromAuthorizationModel(model: Omit<AuthorizationModel, "id">): ModelIndex {
  const index = createEmptyModelIndex();

  for (const typeDef of model.type_definitions ?? []) {
    const relations = new Map<string, RelationInfo>();
    const metaRelations = typeDef.metadata?.relations ?? {};

    for (const [relName, userset] of Object.entries(typeDef.relations ?? {})) {
      const rawRefs = metaRelations[relName]?.directly_related_user_types ?? [];
      const directUserTypes: DirectUserType[] = rawRefs.map((ref) => ({
        type: ref.type,
        relation: ref.relation || undefined,
        wildcard: ref.wildcard !== undefined ? true : undefined,
        condition: ref.condition || undefined,
      }));
      const computed = new Set<string>();
      const ttus = new Map<string, TupleToUsersetRef>();
      collectUsersetRefs(userset, computed, ttus);
      relations.set(
        relName,
        createRelationInfo(relName, directUserTypes, isPureDirectUserset(userset), [...computed], [...ttus.values()]),
      );
    }

    index.types.set(typeDef.type, {
      name: typeDef.type,
      relations,
    });
  }

  for (const [condName, cond] of Object.entries(model.conditions ?? {})) {
    const parameters = new Map<string, ConditionParamInfo>();
    for (const [paramName, paramRef] of Object.entries(cond.parameters ?? {})) {
      parameters.set(paramName, {
        name: paramName,
        type: formatConditionParamType(paramRef),
      });
    }
    index.conditions.set(condName, {
      name: condName,
      parameters,
    });
  }

  return index;
}

export function stripLineComment(line: string, mode: "dsl" | "cel" = "dsl"): string {
  let inSingle = false;
  let inDouble = false;
  let escaped = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (escaped) {
      escaped = false;
      continue;
    }
    if (ch === "\\" && (inSingle || inDouble)) {
      escaped = true;
      continue;
    }
    if (ch === "'" && !inDouble) {
      inSingle = !inSingle;
      continue;
    }
    if (ch === '"' && !inSingle) {
      inDouble = !inDouble;
      continue;
    }
    if (!inSingle && !inDouble) {
      if (mode === "dsl" && ch === "#" && (i === 0 || /\s/.test(line[i - 1]))) {
        return line.slice(0, i);
      }
      if (mode === "cel" && ch === "/" && line[i + 1] === "/") {
        return line.slice(0, i);
      }
    }
  }
  return line;
}

export function isInLineComment(lineBeforeCursor: string, mode: "dsl" | "cel" = "dsl"): boolean {
  return stripLineComment(lineBeforeCursor, mode).length < lineBeforeCursor.length;
}

export function isInsideStringLiteral(text: string): boolean {
  let inSingle = false;
  let inDouble = false;
  let escaped = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (escaped) {
      escaped = false;
      continue;
    }
    if (ch === "\\" && (inSingle || inDouble)) {
      escaped = true;
      continue;
    }
    if (ch === "'" && !inDouble) {
      inSingle = !inSingle;
    } else if (ch === '"' && !inSingle) {
      inDouble = !inDouble;
    }
  }
  return inSingle || inDouble;
}

export function countBraceDelta(text: string): number {
  let delta = 0;
  let inSingle = false;
  let inDouble = false;
  let escaped = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (escaped) {
      escaped = false;
      continue;
    }
    if (ch === "\\" && (inSingle || inDouble)) {
      escaped = true;
      continue;
    }
    if (ch === "'" && !inDouble) {
      inSingle = !inSingle;
    } else if (ch === '"' && !inSingle) {
      inDouble = !inDouble;
    } else if (!inSingle && !inDouble) {
      if (ch === "{") delta++;
      else if (ch === "}") delta--;
    }
  }
  return delta;
}

function parseDirectUserTypeEntry(raw: string): DirectUserType | undefined {
  const trimmed = raw.trim();
  if (!trimmed) {
    return undefined;
  }

  const withMatch = /^([^\s:#,]+(?::\*|#[^\s:#,]+)?)\s+with\s+([^\s:#,]+)$/.exec(trimmed);
  const target = withMatch ? withMatch[1] : trimmed;
  const condition = withMatch ? withMatch[2] : undefined;

  if (target.endsWith(":*")) {
    const type = target.slice(0, -2);
    return type ? { type, wildcard: true, condition } : undefined;
  }
  const hashIdx = target.indexOf("#");
  if (hashIdx > 0) {
    const type = target.slice(0, hashIdx);
    const relation = target.slice(hashIdx + 1);
    return type && relation ? { type, relation, condition } : undefined;
  }
  if (/^[^\s:#,]+$/.test(target)) {
    return { type: target, condition };
  }
  return undefined;
}

const EXPRESSION_KEYWORDS = new Set(["or", "and", "but", "not", "from"]);

export interface ParsedDefineExpression {
  directUserTypes: DirectUserType[];
  computedRelations: string[];
  tupleToUsersets: TupleToUsersetRef[];
  isPureDirect: boolean;
}

export function parseDefineExpression(expr: string): ParsedDefineExpression {
  const directUserTypes: DirectUserType[] = [];
  const bracketMatches = [...expr.matchAll(/\[([^\]]*)\]/g)];

  for (const match of bracketMatches) {
    for (const part of match[1].split(",")) {
      const parsed = parseDirectUserTypeEntry(part);
      if (parsed) {
        directUserTypes.push(parsed);
      }
    }
  }

  const withoutBrackets = expr.replace(/\[[^\]]*\]/g, " ").trim();
  const isPureDirect = bracketMatches.length === 1 && withoutBrackets.length === 0;

  const computed = new Set<string>();
  const ttus = new Map<string, TupleToUsersetRef>();
  const tokens = withoutBrackets.match(/[^\s()]+/g) ?? [];
  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i];
    if (EXPRESSION_KEYWORDS.has(tok)) {
      continue;
    }
    if (tokens[i + 1] === "from") {
      const tupleset = tokens[i + 2];
      if (tupleset && !EXPRESSION_KEYWORDS.has(tupleset)) {
        ttus.set(`${tok}\0${tupleset}`, { relation: tok, tupleset });
        i += 2;
      } else {
        i += 1;
      }
      continue;
    }
    computed.add(tok);
  }

  return {
    directUserTypes,
    computedRelations: [...computed],
    tupleToUsersets: [...ttus.values()],
    isPureDirect,
  };
}

function collectRelationSubjectTypes(
  modelIndex: ModelIndex,
  typeName: string,
  relationName: string,
  result: Set<string>,
  visited: Set<string>,
): void {
  const key = `${typeName}#${relationName}`;
  if (visited.has(key)) {
    return;
  }
  visited.add(key);

  const rel = modelIndex.types.get(typeName)?.relations.get(relationName);
  if (!rel) {
    return;
  }

  collectParsedRefsSubjectTypes(modelIndex, typeName, rel, result, visited);
}

function collectParsedRefsSubjectTypes(
  modelIndex: ModelIndex,
  typeName: string,
  refs: Pick<ParsedDefineExpression, "directUserTypes" | "computedRelations" | "tupleToUsersets">,
  result: Set<string>,
  visited: Set<string>,
): void {
  for (const ref of refs.directUserTypes) {
    if (ref.relation) {
      if (modelIndex.types.get(ref.type)?.relations.has(ref.relation)) {
        collectRelationSubjectTypes(modelIndex, ref.type, ref.relation, result, visited);
      } else {
        result.add(ref.type);
      }
    } else {
      result.add(ref.type);
    }
  }

  for (const compRel of refs.computedRelations) {
    collectRelationSubjectTypes(modelIndex, typeName, compRel, result, visited);
  }

  for (const ttu of refs.tupleToUsersets) {
    const ts = modelIndex.types.get(typeName)?.relations.get(ttu.tupleset);
    for (const targetType of ts?.tuplesetTargetTypes ?? []) {
      collectRelationSubjectTypes(modelIndex, targetType, ttu.relation, result, visited);
    }
  }
}

/**
 * Resolves the concrete subject types reachable by `typeName#relationName` through direct assignments,
 * usersets (`group#member`), computed sibling relations, and `<rel> from <tupleset>` rewrites.
 */
export function getRelationSubjectTypes(modelIndex: ModelIndex, typeName: string, relationName: string): Set<string> {
  const result = new Set<string>();
  collectRelationSubjectTypes(modelIndex, typeName, relationName, result, new Set());
  return result;
}

/**
 * Resolves the concrete subject types of a partial DSL relation expression on `typeName`.
 */
export function getExpressionSubjectTypes(modelIndex: ModelIndex, typeName: string, expr: string): Set<string> {
  const result = new Set<string>();
  const parsed = parseDefineExpression(expr);
  collectParsedRefsSubjectTypes(modelIndex, typeName, parsed, result, new Set());
  return result;
}

export interface RelationReachableSubjects {
  /** Concrete subject types reachable directly, via usersets, computed relations, or TTUs (e.g., `user`, `folder`). */
  subjectTypes: Set<string>;
  /** Userset references (`<type>#<relation>`) directly reachable via computed relations or TTUs. */
  usersetRefs: Set<string>;
}

function collectRelationReachableSubjects(
  modelIndex: ModelIndex,
  typeName: string,
  relationName: string,
  out: RelationReachableSubjects,
  visited: Set<string>,
): void {
  const key = `${typeName}#${relationName}`;
  if (visited.has(key)) {
    return;
  }
  visited.add(key);

  const rel = modelIndex.types.get(typeName)?.relations.get(relationName);
  if (!rel) {
    return;
  }

  for (const ref of rel.directUserTypes) {
    if (ref.relation) {
      out.usersetRefs.add(`${ref.type}#${ref.relation}`);
      if (modelIndex.types.get(ref.type)?.relations.has(ref.relation)) {
        collectRelationReachableSubjects(modelIndex, ref.type, ref.relation, out, visited);
      } else {
        out.subjectTypes.add(ref.type);
      }
    } else {
      out.subjectTypes.add(ref.type);
    }
  }

  for (const compRel of rel.computedRelations) {
    collectRelationReachableSubjects(modelIndex, typeName, compRel, out, visited);
  }

  for (const ttu of rel.tupleToUsersets) {
    const ts = modelIndex.types.get(typeName)?.relations.get(ttu.tupleset);
    for (const targetType of ts?.tuplesetTargetTypes ?? []) {
      collectRelationReachableSubjects(modelIndex, targetType, ttu.relation, out, visited);
    }
  }
}

/**
 * Returns both resolved subject types and directly reachable userset refs (`<type>#<rel>`)
 * for `typeName#relationName`. Used to filter `.fga.yaml` assertions by user / user_filter.
 */
export function getRelationReachableSubjects(
  modelIndex: ModelIndex,
  typeName: string,
  relationName: string,
): RelationReachableSubjects {
  const out: RelationReachableSubjects = {
    subjectTypes: new Set(),
    usersetRefs: new Set(),
  };
  collectRelationReachableSubjects(modelIndex, typeName, relationName, out, new Set());
  return out;
}

export function parseConditionParams(rawParams: string): Map<string, ConditionParamInfo> {
  const parameters = new Map<string, ConditionParamInfo>();
  for (const part of rawParams.split(",")) {
    const match = /^\s*([A-Za-z_][A-Za-z0-9_]*)\s*:\s*([A-Za-z_][A-Za-z0-9_<>,\s]*)\s*$/.exec(part);
    if (match) {
      parameters.set(match[1], {
        name: match[1],
        type: match[2].replace(/\s+/g, " ").trim(),
      });
    }
  }
  return parameters;
}

/**
 * Tolerant, line-based DSL extractor used when the full parser fails mid-edit.
 */
export function buildModelIndexFromDslTolerant(dsl: string): ModelIndex {
  const index = createEmptyModelIndex();
  const lines = dsl.split(/\r\n?|\n/);

  let currentType: TypeInfo | undefined;
  let pendingDefine: { type: TypeInfo; name: string; exprParts: string[] } | undefined;
  let activeCondition: { name: string; headerParts: string[]; seenOpenBrace: boolean; braceDepth: number } | undefined;

  const flushDefine = () => {
    if (!pendingDefine) {
      return;
    }
    const expr = pendingDefine.exprParts.join(" ").trim();
    const { directUserTypes, isPureDirect, computedRelations, tupleToUsersets } = parseDefineExpression(expr);
    pendingDefine.type.relations.set(
      pendingDefine.name,
      createRelationInfo(pendingDefine.name, directUserTypes, isPureDirect, computedRelations, tupleToUsersets),
    );
    pendingDefine = undefined;
  };

  const recordConditionHeader = (name: string, headerParts: string[]) => {
    const joined = headerParts.join(" ");
    const openParen = joined.indexOf("(");
    const closeParen = joined.indexOf(")", openParen + 1);
    const paramText = openParen >= 0 ? joined.slice(openParen + 1, closeParen >= 0 ? closeParen : undefined) : "";
    index.conditions.set(name, {
      name,
      parameters: parseConditionParams(paramText),
    });
  };

  const topLevelDeclPattern = /^\s*(?:model|module|condition|(?:extend\s+)?type)\b/;

  for (const rawLine of lines) {
    if (activeCondition) {
      if (activeCondition.seenOpenBrace) {
        const celLine = stripLineComment(rawLine, "cel");
        activeCondition.braceDepth += countBraceDelta(celLine);
        if (activeCondition.braceDepth <= 0) {
          activeCondition = undefined;
        }
        continue;
      }

      const dslLine = stripLineComment(rawLine, "dsl").trimEnd();
      if (!dslLine.trim()) {
        continue;
      }

      if (topLevelDeclPattern.test(dslLine)) {
        // Previous condition header was never finished with `{`; record what we have and process this line.
        recordConditionHeader(activeCondition.name, activeCondition.headerParts);
        activeCondition = undefined;
      } else {
        const braceIdx = dslLine.indexOf("{");
        if (braceIdx >= 0) {
          activeCondition.headerParts.push(dslLine.slice(0, braceIdx));
          recordConditionHeader(activeCondition.name, activeCondition.headerParts);
          activeCondition.seenOpenBrace = true;
          const celRest = stripLineComment(rawLine.slice(rawLine.indexOf("{")), "cel");
          activeCondition.braceDepth += countBraceDelta(celRest);
          if (activeCondition.braceDepth <= 0) {
            activeCondition = undefined;
          }
        } else {
          activeCondition.headerParts.push(dslLine);
        }
        continue;
      }
    }

    const code = stripLineComment(rawLine, "dsl").trimEnd();
    if (!code.trim()) {
      continue;
    }

    const typeMatch = /^\s*(?:extend\s+)?type\s+([A-Za-z0-9_-]+)\s*$/.exec(code);
    if (typeMatch) {
      flushDefine();
      const typeName = typeMatch[1];
      let typeInfo = index.types.get(typeName);
      if (!typeInfo) {
        typeInfo = { name: typeName, relations: new Map() };
        index.types.set(typeName, typeInfo);
      }
      currentType = typeInfo;
      continue;
    }

    const conditionMatch = /^\s*condition\s+([A-Za-z0-9_-]+)(.*)$/.exec(code);
    if (conditionMatch) {
      flushDefine();
      currentType = undefined;
      const rest = conditionMatch[2];
      const braceIdx = rest.indexOf("{");
      if (braceIdx >= 0) {
        recordConditionHeader(conditionMatch[1], [rest.slice(0, braceIdx)]);
        const celRest = stripLineComment(rawLine.slice(rawLine.indexOf("{")), "cel");
        const braceDepth = countBraceDelta(celRest);
        if (braceDepth > 0) {
          activeCondition = {
            name: conditionMatch[1],
            headerParts: [rest.slice(0, braceIdx)],
            seenOpenBrace: true,
            braceDepth,
          };
        }
      } else {
        activeCondition = {
          name: conditionMatch[1],
          headerParts: [rest],
          seenOpenBrace: false,
          braceDepth: 0,
        };
      }
      continue;
    }

    if (/^\s*(?:model|module)\b/.test(code)) {
      flushDefine();
      currentType = undefined;
      continue;
    }

    if (/^\s*relations\b/.test(code)) {
      flushDefine();
      continue;
    }

    const defineMatch = /^\s*define\s+([A-Za-z0-9_-]+)\s*:(.*)$/.exec(code);
    if (defineMatch && currentType) {
      flushDefine();
      pendingDefine = {
        type: currentType,
        name: defineMatch[1],
        exprParts: [defineMatch[2]],
      };
      continue;
    }

    if (pendingDefine) {
      pendingDefine.exprParts.push(code);
    }
  }

  flushDefine();
  if (activeCondition && !activeCondition.seenOpenBrace) {
    recordConditionHeader(activeCondition.name, activeCondition.headerParts);
  }

  return index;
}

export function mergeModelIndexes(base: ModelIndex, overlay: ModelIndex): ModelIndex {
  const merged = createEmptyModelIndex();

  for (const [typeName, typeInfo] of base.types) {
    merged.types.set(typeName, {
      name: typeName,
      relations: new Map(typeInfo.relations),
    });
  }

  for (const [typeName, typeInfo] of overlay.types) {
    const existing = merged.types.get(typeName);
    if (!existing) {
      merged.types.set(typeName, {
        name: typeName,
        relations: new Map(typeInfo.relations),
      });
    } else {
      for (const [relName, relInfo] of typeInfo.relations) {
        existing.relations.set(relName, relInfo);
      }
    }
  }

  for (const [condName, condInfo] of base.conditions) {
    merged.conditions.set(condName, {
      name: condName,
      parameters: new Map(condInfo.parameters),
    });
  }

  for (const [condName, condInfo] of overlay.conditions) {
    merged.conditions.set(condName, {
      name: condName,
      parameters: new Map(condInfo.parameters),
    });
  }

  return merged;
}
