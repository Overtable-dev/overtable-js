import { chmodSync, lstatSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join } from "node:path";
import { parseMarks, type ToolMarks } from "./marks.js";
import type { GuardState, StateStore } from "./guard.js";
import { stateBinding } from "./guard.js";

/**
 * What a plugin on the builder's machine reads (owner's decisions of 2 December): the agent key, the
 * marks file and the guard's state. Node only, no harness.
 *
 * The agent key: `OVERTABLE_AGENT_KEY` first, else the file `agent-key` in the Overtable folder
 * (`OVERTABLE_HOME`, default `~/.overtable`, as the CLI's profile). Never in the harness's own
 * config, which people share and commit. A key file that the group or others can read is refused,
 * and nothing here ever prints the key, not even part of it.
 */

export const AGENT_KEY_ENV = "OVERTABLE_AGENT_KEY";
export const AGENT_KEY_FILE = "agent-key";
/** The state file of one relay and one agent key: two agents on one machine never share one. */
export function stateFileName(url: string, agentKey: string): string {
  return `people-state-${stateBinding(url, agentKey).slice(0, 16)}.json`;
}

/** The Overtable folder: OVERTABLE_HOME (an absolute path), else ~/.overtable. */
export function overtableHome(env: NodeJS.ProcessEnv = process.env): string {
  const preferred = env.OVERTABLE_HOME?.trim();
  // A relative folder would resolve against each process's working directory: the plugin, connect
  // and enforce could each read another one (the CLI refuses it the same way; review of #634).
  if (preferred && !isAbsolute(preferred)) throw new Error("OVERTABLE_HOME must be an absolute path, such as /home/you/.overtable.");
  if (preferred) return preferred;
  return join(env.HOME || homedir(), ".overtable");
}

export class AgentKeyError extends Error {}

/** The agent key and where it came from. Throws AgentKeyError with a sentence that never holds the key. */
export function loadAgentKey(env: NodeJS.ProcessEnv = process.env): { key: string; source: "env" | "file"; path: string | null } {
  const fromEnv = env[AGENT_KEY_ENV]?.trim();
  if (fromEnv) return { key: fromEnv, source: "env", path: null };
  const path = join(overtableHome(env), AGENT_KEY_FILE);
  let st;
  try {
    st = lstatSync(path);
  } catch {
    throw new AgentKeyError(`No agent key: set ${AGENT_KEY_ENV}, or run "npx overtable connect" to write ${path}.`);
  }
  if (!st.isFile()) throw new AgentKeyError(`${path} is not a plain file.`);
  if (process.platform !== "win32" && (st.mode & 0o077) !== 0) {
    throw new AgentKeyError(`${path} can be read by other users. Run: chmod 600 ${path}`);
  }
  const key = readFileSync(path, "utf8").trim();
  if (key === "" || /\s/.test(key)) throw new AgentKeyError(`${path} does not hold one agent key.`);
  return { key, source: "file", path };
}

/** The builder's marks (overtable/tools.json). A file that is missing means no marks; one that cannot be read throws. */
export function loadMarks(path: string): ToolMarks {
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return {};
    throw e;
  }
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    throw new Error(`${path} is not valid JSON.`);
  }
  return parseMarks(json);
}

/**
 * The guard's state in a file, 0600, written whole by rename so a crash never leaves half a file. A
 * file that is missing or unreadable is no state, the stricter case.
 */
export function fileStateStore(path: string): StateStore {
  return {
    // The guard reads it field by field, and ignores a state bound to another key.
    load(): unknown {
      try {
        return JSON.parse(readFileSync(path, "utf8")) as unknown;
      } catch {
        return null;
      }
    },
    save(state: GuardState): void {
      const tmp = join(dirname(path), `.${basename(path)}.${process.pid}.tmp`);
      writeFileSync(tmp, JSON.stringify(state), { mode: 0o600 });
      chmodSync(tmp, 0o600);
      renameSync(tmp, path);
    },
    clear(): void {
      rmSync(path, { force: true });
    },
  };
}
