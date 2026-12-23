import { promises as fs } from "fs";
import * as path from "path";
import {
  CancellationToken,
  Disposable,
  Location,
  Position,
  Range,
  TestController,
  TestItem,
  TestItemCollection,
  TestMessage,
  TestRun,
  TestRunProfileKind,
  TestRunRequest,
  TextDocument,
  Uri,
  commands,
  env,
  tests,
  window,
  workspace,
} from "vscode";

import { findStoreFiles, storeFilesGlob } from "../extension.common";
import { Cli, CliNotFoundError, createCli, findCli } from "./cli";
import { SourceRange, StoreTests, parseStoreTests } from "./parse";
import { getKey, getOutcomes } from "./results";

const maxParallelFiles = 4;
const parseDelay = 300;
const installUrl = "https://github.com/openfga/cli#installation";

const toRange = ({ start, end }: SourceRange) => new Range(start.line, start.character, end.line, end.character);

const isStoreDocument = ({ languageId, uri }: TextDocument) => languageId === "yaml-store-openfga" && !isIgnored(uri);

// Files that are only named after the extension are the configuration of the CLI
const isIgnored = (uri: Uri) =>
  uri.scheme !== "file" || uri.path.includes("/node_modules/") || /\/\.(fga|openfga)\.yaml$/i.test(uri.path);

const getItems = (collection: TestItemCollection): TestItem[] => {
  const items: TestItem[] = [];
  collection.forEach((item) => items.push(item));
  return items;
};

const getFileItem = (item: TestItem): TestItem => (item.parent ? getFileItem(item.parent) : item);

const getErrorMessage = (err: unknown) => (err instanceof Error ? err.message : String(err));

// Folders of a workspace can have their own settings
const createConfiguredCli = async (folder: Uri | undefined): Promise<Cli> => {
  const command = workspace.getConfiguration("openfga", folder).get<string>("cli.path")?.trim() || "fga";
  return createCli(await findCli(command, folder?.fsPath));
};

const showCliNotFound = async (message: string) => {
  const install = "Install";
  const settings = "Open Settings";
  const choice = await window.showErrorMessage(message, install, settings);
  if (choice === install) await env.openExternal(Uri.parse(installUrl));
  if (choice === settings) await commands.executeCommand("workbench.action.openSettings", "openfga.cli.path");
};

export interface StoreTestController extends Disposable {
  controller: TestController;
  // Finds the store files of the workspace, or the tests of a file
  resolve(item?: TestItem): Promise<void>;
  run(request: TestRunRequest, token: CancellationToken): Promise<void>;
}

// Shows the tests of the store files in the Testing view, and runs them with the FGA CLI.
export function createStoreTestController(
  id = "openfga.storeTests",
  getCli: (folder: Uri | undefined) => Promise<Cli> = createConfiguredCli,
): StoreTestController {
  const controller = tests.createTestController(id, "OpenFGA Store Tests");
  // The files of the workspace, which are listed even if they are not open
  const workspaceFiles = new Set<string>();
  const parsedFiles = new Set<string>();
  const pending = new Map<string, NodeJS.Timeout>();

  const getOpenDocument = (uri: Uri) =>
    workspace.textDocuments.find((document) => document.uri.toString() === uri.toString());

  const getOrAddFile = (uri: Uri): TestItem => {
    const key = uri.toString();
    let item = controller.items.get(key);
    if (!item) {
      item = controller.createTestItem(key, path.basename(uri.fsPath), uri);
      const folder = path.dirname(workspace.asRelativePath(uri));
      item.description = folder === "." ? undefined : folder;
      item.canResolveChildren = true;
      controller.items.add(item);
    }
    return item;
  };

  const removeFile = (uri: Uri) => {
    const key = uri.toString();
    clearTimeout(pending.get(key));
    pending.delete(key);
    parsedFiles.delete(key);
    controller.items.delete(key);
  };

  const updateFile = (file: TestItem, { tests }: StoreTests) => {
    const uri = file.uri!;
    const setChildren = (parent: TestItem, children: TestItem[]) => {
      children.forEach((child, index) => (child.sortText = String(index).padStart(6, "0")));
      parent.children.replace(children);
    };
    // Items are kept when they still exist, because they have the results of the previous runs
    const getItem = (parent: TestItem, childId: string, label: string, range: SourceRange) => {
      const existing = parent.children.get(childId);
      const item = existing ?? controller.createTestItem(childId, label, uri);
      item.label = label;
      item.range = toRange(range);
      return item;
    };
    setChildren(
      file,
      tests.map((test) => {
        const item = getItem(file, test.id, test.name, test.range);
        setChildren(
          item,
          test.assertions.map((assertion) => {
            const child = getItem(item, assertion.id, assertion.label, assertion.range);
            child.description = assertion.hasContext ? "with context" : undefined;
            return child;
          }),
        );
        return item;
      }),
    );
    parsedFiles.add(file.id);
  };

  // Reads the tests that the editor shows, which can have unsaved changes
  const loadFile = async (file: TestItem) => {
    try {
      const text = getOpenDocument(file.uri!)?.getText() ?? (await fs.readFile(file.uri!.fsPath, "utf8"));
      file.error = undefined;
      const parsed = parseStoreTests(text);
      // While a file is being edited it is often not valid, and its tests would come and go
      if (!parsed.error || !file.children.size) updateFile(file, parsed);
    } catch (err) {
      file.error = getErrorMessage(err);
    }
  };

  const scheduleLoad = (uri: Uri) => {
    const key = uri.toString();
    clearTimeout(pending.get(key));
    pending.set(
      key,
      setTimeout(() => {
        pending.delete(key);
        const file = controller.items.get(key);
        if (file) void loadFile(file);
      }, parseDelay),
    );
  };

  let wasDiscovered = false;
  const discover = async () => {
    wasDiscovered = true;
    const uris = (await findStoreFiles()).map((uri) => Uri.parse(uri)).filter((uri) => !isIgnored(uri));
    const found = new Set(uris.map(String));
    for (const key of workspaceFiles) {
      if (!found.has(key) && !getOpenDocument(Uri.parse(key))) removeFile(Uri.parse(key));
    }
    workspaceFiles.clear();
    for (const uri of uris) {
      workspaceFiles.add(uri.toString());
      getOrAddFile(uri);
    }
  };

  let discovery: NodeJS.Timeout | undefined;
  const scheduleDiscover = () => {
    clearTimeout(discovery);
    // Until the Testing view asks for the files, only the open ones are listed
    if (wasDiscovered) discovery = setTimeout(() => void discover(), parseDelay);
  };

  const resolve = async (item?: TestItem) => {
    if (!item) await discover();
    else if (!item.parent) await loadFile(item);
  };

  const isListed = (item: TestItem): boolean =>
    item.parent ? item.parent.children.get(item.id) === item && isListed(item.parent) : true;

  const runFile = async (
    run: TestRun,
    request: TestRunRequest,
    file: TestItem,
    roots: TestItem[],
    getFileCli: (file: TestItem) => Promise<Cli>,
    token: CancellationToken,
  ) => {
    const isExcluded = (item: TestItem): boolean =>
      !!request.exclude?.includes(item) || (!!item.children.size && getItems(item.children).every(isExcluded));
    const hasExcludedParent = ({ parent }: TestItem): boolean =>
      !!parent && (!!request.exclude?.includes(parent) || hasExcludedParent(parent));
    roots = roots.filter((root) => !isExcluded(root) && !hasExcludedParent(root));
    if (!roots.length) return;

    const uri = file.uri!;
    const leaves: { item: TestItem; key: string }[] = [];
    const addLeaves = (item: TestItem) => {
      if (isExcluded(item)) return;
      if (item.children.size) getItems(item.children).forEach(addLeaves);
      // The CLI still checks the rest of a store that has no tests, or finds out why they cannot be read
      else if (item === file) leaves.push({ item, key: "" });
      else if (item.parent === file) leaves.push({ item, key: getKey(item) });
      else if (item.parent) leaves.push({ item, key: getKey(item.parent, item) });
    };

    const abort = new AbortController();
    const listener = token.onCancellationRequested(() => abort.abort());
    const start = Date.now();
    let parsed: StoreTests | undefined;
    try {
      // The CLI reads the saved file, and its results only tell the position of each assertion. So the tests have to be exactly the ones
      // of that file, or they would get the results of others.
      if (getOpenDocument(uri)?.isDirty) {
        throw new Error(
          "The file has unsaved changes, and the FGA CLI reads the saved file. Save it and run the test again.",
        );
      }
      const text = await fs.readFile(uri.fsPath, "utf8");
      parsed = parseStoreTests(text);
      updateFile(file, parsed);
      for (const root of roots.filter((root) => !isListed(root))) {
        run.errored(root, new TestMessage("This test is no longer in the file."));
      }
      roots = roots.filter(isListed);
      new Set(roots).forEach(addLeaves);
      if (!leaves.length) return;
      leaves.forEach(({ item }) => run.started(item));

      const allowExternalFiles = workspace.getConfiguration("openfga", uri).get("test.allowExternalFiles", false);
      const { runTests } = await getFileCli(file);
      const { results, summary } = await runTests(uri.fsPath, { allowExternalFiles, signal: abort.signal });
      run.appendOutput(`${workspace.asRelativePath(uri)}\n${summary}\n\n`.replace(/\r?\n/g, "\r\n"));
      // With unsaved changes, the items can already be of other tests
      if ((await fs.readFile(uri.fsPath, "utf8")) !== text || getOpenDocument(uri)?.isDirty) {
        throw new Error("The file changed while its tests were running. Run them again.");
      }
      const outcomes = getOutcomes(parsed.tests, results);
      if (!outcomes) {
        throw new Error(
          parsed.error
            ? `The FGA CLI can run this file, but the extension cannot read it: ${parsed.error.message}`
            : "The results of the FGA CLI do not match the tests of the file.",
        );
      }

      const duration = Date.now() - start;
      for (const { item, key } of leaves) {
        if (item === file) {
          run.skipped(item);
          continue;
        }
        const outcome = outcomes.get(key)!;
        const messages = outcome.failures.map(({ message, expected, actual }) => {
          const testMessage =
            expected !== undefined && actual !== undefined
              ? TestMessage.diff(message, expected, actual)
              : new TestMessage(message);
          if (item.range) testMessage.location = new Location(uri, item.range);
          return testMessage;
        });
        // The CLI runs the whole file at once, so there is no time for each test
        if (outcome.state === "passed") run.passed(item, leaves.length === 1 ? duration : undefined);
        else run[outcome.state](item, messages);
      }
    } catch (err) {
      if (abort.signal.aborted) return;
      const message = new TestMessage(getErrorMessage(err));
      // The CLI only gives the exact line for values it does not expect, and not for syntax errors
      const line = /failed to unmarshal file .* due to yaml: unmarshal errors:\s+line (\d+): /.exec(
        getErrorMessage(err),
      )?.[1];
      message.location = new Location(uri, new Position(line ? Number(line) - 1 : (parsed?.error?.line ?? 0), 0));
      run.appendOutput(`${workspace.asRelativePath(uri)}\n${getErrorMessage(err)}\n\n`.replace(/\r?\n/g, "\r\n"));
      leaves.filter(({ item }) => !roots.includes(item)).forEach(({ item }) => run.skipped(item));
      new Set(roots).forEach((root) => run.errored(root, message));
    } finally {
      listener.dispose();
    }
  };

  const run = async (request: TestRunRequest, token: CancellationToken) => {
    if (!request.include) await discover();
    const testRun = controller.createTestRun(request);
    try {
      const files = new Map<TestItem, TestItem[]>();
      for (const item of request.include ?? getItems(controller.items)) {
        const file = getFileItem(item);
        files.set(file, [...(files.get(file) ?? []), item]);
      }

      const clis = new Map<string | undefined, Promise<Cli>>();
      let isNotFoundShown = false;
      const getFileCli = (file: TestItem) => {
        const folder = (workspace.getWorkspaceFolder(file.uri!) ?? workspace.workspaceFolders?.[0])?.uri;
        let cli = clis.get(folder?.toString());
        if (!cli) {
          cli = getCli(folder);
          cli.catch((err) => {
            if (!(err instanceof CliNotFoundError) || isNotFoundShown) return;
            isNotFoundShown = true;
            void showCliNotFound(err.message);
          });
          clis.set(folder?.toString(), cli);
        }
        return cli;
      };

      const queue = [...files];
      const work = async () => {
        for (let next = queue.shift(); next && !token.isCancellationRequested; next = queue.shift()) {
          const [file, roots] = next;
          await runFile(testRun, request, file, roots, getFileCli, token);
        }
      };
      await Promise.all(Array.from({ length: maxParallelFiles }, work));
    } finally {
      testRun.end();
    }
  };

  controller.resolveHandler = resolve;
  controller.refreshHandler = async () => {
    await discover();
    await Promise.all(
      getItems(controller.items)
        .filter(({ id }) => parsedFiles.has(id))
        .map(loadFile),
    );
  };
  controller.createRunProfile("Run", TestRunProfileKind.Run, run, true);

  const onOpen = (document: TextDocument) => {
    if (isStoreDocument(document)) void loadFile(getOrAddFile(document.uri));
  };
  const watcher = workspace.createFileSystemWatcher(storeFilesGlob);
  const subscriptions = [
    controller,
    watcher,
    watcher.onDidCreate((uri) => {
      if (isIgnored(uri)) return;
      workspaceFiles.add(uri.toString());
      getOrAddFile(uri);
      if (parsedFiles.has(uri.toString())) scheduleLoad(uri);
    }),
    watcher.onDidChange((uri) => {
      if (parsedFiles.has(uri.toString()) && !getOpenDocument(uri)) scheduleLoad(uri);
    }),
    watcher.onDidDelete((uri) => {
      workspaceFiles.delete(uri.toString());
      if (!getOpenDocument(uri)) removeFile(uri);
    }),
    // The watcher may not report the files of a folder that is deleted or moved
    workspace.onDidDeleteFiles(scheduleDiscover),
    workspace.onDidRenameFiles(scheduleDiscover),
    workspace.onDidChangeWorkspaceFolders(scheduleDiscover),
    workspace.onDidOpenTextDocument(onOpen),
    workspace.onDidChangeTextDocument(({ document }) => {
      if (isStoreDocument(document)) scheduleLoad(document.uri);
    }),
    workspace.onDidCloseTextDocument((document) => {
      if (!isStoreDocument(document)) return;
      // Discards the changes that were not saved
      if (workspaceFiles.has(document.uri.toString())) scheduleLoad(document.uri);
      else removeFile(document.uri);
    }),
  ];
  workspace.textDocuments.forEach(onOpen);

  return {
    controller,
    resolve,
    run,
    dispose: () => {
      clearTimeout(discovery);
      pending.forEach((timeout) => clearTimeout(timeout));
      Disposable.from(...subscriptions).dispose();
    },
  };
}
