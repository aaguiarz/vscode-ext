import { CompletionItem, CompletionItemKind, Position, Range, TextEdit } from "vscode-languageserver";
import {
  CONDITION_PARAM_TYPES,
  CONDITION_SCALAR_PARAM_TYPES,
  ConditionInfo,
  ModelIndex,
  TypeInfo,
  countBraceDelta,
  getExpressionSubjectTypes,
  getRelationSubjectTypes,
  isInLineComment,
  isInsideStringLiteral,
  parseConditionParams,
  parseDefineExpression,
  stripLineComment,
} from "./model-index";

interface ActiveDefine {
  name: string;
  indent: number;
  exprParts: string[];
}

interface ActiveCondition {
  name: string;
  headerParts: string[];
  seenOpenBrace: boolean;
  braceDepth: number;
}

const TOP_LEVEL_DECL_PATTERN = /^\s*(?:model|module|condition|(?:extend\s+)?type)\b/;

function applyPrefixTextEdit(
  items: CompletionItem[],
  position: Position,
  prefix: string,
  suffix = "",
): CompletionItem[] {
  if (!prefix || (!suffix && !/[.-]/.test(prefix))) {
    return items;
  }
  const range = Range.create(
    position.line,
    position.character - prefix.length,
    position.line,
    position.character + suffix.length,
  );
  return items.map((item) => ({
    ...item,
    textEdit: TextEdit.replace(range, item.insertText ?? item.label),
  }));
}

function getConditionParamTypeCompletions(headerBeforeCursor: string): CompletionItem[] {
  const openParen = headerBeforeCursor.lastIndexOf("(");
  if (openParen < 0 || headerBeforeCursor.indexOf(")", openParen) >= 0) {
    return [];
  }
  const insideParens = headerBeforeCursor.slice(openParen + 1);
  const segment = insideParens.slice(insideParens.lastIndexOf(",") + 1);

  if (/^\s*[A-Za-z_][A-Za-z0-9_]*\s*:\s*(?:list|map)\s*<\s*[A-Za-z]*$/.test(segment)) {
    return CONDITION_SCALAR_PARAM_TYPES.map((typeName) => ({
      label: typeName,
      kind: CompletionItemKind.TypeParameter,
      detail: "Condition element type",
    }));
  }

  if (/^\s*[A-Za-z_][A-Za-z0-9_]*\s*:\s*[A-Za-z]*$/.test(segment)) {
    return CONDITION_PARAM_TYPES.map((typeName) => ({
      label: typeName,
      kind: CompletionItemKind.TypeParameter,
      detail: "Condition parameter type",
    }));
  }

  return [];
}

const CEL_STANDALONE_HELPERS: { label: string; kind: CompletionItemKind; detail: string }[] = [
  { label: "in", kind: CompletionItemKind.Keyword, detail: "CEL membership operator" },
  { label: "ip", kind: CompletionItemKind.Function, detail: "ip(value: string) -> ipaddress" },
  { label: "duration", kind: CompletionItemKind.Function, detail: "duration(value: string) -> duration" },
  { label: "timestamp", kind: CompletionItemKind.Function, detail: "timestamp(value: string) -> timestamp" },
  { label: "size", kind: CompletionItemKind.Function, detail: "size(value: string | list | map) -> int" },
];

const CEL_MEMBER_METHODS: { label: string; kind: CompletionItemKind; detail: string }[] = [
  { label: "in_cidr", kind: CompletionItemKind.Method, detail: "in_cidr(cidr: string) -> bool" },
  { label: "startsWith", kind: CompletionItemKind.Method, detail: "startsWith(prefix: string) -> bool" },
  { label: "endsWith", kind: CompletionItemKind.Method, detail: "endsWith(suffix: string) -> bool" },
  { label: "contains", kind: CompletionItemKind.Method, detail: "contains(substr: string) -> bool" },
  { label: "size", kind: CompletionItemKind.Method, detail: "size() -> int" },
];

function getConditionBodyCompletions(
  cond: ActiveCondition,
  lineBeforeCursor: string,
  modelIndex: ModelIndex,
): CompletionItem[] {
  if (isInLineComment(lineBeforeCursor, "cel") || isInsideStringLiteral(lineBeforeCursor)) {
    return [];
  }

  // Member access (`param.|`) -> CEL string/collection methods
  if (/\.\s*[A-Za-z0-9_]*$/.test(lineBeforeCursor)) {
    return CEL_MEMBER_METHODS.map((m) => ({
      label: m.label,
      kind: m.kind,
      detail: m.detail,
    }));
  }

  const header = cond.headerParts.join(" ");
  const openParen = header.indexOf("(");
  const closeParen = header.indexOf(")", openParen + 1);
  const rawParams = openParen >= 0 ? header.slice(openParen + 1, closeParen >= 0 ? closeParen : undefined) : "";
  const headerParams = parseConditionParams(rawParams);
  const indexedParams = modelIndex.conditions.get(cond.name)?.parameters;
  const params = headerParams.size > 0 ? headerParams : indexedParams;

  const items: CompletionItem[] = [];
  if (params) {
    for (const param of params.values()) {
      items.push({
        label: param.name,
        kind: CompletionItemKind.Variable,
        detail: param.type,
        sortText: `0_${param.name}`,
      });
    }
  }

  for (const helper of CEL_STANDALONE_HELPERS) {
    items.push({
      label: helper.label,
      kind: helper.kind,
      detail: helper.detail,
      sortText: `1_${helper.label}`,
    });
  }

  return items;
}

function formatConditionSignature(cond: ConditionInfo): string {
  const params = [...cond.parameters.values()].map((p) => `${p.name}: ${p.type}`);
  return `(${params.join(", ")})`;
}

function getBracketCompletions(
  insideBracket: string,
  position: Position,
  lineAfterCursor: string,
  modelIndex: ModelIndex,
): CompletionItem[] {
  const suffix = /^[A-Za-z0-9_.-]*/.exec(lineAfterCursor)?.[0] ?? "";
  const lastComma = insideBracket.lastIndexOf(",");
  const previousEntries =
    lastComma >= 0
      ? insideBracket
          .slice(0, lastComma)
          .split(",")
          .map((e) => e.trim())
      : [];
  const usedBareTypes = new Set<string>();
  const usedBareUsersets = new Set<string>();
  for (const entry of previousEntries) {
    if (!entry) continue;
    if (/^[^\s:#,]+$/.test(entry)) {
      usedBareTypes.add(entry);
    } else if (/^[^\s:#,]+#[^\s:#,]+$/.test(entry)) {
      usedBareUsersets.add(entry);
    }
  }

  const segment = insideBracket.slice(lastComma + 1).trimStart();

  // After `<type>:` -> suggest wildcard `*`
  if (/^[^\s:#,]+:$/.test(segment)) {
    return [
      {
        label: "*",
        kind: CompletionItemKind.Operator,
        detail: "Wildcard (type-bound public access)",
      },
    ];
  }

  // After `<type>#` -> suggest relations defined on `<type>` (skipping exact bare usersets already listed)
  const usersetMatch = /^([^\s:#,]+)#([^\s:#,]*)$/.exec(segment);
  if (usersetMatch) {
    const targetType = modelIndex.types.get(usersetMatch[1]);
    if (!targetType) {
      return [];
    }
    const items = [...targetType.relations.values()]
      .filter((rel) => !usedBareUsersets.has(`${targetType.name}#${rel.name}`))
      .map((rel) => ({
        label: rel.name,
        kind: CompletionItemKind.Property,
        detail: `${targetType.name}#${rel.name}`,
      }));
    return applyPrefixTextEdit(items, position, usersetMatch[2], suffix);
  }

  // After `<typeRef> with ` -> suggest condition names
  const withCondMatch = /^[^\s:#,]+(?::\*|#[^\s:#,]+)?\s+with\s+([^\s:#,]*)$/.exec(segment);
  if (withCondMatch) {
    const items = [...modelIndex.conditions.values()].map((cond) => ({
      label: cond.name,
      kind: CompletionItemKind.Function,
      detail: `condition ${cond.name}${formatConditionSignature(cond)}`,
    }));
    return applyPrefixTextEdit(items, position, withCondMatch[1], suffix);
  }

  // After `<typeRef> ` -> suggest `with` keyword
  if (/^[^\s:#,]+(?::\*|#[^\s:#,]+)?\s+[A-Za-z]*$/.test(segment)) {
    return [
      {
        label: "with",
        kind: CompletionItemKind.Keyword,
        detail: "Attach a condition to this type restriction",
      },
    ];
  }

  // Start of entry -> suggest model types, skipping exact bare types already listed without `:*`/`#`/`with`
  if (/^[^\s:#,]*$/.test(segment)) {
    const items = [...modelIndex.types.values()]
      .filter((t) => !usedBareTypes.has(t.name))
      .map((t) => ({
        label: t.name,
        kind: CompletionItemKind.Class,
        detail: "type",
      }));
    return applyPrefixTextEdit(items, position, segment, suffix);
  }

  return [];
}

function getTuplesetCompletions(
  currentType: TypeInfo | undefined,
  currentRelName: string,
  leftRel: string | undefined,
  expectedTypes: Set<string>,
  modelIndex: ModelIndex,
): CompletionItem[] {
  if (!currentType) {
    return [];
  }

  const validTuplesets = [...currentType.relations.values()].filter(
    (rel) => rel.isValidTupleset && rel.name !== currentRelName,
  );
  if (validTuplesets.length === 0) {
    return [];
  }

  if (leftRel) {
    const matching = validTuplesets
      .map((ts) => {
        const matchingTypes = ts.tuplesetTargetTypes.filter((t) => modelIndex.types.get(t)?.relations.has(leftRel));
        return { ts, matchingTypes };
      })
      .filter((entry) => entry.matchingTypes.length > 0);

    if (matching.length > 0) {
      let filtered = matching;
      if (expectedTypes.size > 0) {
        const typeCompatible = matching.filter(({ matchingTypes }) => {
          const subjectTypes = new Set<string>();
          for (const targetType of matchingTypes) {
            for (const s of getRelationSubjectTypes(modelIndex, targetType, leftRel)) {
              subjectTypes.add(s);
            }
          }
          return isSubjectTypeCompatible(subjectTypes, expectedTypes);
        });
        filtered = typeCompatible;
        if (filtered.length === 0) {
          return [];
        }
      }

      return filtered.map(({ ts, matchingTypes }) => ({
        label: ts.name,
        kind: CompletionItemKind.Property,
        detail: `${matchingTypes.join(", ")} (defines ${leftRel})`,
        sortText: `0_${ts.name}`,
      }));
    }
  }

  return validTuplesets.map((ts) => ({
    label: ts.name,
    kind: CompletionItemKind.Property,
    detail: `→ ${ts.tuplesetTargetTypes.join(", ")}`,
    sortText: `0_${ts.name}`,
  }));
}

function isSubjectTypeCompatible(candidateTypes: Set<string>, expectedTypes: Set<string>): boolean {
  if (expectedTypes.size === 0 || candidateTypes.size === 0) {
    return true;
  }
  for (const t of candidateTypes) {
    if (expectedTypes.has(t)) {
      return true;
    }
  }
  return false;
}

function getExpressionTermCompletions(
  currentType: TypeInfo | undefined,
  currentRelName: string,
  completedExpr: string,
  modelIndex: ModelIndex,
): CompletionItem[] {
  if (!currentType) {
    return [];
  }

  const parsedCompleted = parseDefineExpression(completedExpr);
  const usedRelations = new Set(parsedCompleted.computedRelations);
  const usedTtus = new Set(parsedCompleted.tupleToUsersets.map((t) => `${t.relation} from ${t.tupleset}`));
  const expectedTypes = getExpressionSubjectTypes(modelIndex, currentType.name, completedExpr);

  const items: CompletionItem[] = [];

  // 1. Sibling relations on the current type
  for (const rel of currentType.relations.values()) {
    if (rel.name === currentRelName || usedRelations.has(rel.name)) {
      continue;
    }
    if (expectedTypes.size > 0) {
      const candidateTypes = getRelationSubjectTypes(modelIndex, currentType.name, rel.name);
      if (!isSubjectTypeCompatible(candidateTypes, expectedTypes)) {
        continue;
      }
    }
    items.push({
      label: rel.name,
      kind: CompletionItemKind.Property,
      detail: `${currentType.name}#${rel.name}`,
      sortText: `0_${rel.name}`,
    });
  }

  // 2. `<targetRel> from <tuplesetRel>` candidates derived from valid tupleset relations
  const ttuTargets = new Map<string, { targetRel: string; tupleset: string; targetTypes: Set<string> }>();
  for (const ts of currentType.relations.values()) {
    if (!ts.isValidTupleset || ts.name === currentRelName) {
      continue;
    }
    for (const targetTypeName of ts.tuplesetTargetTypes) {
      const targetType = modelIndex.types.get(targetTypeName);
      if (!targetType) {
        continue;
      }
      for (const targetRel of targetType.relations.values()) {
        const label = `${targetRel.name} from ${ts.name}`;
        let entry = ttuTargets.get(label);
        if (!entry) {
          entry = { targetRel: targetRel.name, tupleset: ts.name, targetTypes: new Set() };
          ttuTargets.set(label, entry);
        }
        entry.targetTypes.add(targetTypeName);
      }
    }
  }

  for (const [label, entry] of ttuTargets) {
    if (usedTtus.has(label)) {
      continue;
    }
    if (expectedTypes.size > 0) {
      const candidateTypes = new Set<string>();
      for (const targetTypeName of entry.targetTypes) {
        for (const subjectType of getRelationSubjectTypes(modelIndex, targetTypeName, entry.targetRel)) {
          candidateTypes.add(subjectType);
        }
      }
      if (!isSubjectTypeCompatible(candidateTypes, expectedTypes)) {
        continue;
      }
    }
    items.push({
      label,
      kind: CompletionItemKind.Reference,
      detail: `${[...entry.targetTypes].join(", ")}#${entry.targetRel}`,
      sortText: `1_${entry.targetRel}_${entry.tupleset}`,
    });
  }

  return items;
}

function getExpressionCompletions(
  exprBeforeCursor: string,
  position: Position,
  currentTypeName: string | undefined,
  currentRelName: string,
  lineAfterCursor: string,
  modelIndex: ModelIndex,
): CompletionItem[] {
  const suffix = /^[A-Za-z0-9_.-]*/.exec(lineAfterCursor)?.[0] ?? "";
  // Check if cursor is inside an unclosed `[`
  const lastOpenBracket = exprBeforeCursor.lastIndexOf("[");
  const lastCloseBracket = exprBeforeCursor.lastIndexOf("]");
  if (lastOpenBracket > lastCloseBracket) {
    return getBracketCompletions(exprBeforeCursor.slice(lastOpenBracket + 1), position, lineAfterCursor, modelIndex);
  }

  // Require whitespace after a closing `]` or `)` before suggesting binary operators
  if (/[\])]$/.test(exprBeforeCursor)) {
    return [];
  }

  const currentType = currentTypeName ? modelIndex.types.get(currentTypeName) : undefined;

  // Collapse completed `[...]` blocks to a single token so bracket contents don't interfere
  const collapsed = exprBeforeCursor.replace(/\[[^\]]*\]/g, " __DIRECT__ ");
  const tokens = collapsed.match(/\(|\)|[^\s()]+/g) ?? [];
  const endsWithWord = /[A-Za-z0-9_-]$/.test(collapsed);
  const prefix = endsWithWord ? (tokens[tokens.length - 1] ?? "") : "";
  const prevTokens = endsWithWord ? tokens.slice(0, -1) : tokens;
  const lastToken = prevTokens[prevTokens.length - 1];
  const prevPrevToken = prevTokens[prevTokens.length - 2];

  // After `<rel> from ` -> suggest valid tupleset relations
  if (lastToken === "from") {
    const leftRel =
      prevPrevToken && prevPrevToken !== "__DIRECT__" && prevPrevToken !== "(" ? prevPrevToken : undefined;
    const exprBeforeCurrentTtu = exprBeforeCursor.replace(/[^\s()]+\s+from\s+[^\s()]*$/, "");
    const expectedTypes = currentType
      ? getExpressionSubjectTypes(modelIndex, currentType.name, exprBeforeCurrentTtu)
      : new Set<string>();
    return applyPrefixTextEdit(
      getTuplesetCompletions(currentType, currentRelName, leftRel, expectedTypes, modelIndex),
      position,
      prefix,
      suffix,
    );
  }

  // After `but ` -> suggest `not`
  if (lastToken === "but") {
    return [
      {
        label: "not",
        kind: CompletionItemKind.Keyword,
        detail: "Exclusion operator (but not)",
      },
    ];
  }

  // Expecting a term (start of expression or after binary operator / `(`)
  if (!lastToken || lastToken === "or" || lastToken === "and" || lastToken === "not" || lastToken === "(") {
    const completedExpr = endsWithWord
      ? exprBeforeCursor.slice(0, exprBeforeCursor.length - prefix.length)
      : exprBeforeCursor;
    return applyPrefixTextEdit(
      getExpressionTermCompletions(currentType, currentRelName, completedExpr, modelIndex),
      position,
      prefix,
      suffix,
    );
  }

  // After a completed term -> suggest operators
  const items: CompletionItem[] = [];
  const isStandaloneIdent = lastToken !== "__DIRECT__" && lastToken !== ")" && prevPrevToken !== "from";

  if (isStandaloneIdent && currentType) {
    const validTuplesets = [...currentType.relations.values()].filter(
      (r) => r.isValidTupleset && r.name !== currentRelName,
    );
    if (validTuplesets.length > 0) {
      const matchesAnyTarget = validTuplesets.some((ts) =>
        ts.tuplesetTargetTypes.some((t) => modelIndex.types.get(t)?.relations.has(lastToken)),
      );
      items.push({
        label: "from",
        kind: CompletionItemKind.Keyword,
        detail: "Reference relation on related object",
        sortText: matchesAnyTarget ? "0_from" : "2_from",
      });
    }
  }

  items.push(
    { label: "or", kind: CompletionItemKind.Keyword, detail: "Union operator", sortText: "1_or" },
    { label: "and", kind: CompletionItemKind.Keyword, detail: "Intersection operator", sortText: "1_and" },
    { label: "but not", kind: CompletionItemKind.Keyword, detail: "Exclusion operator", sortText: "1_but_not" },
  );

  return items;
}

function hasUnclosedDelimiter(expr: string): boolean {
  let openBrackets = 0;
  let openParens = 0;
  for (const ch of expr) {
    if (ch === "[") openBrackets++;
    else if (ch === "]") openBrackets = Math.max(0, openBrackets - 1);
    else if (ch === "(") openParens++;
    else if (ch === ")") openParens = Math.max(0, openParens - 1);
  }
  return openBrackets > 0 || openParens > 0;
}

function endsWithTrailingOperator(expr: string): boolean {
  const trimmed = expr.trimEnd();
  if (!trimmed) {
    return false;
  }
  return /(?:^|\s)(?:or|and|but|not|from)$|,$/.test(trimmed);
}

function getTopLevelKeywords(): CompletionItem[] {
  return [
    { label: "model", kind: CompletionItemKind.Keyword, detail: "Authorization model header" },
    { label: "module", kind: CompletionItemKind.Keyword, detail: "Modular model module name" },
    { label: "type", kind: CompletionItemKind.Keyword, detail: "Define an object type" },
    { label: "extend type", kind: CompletionItemKind.Keyword, detail: "Extend a type defined in another module" },
    { label: "condition", kind: CompletionItemKind.Keyword, detail: "Define a CEL condition" },
  ];
}

export function getDslCompletions(text: string, position: Position, modelIndex: ModelIndex): CompletionItem[] {
  const lines = text.split(/\r\n?|\n/);
  if (position.line < 0 || position.line >= lines.length) {
    return [];
  }

  // Single pass over lines 0..position.line-1 tracking condition, model, type, relations, and define scope
  let inModel = false;
  let hasSchema = false;
  let currentType: string | undefined;
  let inRelations = false;
  let activeDefine: ActiveDefine | undefined;
  let activeCondition: ActiveCondition | undefined;

  for (let i = 0; i < position.line; i++) {
    const rawLine = lines[i];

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

      if (TOP_LEVEL_DECL_PATTERN.test(dslLine)) {
        // Previous condition header was unfinished; reset and process this line normally
        activeCondition = undefined;
      } else {
        const braceIdx = dslLine.indexOf("{");
        if (braceIdx >= 0) {
          activeCondition.headerParts.push(dslLine.slice(0, braceIdx));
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

    if (/^\s*model\b/.test(code)) {
      inModel = true;
      hasSchema = false;
      currentType = undefined;
      inRelations = false;
      activeDefine = undefined;
      continue;
    }

    if (inModel && /^\s+schema\b/.test(code)) {
      hasSchema = true;
      continue;
    }

    if (/^\s*module\b/.test(code)) {
      inModel = false;
      hasSchema = false;
      currentType = undefined;
      inRelations = false;
      activeDefine = undefined;
      continue;
    }

    const typeMatch = /^\s*(?:extend\s+)?type\s+([A-Za-z0-9_-]+)\s*$/.exec(code);
    if (typeMatch) {
      inModel = false;
      hasSchema = false;
      currentType = typeMatch[1];
      inRelations = false;
      activeDefine = undefined;
      continue;
    }

    if (/^\s*relations\b/.test(code)) {
      inRelations = true;
      activeDefine = undefined;
      continue;
    }

    const conditionMatch = /^\s*condition\s+([A-Za-z0-9_-]+)(.*)$/.exec(code);
    if (conditionMatch) {
      inModel = false;
      hasSchema = false;
      currentType = undefined;
      inRelations = false;
      activeDefine = undefined;
      const rest = conditionMatch[2];
      const braceIdx = rest.indexOf("{");
      if (braceIdx >= 0) {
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

    const defineMatch = /^(\s*)define\s+([A-Za-z0-9_-]+)\s*:(.*)$/.exec(code);
    if (defineMatch) {
      activeDefine = {
        name: defineMatch[2],
        indent: defineMatch[1].length,
        exprParts: [defineMatch[3]],
      };
      continue;
    }

    if (activeDefine) {
      activeDefine.exprParts.push(code);
    }
  }

  // Evaluate cursor line
  const lineBeforeCursor = lines[position.line].slice(0, position.character);

  // If currently inside a condition body
  if (activeCondition?.seenOpenBrace) {
    const celBeforeCursor = stripLineComment(lineBeforeCursor, "cel");
    const depthAtCursor = activeCondition.braceDepth + countBraceDelta(celBeforeCursor);
    if (depthAtCursor > 0) {
      return getConditionBodyCompletions(activeCondition, lineBeforeCursor, modelIndex);
    }
    return [];
  }

  if (isInLineComment(lineBeforeCursor, "dsl")) {
    return [];
  }

  // If continuing a multi-line condition header before `{`
  if (activeCondition && !activeCondition.seenOpenBrace && !TOP_LEVEL_DECL_PATTERN.test(lineBeforeCursor)) {
    const braceIdx = lineBeforeCursor.indexOf("{");
    if (braceIdx >= 0) {
      activeCondition.headerParts.push(lineBeforeCursor.slice(0, braceIdx));
      activeCondition.seenOpenBrace = true;
      const celRest = stripLineComment(lineBeforeCursor.slice(braceIdx), "cel");
      if (countBraceDelta(celRest) > 0) {
        return getConditionBodyCompletions(activeCondition, lineBeforeCursor.slice(braceIdx + 1), modelIndex);
      }
      return [];
    }
    return getConditionParamTypeCompletions([...activeCondition.headerParts, lineBeforeCursor].join(" "));
  }

  // `condition <name>(...)` started on the current line
  const currentConditionMatch = /^\s*condition\s+([A-Za-z0-9_-]+)(.*)$/.exec(lineBeforeCursor);
  if (currentConditionMatch) {
    const rest = currentConditionMatch[2];
    const braceIdx = rest.indexOf("{");
    if (braceIdx >= 0) {
      const celRest = stripLineComment(rest.slice(braceIdx), "cel");
      if (countBraceDelta(celRest) > 0) {
        return getConditionBodyCompletions(
          {
            name: currentConditionMatch[1],
            headerParts: [rest.slice(0, braceIdx)],
            seenOpenBrace: true,
            braceDepth: 1,
          },
          rest.slice(braceIdx + 1),
          modelIndex,
        );
      }
      return [];
    }
    return getConditionParamTypeCompletions(rest);
  }

  // Direct `define <rel>: <expr>` on current line
  const currentDefineMatch = /^\s*define\s+([A-Za-z0-9_-]+)\s*:(.*)$/.exec(lineBeforeCursor);
  if (currentDefineMatch) {
    return getExpressionCompletions(
      currentDefineMatch[2],
      position,
      currentType,
      currentDefineMatch[1],
      lines[position.line].slice(position.character),
      modelIndex,
    );
  }

  // `extend type <cursor>` -> suggest existing types (especially useful in modular models)
  const extendTypeMatch = /^\s*extend\s+type\s+([^\s:@#]*)$/.exec(lineBeforeCursor);
  if (extendTypeMatch) {
    const items = [...modelIndex.types.values()].map((t) => ({
      label: t.name,
      kind: CompletionItemKind.Class,
      detail: "type",
    }));
    return applyPrefixTextEdit(
      items,
      position,
      extendTypeMatch[1],
      /^[A-Za-z0-9_.-]*/.exec(lines[position.line].slice(position.character))?.[0] ?? "",
    );
  }

  // `extend <cursor>` -> suggest `type`
  if (/^\s*extend\s+[A-Za-z]*$/.test(lineBeforeCursor)) {
    return [{ label: "type", kind: CompletionItemKind.Keyword, detail: "Extend an existing type" }];
  }

  // Inside `model` header
  if (inModel) {
    const schemaVersionMatch = /^\s+schema\s+([^\s]*)$/.exec(lineBeforeCursor);
    if (schemaVersionMatch) {
      const items: CompletionItem[] = [
        { label: "1.1", kind: CompletionItemKind.Value, detail: "OpenFGA schema version 1.1" },
        { label: "1.2", kind: CompletionItemKind.Value, detail: "OpenFGA schema version 1.2 (modular models)" },
      ];
      return applyPrefixTextEdit(
        items,
        position,
        schemaVersionMatch[1],
        /^[A-Za-z0-9_.-]*/.exec(lines[position.line].slice(position.character))?.[0] ?? "",
      );
    }
    if (!hasSchema && /^\s+[A-Za-z]*$/.test(lineBeforeCursor)) {
      return [
        { label: "schema 1.1", kind: CompletionItemKind.Keyword, detail: "OpenFGA schema version 1.1" },
        {
          label: "schema 1.2",
          kind: CompletionItemKind.Keyword,
          detail: "OpenFGA schema version 1.2 (modular models)",
        },
      ];
    }
  }

  // Multi-line continuation of an active `define`
  const leadingIndent = /^(\s*)/.exec(lineBeforeCursor)?.[1].length ?? 0;
  const trimmedCurrent = lineBeforeCursor.trimStart();

  if (activeDefine) {
    const prevExpr = activeDefine.exprParts.join("\n");
    const unclosed = hasUnclosedDelimiter(prevExpr);
    const startsWithDefine = /^define\b/.test(trimmedCurrent);
    const startsWithContinuationOp = /^(?:or|and|but|from)\b/.test(trimmedCurrent);
    const deeperIndent = leadingIndent > activeDefine.indent && !startsWithDefine;
    const continuesOperator = leadingIndent > 0 && !startsWithDefine && endsWithTrailingOperator(prevExpr);

    if (unclosed || startsWithContinuationOp || deeperIndent || continuesOperator) {
      return getExpressionCompletions(
        `${prevExpr}\n${lineBeforeCursor}`,
        position,
        currentType,
        activeDefine.name,
        lines[position.line].slice(position.character),
        modelIndex,
      );
    }
  }

  // Top-level (column 0)
  if (leadingIndent === 0 && /^[A-Za-z]*$/.test(trimmedCurrent)) {
    return getTopLevelKeywords();
  }

  // Inside `relations` block (indented, not on a `define ...:` expression)
  if (inRelations && leadingIndent > 0 && /^[A-Za-z]*$/.test(trimmedCurrent)) {
    return [{ label: "define", kind: CompletionItemKind.Keyword, detail: "Define a relation" }];
  }

  // Inside `type <name>` block before `relations`
  if (currentType && !inRelations && leadingIndent > 0 && /^[A-Za-z]*$/.test(trimmedCurrent)) {
    return [{ label: "relations", kind: CompletionItemKind.Keyword, detail: "Declare relations for this type" }];
  }

  return [];
}
