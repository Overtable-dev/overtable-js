import type { Transport } from "../transport.js";
import { say, type ConnectKey, type ConnectLang } from "./messages.js";

/**
 * The browser sign-in of `overtable connect` (env-zero, part 3; the relay answers it at /app/plugin):
 * the builder approves the agent in Overtable and the command
 * gets the agent's key for a plugin, so no key is copied into a variable.
 *
 * The command asks for a sign-in, prints the page and a short code (the link never carries the code),
 * then polls until the owner approves, refuses, or the code ends. The key comes back once, in the poll's
 * answer; the caller writes it to the plugin's own file (0600). It is never printed, not even in part,
 * and nothing of the answer that holds it is printed either.
 */

export const CONNECT_START_PATH = "/v1/people/connect";
export const CONNECT_TOKEN_PATH = "/v1/people/connect/token";
export const CONNECT_PAGE_PATH = "/app/plugin";

/**
 * A page the browser opener may be given (review of #707, delta S3-1): letters, digits and `.:/-` only. On
 * Windows the opener is `cmd /c start`, where `&`, `|`, `^` or `%` in a URL would run as commands; a page
 * with any other character is printed for the builder to open, never opened.
 */
const SAFE_TO_OPEN = /^https?:\/\/[A-Za-z0-9.:/-]+$/;
export const safeToOpen = (url: string): boolean => SAFE_TO_OPEN.test(url);

const USER_CODE = /^[BCDFGHJKLMNPQRSTVWXZ]{4}-[BCDFGHJKLMNPQRSTVWXZ]{4}$/;
const DEVICE_CODE = /^[A-Za-z0-9_-]{43}$/;
const PLUGIN_KEY = /^otpk_[A-Za-z0-9_-]{43}$/;
/** What `slow_down` or a 429 adds to the wait, in seconds (RFC 8628, 3.5). */
const SLOW_DOWN_S = 5;
const MAX_INTERVAL_S = 60;
/** Polls that do not reach Overtable in a row before connect stops. */
const MAX_UNREACHABLE = 3;

export interface SignInIo {
  transport: Transport;
  stdout: (line: string) => void;
  /** Opens the page in the browser; false when it could not. */
  openUrl?: ((url: string) => boolean) | undefined;
  sleep: (ms: number) => Promise<void>;
  now: () => Date;
  /** This machine's name, shown to the owner on the approval page. */
  hostname: () => string;
}

const JSON_HEADERS = { "content-type": "application/json", accept: "application/json" };

function parse(body: string): Record<string, unknown> {
  try {
    const value = JSON.parse(body) as unknown;
    return value && typeof value === "object" ? (value as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

/** The agent's name as the relay gave it, for one line: no control characters, at most 80 characters. */
const oneLine = (raw: unknown): string => (typeof raw === "string" ? raw.replace(/[\u0000-\u001f\u007f-\u009f‎‏‪-‮⁦-⁩]/g, "").slice(0, 80) : "");

/** A host name's letters only, as the relay accepts it; anything else is not sent. */
const hostLabel = (raw: string): string => (/^[A-Za-z0-9][A-Za-z0-9._-]{0,62}$/.test(raw) ? raw : "");

/**
 * Signs in through the browser and returns the agent's key for a plugin, or null once it has said why
 * (refused, ended, not open on this account, unreachable). `base`: the relay's origin, as peopleOrigin gives it.
 */
export async function signInForKey(io: SignInIo, o: { base: string; harness: "openclaw" | "hermes"; lang: ConnectLang }): Promise<string | null> {
  const out = (key: ConnectKey, vars: Record<string, string | number> = {}) => io.stdout(say(o.lang, key, vars));
  let start;
  try {
    start = await io.transport({ method: "POST", url: `${o.base}${CONNECT_START_PATH}`, headers: JSON_HEADERS, body: JSON.stringify({ harness: o.harness, host: hostLabel(io.hostname()) }) });
  } catch {
    out("checkUnreachable", { url: o.base });
    return null;
  }
  if (start.status === 404) {
    out("checkNotOpen");
    return null;
  }
  if (start.status === 429) {
    out("signInBusy");
    return null;
  }
  const s = parse(start.body);
  // The page connect prints and opens is built here, on the relay it talks to; the relay's must be that very
  // page (review of #707, S3-2): nothing the relay sends reaches the browser opener, which runs `cmd /c start` on Windows.
  const page = `${o.base}${CONNECT_PAGE_PATH}`;
  const valid =
    start.status === 200 &&
    typeof s.device_code === "string" &&
    DEVICE_CODE.test(s.device_code) &&
    typeof s.user_code === "string" &&
    USER_CODE.test(s.user_code) &&
    s.verification_uri === page &&
    Number.isInteger(s.expires_in) &&
    (s.expires_in as number) > 0 &&
    (s.expires_in as number) <= 1800 &&
    Number.isInteger(s.interval) &&
    (s.interval as number) >= 1 &&
    (s.interval as number) <= MAX_INTERVAL_S;
  if (!valid) {
    out("checkBadAnswer", { status: start.status });
    return null;
  }
  const deviceCode = s.device_code as string;
  let interval = s.interval as number;
  const minutes = Math.round((s.expires_in as number) / 60);
  out("signInStart", { url: page, code: s.user_code as string, minutes });
  if (safeToOpen(page)) io.openUrl?.(page);

  const deadline = io.now().getTime() + (s.expires_in as number) * 1000;
  let unreachable = 0;
  while (io.now().getTime() < deadline) {
    await io.sleep(interval * 1000);
    let res;
    try {
      res = await io.transport({ method: "POST", url: `${o.base}${CONNECT_TOKEN_PATH}`, headers: JSON_HEADERS, body: JSON.stringify({ device_code: deviceCode }) });
      unreachable = 0;
    } catch {
      unreachable += 1;
      if (unreachable >= MAX_UNREACHABLE) {
        out("checkUnreachable", { url: o.base });
        return null;
      }
      continue;
    }
    if (res.status === 429) {
      interval = Math.min(interval + SLOW_DOWN_S, MAX_INTERVAL_S);
      continue;
    }
    const answer = parse(res.body);
    if (res.status === 200) {
      // The key is checked, kept in memory, and handed to the caller; this answer is never printed.
      if (typeof answer.key === "string" && PLUGIN_KEY.test(answer.key)) {
        out("signInApproved", { agent: oneLine(answer.agentName) || "your agent" });
        return answer.key;
      }
      out("checkBadAnswer", { status: res.status });
      return null;
    }
    if (res.status === 404) {
      out("checkNotOpen");
      return null;
    }
    switch (res.status === 400 ? answer.error : undefined) {
      case "authorization_pending":
        continue;
      case "slow_down":
        interval = Math.min(interval + SLOW_DOWN_S, MAX_INTERVAL_S);
        continue;
      case "access_denied":
        out("signInDenied");
        return null;
      case "expired_token":
        out("signInExpired");
        return null;
      default:
        out("checkBadAnswer", { status: res.status });
        return null;
    }
  }
  out("signInExpired");
  return null;
}
