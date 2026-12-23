import {
  Alias,
  Document,
  LineCounter,
  Node,
  Pair,
  isAlias,
  isMap,
  isNode,
  isScalar,
  isSeq,
  parseDocument,
  visit,
} from "yaml";

export type AssertionKind = "check" | "list_objects" | "list_users";
export const assertionKinds: AssertionKind[] = ["check", "list_objects", "list_users"];

interface Position {
  line: number;
  character: number;
}
export interface SourceRange {
  start: Position;
  end: Position;
}

export interface StoreAssertion {
  // Unique in its test
  id: string;
  label: string;
  hasContext: boolean;
  range: SourceRange;
  kind: AssertionKind;
  relation: string;
  // Where the CLI reports the results of the block of assertions: it writes the results of a kind as one list, and a check with
  // several users or objects has a result for each combination.
  start: number;
  end: number;
  cases: number;
}

export interface StoreTest {
  // Unique in its file, and stable when other tests are added or removed
  id: string;
  name: string;
  range: SourceRange;
  assertions: StoreAssertion[];
  // The number of results that the CLI reports for each kind
  totals: Record<AssertionKind, number>;
}

export interface StoreTests {
  tests: StoreTest[];
  // The first syntax error. The line starts at 0
  error?: { message: string; line: number };
}

interface Entry {
  key: string;
  keyNode: Node;
  value: Node | undefined;
}

const maxListed = 3;
const summarize = (values: string[]) =>
  values.length > maxListed
    ? `${values.slice(0, maxListed).join(", ")}, and ${values.length - maxListed} more`
    : values.join(", ");

// Finds the tests of a store file, with the positions of their assertions.
export function parseStoreTests(text: string): StoreTests {
  const lineCounter = new LineCounter();
  const document: Document = parseDocument(text, { lineCounter, merge: true });

  // Alias.resolve() walks the whole document each time, which takes too long in files with many aliases
  const anchors = new Map<string, Node>();
  const aliases = new Map<Alias, Node | undefined>();
  visit(document, (_, node) => {
    if (isAlias(node)) aliases.set(node, anchors.get(node.source));
    else if (isNode(node) && node.anchor) anchors.set(node.anchor, node);
  });

  const resolve = (node: unknown): Node | undefined =>
    isAlias(node) ? aliases.get(node) : ((node as Node | null) ?? undefined);

  const isNull = (node: unknown) => {
    const resolved = resolve(node);
    return !resolved || (isScalar(resolved) && resolved.value === null);
  };

  // The entries of a map, with the ones it merges ("<<") from others
  const knownEntries = new Map<Node, Map<string, Entry>>();
  const getEntries = (node: unknown): Map<string, Entry> => {
    const map = resolve(node);
    const entries = new Map<string, Entry>();
    if (!isMap(map)) return entries;
    const known = knownEntries.get(map);
    if (known) return known;
    // Set before following the merged maps, because one can merge itself
    knownEntries.set(map, entries);
    const merged: unknown[] = [];
    for (const { key, value } of map.items as Pair<Node, Node | null>[]) {
      // The CLI ignores null keys, and null items of lists
      if (isNull(key)) continue;
      const name = getText(key);
      // With quotes it is a key like any other
      if (name === "<<" && isScalar(key) && key.type === "PLAIN") {
        const source = resolve(value);
        merged.push(...(isSeq(source) ? source.items : [source]));
      } else {
        entries.set(name, { key: name, keyNode: key, value: value ?? undefined });
      }
    }
    for (const source of merged) {
      for (const [name, entry] of getEntries(source)) {
        if (!entries.has(name)) entries.set(name, entry);
      }
    }
    return entries;
  };

  const getItems = (node: unknown): unknown[] => {
    const seq = resolve(node);
    return isSeq(seq) ? seq.items.filter((item) => !isNull(item)) : [];
  };

  const getText = (node: unknown): string => {
    const scalar = resolve(node);
    return isScalar(scalar) ? (scalar.source ?? String(scalar.value ?? "")) : "";
  };

  const getRange = (first: unknown, last: unknown = first): SourceRange => {
    const toPosition = (offset: number) => {
      const { line, col } = lineCounter.linePos(offset);
      return { line: Math.max(line - 1, 0), character: Math.max(col - 1, 0) };
    };
    const start = (first as Node | undefined)?.range?.[0] ?? 0;
    const end = (last as Node | undefined)?.range?.[1] ?? start;
    return { start: toPosition(start), end: toPosition(Math.max(start, end)) };
  };

  const getAssertions = (test: Map<string, Entry>, totals: StoreTest["totals"]): StoreAssertion[] => {
    const assertions: StoreAssertion[] = [];
    for (const kind of assertionKinds) {
      getItems(test.get(kind)?.value).forEach((item, index) => {
        const block = getEntries(item);
        const text = (key: string) => getText(block.get(key)?.value);
        const list = (key: string) => {
          const values = getItems(block.get(`${key}s`)?.value).map(getText);
          return values.length ? values : [text(key)];
        };

        let subject: string;
        let target: string;
        let cases = 1;
        if (kind === "check") {
          const users = list("user");
          const objects = list("object");
          subject = summarize(users);
          target = summarize(objects);
          cases = users.length * objects.length;
        } else if (kind === "list_objects") {
          subject = text("user");
          target = text("type");
        } else {
          subject = summarize(
            getItems(block.get("user_filter")?.value).map((filter) => {
              const entries = getEntries(filter);
              const relation = getText(entries.get("relation")?.value);
              return getText(entries.get("type")?.value) + (relation && `#${relation}`);
            }),
          );
          target = text("object");
        }

        const expected = [...getEntries(block.get("assertions")?.value).values()];
        const start = totals[kind];
        totals[kind] += cases * expected.length;
        for (const { key: relation, keyNode, value } of expected) {
          assertions.push({
            id: `${kind}:${index}:${relation}`,
            label: `${kind} ${subject} ${relation} ${target}`,
            hasContext: getEntries(block.get("context")?.value).size > 0,
            // The value of an alias is somewhere else
            range: getRange(keyNode, value),
            kind,
            relation,
            start,
            end: totals[kind],
            cases,
          });
        }
      });
    }
    return assertions;
  };

  const names = new Map<string, number>();
  const tests = getItems(getEntries(document.contents).get("tests")?.value).map((item, index): StoreTest => {
    const test = getEntries(item);
    const name = getText(test.get("name")?.value);
    const count = (names.get(name) ?? 0) + 1;
    names.set(name, count);
    const totals = { check: 0, list_objects: 0, list_users: 0 };
    return {
      id: `${count}:${name}`,
      name: name || `Test ${index + 1}`,
      range: getRange(item),
      assertions: getAssertions(test, totals),
      totals,
    };
  });

  // The CLI only reads the first document of a file
  const error = document.errors.find(({ code }) => code !== "MULTIPLE_DOCS");
  return {
    tests,
    error: error && {
      message: error.message.split("\n")[0],
      line: Math.max(lineCounter.linePos(error.pos[0]).line - 1, 0),
    },
  };
}
