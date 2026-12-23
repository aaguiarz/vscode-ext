import { execFile } from "child_process";
import { constants, promises as fs } from "fs";
import { homedir } from "os";
import * as path from "path";

import type { CliTestResult } from "./results";

export class CliNotFoundError extends Error {}

export interface CliOutput {
  results: CliTestResult[];
  // What the CLI prints for people
  summary: string;
}

export interface Cli {
  runTests(file: string, options: { allowExternalFiles: boolean; signal: AbortSignal }): Promise<CliOutput>;
}

const isExecutable = async (file: string): Promise<boolean> => {
  try {
    await fs.access(file, constants.X_OK);
    return (await fs.stat(file)).isFile();
  } catch {
    return false;
  }
};

// Looks for the command here instead of leaving it to the system, because Windows would also run one from the folder of the store.
export async function findCli(command: string, workspaceFolder: string | undefined): Promise<string> {
  const names =
    process.platform === "win32" && !/\.(exe|com)$/i.test(command) ? [`${command}.exe`, `${command}.com`] : [command];
  let candidates: string[];
  if (/^~[\\/]/.test(command)) {
    candidates = names.map((name) => path.join(homedir(), name.slice(2)));
  } else if (/[\\/]/.test(command)) {
    candidates = names.map((name) => path.resolve(workspaceFolder ?? homedir(), name));
  } else {
    const folders = (process.env.PATH ?? "")
      .split(path.delimiter)
      .map((folder) => folder.replace(/^"(.*)"$/, "$1"))
      .filter((folder) => path.isAbsolute(folder));
    candidates = folders.flatMap((folder) => names.map((name) => path.join(folder, name)));
  }
  for (const candidate of candidates) {
    if (await isExecutable(candidate)) return candidate;
  }
  throw new CliNotFoundError(
    `The FGA CLI is needed to run tests, but "${command}" was not found. Install it, or set "openfga.cli.path".`,
  );
}

interface CommandOutput {
  error: Error | null;
  stdout: string;
  stderr: string;
}

const runCommand = (executable: string, args: string[], cwd: string, signal: AbortSignal) =>
  new Promise<CommandOutput>((resolve) =>
    execFile(
      executable,
      args,
      { cwd, env: { ...process.env, NO_COLOR: "1" }, maxBuffer: Infinity, signal, windowsHide: true },
      (error, stdout, stderr) => resolve({ error, stdout, stderr }),
    ),
  );

export function createCli(executable: string, run = runCommand): Cli {
  // Unknown to older versions, which always print the tuples
  let canOmitTuples = true;

  const runTests: Cli["runTests"] = async (file, options) => {
    const omitTuples = canOmitTuples;
    const args = [
      "model",
      "test",
      // The CLI expands patterns, and has no way to escape them on every system. If "?" matches other files, there are more results
      // than expected, which is reported.
      `--tests=${path.basename(file).replace(/[*[]/g, "?")}`,
      "--verbose",
      ...(omitTuples ? ["--omit-tuples"] : []),
      ...(options.allowExternalFiles ? ["--allow-external-files"] : []),
    ];
    const { error, stdout, stderr } = await run(executable, args, path.dirname(file), options.signal);
    if (options.signal.aborted) throw new Error("The run was cancelled.");

    if (omitTuples && stderr.includes("unknown flag: --omit-tuples")) {
      canOmitTuples = false;
      return runTests(file, options);
    }

    const summary = stderr.replace(/^Using config file: .*\r?\n/, "").trim();
    // The CLI also fails when a test does, so only the output tells if it could run them
    if (stdout.trim()) {
      try {
        return { results: (JSON.parse(stdout) as CliTestResult[] | null) ?? [], summary };
      } catch {
        // Reported below
      }
    }
    throw new Error(
      summary.replace(/^Error: /, "") || error?.message || "The FGA CLI did not report any results. Is it up to date?",
    );
  };

  return { runTests };
}
