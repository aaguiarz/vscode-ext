import { TextDocuments, _Connection } from "vscode-languageserver";

import { TextDocument } from "vscode-languageserver-textdocument";

import { URI, Utils } from "vscode-uri";

export const clientUtils = (connection: _Connection, documents: TextDocuments<TextDocument>) => {
  const getFileContents = async (originalUri: URI, fileUri: string): Promise<{ contents: string; uri: URI }> => {
    const uri = Utils.resolvePath(originalUri, "..", fileUri);

    let contents = documents.get(uri.toString())?.getText() as string;
    if (!contents) {
      contents = await connection.sendRequest("getFileContents", uri.toString());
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

  return { getFileContents, getFileUp, findStoreFiles };
};
