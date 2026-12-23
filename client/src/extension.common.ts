import { transformer } from "@openfga/syntax-transformer";
import { Uri, window, workspace } from "vscode";
import { URI } from "vscode-uri";

export interface ReadFileFunction {
  (uri: URI, file: string, resourceConfig?: { scheme: string; authority: string | undefined }): Promise<string>;
}

export const storeFilesGlob = "**/*.{fga,openfga}.yaml";

// Lists the store files of the workspace, so the server can find references in files that are not open.
export const findStoreFiles = async (): Promise<string[]> =>
  (await workspace.findFiles(storeFilesGlob, "**/node_modules/**")).map((uri) => uri.toString());

// Returns the text of an open file, which can have unsaved changes, or else the saved text, or null without a file. The server is only notified
// about edits of OpenFGA files, but models also refer to tuples in JSON, YAML, and CSV files.
export const getCurrentFileContents = async (uri: string): Promise<string | null> => {
  const fileUri = Uri.parse(uri);
  const document = workspace.textDocuments.find((doc) => doc.uri.toString() === fileUri.toString());
  if (document) return document.getText();
  try {
    return new TextDecoder("utf8").decode(await workspace.fs.readFile(fileUri));
  } catch (err) {
    const exists = await workspace.fs.stat(fileUri).then(
      () => true,
      () => false,
    );
    if (exists) throw err;
    return null;
  }
};

// Lets the server detect edits of files that are not synchronized with it.
export const getOpenVersions = (): Record<string, number> =>
  Object.fromEntries(workspace.textDocuments.map(({ uri, version }) => [uri.toString(), version]));

// Extensions of tuple files are accepted in any case, but globs can be case-sensitive.
const tupleFileGlobs = ["yaml", "yml", "json", "jsonl", "csv"].map(
  (extension) => `*.${extension.replace(/./g, (char) => `[${char}${char.toUpperCase()}]`)}`,
);
export const watchedFilesGlob = `**/{${["fga.mod", "*.fga", "*.openfga", ...tupleFileGlobs].join(",")}}`;

export const transformDSLCommand = async (readFile: ReadFileFunction) => {
  const activeEditor = window.activeTextEditor;
  if (!activeEditor) {
    return;
  }
  const text = activeEditor.document.getText();
  const uri = activeEditor.document.uri;

  if (!uri.path.endsWith("/fga.mod")) {
    let modelInApiFormat;
    try {
      modelInApiFormat = transformer.transformDSLToJSONObject(text);
    } catch (err) {
      console.error("Unhandled exception: " + err);
      return;
    }

    // Regular model
    if (modelInApiFormat.schema_version) {
      return (
        await window.showTextDocument(
          await workspace.openTextDocument({
            content: JSON.stringify(modelInApiFormat, null, "  "),
            language: "json",
          }),
        )
      ).document;
    }
  }

  const resourceConfig = { scheme: uri.scheme, authority: undefined };
  if (uri.authority) {
    resourceConfig.authority = uri.authority;
  }

  // Since docuemnt is not a standalone, look for Modular model
  let fgaModUri = URI.parse(uri.path.substring(0, uri.path.lastIndexOf("/")));
  let contents: string;

  // Lookup
  for (;;) {
    try {
      contents = await readFile(fgaModUri, "fga.mod", resourceConfig);
      break;
    } catch (err) {
      if (fgaModUri.path === "/") {
        console.error("Unable to find closest fga.mod file: " + err);
        return undefined;
      }
      fgaModUri = URI.parse(fgaModUri.path.substring(0, fgaModUri.path.lastIndexOf("/")));
    }
  }

  // Lookup all files
  try {
    const modContents = transformer.transformModFileToJSON(contents);
    const files: transformer.ModuleFile[] = [];
    for (const file in modContents.contents.value) {
      const fileValue = modContents.contents.value[file];
      files.push({
        name: fileValue.value,
        contents: await readFile(fgaModUri, fileValue.value, resourceConfig),
      });
    }
    const dsl = transformer.transformModuleFilesToModel(files, modContents.schema.value);
    return (
      await window.showTextDocument(
        await workspace.openTextDocument({
          content: JSON.stringify(dsl, null, "  "),
          language: "json",
        }),
      )
    ).document;
  } catch (err) {
    console.error("Unhandled exception: " + err);
  }
};
