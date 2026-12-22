import { ErrorCodes, ResponseError, TextDocuments, _Connection } from "vscode-languageserver";

import { TextDocument } from "vscode-languageserver-textdocument";

import { URI, Utils } from "vscode-uri";

export const clientUtils = (connection: _Connection, documents: TextDocuments<TextDocument>) => {
  // Every file that was looked up, even when it did not exist, in lower case because file systems may ignore case.
  const requestedFiles = new Set<string>();
  let supportsCurrentContents = true;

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
      if (!(err instanceof ResponseError) || err.code !== ErrorCodes.MethodNotFound) throw err;
      // Clients other than this extension may not support the request; open store files are still searched.
      return [];
    }
  };

  /**
   * Reads the text of a file as shown in the editor, including unsaved changes. The server only receives edits of
   * OpenFGA files, so the client is asked every time.
   */
  const getCurrentFileContents = async (originalUri: URI, fileUri: string): Promise<{ contents: string; uri: URI }> => {
    const uri = Utils.resolvePath(originalUri, "..", fileUri);
    if (supportsCurrentContents && !documents.get(uri.toString())) {
      requestedFiles.add(uri.toString().toLowerCase());
      try {
        const text: string = await connection.sendRequest("getCurrentFileContents", uri.toString());
        return { contents: text.replace(/^\uFEFF/, ""), uri };
      } catch (err) {
        if (!(err instanceof ResponseError) || err.code !== ErrorCodes.MethodNotFound) throw err;
        // Clients other than this extension may not support the request; the saved files are used instead.
        supportsCurrentContents = false;
      }
    }
    return getFileContents(originalUri, fileUri);
  };

  /** Whether a change to a file can affect the server: it is an OpenFGA file, or one that the server looked up. */
  const isRelevantFile = (fileUri: string): boolean => {
    const uri = URI.parse(fileUri);
    return (
      /(?:\/fga\.mod|\.(?:fga|openfga)(?:\.yaml)?)$/i.test(uri.path) || requestedFiles.has(uri.toString().toLowerCase())
    );
  };

  return { getFileContents, getFileUp, findStoreFiles, getCurrentFileContents, isRelevantFile };
};
