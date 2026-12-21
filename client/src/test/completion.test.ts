import * as assert from "assert";
import * as vscode from "vscode";
import { activate, doc, getDocUri, setTestContent } from "./helper";

async function getCompletionItems(uri: vscode.Uri, position: vscode.Position): Promise<vscode.CompletionItem[]> {
  const list = await vscode.commands.executeCommand<vscode.CompletionList>(
    "vscode.executeCompletionItemProvider",
    uri,
    position,
  );
  return (list?.items ?? []).filter(
    (item) => item.kind !== vscode.CompletionItemKind.Snippet && item.kind !== vscode.CompletionItemKind.Text,
  );
}

async function getCompletionLabels(uri: vscode.Uri, position: vscode.Position): Promise<string[]> {
  return (await getCompletionItems(uri, position)).map((item) =>
    typeof item.label === "string" ? item.label : item.label.label,
  );
}

suite("DSL completions (.fga)", () => {
  const uri = getDocUri("symbols.fga");

  test("Suggests type restrictions, wildcards, usersets, conditions, TTUs, and operators while editing", async () => {
    await activate(uri);
    const original = doc.getText();
    try {
      const baseModel = [
        "model",
        "  schema 1.1",
        "type user",
        "type group",
        "  relations",
        "    define member: [user]",
        "type organization",
        "  relations",
        "    define member: [user]",
        "type folder",
        "  relations",
        "    define viewer: [user]",
        "    define owner: [user]",
        "type document",
        "  relations",
        "    define parent: [folder]",
        "    define org: [organization]",
        "    define shared: [user, user:*]",
        "    define group_ref: [group#member]",
        "    define editor: [user] or owner from parent",
        "    define target: ",
        "condition non_expired(current_time: timestamp, grant_time: timestamp) {",
        "  current_time < grant_time",
        "}",
      ].join("\n");

      const setTargetLine = async (targetLine: string): Promise<vscode.Position> => {
        const lines = baseModel.split("\n");
        const targetIndex = lines.findIndex((l) => l.startsWith("    define target:"));
        lines[targetIndex] = targetLine;
        await setTestContent(lines.join("\n"));
        return new vscode.Position(targetIndex, targetLine.length);
      };

      // 1. Inside `[` -> suggests model types
      let pos = await setTargetLine("    define target: [");
      let labels = await getCompletionLabels(uri, pos);
      for (const expected of ["user", "group", "organization", "folder", "document"]) {
        assert.ok(labels.includes(expected), `Expected type '${expected}' in [${labels.join(", ")}]`);
      }

      // 2. After `<type>:` -> suggests wildcard `*`
      pos = await setTargetLine("    define target: [user:");
      labels = await getCompletionLabels(uri, pos);
      assert.ok(labels.includes("*"), `Expected '*' in [${labels.join(", ")}]`);

      // 3. After `<type>#` -> suggests relations on `<type>`
      pos = await setTargetLine("    define target: [group#");
      labels = await getCompletionLabels(uri, pos);
      assert.ok(labels.includes("member"), `Expected 'member' in [${labels.join(", ")}]`);
      assert.ok(!labels.includes("owner"), `Did not expect 'owner' on group in [${labels.join(", ")}]`);

      // 4. After `<type> ` -> suggests `with`
      pos = await setTargetLine("    define target: [user ");
      labels = await getCompletionLabels(uri, pos);
      assert.ok(labels.includes("with"), `Expected 'with' in [${labels.join(", ")}]`);

      // 5. After `<type> with ` -> suggests conditions
      pos = await setTargetLine("    define target: [user with ");
      labels = await getCompletionLabels(uri, pos);
      assert.ok(labels.includes("non_expired"), `Expected 'non_expired' in [${labels.join(", ")}]`);

      // 6. Start of expression -> sibling relations + `<targetRel> from <tuplesetRel>`
      pos = await setTargetLine("    define target: ");
      labels = await getCompletionLabels(uri, pos);
      assert.ok(labels.includes("editor"), `Expected sibling 'editor' in [${labels.join(", ")}]`);
      assert.ok(labels.includes("viewer from parent"), `Expected 'viewer from parent' in [${labels.join(", ")}]`);
      assert.ok(labels.includes("member from org"), `Expected 'member from org' in [${labels.join(", ")}]`);
      assert.ok(!labels.includes("target"), `Did not expect self-reference 'target' in [${labels.join(", ")}]`);
      assert.ok(
        !labels.some((l) => l.endsWith(" from shared") || l.endsWith(" from group_ref") || l.endsWith(" from editor")),
        `Did not expect invalid tupleset relations in [${labels.join(", ")}]`,
      );

      // 7. After `<rel> from ` -> filters to tuplesets whose target type defines `<rel>`
      pos = await setTargetLine("    define target: viewer from ");
      labels = await getCompletionLabels(uri, pos);
      assert.deepStrictEqual(labels, ["parent"]);

      // 8. After `<unknown> from ` -> falls back to all valid tupleset relations
      pos = await setTargetLine("    define target: nonexistent from ");
      labels = await getCompletionLabels(uri, pos);
      assert.ok(labels.includes("parent"), `Expected 'parent' in [${labels.join(", ")}]`);
      assert.ok(labels.includes("org"), `Expected 'org' in [${labels.join(", ")}]`);
      assert.ok(!labels.includes("shared"), `Did not expect wildcard relation 'shared' in [${labels.join(", ")}]`);
      assert.ok(!labels.includes("group_ref"), `Did not expect userset relation 'group_ref' in [${labels.join(", ")}]`);
      assert.ok(!labels.includes("editor"), `Did not expect union relation 'editor' in [${labels.join(", ")}]`);

      // 9. After `[user] ` -> binary operators (and NOT `from`)
      pos = await setTargetLine("    define target: [user] ");
      labels = await getCompletionLabels(uri, pos);
      for (const expected of ["or", "and", "but not"]) {
        assert.ok(labels.includes(expected), `Expected '${expected}' in [${labels.join(", ")}]`);
      }
      assert.ok(!labels.includes("from"), `Did not expect 'from' after [user] in [${labels.join(", ")}]`);

      // 10. After `viewer ` -> includes `from` as well as binary operators
      pos = await setTargetLine("    define target: viewer ");
      labels = await getCompletionLabels(uri, pos);
      assert.ok(labels.includes("from"), `Expected 'from' in [${labels.join(", ")}]`);
      assert.ok(labels.includes("or"), `Expected 'or' in [${labels.join(", ")}]`);

      // 11. After `but ` -> suggests `not`
      pos = await setTargetLine("    define target: editor but ");
      labels = await getCompletionLabels(uri, pos);
      assert.ok(labels.includes("not"), `Expected 'not' in [${labels.join(", ")}]`);

      // 12. Condition parameter types and body parameters
      const condContent = [
        "model",
        "  schema 1.1",
        "type user",
        "condition check_time(current_time: , expires: list<) {",
        "  ",
        "}",
      ].join("\n");
      await setTestContent(condContent);

      // After `current_time: `
      labels = await getCompletionLabels(uri, new vscode.Position(3, "condition check_time(current_time: ".length));
      for (const expected of ["timestamp", "string", "ipaddress", "list", "map"]) {
        assert.ok(labels.includes(expected), `Expected param type '${expected}' in [${labels.join(", ")}]`);
      }

      // Inside condition body
      const condBodyContent = [
        "model",
        "  schema 1.1",
        "type user",
        "condition check_time(current_time: timestamp, grant_time: timestamp) {",
        "  ",
        "}",
      ].join("\n");
      await setTestContent(condBodyContent);
      labels = await getCompletionLabels(uri, new vscode.Position(4, 2));
      assert.ok(labels.includes("current_time"), `Expected 'current_time' in [${labels.join(", ")}]`);
      assert.ok(labels.includes("grant_time"), `Expected 'grant_time' in [${labels.join(", ")}]`);

      // 13. Next line at `define` indent after a complete define suggests `define`, not operators
      const nextDefineContent = [
        "model",
        "  schema 1.1",
        "type user",
        "type doc",
        "  relations",
        "    define viewer: [user]",
        "    ",
      ].join("\n");
      await setTestContent(nextDefineContent);
      labels = await getCompletionLabels(uri, new vscode.Position(6, 4));
      assert.ok(labels.includes("define"), `Expected 'define' in [${labels.join(", ")}]`);
      assert.ok(!labels.includes("or"), `Did not expect 'or' at define indent in [${labels.join(", ")}]`);
    } finally {
      await setTestContent(original);
    }
  });

  test("Handles condition edge cases, empty defines, dotted/hyphenated replacements, and spacing", async () => {
    await activate(uri);
    const original = doc.getText();
    try {
      // 1. Condition body with `type == "admin"`, `"item #1"` string literal, and `//` CEL comment
      await setTestContent(
        [
          "model",
          "  schema 1.1",
          "  ",
          "type user",
          "condition check_tag(type: string, tag: string) {",
          '  type == "admin" && tag == "item #1" // ',
          "}",
          "condition incomplete(x: string)",
          "type my-org",
          "  relations",
          "    define can-view: [user]",
          "type doc",
          "  relations",
          "    define empty_rel:",
          "    ",
          "    define target: [my-o",
        ].join("\n"),
      );

      // No repeated `schema` suggestion after `schema 1.1`
      let labels = await getCompletionLabels(uri, new vscode.Position(2, 2));
      assert.ok(!labels.includes("schema 1.1"), `Did not expect repeated schema in [${labels.join(", ")}]`);

      // Inside `//` CEL comment -> no parameter completions
      labels = await getCompletionLabels(
        uri,
        new vscode.Position(5, '  type == "admin" && tag == "item #1" // '.length),
      );
      assert.deepStrictEqual(labels, []);

      // After empty `define empty_rel:` at define indent -> suggests `define` (not trapped in expression)
      labels = await getCompletionLabels(uri, new vscode.Position(14, 4));
      assert.ok(labels.includes("define"), `Expected 'define' after empty define in [${labels.join(", ")}]`);

      // After condition with `type == "admin"`, `"item #1"`, and unfinished `condition incomplete`:
      // completions in `type doc` still work, no bogus `"=="` type, and hyphenated prefix has replacement range
      const hyphenItems = await getCompletionItems(uri, new vscode.Position(15, "    define target: [my-o".length));
      const hyphenLabels = hyphenItems.map((i) => (typeof i.label === "string" ? i.label : i.label.label));
      assert.ok(hyphenLabels.includes("my-org"), `Expected 'my-org' in [${hyphenLabels.join(", ")}]`);
      assert.ok(!hyphenLabels.includes("=="), `Did not expect bogus '==' type in [${hyphenLabels.join(", ")}]`);
      const myOrgItem = hyphenItems.find((i) => (typeof i.label === "string" ? i.label : i.label.label) === "my-org")!;
      assert.ok(myOrgItem.range instanceof vscode.Range, "Expected explicit replacement range for hyphenated prefix");
      assert.strictEqual(doc.getText(myOrgItem.range), "my-o");

      // 2. Scalar-only types inside `list<`, dotted `schema 1.` replacement range, and no operators right after `]`
      await setTestContent(
        [
          "model",
          "  schema 1.",
          "type user",
          "type doc",
          "  relations",
          "    define viewer: [user]",
          "condition items(tags: list<) {",
          "  true",
          "}",
        ].join("\n"),
      );

      const schemaItems = await getCompletionItems(uri, new vscode.Position(1, "  schema 1.".length));
      const schema11 = schemaItems.find((i) => (typeof i.label === "string" ? i.label : i.label.label) === "1.1");
      assert.ok(schema11, "Expected '1.1' schema completion");
      assert.ok(schema11!.range instanceof vscode.Range, "Expected explicit replacement range for '1.'");
      assert.strictEqual(doc.getText(schema11!.range), "1.");

      // Cursor directly after `]` without space -> no operator suggestions
      labels = await getCompletionLabels(uri, new vscode.Position(5, "    define viewer: [user]".length));
      assert.deepStrictEqual(labels, []);

      // Inside `list<` -> scalar types only (no nested `list` or `map`)
      labels = await getCompletionLabels(uri, new vscode.Position(6, "condition items(tags: list<".length));
      assert.ok(labels.includes("string"), `Expected 'string' inside list< in [${labels.join(", ")}]`);
      assert.ok(!labels.includes("list"), `Did not expect nested 'list' inside list< in [${labels.join(", ")}]`);
      assert.ok(!labels.includes("map"), `Did not expect nested 'map' inside list< in [${labels.join(", ")}]`);
    } finally {
      await setTestContent(original);
    }
  });

  test("Resolves types and relations across sibling files in modular fga.mod models", async () => {
    const modularUri = getDocUri("modular-models/model/jira/projects.fga");
    await activate(modularUri);
    const original = doc.getText();
    try {
      // Edit inside `extend type organization` and `type project` (with mid-edit syntax error)
      await setTestContent(
        [
          "module jira",
          "",
          "extend type organization",
          "  relations",
          "    define can_create_project: ",
          "",
          "type project",
          "  relations",
          "    define organization: [organization]",
          "    define viewer: member from ",
        ].join("\n"),
      );

      // Inside `extend type organization`, should see `member` and `admin` defined in core.fga
      const orgLabels = await getCompletionLabels(
        modularUri,
        new vscode.Position(4, "    define can_create_project: ".length),
      );
      assert.ok(orgLabels.includes("member"), `Expected 'member' from core.fga in [${orgLabels.join(", ")}]`);
      assert.ok(orgLabels.includes("admin"), `Expected 'admin' from core.fga in [${orgLabels.join(", ")}]`);

      // Inside `type project`, `member from ` should suggest `organization` (since organization defines `member` in core.fga)
      const projLabels = await getCompletionLabels(
        modularUri,
        new vscode.Position(9, "    define viewer: member from ".length),
      );
      assert.ok(projLabels.includes("organization"), `Expected 'organization' in [${projLabels.join(", ")}]`);
    } finally {
      await setTestContent(original);
    }
  });

  test("Filters expression term completions by resolved subject type and excludes already-used terms", async () => {
    await activate(uri);
    const original = doc.getText();
    try {
      const modelLines = [
        "model",
        "  schema 1.1",
        "type user",
        "type company",
        "type group",
        "  relations",
        "    define member: [user]",
        "type organization",
        "  relations",
        "    define parent: [company]",
        "    define admin: [user]",
        "type product",
        "  relations",
        "    define organization: [organization]",
        "    define product_manager: [user]",
        "    define developer: [user]",
        "    define team: [group#member]",
        "    define can_manage_product: product_manager or admin from organization",
        "    define can_do_something: developer or ",
      ];

      await setTestContent(modelLines.join("\n"));
      const targetLine = modelLines.length - 1;

      // After `developer or ` -> only `{user}`-compatible relations & TTUs, excluding `developer`, `organization`, and `parent from organization`
      let labels = await getCompletionLabels(uri, new vscode.Position(targetLine, modelLines[targetLine].length));
      assert.ok(labels.includes("product_manager"), `Expected 'product_manager' in [${labels.join(", ")}]`);
      assert.ok(labels.includes("can_manage_product"), `Expected 'can_manage_product' in [${labels.join(", ")}]`);
      assert.ok(labels.includes("team"), `Expected userset-resolved 'team' in [${labels.join(", ")}]`);
      assert.ok(
        labels.includes("admin from organization"),
        `Expected 'admin from organization' in [${labels.join(", ")}]`,
      );
      assert.ok(!labels.includes("organization"), `Did not expect '[organization]' relation in [${labels.join(", ")}]`);
      assert.ok(!labels.includes("developer"), `Did not expect already-used 'developer' in [${labels.join(", ")}]`);
      assert.ok(
        !labels.includes("parent from organization"),
        `Did not expect '[company]' TTU 'parent from organization' in [${labels.join(", ")}]`,
      );

      // Direct `[user] or ` also filters out incompatible `[organization]` relations
      modelLines[targetLine] = "    define can_do_something: [user] or ";
      await setTestContent(modelLines.join("\n"));
      labels = await getCompletionLabels(uri, new vscode.Position(targetLine, modelLines[targetLine].length));
      assert.ok(labels.includes("developer"), `Expected 'developer' in [${labels.join(", ")}]`);
      assert.ok(
        !labels.includes("organization"),
        `Did not expect 'organization' after '[user] or ' in [${labels.join(", ")}]`,
      );

      // Empty expression still suggests all sibling relations including `organization`
      modelLines[targetLine] = "    define can_do_something: ";
      await setTestContent(modelLines.join("\n"));
      labels = await getCompletionLabels(uri, new vscode.Position(targetLine, modelLines[targetLine].length));
      assert.ok(
        labels.includes("organization"),
        `Expected 'organization' at start of expression in [${labels.join(", ")}]`,
      );

      // `from <tupleset>` filters by LHS subject type when multiple tuplesets define the same relation name
      await setTestContent(
        [
          "model",
          "  schema 1.1",
          "type user",
          "type team",
          "type folder",
          "  relations",
          "    define owner: [user]",
          "type region",
          "  relations",
          "    define owner: [team]",
          "type doc",
          "  relations",
          "    define parent: [folder]",
          "    define region: [region]",
          "    define editor: [user] or owner from ",
        ].join("\n"),
      );
      labels = await getCompletionLabels(
        uri,
        new vscode.Position(14, "    define editor: [user] or owner from ".length),
      );
      assert.deepStrictEqual(labels, ["parent"]);

      // If every tupleset defining the target relation is subject-incompatible, return no completions (no fallback)
      await setTestContent(
        [
          "model",
          "  schema 1.1",
          "type user",
          "type team",
          "type region",
          "  relations",
          "    define owner: [team]",
          "type doc",
          "  relations",
          "    define region: [region]",
          "    define editor: [user] or owner from ",
        ].join("\n"),
      );
      labels = await getCompletionLabels(
        uri,
        new vscode.Position(9, "    define editor: [user] or owner from ".length),
      );
      assert.deepStrictEqual(labels, []);

      // `[...]` type restriction dedup + CEL builtins and member methods inside condition body
      await setTestContent(
        [
          "model",
          "  schema 1.1",
          "type user",
          "type group",
          "  relations",
          "    define member: [user]",
          "    define admin: [user]",
          "type doc",
          "  relations",
          "    define a: [user, ",
          "    define b: [user:*, ",
          "    define c: [group#member, group#",
          "condition check_ip(client_ip: ipaddress, prefix: string) {",
          "  ",
          "  prefix.",
          "}",
        ].join("\n"),
      );

      // `[user, ` skips bare `user`
      labels = await getCompletionLabels(uri, new vscode.Position(9, "    define a: [user, ".length));
      assert.ok(!labels.includes("user"), `Did not expect duplicate bare 'user' in [${labels.join(", ")}]`);
      assert.ok(labels.includes("group"), `Expected 'group' in [${labels.join(", ")}]`);

      // `[user:*, ` keeps `user` (since `user` was only used as wildcard)
      labels = await getCompletionLabels(uri, new vscode.Position(10, "    define b: [user:*, ".length));
      assert.ok(labels.includes("user"), `Expected 'user' after wildcard 'user:*' in [${labels.join(", ")}]`);

      // `[group#member, group#` skips already-listed `member` and keeps `admin`
      labels = await getCompletionLabels(uri, new vscode.Position(11, "    define c: [group#member, group#".length));
      assert.ok(labels.includes("admin"), `Expected 'admin' in [${labels.join(", ")}]`);
      assert.ok(!labels.includes("member"), `Did not expect duplicate 'member' in [${labels.join(", ")}]`);

      // Condition body standalone CEL helpers + declared params
      labels = await getCompletionLabels(uri, new vscode.Position(13, 2));
      for (const expected of ["client_ip", "prefix", "in", "ip", "duration", "timestamp", "size"]) {
        assert.ok(labels.includes(expected), `Expected CEL item '${expected}' in [${labels.join(", ")}]`);
      }

      assert.ok(
        !labels.includes("in_cidr"),
        `Did not expect member-only 'in_cidr' as a standalone item in [${labels.join(", ")}]`,
      );
      assert.ok(!labels.includes("cidr"), `Did not expect unsupported standalone 'cidr' in [${labels.join(", ")}]`);

      // Condition body member methods after `.`
      labels = await getCompletionLabels(uri, new vscode.Position(14, "  prefix.".length));
      for (const expected of ["in_cidr", "startsWith", "endsWith", "contains", "size"]) {
        assert.ok(labels.includes(expected), `Expected CEL method '${expected}' in [${labels.join(", ")}]`);
      }
      assert.ok(!labels.includes("client_ip"), `Did not expect standalone param after '.' in [${labels.join(", ")}]`);

      // Cursor-in-middle DSL tokens replace the full identifier/dotted token
      await setTestContent(
        [
          "model",
          "  schema 1.1",
          "type my-org",
          "type doc",
          "  relations",
          "    define relation: [my-org]",
          "    define target: [my-o",
        ].join("\n"),
      );
      let middleItems = await getCompletionItems(uri, new vscode.Position(6, "    define target: [my-o".length));
      const myOrg = middleItems.find((i) => (typeof i.label === "string" ? i.label : i.label.label) === "my-org");
      assert.ok(myOrg?.range instanceof vscode.Range, "Expected explicit range for 'my-org'");
      assert.strictEqual(doc.getText(myOrg.range), "my-o");

      await setTestContent(
        ["model", "  schema 1.1", "type my-org", "type doc", "  relations", "    define target: [my-org]"].join("\n"),
      );
      const middleLine = doc.lineAt(5).text;
      const middlePosition = middleLine.indexOf("my-o") + "my-o".length;
      middleItems = await getCompletionItems(uri, new vscode.Position(5, middlePosition));
      const myOrgMiddle = middleItems.find((i) => (typeof i.label === "string" ? i.label : i.label.label) === "my-org");
      assert.ok(myOrgMiddle?.range instanceof vscode.Range, "Expected middle-of-token replacement range");
      assert.strictEqual(doc.getText(myOrgMiddle.range), "my-org");

      await setTestContent(["model", "  schema 1.2", "type user"].join("\n"));
      const schemaItems = await getCompletionItems(uri, new vscode.Position(1, "  schema 1.".length));
      const schema12 = schemaItems.find((i) => (typeof i.label === "string" ? i.label : i.label.label) === "1.2");
      assert.ok(schema12?.range instanceof vscode.Range, "Expected schema replacement range");
      assert.strictEqual(doc.getText(schema12.range), "1.2");
    } finally {
      await setTestContent(original);
    }
  });
});

suite("YAML store completions (.fga.yaml)", () => {
  const inlineYamlUri = getDocUri("diagnostics/diagnostics.fga.yaml");
  const modelFileYamlUri = getDocUri("diagnostics/model-file-diagnsotic.openfga.yaml");

  test("Suggests order-independent tuples, assertions, list_objects, list_users, conditions, schema keys, and inline model DSL", async () => {
    await activate(inlineYamlUri);
    const original = doc.getText();
    try {
      const yamlContent = [
        "name: Test Store",
        "model: |",
        "  model",
        "    schema 1.1",
        "  type user",
        "  type group",
        "    relations",
        "      define member: [user]",
        "  type folder",
        "    relations",
        "      define owner: [user]",
        "      define parent: [folder]",
        "      define can_view: owner or can_view from parent",
        "  type document",
        "    relations",
        "      define parent: [folder]",
        "      define viewer: [user, user:*, group#member, user with non_expired]",
        "      define can_view: viewer or can_view from parent",
        "  condition non_expired(current_time: timestamp, grant_time: timestamp) {",
        "    current_time < grant_time",
        "  }",
        "tuples:",
        "  - user: user:anne",
        "    relation: owner",
        "    object: folder:1",
        "  - user: group:eng#member",
        "    relation: viewer",
        "    object: document:1",
        "tests:",
        "  - name: tuple-and-assertion-tests",
        "    tuples:",
        "      # Order 1: user -> relation -> object",
        "      - user: folder:1",
        "        relation: ",
        "        object: ",
        "      # Order 2: object -> relation -> user",
        "      - object: document:1",
        "        relation: ",
        "        user: ",
        "      # Userset `#` and condition completions",
        "      - object: document:1",
        "        relation: viewer",
        "        user: group:eng#",
        "        condition:",
        "          name: ",
        "          context:",
        "            ",
        "    check:",
        "      - user: user:anne",
        "        object: folder:1",
        "        assertions:",
        "          can_view: ",
        "          ",
        "        context:",
        "          ",
        "    list_objects:",
        "      - user: user:anne",
        "        type: folder",
        "        assertions:",
        "          can_view:",
        "            - folder:",
        "          ",
        "    list_users:",
        "      - object: document:1",
        "        user_filter:",
        "          - type: group",
        "            relation: ",
        "        assertions:",
        "          ",
        "          can_view:",
        "            users:",
        "              - ",
      ].join("\n");

      await setTestContent(yamlContent);
      const lines = yamlContent.split("\n");
      const posAt = (needle: string, occurrence = 0): vscode.Position => {
        let count = 0;
        for (let i = 0; i < lines.length; i++) {
          if (lines[i].includes(needle)) {
            if (count === occurrence) {
              return new vscode.Position(i, lines[i].length);
            }
            count++;
          }
        }
        throw new Error(`Line not found: ${needle} (occurrence ${occurrence})`);
      };

      // 1. Order 1 (user -> relation -> object): `user: folder:1` -> relation suggests `parent` only (not `owner` or computed `can_view`)
      let labels = await getCompletionLabels(inlineYamlUri, posAt("        relation: ", 0));
      assert.deepStrictEqual(labels, ["parent"]);

      // With `user: folder:1` (and empty relation) -> object suggests types allowing `folder` (`folder:`, `document:`)
      labels = await getCompletionLabels(inlineYamlUri, posAt("        object: ", 0));
      assert.ok(labels.includes("folder:"), `Expected 'folder:' in [${labels.join(", ")}]`);
      assert.ok(labels.includes("document:"), `Expected 'document:' in [${labels.join(", ")}]`);
      assert.ok(labels.includes("folder:1"), `Expected existing 'folder:1' in [${labels.join(", ")}]`);
      assert.ok(!labels.includes("user:"), `Did not expect 'user:' in [${labels.join(", ")}]`);

      // 2. Order 2 (object -> relation -> user): `object: document:1` -> assignable relations only (`parent`, `viewer`; NOT computed `can_view`)
      labels = await getCompletionLabels(inlineYamlUri, posAt("        relation: ", 1));
      assert.ok(labels.includes("parent"), `Expected 'parent' in [${labels.join(", ")}]`);
      assert.ok(labels.includes("viewer"), `Expected 'viewer' in [${labels.join(", ")}]`);
      assert.ok(
        !labels.includes("can_view"),
        `Did not expect computed 'can_view' in tuple relation [${labels.join(", ")}]`,
      );

      // Given `object: document:1` -> user suggests allowed types (`folder:`, `user:`, `user:*`, `group:`, plus existing matching users)
      labels = await getCompletionLabels(inlineYamlUri, posAt("        user: ", 0));
      assert.ok(labels.includes("user:anne"), `Expected existing 'user:anne' in [${labels.join(", ")}]`);
      assert.ok(labels.includes("group:eng#member"), `Expected existing 'group:eng#member' in [${labels.join(", ")}]`);
      assert.ok(labels.includes("user:*"), `Expected wildcard 'user:*' in [${labels.join(", ")}]`);
      assert.ok(labels.includes("folder:"), `Expected 'folder:' in [${labels.join(", ")}]`);

      // 3. Userset `#` inside tuple user: `group:eng#` -> suggests `member`
      labels = await getCompletionLabels(inlineYamlUri, posAt("        user: group:eng#"));
      assert.deepStrictEqual(labels, ["member"]);

      // 4. Tuple condition name & context params
      labels = await getCompletionLabels(inlineYamlUri, posAt("          name: "));
      assert.deepStrictEqual(labels, ["non_expired"]);

      // Test check assertions: blank indented line under `assertions:` for `user: user:anne`, `object: folder:1`
      // Suggests `owner` (`[user]`), omitting already-present `can_view` and non-matching `parent` (`[folder]`)
      const checkAssertionsLine = lines.findIndex((l) => l === "          can_view: ") + 1;
      labels = await getCompletionLabels(inlineYamlUri, new vscode.Position(checkAssertionsLine, 10));
      assert.ok(labels.includes("owner"), `Expected 'owner' in [${labels.join(", ")}]`);
      assert.ok(
        !labels.includes("parent"),
        `Did not expect '[folder]' relation 'parent' for user:anne in [${labels.join(", ")}]`,
      );
      assert.ok(!labels.includes("can_view"), `Did not expect already-asserted 'can_view' in [${labels.join(", ")}]`);

      // Check assertion value -> `true`, `false`
      labels = await getCompletionLabels(inlineYamlUri, posAt("          can_view: "));
      assert.ok(labels.includes("true") && labels.includes("false"), `Expected booleans in [${labels.join(", ")}]`);

      // Check context -> condition parameter names from model
      const checkContextLine = lines.findIndex((l) => l === "        context:") + 1;
      labels = await getCompletionLabels(inlineYamlUri, new vscode.Position(checkContextLine, 10));
      assert.ok(labels.includes("current_time"), `Expected 'current_time' in [${labels.join(", ")}]`);
      assert.ok(labels.includes("grant_time"), `Expected 'grant_time' in [${labels.join(", ")}]`);

      // 5. `list_objects` assertions & `- folder:` scalar sequence completion (with range replacing `folder:`)
      const listObjSeqPos = posAt("            - folder:");
      const listObjItems = await getCompletionItems(inlineYamlUri, listObjSeqPos);
      const folder1Item = listObjItems.find(
        (i) => (typeof i.label === "string" ? i.label : i.label.label) === "folder:1",
      );
      assert.ok(folder1Item, "Expected 'folder:1' in list_objects assertion items");
      assert.ok(folder1Item!.range instanceof vscode.Range, "Expected replacement range for 'folder:'");
      assert.strictEqual(doc.getText(folder1Item!.range), "folder:");

      const listObjAssertionLine = listObjSeqPos.line + 1;
      labels = await getCompletionLabels(inlineYamlUri, new vscode.Position(listObjAssertionLine, 10));
      assert.ok(labels.includes("owner"), `Expected 'owner' in [${labels.join(", ")}]`);
      assert.ok(
        !labels.includes("parent"),
        `Did not expect '[folder]' relation 'parent' for user:anne in [${labels.join(", ")}]`,
      );
      assert.ok(!labels.includes("can_view"), `Did not expect duplicate 'can_view' in [${labels.join(", ")}]`);

      // 6. `list_users`: user_filter relation, assertions key, and users list filtered by `user_filter`
      labels = await getCompletionLabels(inlineYamlUri, posAt("            relation: "));
      assert.deepStrictEqual(labels, ["member"]);

      const listUsersAssertionLine = lines.lastIndexOf("        assertions:") + 1;
      labels = await getCompletionLabels(inlineYamlUri, new vscode.Position(listUsersAssertionLine, 10));
      assert.ok(
        labels.includes("viewer") && labels.includes("parent"),
        `Expected document relations in [${labels.join(", ")}]`,
      );
      assert.ok(!labels.includes("can_view"), `Did not expect duplicate 'can_view' in [${labels.join(", ")}]`);

      // `list_users` users list with `user_filter: [{ type: group }]` (no relation filter -> excludes `user:anne` and `group:eng#member`? Wait: check prefix `group:`)
      labels = await getCompletionLabels(inlineYamlUri, posAt("              - "));
      assert.ok(labels.includes("group:"), `Expected 'group:' from user_filter in [${labels.join(", ")}]`);
      assert.ok(!labels.includes("user:anne"), `Did not expect non-matching 'user:anne' in [${labels.join(", ")}]`);

      // 7. Inline `model: |` delegates to DSL completion
      const dslLineIdx = lines.findIndex((l) => l.includes("define can_view: owner or can_view from parent"));
      const dslFromPos = new vscode.Position(dslLineIdx, lines[dslLineIdx].indexOf("from ") + "from ".length);
      labels = await getCompletionLabels(inlineYamlUri, dslFromPos);
      assert.deepStrictEqual(labels, ["parent"]);
    } finally {
      await setTestContent(original);
    }
  });

  test("Replaces full YAML tokens, preserves quotes/colons, and completes inline model blocks", async () => {
    await activate(inlineYamlUri);
    const original = doc.getText();
    try {
      const content = [
        "mo",
        "model: |",
        "  model",
        "    schema 1.1",
        "  type user",
        "  type group",
        "    relations",
        "      define member: [user]",
        "  type document",
        "    relations",
        "      define viewer: [user, group#member]",
        "tuples:",
        "  - object: document:1",
        "    user: user:anne",
        "    rela|tion: owner",
        "  - object: document:2",
        "    user: user:beth",
        "    relation: vi|ewer",
        "  - object: document:3",
        "    user: user:carmen",
        '    relation: "vi|ewer" # preserve comment',
        "tests:",
        "  - name: dedup",
        "    list_users:",
        "      - object: document:1",
        "        user_filter:",
        "          - type: group",
        "            relation: member",
        "        assertions:",
        "          viewer:",
        "            users:",
        "              - group:eng#member",
        "              -",
        "              - group:ops#",
      ].join("\n");
      const withoutCursor = content.replace("rela|tion", "relation").replace(/vi\|ewer/g, "viewer");
      await setTestContent(["name: test", "mo"].join("\n"));

      const findItem = async (line: number, character: number, label: string) => {
        const items = await getCompletionItems(inlineYamlUri, new vscode.Position(line, character));
        const item = items.find((i) => (typeof i.label === "string" ? i.label : i.label.label) === label);
        assert.ok(
          item,
          `Expected '${label}' completion in [${items.map((i) => (typeof i.label === "string" ? i.label : i.label.label)).join(", ")}]`,
        );
        return item!;
      };

      // Root `model` completion inserts the required block scalar marker
      const modelItem = await findItem(1, "mo".length, "model");
      assert.strictEqual(modelItem.insertText, "model: |\n  ");

      await setTestContent(withoutCursor.slice(withoutCursor.indexOf("\n") + 1));
      const lines = withoutCursor.slice(withoutCursor.indexOf("\n") + 1).split("\n");

      // Mid-key cursor: replace `relation` but leave the existing colon/value untouched
      const keyLine = lines.findIndex((l) => l.includes("relation: owner"));
      const keyCursor = lines[keyLine].indexOf("rela") + "rela".length;
      const relationKey = await findItem(keyLine, keyCursor, "relation");
      assert.ok(relationKey.range instanceof vscode.Range, "Expected key replacement range");
      assert.strictEqual(doc.getText(relationKey.range), "relation");
      assert.strictEqual(relationKey.insertText, "relation");

      // Mid-value cursor: replace the full `viewer` scalar, not just the prefix
      const plainLine = lines.findIndex((l) => l === "    relation: viewer");
      const plainCursor = lines[plainLine].indexOf("vi") + "vi".length;
      const viewer = await findItem(plainLine, plainCursor, "viewer");
      assert.ok(viewer.range instanceof vscode.Range, "Expected scalar replacement range");
      assert.strictEqual(doc.getText(viewer.range), "viewer");

      // Quoted values preserve quotes and trailing comments
      const quotedLine = lines.findIndex((l) => l.includes("preserve comment"));
      const quotedCursor = lines[quotedLine].indexOf("vi") + "vi".length;
      const quotedViewer = await findItem(quotedLine, quotedCursor, "viewer");
      assert.ok(quotedViewer.range instanceof vscode.Range, "Expected quoted scalar replacement range");
      assert.strictEqual(doc.getText(quotedViewer.range), "viewer");
      assert.strictEqual(lines[quotedLine][quotedViewer.range.start.character - 1], '"');
      assert.strictEqual(lines[quotedLine][quotedViewer.range.end.character], '"');
      assert.ok(lines[quotedLine].endsWith("# preserve comment"));

      // Existing userset in the list is not offered again when completing `- group:ops#`
      const usersetLine = lines.findIndex((l) => l === "              - group:ops#");
      const usersetItems = await getCompletionItems(
        inlineYamlUri,
        new vscode.Position(usersetLine, "              - group:ops#".length),
      );
      assert.ok(
        usersetItems.some((i) => (typeof i.label === "string" ? i.label : i.label.label) === "member"),
        "Expected member for a new userset id",
      );
      const existingUsersetLine = lines.findIndex((l) => l === "              - group:eng#member");
      const completionOnExisting = await setTestContent(
        lines
          .map((l, i) => (i === usersetLine ? "              - group:eng#" : i === existingUsersetLine ? l : l))
          .join("\n"),
      );
      assert.ok(completionOnExisting);
      const duplicateLabels = await getCompletionLabels(
        inlineYamlUri,
        new vscode.Position(usersetLine, "              - group:eng#".length),
      );
      assert.ok(
        !duplicateLabels.includes("member"),
        `Did not expect duplicate member in [${duplicateLabels.join(", ")}]`,
      );

      // Empty sequence item no longer stops scanning populated siblings below it
      const updatedLines = lines.map((l, i) => (i === usersetLine ? "              -" : l));
      await setTestContent(updatedLines.join("\n"));
      const bareDashLabels = await getCompletionLabels(
        inlineYamlUri,
        new vscode.Position(usersetLine, "              -".length),
      );
      assert.ok(
        !bareDashLabels.includes("group:eng#member"),
        `Did not expect existing userset after empty list item in [${bareDashLabels.join(", ")}]`,
      );
    } finally {
      await setTestContent(original);
    }
  });

  test("Resolves external `model_file:` for assertions and tuple completions", async () => {
    await activate(modelFileYamlUri);
    const original = doc.getText();
    try {
      const lines = original.split("\n");
      // Insert a blank indented line inside `check[0].assertions:` (right after `can_view: true`)
      const canViewIdx = lines.findIndex((l) => l.trim() === "can_view: true");
      assert.ok(canViewIdx > 0, "Expected 'can_view: true' line in fixture");
      lines.splice(canViewIdx + 1, 0, "          ");
      await setTestContent(lines.join("\n"));

      // External `test-model-file.fga` defines `folder` with `owne` (`[user]`), `parent` (`[folder]`), `can_view`
      // For `user: user:anne`, suggests `owne` and excludes `[folder]`-only `parent` and already-asserted `can_view`
      const labels = await getCompletionLabels(modelFileYamlUri, new vscode.Position(canViewIdx + 1, 10));
      assert.ok(labels.includes("owne"), `Expected 'owne' from test-model-file.fga in [${labels.join(", ")}]`);
      assert.ok(
        !labels.includes("parent"),
        `Did not expect '[folder]' relation 'parent' for user:anne in [${labels.join(", ")}]`,
      );
      assert.ok(!labels.includes("can_view"), `Did not expect already-asserted 'can_view' in [${labels.join(", ")}]`);
    } finally {
      await setTestContent(original);
    }
  });

  test("Handles partial user refs, out-of-order 4-space conditions, list deduplication, first-line user_filter, and sequence starters", async () => {
    await activate(inlineYamlUri);
    const original = doc.getText();
    try {
      const yamlContent = [
        "model: |",
        "  model",
        "    schema 1.1",
        "  type user",
        "  type group",
        "    relations",
        "      define member: [user]",
        "  type folder",
        "    relations",
        "      define owner: [user]",
        "      define can_view: owner",
        "  type document",
        "    relations",
        "      define viewer: [user, user:*, group#member, user with non_expired]",
        "      define can_view: viewer",
        "  condition non_expired(current_time: timestamp, grant_time: timestamp) {",
        "    current_time < grant_time",
        "  }",
        "tuples:",
        "  ",
        "  -",
        "    user: user:global",
        "    relation: owner",
        "    object: folder:1",
        "  - user: user:global",
        "    relation: owner",
        "    object: folder:2",
        "tests:",
        "  - name: test-isolated",
        "    tuples:",
        "      - user: user:only-in-test-1",
        "        relation: owner",
        "        object: folder:only-1",
        "  - name: test-edge-cases",
        "    tuples:",
        "      - user: group:",
        "        relation: ",
        "        object: ",
        "      - user: group:eng#",
        "        relation: ",
        "      - condition:",
        "            context:",
        "                ",
        "            name: non_expired",
        "        object: document:1",
        "        relation: viewer",
        "        user: user:global",
        "      - condition:",
        "          name: ",
        "        object: document:1",
        "        relation: viewer",
        "        user: user:global",
        "      - user: group:eng#member",
        "        relation: viewer",
        "        object: document:1",
        "    check:",
        "      ",
        "      - user: ",
        "        object: folder:1",
        "    list_objects:",
        "      - user: user:global",
        "        type: folder",
        "        assertions:",
        "          can_view:",
        "            - folder:1",
        "            - ",
        "    list_users:",
        "      - user_filter:",
        "          -",
        "            type: group",
        "            relation: member",
        "        object: document:1",
        "        assertions:",
        "          can_view:",
        "            users:",
        "              - group:eng#member",
        "              - ",
        "              - group:ops#",
      ].join("\n");

      await setTestContent(yamlContent);
      const lines = yamlContent.split("\n");
      const posAt = (needle: string, occurrence = 0): vscode.Position => {
        let count = 0;
        for (let i = 0; i < lines.length; i++) {
          if (lines[i] === needle) {
            if (count === occurrence) {
              return new vscode.Position(i, lines[i].length);
            }
            count++;
          }
        }
        throw new Error(`Exact line not found: ${JSON.stringify(needle)} (occurrence ${occurrence})`);
      };

      // 1. Blank indented line under `tuples:` and `check:` suggests `- <key>` starters
      let labels = await getCompletionLabels(inlineYamlUri, posAt("  ", 0));
      assert.ok(
        labels.includes("- user") && labels.includes("- object"),
        `Expected tuple starters in [${labels.join(", ")}]`,
      );

      labels = await getCompletionLabels(inlineYamlUri, posAt("      ", 0));
      assert.ok(
        labels.includes("- user") && labels.includes("- object"),
        `Expected check starters in [${labels.join(", ")}]`,
      );

      // 2. Bare `-` global tuple collected, and test-1 tuples do NOT leak into test-2
      labels = await getCompletionLabels(inlineYamlUri, posAt("      - user: ", 0));
      assert.ok(labels.includes("user:global"), `Expected bare-dash global 'user:global' in [${labels.join(", ")}]`);
      assert.ok(!labels.includes("user:only-in-test-1"), `Did not expect test-1 user in test-2 [${labels.join(", ")}]`);

      // 3. Partial sibling `user: group:` and `user: group:eng#` still match `group#member` on `document.viewer`
      labels = await getCompletionLabels(inlineYamlUri, posAt("        relation: ", 0));
      assert.deepStrictEqual(labels, ["viewer"]);

      labels = await getCompletionLabels(inlineYamlUri, posAt("        object: ", 0));
      assert.ok(labels.includes("document:"), `Expected 'document:' for partial 'group:' in [${labels.join(", ")}]`);

      labels = await getCompletionLabels(inlineYamlUri, posAt("        relation: ", 1));
      assert.deepStrictEqual(labels, ["viewer"]);

      // 4. Out-of-order `context:` before `name:` with 4-space indentation still resolves `non_expired` params
      labels = await getCompletionLabels(inlineYamlUri, posAt("                ", 0));
      assert.ok(
        labels.includes("current_time") && labels.includes("grant_time"),
        `Expected condition params in [${labels.join(", ")}]`,
      );

      // Out-of-order `condition:` before `object`/`relation`/`user` still filters `condition.name`
      labels = await getCompletionLabels(inlineYamlUri, posAt("          name: ", 0));
      assert.deepStrictEqual(labels, ["non_expired"]);

      // 5. `list_objects` assertion list excludes already-listed `folder:1`
      labels = await getCompletionLabels(inlineYamlUri, posAt("            - ", 0));
      assert.ok(labels.includes("folder:2"), `Expected 'folder:2' in [${labels.join(", ")}]`);
      assert.ok(!labels.includes("folder:1"), `Did not expect already-listed 'folder:1' in [${labels.join(", ")}]`);

      // 6. `list_users` with `- user_filter:` on line 0 + bare `-` item:
      // excludes already-listed `group:eng#member` and supports `#` userset completion on `- group:ops#`
      labels = await getCompletionLabels(inlineYamlUri, posAt("              - ", 0));
      assert.ok(labels.includes("group:"), `Expected 'group:' from first-line user_filter in [${labels.join(", ")}]`);
      assert.ok(
        !labels.includes("group:eng#member"),
        `Did not expect already-listed 'group:eng#member' in [${labels.join(", ")}]`,
      );
      assert.ok(!labels.includes("user:global"), `Did not expect non-matching 'user:global' in [${labels.join(", ")}]`);

      labels = await getCompletionLabels(inlineYamlUri, posAt("              - group:ops#", 0));
      assert.deepStrictEqual(labels, ["member"]);

      // 7. `list_users.assertions` with `user_filter: [{ type: group, relation: member }]` filters out `[folder]`-only relations
      const listUsersAssertionContent = [
        "model: |",
        "  model",
        "    schema 1.1",
        "  type user",
        "  type group",
        "    relations",
        "      define member: [user]",
        "  type folder",
        "  type document",
        "    relations",
        "      define parent: [folder]",
        "      define viewer: [user, group#member]",
        "      define can_view: viewer",
        "tuple_file: ./tuples.csv",
        "tests:",
        "  - name: csv-and-list-users-filter",
        "    check:",
        "      - user: ",
        "        object: ",
        "    list_users:",
        "      - object: document:csv-doc",
        "        user_filter:",
        "          - type: group",
        "            relation: member",
        "        assertions:",
        "          ",
      ].join("\n");

      await setTestContent(listUsersAssertionContent);

      // CSV `tuple_file: ./tuples.csv` surfaces concrete users and objects
      labels = await getCompletionLabels(inlineYamlUri, new vscode.Position(17, "      - user: ".length));
      assert.ok(labels.includes("user:csv-alice"), `Expected CSV user 'user:csv-alice' in [${labels.join(", ")}]`);
      assert.ok(
        labels.includes("group:csv-eng#member"),
        `Expected CSV userset 'group:csv-eng#member' in [${labels.join(", ")}]`,
      );

      labels = await getCompletionLabels(inlineYamlUri, new vscode.Position(18, "        object: ".length));
      assert.ok(labels.includes("folder:csv-1"), `Expected CSV object 'folder:csv-1' in [${labels.join(", ")}]`);
      assert.ok(
        labels.includes("document:csv-doc"),
        `Expected CSV object 'document:csv-doc' in [${labels.join(", ")}]`,
      );

      // `list_users.assertions` with `user_filter: group#member` suggests `viewer` and `can_view`, excluding `[folder]`-only `parent`
      labels = await getCompletionLabels(inlineYamlUri, new vscode.Position(25, 10));
      assert.ok(
        labels.includes("viewer") && labels.includes("can_view"),
        `Expected matching relations in [${labels.join(", ")}]`,
      );
      assert.ok(
        !labels.includes("parent"),
        `Did not expect '[folder]' relation 'parent' for group#member filter in [${labels.join(", ")}]`,
      );
    } finally {
      await setTestContent(original);
    }
  });
});
