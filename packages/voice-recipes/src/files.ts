import { lstatSync, readFileSync } from "node:fs";

/** A key file: a plain file, readable by its owner only, one value. Throws a sentence that never holds the key. */
export function loadKeyFile(path: string, missing = "No Retell API key (the one with the webhook badge)"): string {
  let st;
  try {
    st = lstatSync(path);
  } catch {
    throw new Error(`${missing}: write it to ${path} (chmod 600).`);
  }
  if (!st.isFile()) throw new Error(`${path} is not a plain file.`);
  if (process.platform !== "win32" && (st.mode & 0o077) !== 0) throw new Error(`${path} can be read by other users. Run: chmod 600 ${path}`);
  const key = readFileSync(path, "utf8").trim();
  if (key === "" || /\s/.test(key)) throw new Error(`${path} does not hold one key.`);
  return key;
}
