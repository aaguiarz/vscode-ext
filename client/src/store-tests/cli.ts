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

// Reading the output takes several times its size in memory. It is only this large if it has the tuples of the tests.
const maxOutput = 64 * 1024 * 1024;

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
      { cwd, env: { ...process.env, NO_COLOR: "1" }, maxBuffer: maxOutput, signal, windowsHide: true },
      (error, stdout, stderr) => resolve({ error, stdout, stderr }),
    ),
  );

// The CLI takes names with these characters as patterns. Brackets work on every system, but Windows has no escape character.
const escapePattern = (name: string) =>
  /[*?[]/.test(name) ? name.replace(/\\/g, "\\\\").replace(/[*?[]/g, "[$&]") : name;

export function createCli(executable: string, run = runCommand): Cli {
  // Older versions do not have some of these flags: they always print the tuples, and always allow external files
  const unknownFlags = new Set<string>();

  const runTests: Cli["runTests"] = async (file, options) => {
    const optionalFlags = [
      ["--omit-tuples"],
      // Always set, because they can also be enabled in the environment or the configuration of the CLI
      ["--suppress-summary", "false"],
      ["--allow-external-files", String(options.allowExternalFiles)],
    ].filter(([flag]) => !unknownFlags.has(flag));
    const args = [
      "model",
      "test",
      `--tests=${escapePattern(path.basename(file))}`,
      "--verbose",
      ...optionalFlags.map((flag) => flag.join("=")),
    ];
    const { error, stdout, stderr } = await run(executable, args, path.dirname(file), options.signal);
    if (options.signal.aborted) throw new Error("The run was cancelled.");

    if ((error as NodeJS.ErrnoException | null)?.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER") {
      throw new Error(
        unknownFlags.has("--omit-tuples")
          ? "The output of the FGA CLI is too large, because this version repeats all the tuples in each result. Use a version that has the --omit-tuples flag, or run these tests in the terminal."
          : "The output of the FGA CLI is too large. Run these tests in the terminal, or split the file.",
      );
    }

    const unknown = optionalFlags.find(([flag]) => stderr.includes(`unknown flag: ${flag}`));
    if (unknown) {
      unknownFlags.add(unknown[0]);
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
