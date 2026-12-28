// OpenCode's hooks are plugins: JavaScript it loads from `<config>/plugins`. The CLI ships two (assets/opencode) and
// writes them with one line changed, the program they run:
//   - plugins/jubarteai.js: OpenCode 2's server and OpenCode 1. Runs `jubarteai hook <event>` and adds what it prints.
//   - plugins/jubarteai-tui/tui.js: OpenCode 2's terminal screen, which keeps an idle session's inbox watched. OpenCode 1
//     looks only at the files of `plugins`, so it never sees this one.
// Both are whole files of ours, told by their first line: a file of the same name without it is never touched.
import { readFileSync } from "node:fs";
import { dirname, isAbsolute, join } from "node:path";
import { removeFileSafely, removeFolderIfEmpty } from "../binding/gitignore.js";
import { readConfigText, writeConfigText } from "../safe-edit/json-edit.js";
import type { RefusalReason } from "../safe-edit/file-guards.js";

const ASSETS = new URL("../../assets/opencode/", import.meta.url);
const FIRST_LINE = "// Installed by `jubarteai init`;";
const PROGRAM_LINE = /^const PROGRAM = (\[.*\]); \/\/ jubarteai:program$/m;
const FILE_MODE = 0o644;

export type PluginFile = { path: string; asset: string };
export type PluginFileState = "missing" | "current" | "stale" | "foreign";

/** `$XDG_CONFIG_HOME/opencode` when that is an absolute path, else `~/.config/opencode`. */
export function opencodeDir(env: NodeJS.ProcessEnv, home: string): string {
  const xdg = env["XDG_CONFIG_HOME"];
  const base = xdg !== undefined && xdg !== "" && isAbsolute(xdg) ? xdg : join(home, ".config");
  return join(base, "opencode");
}

/** The plugin that runs the hooks. */
export function hookPluginPath(dir: string): string {
  return join(dir, "plugins", "jubarteai.js");
}

export function pluginFiles(dir: string): PluginFile[] {
  return [
    { path: hookPluginPath(dir), asset: "jubarteai.js" },
    { path: join(dir, "plugins", "jubarteai-tui", "tui.js"), asset: "tui.js" },
  ];
}

/** The words of a hook command's program part (`"<node>" "<bin>"`, or the bare name). */
function programWords(program: string): string[] {
  return Array.from(program.matchAll(/"([^"]*)"|(\S+)/g), (m) => m[1] ?? m[2] ?? "");
}

/** The file's text as `init` writes it for `program` (see resolveCliCommand). */
export function pluginText(file: PluginFile, program: string): string {
  const text = readFileSync(new URL(file.asset, ASSETS), "utf8").replaceAll("\r\n", "\n");
  return text.replace(PROGRAM_LINE, () => `const PROGRAM = ${JSON.stringify(programWords(program))}; // jubarteai:program`);
}

export function pluginState(file: PluginFile, program: string): PluginFileState {
  const read = readConfigText(file.path);
  if (read.status === "missing") return "missing";
  if (read.status !== "ok" || !read.text.startsWith(FIRST_LINE)) return "foreign";
  return read.text === pluginText(file, program) ? "current" : "stale";
}

export function writePlugin(file: PluginFile, program: string): RefusalReason | null {
  return writeConfigText(file.path, pluginText(file, program), null, { createIfMissing: true, mode: FILE_MODE, withinHome: true });
}

/** Deletes the file, and the folder that held only it. */
export function removePlugin(file: PluginFile): void {
  removeFileSafely(file.path);
  if (file.asset === "tui.js") removeFolderIfEmpty(dirname(file.path));
}

/** The program our plugin at `path` runs, as a hook command's words are written (`"<node>" "<bin>"`); null when it isn't there or isn't ours. */
export function pluginProgram(path: string): string | null {
  try {
    const read = readConfigText(path);
    if (read.status !== "ok" || !read.text.startsWith(FIRST_LINE)) return null;
    const words: unknown = JSON.parse(PROGRAM_LINE.exec(read.text)?.[1] ?? "null");
    if (!Array.isArray(words) || words.length === 0 || !words.every((word) => typeof word === "string")) return null;
    return words.map((word: string) => (words.length > 1 || /\s/.test(word) ? `"${word}"` : word)).join(" ");
  } catch {
    return null;
  }
}
