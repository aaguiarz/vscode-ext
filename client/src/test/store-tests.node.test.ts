import * as assert from "assert";
import { promises as fs, writeFileSync } from "fs";
import * as os from "os";
import * as path from "path";
import * as vscode from "vscode";

import { Cli, CliNotFoundError, createCli, findCli } from "../store-tests/cli";
import { StoreTestController, createStoreTestController } from "../store-tests/controller";
import { parseStoreTests } from "../store-tests/parse";
import { CliTestResult, getKey, getOutcomes } from "../store-tests/results";
import { getDocPath, getDocUri } from "./helper";

const storePath = "store-tests/store.fga.yaml";
const failsChecks = ["user:anne document:1", "user:anne document:2", "user:beth document:1", "user:beth document:2"];

// What the FGA CLI reports for the fixture
const storeResults = (): CliTestResult[] => [
  {
    name: "passes",
    check_results: [{ request: { relation: "viewer" }, expected: true, got: true, error: null, test_result: true }],
    list_objects_results: [
      {
        request: { relation: "viewer" },
        expected: ["document:1"],
        got: ["document:1"],
        error: null,
        test_result: true,
      },
    ],
    list_users_results: [
      {
        request: { relation: "viewer" },
        expected: { users: ["user:anne"] },
        got: { users: ["user:anne"] },
        error: null,
        test_result: true,
      },
    ],
  },
  {
    name: "fails",
    check_results: [
      ...failsChecks.map((pair, index) => {
        const [user, object] = pair.split(" ");
        const request = { user, relation: "viewer", object };
        return { request, expected: true, got: index === 0, error: null, test_result: index === 0 };
      }),
      // The relations of a block are in any order
      { request: { relation: "missing" }, expected: true, got: null, error: "relation not found", test_result: false },
      { request: { relation: "viewer" }, expected: true, got: false, error: null, test_result: false },
    ],
    list_objects_results: [
      { request: { relation: "viewer" }, expected: [], got: ["document:3"], error: null, test_result: false },
    ],
    list_users_results: null,
  },
  { name: "empty", check_results: [], list_objects_results: [], list_users_results: [] },
];

interface Reported {
  state: string;
  messages: vscode.TestMessage[];
}

// Runs tests with the given CLI, and returns what is reported for each item
async function runTests(
  file: string,
  getCli: (folder: vscode.Uri | undefined) => Promise<Cli>,
  select: (item: vscode.TestItem) => vscode.TestItem[] = (item) => [item],
  exclude: (item: vscode.TestItem) => vscode.TestItem[] = () => [],
  source = new vscode.CancellationTokenSource(),
) {
  const tests = createStoreTestController(`test-${Date.now()}-${Math.random()}`, getCli);
  try {
    await tests.resolve();
    const item = getFile(tests, file);
    await tests.resolve(item);
    const reported = new Map<string, Reported>();
    let output = "";
    let ended = 0;
    const items = new Map<string, vscode.TestItem>();
    const report = (state: string) => (item: vscode.TestItem, messages?: vscode.TestMessage | vscode.TestMessage[]) => {
      const { label } = item;
      assert.strictEqual(items.get(label) ?? item, item, `Two items are called ${label}`);
      items.set(label, item);
      const list = Array.isArray(messages) ? messages : messages instanceof vscode.TestMessage ? [messages] : [];
      reported.set(label, { state, messages: list });
    };
    tests.controller.createTestRun = () =>
      ({
        started: report("started"),
        skipped: report("skipped"),
        passed: report("passed"),
        failed: report("failed"),
        errored: report("errored"),
        appendOutput: (text: string) => (output += text),
        end: () => ended++,
      }) as unknown as vscode.TestRun;
    await tests.run(new vscode.TestRunRequest(select(item), exclude(item)), source.token);
    assert.strictEqual(ended, 1);
    return { reported, output };
  } finally {
    source.dispose();
    tests.dispose();
  }
}

function getFile(tests: StoreTestController, file: string): vscode.TestItem {
  const item = tests.controller.items.get(getDocUri(file).toString());
  assert.ok(item, `${file} is not listed`);
  return item;
}

const children = (item: vscode.TestItem) => {
  const items: vscode.TestItem[] = [];
  item.children.forEach((child) => items.push(child));
  return items.sort((a, b) => a.sortText!.localeCompare(b.sortText!));
};

const states = (reported: Map<string, Reported>) =>
  Object.fromEntries([...reported].map(([label, { state }]) => [label, state]));

const text = (message: vscode.TestMessage) => message.message as string;

const fakeCli = (results: CliTestResult[]) => async (): Promise<Cli> => ({
  runTests: async () => ({ results, summary: "summary\nof the run" }),
});

const allStates = {
  "check user:anne viewer document:1": "passed",
  "list_objects user:anne viewer document": "passed",
  "list_users user viewer document:1": "passed",
  "check user:anne, user:beth viewer document:1, document:2": "failed",
  "check user:beth viewer document:1": "failed",
  "check user:beth missing document:1": "errored",
  "list_objects user:carl viewer document": "failed",
  empty: "passed",
};

suite("Store tests", () => {
  suite("Finding tests", () => {
    test("Finds tests and assertions with their positions", async () => {
      const source = await fs.readFile(getDocPath(storePath), "utf8");
      const { tests, error } = parseStoreTests(source);
      const lines = source.split(/\r?\n/);
      assert.strictEqual(error, undefined);
      assert.deepStrictEqual(
        tests.map(({ name, totals }) => [name, totals]),
        [
          ["passes", { check: 1, list_objects: 1, list_users: 1 }],
          ["fails", { check: 6, list_objects: 1, list_users: 0 }],
          ["empty", { check: 0, list_objects: 0, list_users: 0 }],
        ],
      );
      for (const { range, name, assertions } of tests) {
        assert.strictEqual(lines[range.start.line].slice(range.start.character), `name: ${name}`);
        for (const { range, relation } of assertions) {
          assert.ok(lines[range.start.line].slice(range.start.character).startsWith(`${relation}:`));
          assert.ok(range.end.line >= range.start.line);
        }
      }
    });

    test("Follows aliases and merged maps", () => {
      const { tests, error } = parseStoreTests(`
tests:
  - name: same
    check: &checks
      - &check
        user: &anne user:anne
        object: document:1
        assertions: &assertions
          viewer: true
      - <<: *check
        user: user:beth
        assertions:
          <<: *assertions
          editor: false
  - name: same
    check: *checks
  - check: [{ users: [*anne], object: document:2, assertions: *assertions }]
`);
      assert.strictEqual(error, undefined);
      assert.deepStrictEqual(
        tests.map(({ id, name }) => [id, name]),
        [
          ["1:same", "same"],
          ["2:same", "same"],
          ["1:", "Test 3"],
        ],
      );
      const labels = tests.map(({ assertions }) => assertions.map(({ label }) => label));
      const shared = [
        "check user:anne viewer document:1",
        "check user:beth editor document:1",
        "check user:beth viewer document:1",
      ];
      assert.deepStrictEqual(labels, [shared, shared, ["check user:anne viewer document:2"]]);
    });

    test("Ignores the null items and keys that the CLI ignores", () => {
      const { tests } = parseStoreTests(`
tests:
  -
  - name: nulls
    check:
      -
      - users: [user:anne, ~]
        object: document:1
        assertions: { null: false, viewer: true }
`);
      assert.deepStrictEqual(
        tests.map(({ name, totals, assertions }) => [name, totals.check, assertions.map(({ label }) => label)]),
        [["nulls", 1, ["check user:anne viewer document:1"]]],
      );
    });

    test("Does not merge quoted keys", () => {
      const { tests } = parseStoreTests(
        'tests:\n  - check: [{ user: u, object: o, assertions: { "<<": true, viewer: true } }]\n',
      );
      assert.strictEqual(tests[0].totals.check, 2);
    });

    test("Reads files with many aliases, that can define an anchor again", () => {
      const block = (user: string) =>
        `      - { user: &u ${user}, object: document:1, assertions: &a { viewer: true } }\n`;
      const uses = "      - { user: *u, object: document:1, assertions: *a }\n".repeat(2000);
      const start = Date.now();
      const { tests } = parseStoreTests(
        `tests:\n  - name: aliases\n    check:\n${block("user:anne")}${uses}${block("user:beth")}${uses}`,
      );
      const labels = tests[0].assertions.map(({ label }) => label);
      assert.strictEqual(labels.length, 4002);
      assert.strictEqual(labels[2000], "check user:anne viewer document:1");
      assert.strictEqual(labels[4001], "check user:beth viewer document:1");
      // Resolving each alias by walking the document takes more than 20 seconds
      assert.ok(Date.now() - start < 5000);
    });

    test("Reads maps that merge the same map many times", () => {
      const levels = Array.from({ length: 40 }, (_, i) => `l${i + 1}: &l${i + 1}\n  <<: [*l${i}, *l${i}]\n`).join("");
      const { tests } = parseStoreTests(
        `l0: &l0 { viewer: true }\n${levels}tests:\n  - check: [{ user: u, object: o, assertions: *l40 }]\n`,
      );
      assert.deepStrictEqual(
        tests[0].assertions.map(({ label }) => label),
        ["check u viewer o"],
      );
    });

    test("Accepts files that are being written", () => {
      for (const source of [
        "",
        "tests:",
        "tests: 1",
        "tests:\n  -",
        "tests:\n  - name",
        "tests:\n  - check:\n      - assertions:",
        "tests:\n  - check:\n      - users: [\n",
        "tests: *missing",
        "a: &a\n  <<: *a\ntests: *a",
        "- tests",
      ]) {
        for (const { assertions } of parseStoreTests(source).tests) assert.deepStrictEqual(assertions, [], source);
      }
      assert.strictEqual(parseStoreTests("tests:\n  - [\n").error!.line, 2);
    });
  });

  suite("Results", () => {
    const parse = async () => parseStoreTests(await fs.readFile(getDocPath(storePath), "utf8")).tests;

    test("Rejects the results of other tests", async () => {
      const tests = await parse();
      assert.ok(getOutcomes(tests, storeResults()));
      assert.strictEqual(getOutcomes(tests, storeResults().slice(1)), undefined);
      const missing = storeResults();
      missing[1].check_results!.pop();
      assert.strictEqual(getOutcomes(tests, missing), undefined);
      const renamed = storeResults();
      renamed[0].check_results![0].request.relation = "other";
      assert.strictEqual(getOutcomes(tests, renamed), undefined);
    });

    test("Reports errors of versions of the CLI that leave the message out", async () => {
      const tests = await parse();
      const results = storeResults();
      results[0].check_results![0] = { ...results[0].check_results![0], got: null, error: {}, test_result: false };
      const outcome = getOutcomes(tests, results)!.get(getKey(tests[0], tests[0].assertions[0]))!;
      assert.strictEqual(outcome.state, "errored");
      assert.ok(outcome.failures[0].message.includes("update the CLI"));
    });
  });

  suite("Running tests", () => {
    test("Lists the store files of the workspace, and shows edits", async () => {
      const tests = createStoreTestController("test-edits", fakeCli([]));
      try {
        await tests.resolve();
        const file = getFile(tests, storePath);
        await tests.resolve(file);
        assert.deepStrictEqual(
          children(file).map(({ label }) => label),
          ["passes", "fails", "empty"],
        );
        const kept = children(file)[1];

        const document = await vscode.workspace.openTextDocument(getDocUri(storePath));
        const editor = await vscode.window.showTextDocument(document);
        const line = document.getText().split(/\r?\n/).indexOf("  - name: passes");
        await editor.edit((edit) => edit.insert(new vscode.Position(line, 0), "  - name: added\n"));
        const waitFor = async (labels: string[]) => {
          for (
            let i = 0;
            i < 50 &&
            children(file)
              .map(({ label }) => label)
              .join() !== labels.join();
            i++
          ) {
            await new Promise((resolve) => setTimeout(resolve, 100));
          }
          assert.deepStrictEqual(
            children(file).map(({ label }) => label),
            labels,
          );
        };
        await waitFor(["added", "passes", "fails", "empty"]);
        assert.strictEqual(children(file)[2], kept);

        await editor.edit((edit) => edit.insert(new vscode.Position(line, 0), "  - name: [\n"));
        await new Promise((resolve) => setTimeout(resolve, 1000));
        await waitFor(["added", "passes", "fails", "empty"]);
        await vscode.commands.executeCommand("workbench.action.files.revert");
        await waitFor(["passes", "fails", "empty"]);
      } finally {
        tests.dispose();
      }
    });

    test("Reports each assertion with its failures", async () => {
      const { reported, output } = await runTests(storePath, fakeCli(storeResults()));
      assert.deepStrictEqual(states(reported), allStates);
      assert.ok(output.endsWith("store.fga.yaml\r\nsummary\r\nof the run\r\n\r\n"), output);

      const group = reported.get("check user:anne, user:beth viewer document:1, document:2")!.messages;
      assert.deepStrictEqual(
        group.map(text),
        failsChecks.slice(1).map((pair) => `${pair.replace(" ", " viewer ")}: expected true, but got false`),
      );
      const [list] = reported.get("list_objects user:carl viewer document")!.messages;
      assert.strictEqual(text(list), "Expected (none), but got document:3");
      assert.strictEqual(list.expectedOutput, "(none)");
      assert.strictEqual(list.actualOutput, "document:3");
      const document = await vscode.workspace.openTextDocument(getDocUri(storePath));
      assert.strictEqual(document.getText(list.location!.range), "viewer: []");
      assert.deepStrictEqual(reported.get("check user:beth missing document:1")!.messages.map(text), [
        "relation not found",
      ]);
    });

    test("Reports only the tests that were asked for", async () => {
      const one = await runTests(storePath, fakeCli(storeResults()), (file) => [children(children(file)[1])[1]]);
      assert.deepStrictEqual(states(one.reported), { "check user:beth viewer document:1": "failed" });
      const both = await runTests(
        storePath,
        fakeCli(storeResults()),
        (file) => children(file).slice(1),
        (file) => [...children(children(file)[1]).slice(1), children(file)[2]],
      );
      assert.deepStrictEqual(states(both.reported), {
        "check user:anne, user:beth viewer document:1, document:2": "failed",
      });
    });

    test("Reports an error once, on what was run", async () => {
      const { reported, output } = await runTests(
        storePath,
        async () => ({ runTests: () => Promise.reject(new Error("no model")) }),
        (file) => [children(file)[0]],
      );
      assert.strictEqual(reported.get("passes")!.state, "errored");
      assert.deepStrictEqual(reported.get("passes")!.messages.map(text), ["no model"]);
      assert.strictEqual(reported.get("check user:anne viewer document:1")!.state, "skipped");
      assert.ok(output.includes("no model"));

      const mismatch = await runTests(storePath, fakeCli([]));
      assert.ok(text(mismatch.reported.get("store.fga.yaml")!.messages[0]).includes("do not match"));
    });

    test("Does not give the results of the saved file to unsaved tests", async () => {
      const document = await vscode.workspace.openTextDocument(getDocUri(storePath));
      const editor = await vscode.window.showTextDocument(document);
      await editor.edit((edit) => edit.insert(new vscode.Position(0, 0), "# unsaved\n"));
      try {
        const { reported } = await runTests(storePath, fakeCli(storeResults()), (file) => [children(file)[0]]);
        assert.deepStrictEqual(states(reported), { passes: "errored" });
        assert.ok(text(reported.get("passes")!.messages[0]).includes("unsaved changes"));

        for (const exclude of [(file: vscode.TestItem) => [file], children]) {
          const noCli = () => assert.fail("The CLI is not needed");
          const excluded = await runTests(storePath, noCli, undefined, exclude);
          assert.strictEqual(excluded.reported.size, 0);
        }
      } finally {
        await vscode.commands.executeCommand("workbench.action.files.revert");
      }
    });

    test("Does not report results if the file is edited during the run", async () => {
      const document = await vscode.workspace.openTextDocument(getDocUri(storePath));
      const editor = await vscode.window.showTextDocument(document);
      try {
        const { reported } = await runTests(storePath, async () => ({
          runTests: async () => {
            await editor.edit((edit) => edit.insert(new vscode.Position(0, 0), "# unsaved\n"));
            return { results: storeResults(), summary: "" };
          },
        }));
        assert.ok(text(reported.get("store.fga.yaml")!.messages[0]).includes("changed while"));
      } finally {
        await vscode.commands.executeCommand("workbench.action.files.revert");
      }
    });

    test("Follows changes of the file before and during the run", async () => {
      const file = "store-tests/changing.fga.yaml";
      const uri = getDocUri(file);
      const write = (...users: string[]) =>
        fs.writeFile(
          uri.fsPath,
          `tests:\n  - name: t\n    check:\n${users.map((user) => `      - { user: ${user}, object: o, assertions: { r: true } }\n`).join("")}`,
        );
      const result = { request: { relation: "r" }, expected: true, got: true, error: null, test_result: true };
      const results = (count: number) => [{ name: "t", check_results: Array(count).fill(result) }];
      try {
        await write("anne", "beth");
        // The tests are listed before this change
        const before = await runTests(
          file,
          async () => {
            return { runTests: async () => ({ results: results(1), summary: "" }) };
          },
          (item) => {
            writeFileSync(
              uri.fsPath,
              "tests:\n  - name: t\n    check: [{ user: zoe, object: o, assertions: { r: true } }]\n",
            );
            return children(children(item)[0]);
          },
        );
        assert.deepStrictEqual(states(before.reported), { "check zoe r o": "passed", "check beth r o": "errored" });

        const during = await runTests(file, async () => ({
          runTests: async () => {
            await write("carl");
            return { results: results(1), summary: "" };
          },
        }));
        assert.ok(text(during.reported.get("changing.fga.yaml")!.messages[0]).includes("changed while"));
      } finally {
        await fs.unlink(uri.fsPath);
      }
    });

    test("Uses the CLI of the workspace folder of each file", async () => {
      const folders: (string | undefined)[] = [];
      await runTests(storePath, async (folder) => {
        folders.push(folder?.toString());
        return fakeCli(storeResults())();
      });
      assert.deepStrictEqual(folders, [vscode.workspace.getWorkspaceFolder(getDocUri(storePath))!.uri.toString()]);
    });

    test("Reports nothing for tests cancelled while they run", async () => {
      const source = new vscode.CancellationTokenSource();
      const cli: Cli = {
        runTests: (_, { signal }) =>
          new Promise((_, reject) => {
            signal.addEventListener("abort", () => reject(new Error("cancelled")));
            source.cancel();
          }),
      };
      const { reported } = await runTests(storePath, async () => cli, undefined, undefined, source);
      assert.deepStrictEqual([...new Set(Object.values(states(reported)))], ["started"]);
    });

    test("Does not list the configuration of the CLI", async () => {
      const uri = getDocUri("store-tests/.fga.yaml");
      await vscode.workspace.fs.writeFile(uri, new TextEncoder().encode("api-url: http://localhost:8080\n"));
      const tests = createStoreTestController("test-config", fakeCli([]));
      try {
        await vscode.workspace.openTextDocument(uri);
        await tests.resolve();
        getFile(tests, storePath);
        assert.strictEqual(tests.controller.items.get(uri.toString()), undefined);
      } finally {
        tests.dispose();
        await vscode.workspace.fs.delete(uri);
      }
    });

    test("Does not run cancelled tests", async () => {
      let runs = 0;
      const cli: Cli = {
        runTests: async () => {
          runs++;
          return { results: storeResults(), summary: "" };
        },
      };
      const source = new vscode.CancellationTokenSource();
      source.cancel();
      const { reported } = await runTests(storePath, async () => cli, undefined, undefined, source);
      assert.strictEqual(runs, 0);
      assert.strictEqual(reported.size, 0);
    });
  });

  suite("FGA CLI", () => {
    test("Is looked for in the PATH, the workspace, and the home folder, but not in other folders", async () => {
      const executable = process.execPath;
      const name = path.basename(executable);
      assert.strictEqual(await findCli(executable, undefined), executable);
      assert.strictEqual(await findCli(`./${name}`, path.dirname(executable)), executable);
      await assert.rejects(findCli(`./${name}`, os.tmpdir()), CliNotFoundError);
      await assert.rejects(findCli("fga-does-not-exist", path.dirname(executable)), CliNotFoundError);
      const previous = process.env.PATH;
      try {
        process.env.PATH = [".", os.tmpdir(), path.dirname(executable)].join(path.delimiter);
        assert.strictEqual(await findCli(name, undefined), executable);
        process.env.PATH = ".";
        await assert.rejects(findCli(name, path.dirname(executable)), CliNotFoundError);
      } finally {
        process.env.PATH = previous;
      }
    });

    test("Works with versions that do not have some flags", async () => {
      const calls: string[][] = [];
      const cli = createCli("fga", async (_, args) => {
        calls.push(args);
        const unknown = ["--omit-tuples", "--allow-external-files"].find((flag) => args.join().includes(flag));
        return unknown
          ? { error: new Error("exit 1"), stdout: "", stderr: `Error: unknown flag: ${unknown}\n` }
          : { error: null, stdout: "null\n", stderr: "Using config file: .fga.yaml\nsummary\n" };
      });
      const options = { allowExternalFiles: true, signal: new AbortController().signal };
      const file = path.join(os.tmpdir(), "a [1]*.fga.yaml");
      assert.deepStrictEqual(await cli.runTests(file, options), { results: [], summary: "summary" });
      await cli.runTests(file, options);
      const args = ["model", "test", "--tests=a [[]1][*].fga.yaml", "--verbose"];
      const summary = "--suppress-summary=false";
      const external = "--allow-external-files=true";
      assert.deepStrictEqual(calls, [
        [...args, "--omit-tuples", summary, external],
        [...args, summary, external],
        [...args, summary],
        [...args, summary],
      ]);
    });

    test("Explains when the output is too large", async () => {
      const cli = createCli("fga", async (_, args) => {
        const isUnknown = args.includes("--omit-tuples");
        const error = Object.assign(
          new Error("maxBuffer"),
          isUnknown ? {} : { code: "ERR_CHILD_PROCESS_STDIO_MAXBUFFER" },
        );
        return { error, stdout: "[{", stderr: isUnknown ? "Error: unknown flag: --omit-tuples" : "" };
      });
      const options = { allowExternalFiles: false, signal: new AbortController().signal };
      await assert.rejects(cli.runTests("a.fga.yaml", options), /too large.*--omit-tuples/);
    });

    // Set FGA_CLI to the path of the CLI to run these tests with it
    const executable = process.env.FGA_CLI;
    const cliTest = executable ? test : test.skip;
    const realCli = async () => createCli(await findCli(executable!, undefined));

    cliTest("Runs the tests of a store", async () => {
      // The summary has the messages that older versions leave out of the results
      process.env.FGA_SUPPRESS_SUMMARY = "true";
      const { reported, output } = await runTests(storePath, realCli).finally(
        () => delete process.env.FGA_SUPPRESS_SUMMARY,
      );
      assert.deepStrictEqual(states(reported), allStates);
      assert.ok(output.includes("Tests 2/3 passing"), output);
      const [missing] = reported.get("check user:beth missing document:1")!.messages;
      assert.ok(/relation 'document#missing' not found|update the CLI/.test(text(missing)), text(missing));
    });

    cliTest("Reports files that the CLI cannot read, on the line of the error", async () => {
      const { reported } = await runTests("store-tests/invalid.fga.yaml", realCli);
      const { state, messages } = reported.get("invalid.fga.yaml")!;
      assert.strictEqual(state, "errored");
      assert.ok(text(messages[0]).includes("field unknown not found"), text(messages[0]));
      assert.strictEqual(messages[0].location!.range.start.line, 10);
    });

    cliTest("Needs a setting to read files outside of the folder of the store", async () => {
      const file = "store-tests/external/store [1].fga.yaml";
      const similar = getDocPath("store-tests/external/store x1].fga.yaml");
      // The setting wins over the configuration of the CLI
      process.env.FGA_ALLOW_EXTERNAL_FILES = "true";
      const blocked = await runTests(file, realCli).finally(() => delete process.env.FGA_ALLOW_EXTERNAL_FILES);
      const error = blocked.reported.get("store [1].fga.yaml")!;
      assert.strictEqual(error.state, "errored");
      assert.ok(text(error.messages[0]).includes("external.fga"), text(error.messages[0]));

      const settings = vscode.workspace.getConfiguration("openfga");
      await settings.update("test.allowExternalFiles", true, vscode.ConfigurationTarget.Global);
      try {
        // Has a similar name, but is not part of the run
        await fs.writeFile(similar, "wrong: true\n");
        const allowed = await runTests(file, realCli);
        assert.deepStrictEqual(states(allowed.reported), { "check user:anne viewer document:1": "passed" });
      } finally {
        await fs.unlink(similar);
        await settings.update("test.allowExternalFiles", undefined, vscode.ConfigurationTarget.Global);
      }
    });

    cliTest("Stops when it is cancelled", async () => {
      const cli = await realCli();
      const abort = new AbortController();
      const run = cli.runTests(getDocPath(storePath), { allowExternalFiles: false, signal: abort.signal });
      abort.abort();
      await assert.rejects(run);
    });
  });
});
