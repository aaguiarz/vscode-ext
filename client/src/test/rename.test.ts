import * as vscode from "vscode";
import * as assert from "assert";
import { activate, getDocUri } from "./helper";

suite("Rename Symbol", () => {
  const fixture = (name: string) => getDocUri(`rename/${name}`);

  async function locate(name: string, line: number, snippet: string): Promise<[vscode.Uri, vscode.Position]> {
    const uri = fixture(name);
    const column = (await vscode.workspace.openTextDocument(uri)).lineAt(line - 1).text.indexOf(snippet);
    assert.ok(column >= 0, `\`${snippet}\` is not on line ${line} of ${name}`);
    return [uri, new vscode.Position(line - 1, column)];
  }

  // Runs the rename at `snippet`, and returns the changed lines as `file:line text` with the edits applied.
  async function rename(name: string, line: number, snippet: string, newName: string): Promise<string[]> {
    const [uri, position] = await locate(name, line, snippet);
    const edit = await vscode.commands.executeCommand<vscode.WorkspaceEdit>(
      "vscode.executeDocumentRenameProvider",
      uri,
      position,
      newName,
    );
    const root = fixture("").toString().replace(/\/?$/, "/");
    const results: string[] = [];
    for (const [target, edits] of edit.entries()) {
      const document = await vscode.workspace.openTextDocument(target);
      const lines = document.getText().split(/\r?\n/);
      const changed = new Set<number>();
      for (const { range, newText } of [...edits].sort((a, b) => b.range.start.compareTo(a.range.start))) {
        const text = lines[range.start.line];
        lines[range.start.line] = text.slice(0, range.start.character) + newText + text.slice(range.end.character);
        changed.add(range.start.line);
      }
      for (const index of changed) {
        results.push(`${target.toString().replace(root, "")}:${index + 1} ${lines[index].trim()}`);
      }
    }
    return results.sort();
  }

  async function assertRefused(result: Promise<unknown>, expected: RegExp) {
    let message: string | undefined;
    try {
      await result;
    } catch (err) {
      message = err instanceof Error ? err.message : String(err);
    }
    assert.ok(message !== undefined, "the rename should be refused");
    assert.ok(expected.test(message), `unexpected message: ${message}`);
  }

  suiteSetup(() => activate(fixture("model.fga")));

  test("Renames a relation in the model, stores, and tuple files", async () => {
    const expected = [
      "model.fga:13 define can.see: [user, team#member with in_office]",
      "model.fga:25 define can_view: can.see from parent",
      "store.fga.yaml:19 can.see: true",
      "store.fga.yaml:5 relation: can.see",
      'tuples.json:2 { "user": "user:anne", "relation": "can.see", "object": "folder:2" },',
    ];
    assert.deepStrictEqual(await rename("model.fga", 13, "viewer", "can.see"), expected);
    assert.deepStrictEqual(await rename("model.fga", 25, "viewer from", "can.see"), expected);
    assert.deepStrictEqual(await rename("store.fga.yaml", 5, "viewer", "can.see"), expected);
  });

  test("Renames a type", async () => {
    assert.deepStrictEqual(await rename("model.fga", 11, "folder", "dir"), [
      "model.fga:11 type dir",
      "model.fga:23 define parent: [dir, drive]",
      "store.fga.yaml:15 object: dir:1",
      "store.fga.yaml:6 object: dir:1",
      'tuples.json:2 { "user": "user:anne", "relation": "viewer", "object": "dir:2" },',
    ]);
  });

  test("Renames conditions and their parameters", async () => {
    assert.deepStrictEqual(await rename("model.fga", 33, "in_office", "at_work"), [
      "model.fga:13 define viewer: [user, team#member with at_work]",
      "model.fga:33 condition at_work(ip: string, hours: list<string>) {",
      "store.fga.yaml:8 name: at_work",
    ]);
    assert.deepStrictEqual(await rename("model.fga", 33, "ip:", "address"), [
      "model.fga:33 condition in_office(address: string, hours: list<string>) {",
      'model.fga:34 hours.exists(hour, hour == address) && address != "ip"',
      'store.fga.yaml:17 address: "a"',
    ]);
  });

  test("Refuses names that are not valid", async () => {
    for (const name of ["two words", "self", "from", "a:b", "1st", "true", ""]) {
      await assertRefused(rename("model.fga", 13, "viewer", name), /not a valid name|empty/i);
    }
    await assertRefused(rename("model.fga", 33, "ip:", "in"), /not a valid name for a condition parameter/);
    await assertRefused(rename("model.fga", 33, "ip:", "my-ip"), /not a valid name for a condition parameter/);
  });

  test("Refuses names that are already used", async () => {
    await assertRefused(rename("model.fga", 11, "folder", "drive"), /already used at|also refer/);
    await assertRefused(rename("model.fga", 9, "guest", "member"), /already used at|also refer/);
    await assertRefused(rename("model.fga", 33, "ip:", "hours"), /already used at|also refer/);
  });

  test("Refuses to change the meaning of an expression", async () => {
    // `member from owner` is the relation of both types
    await assertRefused(
      rename("model.fga", 8, "member", "participant"),
      /model\.fga:27 also refers to relation 'member' of/,
    );
    await assertRefused(rename("model.fga", 27, "member from", "participant"), /one at a time/);
    // `viewer from parent` would also become the relation of the other parent type
    await assertRefused(rename("model.fga", 19, "archiver", "viewer"), /model\.fga:25/);
    // The variable of the macro would hide the parameter
    await assertRefused(rename("model.fga", 33, "ip:", "hour"), /already used|another meaning/);
  });

  test("Refuses names that are written with escapes", async () => {
    await assertRefused(
      rename("escaped.fga.yaml", 7, "viewer", "reader"),
      /escaped\.fga\.yaml:10 is written with escapes/,
    );
  });

  test("Refuses to change what the same text means elsewhere", async () => {
    // The assertion applies to objects of both types
    await assertRefused(
      rename("grouped.fga.yaml", 7, "viewer", "reader"),
      /grouped\.fga\.yaml:19 also refers to relation 'viewer' of type 'drive'/,
    );
    // Another store with its own model reads the same tuples
    await assertRefused(rename("shared-a.fga.yaml", 7, "viewer", "reader"), /shared-b\.fga\.yaml has another model/);
  });

  test("Refuses when some references may be missed", async () => {
    await assertRefused(rename("escaped-userset.fga.yaml", 7, "member", "participant"), /:9 is written with escapes/);
    await assertRefused(rename("missing.fga.yaml", 7, "viewer", "reader"), /does-not-exist\.json cannot be read/);
    await assertRefused(rename("broken.fga", 8, "viewer", "reader"), /broken\.fga has syntax errors/);
    await assertRefused(rename("broken.fga", 10, "viewer", "reader"), /this name: it is not defined/);
  });

  test("Refuses to edit text that is shared through YAML aliases", async () => {
    const shared = /is shared through a YAML alias|also refers to relation 'viewer' of type/;
    for (const name of ["aliased-map.fga.yaml", "aliased-flow.fga.yaml", "merged.fga.yaml"]) {
      // The model declares the relation of `folder` on line 7, and the one of `drive` on line 10
      await assertRefused(rename(name, 7, "viewer", "reader"), shared);
      await assertRefused(rename(name, 10, "viewer", "reader"), shared);
    }
    // The alias uses the name of the condition as the value of a parameter
    await assertRefused(rename("aliased-data.fga.yaml", 8, "tagged", "marked"), shared);
  });

  test("Refuses when another store shares tuples and its model cannot be read", async () => {
    await assertRefused(
      rename("shared-c.fga.yaml", 7, "viewer", "reader"),
      /shared-d\.fga\.yaml uses the same files, and its model cannot be read/,
    );
  });

  test("Renames root-qualified parameters", async () => {
    assert.deepStrictEqual(await rename("root.fga", 10, "ip:", "address"), [
      "root.fga:10 condition valid(address: string, ips: list<string>) {",
      'root.fga:11 .address != "" && ips.exists(ip, ip == .address) && "a" in ips',
    ]);
  });

  test("Accepts any valid name", async () => {
    assert.ok((await rename("model.fga", 11, "folder", "example_user")).includes("model.fga:11 type example_user"));
  });

  test("Offers the current name, and only at symbols", async () => {
    const prepare = async (name: string, line: number, snippet: string) =>
      vscode.commands.executeCommand<{ range: vscode.Range; placeholder: string }>(
        "vscode.prepareRename",
        ...(await locate(name, line, snippet)),
      );
    const { range, placeholder } = await prepare("store.fga.yaml", 4, "member");
    assert.strictEqual(placeholder, "member");
    assert.deepStrictEqual([range.start.line, range.start.character, range.end.character], [3, 17, 23]);
    await assertRefused(prepare("model.fga", 12, "relations"), /can't be renamed|cannot be renamed|no result/i);
    await assertRefused(prepare("model.fga", 27, "member from"), /one at a time/);
  });
});
