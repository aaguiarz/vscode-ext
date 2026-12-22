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
  const tupleCount = 20000;

  let server: ChildProcess;
  let files: Record<string, string>;
  let reads: string[];
  let finished: string[];
  let refreshes: number;
  let nextId: number;
  let onRead: (uri: string) => void;
  let beforeUnsavedFiles: () => void;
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
    beforeUnsavedFiles = () => undefined;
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
      if (method === "getUnsavedFiles") beforeUnsavedFiles();
      if (method === "getFileContents") {
        const uri = [params].flat()[0] as string;
        const name = decodeURIComponent(uri).toLowerCase();
        const found = Object.keys(files).find((file) => decodeURIComponent(file).toLowerCase() === name);
        reads.push(uri);
        send(found ? { id, result: files[found] } : { id, error: { code: 1, message: "Not found" } as never });
        onRead(uri);
        return;
      }
      const results: Record<string, unknown> = { findStoreFiles: [`${root}/store.fga.yaml`], getUnsavedFiles: {} };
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

  test("Stops a search that is cancelled before it starts", async () => {
    const answered = new Promise<void>((resolve) => {
      beforeUnsavedFiles = () => {
        send({ method: "$/cancelRequest", params: { id: search.id } });
        resolve();
      };
    });
    const uri = `${root}/inline.fga.yaml`;
    const text = `model: |\n${model.replace(/^/gm, "  ")}`;
    send({
      method: "textDocument/didOpen",
      params: { textDocument: { uri, languageId: "yaml-store-openfga", version: 1, text } },
    });
    const search = request("textDocument/references", {
      textDocument: { uri },
      position: { line: 6, character: 14 },
      context: { includeDeclaration: true },
    });
    await answered;
    assert.strictEqual((await search.response).error?.code, requestCancelled);
  });

  test("Ignores changes to files that it does not use", async () => {
    files[`${root}/tuples.json`] = "[]";
    const change = async (name: string) => {
      send({ method: "workspace/didChangeWatchedFiles", params: { changes: [{ uri: `${root}/${name}`, type: 2 }] } });
      await documentSymbols();
      return refreshes;
    };
    await findReferences().response;
    const readCount = reads.length;

    assert.strictEqual(await change("package.json"), 0);
    await findReferences().response;
    assert.strictEqual(reads.length, readCount, "cached files should not be read again");

    assert.strictEqual(await change("tuples.json"), 1);
    assert.strictEqual(await change("other.fga"), 2);
    await findReferences().response;
    assert.ok(reads.length > readCount, "changed files should be read again");
  }).timeout(30000);
});
