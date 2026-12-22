import * as assert from "assert";
import { ChildProcess, fork } from "child_process";
import * as path from "path";
import { Uri } from "vscode";

type Message = {
  id?: number | string;
  method?: string;
  params?: unknown;
  result?: unknown;
  error?: { code: number };
};

// Runs the language server without an editor, to control the files it sees and the order of messages.
suite("Language server requests", () => {
  const root = Uri.file(path.resolve("/workspace")).toString();
  const model = "model\n  schema 1.1\ntype user\ntype folder\n  relations\n    define viewer: [user]\n";
  const store = "model_file: ./model.fga\ntuple_file: ./tuples.json\n";
  const requestCancelled = -32800;
  const methodNotFound = -32601;
  const tupleCount = 20000;

  let server: ChildProcess;
  let files: Record<string, string>;
  let reads: string[];
  let finished: string[];
  let refreshes: number;
  let nextId: number;
  let onRead: (uri: string) => void;
  let storeFiles: string[];
  let supportsCurrentContents: boolean;
  let beforeStoreFiles: () => void;
  let pending: Map<number | string, (message: Message) => void>;

  const send = (message: Message) => server.send({ jsonrpc: "2.0", ...message });
  const request = (method: string, params: unknown): { id: number; response: Promise<Message> } => {
    const id = nextId++;
    const response = new Promise<Message>((resolve) => pending.set(id, resolve)).then((message) => {
      finished.push(method);
      return message;
    });
    send({ id, method, params });
    return { id, response };
  };
  const textDocument = { uri: `${root}/model.fga` };
  const findReferences = () =>
    request("textDocument/references", {
      textDocument,
      position: { line: 5, character: 12 },
      context: { includeDeclaration: true },
    });
  // The server answers in order, so a finished request means that it handled the earlier notifications.
  const documentSymbols = () => request("textDocument/documentSymbol", { textDocument }).response;

  setup(async () => {
    const tuple = JSON.stringify({ user: "user:anne", relation: "viewer", object: "folder:1" });
    files = {
      [`${root}/store.fga.yaml`]: store,
      [`${root}/tuples.json`]: `[${Array(tupleCount).fill(tuple).join(",\n")}]`,
    };
    reads = [];
    finished = [];
    refreshes = 0;
    nextId = 1;
    onRead = () => undefined;
    supportsCurrentContents = true;
    storeFiles = [`${root}/store.fga.yaml`];
    beforeStoreFiles = () => undefined;
    pending = new Map();

    server = fork(path.resolve(__dirname, "../../../server/out/server.node.js"), ["--node-ipc"], {
      env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" },
      execArgv: [],
      silent: true,
    });
    server.on("message", (message: Message) => {
      const { id, method, params } = message;
      if (id === undefined) return;
      if (!method) {
        pending.get(id)?.(message);
        return;
      }
      if (method === "workspace/diagnostic/refresh") refreshes++;
      if (method === "findStoreFiles") beforeStoreFiles();
      if (method === "getCurrentFileContents" && !supportsCurrentContents) {
        send({ id, error: { code: methodNotFound, message: "Unhandled method" } as never });
        return;
      }
      if (method === "getFileContents" || method === "getCurrentFileContents") {
        const uri = [params].flat()[0] as string;
        const name = decodeURIComponent(uri).toLowerCase();
        const found = Object.keys(files).find((file) => decodeURIComponent(file).toLowerCase() === name);
        reads.push(uri);
        send(found ? { id, result: files[found] } : { id, error: { code: 1, message: "Not found" } as never });
        onRead(uri);
        return;
      }
      const results: Record<string, unknown> = { findStoreFiles: storeFiles };
      send({ id, result: results[method] ?? null });
    });
    await request("initialize", {
      processId: process.pid,
      rootUri: root,
      capabilities: { workspace: { diagnostics: { refreshSupport: true } } },
    }).response;
    send({ method: "initialized", params: {} });
    send({
      method: "textDocument/didOpen",
      params: { textDocument: { ...textDocument, languageId: "openfga", version: 1, text: model } },
    });
  });

  teardown(() => {
    server.kill();
  });

  test("Answers other requests while it searches a large tuple file", async () => {
    const search = findReferences().response;
    await new Promise<void>((resolve) => {
      onRead = (uri) => uri.endsWith("/tuples.json") && resolve();
    });
    await documentSymbols();
    assert.ok(!finished.includes("textDocument/references"), "the search should still be running");
    assert.strictEqual(((await search).result as unknown[]).length, tupleCount + 1);
  }).timeout(30000);

  test("Stops a cancelled search", async () => {
    const { id, response } = findReferences();
    await new Promise<void>((resolve) => {
      onRead = (uri) => uri.endsWith("/tuples.json") && resolve();
    });
    send({ method: "$/cancelRequest", params: { id } });
    assert.strictEqual((await response).error?.code, requestCancelled);
  }).timeout(30000);

  test("Stops a search that is cancelled while it lists the stores", async () => {
    storeFiles = [];
    beforeStoreFiles = () => send({ method: "$/cancelRequest", params: { id: search.id } });
    const search = findReferences();
    assert.strictEqual((await search.response).error?.code, requestCancelled);
  });

  test("Reads saved tuple files when the client cannot provide unsaved changes", async () => {
    files[`${root}/tuples.json`] = '[{ "user": "user:anne", "relation": "viewer", "object": "folder:1" }]';
    supportsCurrentContents = false;
    assert.strictEqual(((await findReferences().response).result as unknown[]).length, 2);
  });

  test("Resolves condition names that are anchored in an earlier part of a tuple file", async () => {
    const count = 60;
    const tuple = (name: string) =>
      `- user: user:anne\n  relation: viewer\n  object: folder:1\n  condition:\n    name: ${name}\n    context:\n      x: 1\n`;
    files[`${root}/aliases.yaml`] = tuple("&name positive") + tuple("*name").repeat(count - 1);
    const uri = `${root}/aliases.fga.yaml`;
    const condition = "condition positive(x: int) {\n  x > 0\n}\n";
    const text = `tuple_file: ./aliases.yaml\nmodel: |\n${(model + condition).replace(/^(?=.)/gm, "  ")}`;
    send({
      method: "textDocument/didOpen",
      params: { textDocument: { uri, languageId: "yaml-store-openfga", version: 1, text } },
    });
    const { response } = request("textDocument/references", {
      textDocument: { uri },
      position: { line: 8, character: "  condition positive(".length },
      context: { includeDeclaration: true },
    });
    const locations = (await response).result as { uri: string }[];
    assert.strictEqual(locations.filter((location) => location.uri.endsWith("/aliases.yaml")).length, count);
    assert.strictEqual(locations.length, count + 2);
  });

  test("Refuses a rename when a file changes in the meantime", async () => {
    files[`${root}/tuples.json`] = "[]";
    onRead = (uri) => {
      if (!uri.endsWith("/tuples.json")) return;
      const contentChanges = [{ text: `# new line\n${model}` }];
      send({
        method: "textDocument/didChange",
        params: { textDocument: { ...textDocument, version: 2 }, contentChanges },
      });
    };
    const rename = () =>
      request("textDocument/rename", { textDocument, position: { line: 5, character: 12 }, newName: "reader" });
    const { error } = await rename().response;
    assert.ok(/model\.fga changed during the rename/.test((error as { message?: string } | undefined)?.message ?? ""));
  });

  test("Ignores changes to files that it does not use", async () => {
    files[`${root}/tuples.json`] = "[]";
    const change = async (name: string) => {
      send({ method: "workspace/didChangeWatchedFiles", params: { changes: [{ uri: `${root}/${name}`, type: 2 }] } });
      await documentSymbols();
      return refreshes;
    };
    await findReferences().response;
    // The current text of tuple files is always requested
    const cachedReads = () => reads.filter((uri) => !uri.endsWith("/tuples.json")).length;
    const readCount = cachedReads();

    assert.strictEqual(await change("package.json"), 0);
    await findReferences().response;
    assert.strictEqual(cachedReads(), readCount, "cached files should not be read again");

    assert.strictEqual(await change("tuples.json"), 1);
    assert.strictEqual(await change("other.fga"), 2);
    await findReferences().response;
    assert.ok(cachedReads() > readCount, "changed files should be read again");
  }).timeout(30000);
});
