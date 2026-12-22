import { TextDocuments, _Connection } from "vscode-languageserver";

import { TextDocument } from "vscode-languageserver-textdocument";

import { URI, Utils } from "vscode-uri";

export const clientUtils = (connection: _Connection, documents: TextDocuments<TextDocument>) => {
  // Every file that was looked up, even when it did not exist, in lower case because file systems may ignore case.
  const requestedFiles = new Set<string>();

  const getFileContents = async (originalUri: URI, fileUri: string): Promise<{ contents: string; uri: URI }> => {
    const uri = Utils.resolvePath(originalUri, "..", fileUri);

    requestedFiles.add(uri.toString().toLowerCase());
    let contents = documents.get(uri.toString())?.getText() as string;
    if (!contents) {
      const text: string = await connection.sendRequest("getFileContents", uri.toString());
      // Editors leave out the byte order mark, so it must not count for positions.
      contents = text.replace(/^\uFEFF/, "");
    }
    return { contents, uri };
  };

  const getFileUp = async (originalUri: URI, fileName: string): Promise<{ contents: string; uri: URI } | undefined> => {
    let currentUri = originalUri;

    for (;;) {
      try {
        return await getFileContents(currentUri, fileName);
      } catch (err) {
        const index = currentUri.path.lastIndexOf("/");
        if (currentUri.path === "/" || index <= 0) {
          console.error(`Unable to find ${fileName}: ${err}`);
          return undefined;
        }
        currentUri = currentUri.with({ path: currentUri.path.substring(0, index) });
      }
    }
  };

  const findStoreFiles = async (): Promise<string[]> => {
    try {
      return await connection.sendRequest("findStoreFiles");
    } catch (err) {
      // Clients other than this extension may not support the request; open store files are still searched.
      console.error(`Unable to list store files: ${err}`);
      return [];
    }
  };

  /** Returns the text of open files with unsaved changes, by URI. The server only receives edits of OpenFGA files. */
  const getUnsavedFiles = async (): Promise<Map<string, string>> => {
    try {
      const files: Record<string, string> = await connection.sendRequest("getUnsavedFiles");
      return new Map(Object.entries(files).map(([uri, text]) => [URI.parse(uri).toString(), text]));
    } catch (err) {
      // Clients other than this extension may not support the request; the saved files are used instead.
      console.error(`Unable to get unsaved files: ${err}`);
      return new Map();
    }
  };

  /** Whether a change to a file can affect the server: it is an OpenFGA file, or one that the server looked up. */
  const isRelevantFile = (fileUri: string): boolean => {
    const uri = URI.parse(fileUri);
    return (
      /(?:\/fga\.mod|\.(?:fga|openfga)(?:\.yaml)?)$/i.test(uri.path) || requestedFiles.has(uri.toString().toLowerCase())
    );
  };

  return { getFileContents, getFileUp, findStoreFiles, getUnsavedFiles, isRelevantFile };
};
