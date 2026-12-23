import { AssertionKind, StoreAssertion, StoreTest, assertionKinds } from "./parse";

interface CliRequest {
  user?: string;
  relation?: string;
  object?: string | { type: string; id: string };
}

interface CliResult {
  request: CliRequest;
  expected: boolean | string[] | { users: string[] | null } | null;
  got: boolean | string[] | { users: string[] | null } | null;
  // Versions of the CLI that do not have "--omit-tuples" write an empty object instead of the message
  error: unknown;
  test_result: boolean;
}

export type CliTestResult = { name: string } & Partial<Record<`${AssertionKind}_results`, CliResult[] | null>>;

export interface Failure {
  message: string;
  // Not set if the CLI could not get a result
  expected?: string;
  actual?: string;
}

export interface Outcome {
  // Tells if the outcome is of the test that the editor shows, because ids have the position of the assertion
  label: string;
  state: "passed" | "failed" | "errored";
  failures: Failure[];
}

const errorWithoutMessage =
  "The FGA CLI reported an error. See the output of the test run, or update the CLI to see the message here.";

// Lists have no order, so they are sorted to compare them
const format = (value: CliResult["got"]): string => {
  if (typeof value === "boolean") return String(value);
  const items = [...((Array.isArray(value) ? value : value?.users) ?? [])];
  return items.length ? items.sort().join("\n") : "(none)";
};

const getFailure = ({ kind, relation, cases }: StoreAssertion, result: CliResult): Failure => {
  const { user, object } = result.request;
  // The assertion does not tell which of its users and objects failed
  const subject = cases > 1 ? `${user} ${relation} ${object}: ` : "";
  if (result.error) {
    return { message: subject + (typeof result.error === "string" ? result.error : errorWithoutMessage) };
  }
  const expected = format(result.expected);
  const actual = format(result.got);
  const message =
    kind === "check"
      ? `expected ${expected}, but got ${actual}`
      : `expected ${expected.replace(/\n/g, ", ")}, but got ${actual.replace(/\n/g, ", ")}`;
  return { message: subject ? subject + message : message[0].toUpperCase() + message.slice(1), expected, actual };
};

// Finds the outcome of each test that has no assertions, and of each assertion. Returns undefined if the results are not of these tests.
export function getOutcomes(tests: StoreTest[], results: CliTestResult[]): Map<string, Outcome> | undefined {
  const outcomes = new Map<string, Outcome>();
  if (tests.length !== results.length) return undefined;
  for (const [index, test] of tests.entries()) {
    const result = results[index];
    const lists = Object.fromEntries(assertionKinds.map((kind) => [kind, result[`${kind}_results`] ?? []])) as Record<
      AssertionKind,
      CliResult[]
    >;
    if (assertionKinds.some((kind) => lists[kind].length !== test.totals[kind])) return undefined;

    if (!test.assertions.length) outcomes.set(getKey(test), { label: test.name, state: "passed", failures: [] });
    for (const assertion of test.assertions) {
      const { kind, relation, start, end, cases } = assertion;
      // The CLI reports the assertions of a block in any order
      const found = lists[kind].slice(start, end).filter(({ request }) => request.relation === relation);
      if (found.length !== cases) return undefined;
      const failed = found.filter(({ test_result }) => !test_result);
      outcomes.set(getKey(test, assertion), {
        label: assertion.label,
        state: failed.some(({ error }) => error) ? "errored" : failed.length ? "failed" : "passed",
        failures: failed.map((failure) => getFailure(assertion, failure)),
      });
    }
  }
  return outcomes;
}

export const getKey = (test: { id: string }, assertion?: { id: string }): string =>
  JSON.stringify([test.id, assertion?.id]);
