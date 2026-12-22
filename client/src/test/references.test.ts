import * as vscode from "vscode";
import * as assert from "assert";
import { activate, doc, getDocUri, setTestContent } from "./helper";

suite("Find All References", () => {
  const fixture = (name: string) => getDocUri(`references/${name}`);

  // Runs the provider at `snippet`, and describes each result as `file:line:column text` (one-based).
  async function references(name: string, line: number, snippet: string, offset = 0): Promise<string[]> {
    const uri = fixture(name);
    const source = await vscode.workspace.openTextDocument(uri);
    const column = source.lineAt(line - 1).text.indexOf(snippet);
    assert.ok(column >= 0, `\`${snippet}\` is not on line ${line} of ${name}`);
    const locations = await vscode.commands.executeCommand<vscode.Location[]>(
      "vscode.executeReferenceProvider",
      uri,
      new vscode.Position(line - 1, column + offset),
    );
    const root = fixture("").toString().replace(/\/?$/, "/");
    const results = await Promise.all(
      locations.map(async ({ uri: target, range }) => {
        const text = (await vscode.workspace.openTextDocument(target)).getText(range);
        const { line: targetLine, character } = range.start;
        return `${target.toString().replace(root, "")}:${targetLine + 1}:${character + 1} ${text}`;
      }),
    );
    return results.sort();
  }

  const folderViewer = [
    "model.fga:12:12 viewer",
    "model.fga:17:30 viewer",
    "store.fga.yaml:30:11 viewer",
    "store.fga.yaml:35:11 viewer",
    "store.fga.yaml:43:11 viewer",
    "store.fga.yaml:7:15 viewer",
    "tuples.csv:2:18 viewer",
    "tuples.json:2:45 viewer",
    "tuples.jsonl:3:33 viewer",
  ];

  suiteSetup(() => activate(fixture("model.fga")));

  test("Finds a relation across the model, stores, and tuple files", async () => {
    assert.deepStrictEqual(await references("model.fga", 12, "viewer"), folderViewer);
    // The cursor can also be at the end of the name, or on a reference
    assert.deepStrictEqual(await references("model.fga", 12, "viewer", "viewer".length), folderViewer);
    assert.deepStrictEqual(await references("store.fga.yaml", 7, "viewer"), folderViewer);
  });

  test("Keeps relations with the same name on other types apart", async () => {
    assert.deepStrictEqual(await references("model.fga", 17, "viewer"), [
      "model.fga:17:12 viewer",
      "model.fga:19:22 viewer",
      "store.fga.yaml:22:11 viewer",
      "store.fga.yaml:30:11 viewer",
    ]);
    assert.deepStrictEqual(await references("model.fga", 18, "member"), [
      "model.fga:18:12 member",
      "model.fga:19:33 member",
    ]);
  });

  test("Finds types in usersets, tuples, and tests", async () => {
    assert.deepStrictEqual(await references("model.fga", 6, "group"), [
      "model.fga:12:27 group",
      "model.fga:16:29 group",
      "model.fga:6:6 group",
      "model.fga:8:27 group",
      "store.fga.yaml:25:14 group",
      "store.fga.yaml:40:19 group",
      "store.fga.yaml:45:17 group",
      "store.fga.yaml:6:11 group",
      "tuples.csv:2:1 group",
      "tuples.json:2:14 group",
      "tuples.jsonl:1:51 group",
    ]);
    // Type references in tuples are valid starting points too
    assert.strictEqual((await references("store.fga.yaml", 6, "group", 2)).length, 11);
  });

  test("Finds userset relations", async () => {
    assert.deepStrictEqual(await references("store.fga.yaml", 6, "member"), [
      "model.fga:12:33 member",
      "model.fga:8:12 member",
      "model.fga:8:33 member",
      "store.fga.yaml:25:24 member",
      "store.fga.yaml:41:23 member",
      "store.fga.yaml:45:27 member",
      "store.fga.yaml:6:21 member",
      "tuples.csv:2:11 member",
      "tuples.json:2:23 member",
      "tuples.jsonl:1:33 member",
    ]);
  });

  test("Finds conditions and their parameters", async () => {
    assert.deepStrictEqual(await references("model.fga", 21, "non_expired"), [
      "model.fga:12:45 non_expired",
      "model.fga:21:11 non_expired",
      "store.fga.yaml:10:13 non_expired",
      "tuples.csv:2:34 non_expired",
    ]);
    // Strings and comments in the CEL expression are not references
    assert.deepStrictEqual(await references("model.fga", 22, "now"), [
      "model.fga:21:23 now",
      "model.fga:22:3 now",
      "store.fga.yaml:20:11 now",
    ]);
    assert.deepStrictEqual(await references("model.fga", 21, "expires:"), [
      "model.fga:21:39 expires",
      "model.fga:22:9 expires",
      "store.fga.yaml:12:9 expires",
      "tuples.csv:2:50 expires",
    ]);
  });

  test("Finds references across the modules of an fga.mod file", async () => {
    const teamMember = [
      "modular/core.fga:7:12 member",
      "modular/docs.fga:10:20 member",
      "modular/docs.fga:5:24 member",
      "modular/store.fga.yaml:4:15 member",
    ];
    assert.deepStrictEqual(await references("modular/core.fga", 7, "member"), teamMember);
    assert.deepStrictEqual(await references("modular/docs.fga", 10, "member"), teamMember);
    assert.deepStrictEqual(await references("modular/store.fga.yaml", 4, "member"), teamMember);
    assert.deepStrictEqual(await references("modular/core.fga", 5, "team"), [
      "modular/core.fga:5:6 team",
      "modular/docs.fga:3:13 team",
      "modular/docs.fga:9:20 team",
      "modular/store.fga.yaml:5:13 team",
    ]);
  });

  test("Leaves out symbols of other models that share a module", async () => {
    assert.deepStrictEqual(await references("shared/docs.fga", 6, "member"), [
      "shared/core/core.fga:7:12 member",
      "shared/core/other.fga.yaml:7:15 member",
      "shared/docs.fga:6:20 member",
      "shared/org.fga:5:12 member",
      "shared/store.fga.yaml:4:15 member",
      "shared/store.fga.yaml:7:15 member",
    ]);
  });

  test("Tells variables of CEL macros and parameters apart", async () => {
    assert.deepStrictEqual(await references("macros.fga", 10, "ip:"), [
      "macros.fga:10:22 ip",
      "macros.fga:11:47 ip",
      "macros.fga:11:80 ip",
    ]);
    // The prefix of a byte literal is not a variable either
    assert.deepStrictEqual(await references("macros.fga", 14, "b:"), ["macros.fga:14:23 b", "macros.fga:15:3 b"]);
  });

  test("Links the context of a query only to conditions that it can evaluate", async () => {
    assert.deepStrictEqual(await references("contexts.fga.yaml", 13, "expires"), [
      "contexts.fga.yaml:13:25 expires",
      "contexts.fga.yaml:14:5 expires",
      "contexts.fga.yaml:25:11 expires",
      "contexts.fga.yaml:37:11 expires",
    ]);
    assert.deepStrictEqual(await references("contexts.fga.yaml", 31, "expires"), [
      "contexts.fga.yaml:16:21 expires",
      "contexts.fga.yaml:17:5 expires",
      "contexts.fga.yaml:31:11 expires",
      "contexts.fga.yaml:37:11 expires",
    ]);
  });

  test("Reads tuples with a byte order mark, escapes, block scalars, or aliases", async () => {
    const inTupleFiles = (results: string[]) => results.filter((result) => !/^formats.*:[1-7]:/.test(result));
    assert.deepStrictEqual(inTupleFiles(await references("formats.fga.yaml", 7, "member")), [
      "blocks.yaml:2:13 member",
      "blocks.yaml:4:5 member",
      "blocks.yaml:7:13 member",
      "bom.yaml:1:17 member",
      "bom.yaml:2:13 member",
      "bom.yaml:5:13 member",
      "escaped.jsonl:1:25 member",
      "escaped.jsonl:1:45 member",
      "formats.fga.yaml:14:15 member",
      "formats.fga.yaml:17:15 member",
    ]);
    assert.deepStrictEqual(inTupleFiles(await references("formats.fga.yaml", 5, "group")), [
      "blocks.yaml:2:5 group",
      "blocks.yaml:5:19 group",
      "bom.yaml:1:9 group",
      "bom.yaml:3:11 group",
      "bom.yaml:6:11 group",
      "escaped.jsonl:1:10 group",
      "escaped.jsonl:1:63 group",
      "formats.fga.yaml:15:20 group",
    ]);
  });

  test("Uses unsaved changes of tuple files", async () => {
    await activate(fixture("tuples.json"));
    const original = doc.getText();
    const tupleReferences = async () =>
      (await references("model.fga", 12, "viewer")).filter((result) => result.startsWith("tuples.json:"));
    try {
      const added = '{ "user": "user:dan", "relation": "viewer", "object": "folder:5" },';
      await setTestContent(original.replace("[", `\n\n[${added}`));
      assert.deepStrictEqual(await tupleReferences(), ["tuples.json:3:37 viewer", "tuples.json:4:45 viewer"]);
    } finally {
      await setTestContent(original);
      await vscode.commands.executeCommand("workbench.action.files.revert");
    }
    assert.deepStrictEqual(await tupleReferences(), ["tuples.json:2:45 viewer"]);
  });

  test("Limits an inline model to its own store", async () => {
    assert.deepStrictEqual(await references("unrelated.fga.yaml", 7, "viewer"), [
      "unrelated.fga.yaml:10:15 viewer",
      "unrelated.fga.yaml:7:14 viewer",
    ]);
  });

  test("Returns nothing away from symbols", async () => {
    assert.deepStrictEqual(await references("model.fga", 19, "viewer comment"), []);
    assert.deepStrictEqual(await references("model.fga", 7, "relations"), []);
    assert.deepStrictEqual(await references("store.fga.yaml", 14, "viewers"), []);
  });

  test("Uses unsaved changes, and files changed on disk", async () => {
    const storeUri = fixture("store.fga.yaml");
    const encode = (text: string) => new TextEncoder().encode(text);
    const addedUri = fixture("added.fga.yaml");
    const store = (relation: string) =>
      `model_file: ./model.fga\ntuples:\n  - user: user:anne\n    relation: ${relation}\n    object: folder:9\n`;
    const usesAdded = async () => (await references("model.fga", 12, "viewer")).includes("added.fga.yaml:4:15 viewer");
    const eventually = async (expected: boolean) => {
      for (let attempt = 0; attempt < 40; attempt++) {
        const locations = await vscode.commands.executeCommand<vscode.Location[]>(
          "vscode.executeReferenceProvider",
          fixture("model.fga"),
          new vscode.Position(11, 12),
        );
        if (locations.some(({ uri }) => uri.toString() === addedUri.toString()) === expected) return;
        await new Promise((resolve) => setTimeout(resolve, 250));
      }
      assert.fail(`references in the added store should be ${expected ? "found" : "gone"}`);
    };

    await activate(storeUri);
    const original = doc.getText();
    try {
      await setTestContent(original.replace("relation: viewer", "relation: other"));
      assert.ok(!(await references("model.fga", 12, "viewer")).includes("store.fga.yaml:7:15 viewer"));
    } finally {
      await setTestContent(original);
    }

    if (!process.env.VSCODE_TEST_NODE) return; // The web test file system is read-only
    try {
      await vscode.workspace.fs.writeFile(addedUri, encode(store("other")));
      await eventually(false);
      await vscode.workspace.fs.writeFile(addedUri, encode(store("viewer")));
      await eventually(true);
      assert.ok(await usesAdded());
    } finally {
      await vscode.workspace.fs.delete(addedUri);
    }
  });
});
