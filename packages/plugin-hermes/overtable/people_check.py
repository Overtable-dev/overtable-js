"""The guard of Overtable's people check (its TypeScript core), ported to Python with the standard library only.

Hermes plugins are Python, so the Hermes plugin cannot import the TypeScript core
(packages/people-check). This file is that core's port, line for line in behaviour: the same request
to POST /v1/people/check, the same three actions, the same rules when Overtable cannot be reached.
Both are held to the same cases (packages/people-check/cases/guard-cases.json): the TypeScript tests
and tests/test_cases.py replay them.

The sender's id goes to Overtable in the request and nowhere else: never to the log, never into a
sentence. The state kept for an outage holds operation names and digests, never an id.
"""

from __future__ import annotations

import hashlib
import json
import math
import os
import re
import stat
import threading
import time
import unicodedata
import urllib.error
import urllib.parse
import urllib.request
from dataclasses import dataclass, field
from typing import Any, Callable, Optional

PEOPLE_CHECK_PATH = "/v1/people/check"
# The agent's people mode, read only (relay #638): asked before an unreadable call runs on a cached "observing". Never the route that registers.
PEOPLE_MODE_PATH = "/v1/people/mode"
PEOPLE_RESULT_PATH = "/v1/people/check/result"
PEOPLE_CHANNELS = ("telegram", "whatsapp", "signal", "discord", "slack", "imessage", "phone", "sms", "mail")
LIMITS = {"sender": 128, "operation": 64, "field_name": 40, "field_text": 200, "fields": 20}
TEXT_FIELDS = ("amount", "currency")
SENDER = re.compile(r"^[^\r\n\t<>]+$")
OPERATION = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._:-]*$")
CHECK_REF = re.compile(r"^[A-Za-z0-9_.:-]{1,128}$")
ISO_TIME = re.compile(r"^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d{1,9})?)?(Z|[+-]\d{2}:\d{2})$")
DIGEST = re.compile(r"^[0-9a-f]{64}$")
MAX_BODY = 64 * 1024
MAX_CALL_JSON = 1_000_000
SAY_MAX = 300
MAX_SAFE_INTEGER = 2**53 - 1

DEFAULTS = {"timeout_ms": 3_000, "cooldown_ms": 5_000, "state_max_age_ms": 24 * 60 * 60 * 1000}

LOCAL_SAY = {
    "unavailable": "Not done. This cannot be done right now. Say so kindly, say nothing is confirmed, and suggest trying again a little later.",
    "asked": "Not done. The owner has been asked. Say so, and say nothing is confirmed.",
    "decides": "Not done. The owner will decide. Say so, and say nothing is confirmed.",
    "unreadable": "Not done. This cannot be done here. Say so kindly, and say nothing is confirmed.",
}

AGENT_KEY_ENV = "OVERTABLE_AGENT_KEY"
AGENT_KEY_FILE = "agent-key"
GUARD_NOTICE_KEY_REFUSED = "Overtable refused this agent's key; nothing was run. Check the key, or run npx overtable connect again."


def guard_notice_missed(n: int) -> str:
    return "%d %s ran while Overtable could not be reached; your agent observes, so %s not checked." % (
        n,
        "request" if n == 1 else "requests",
        "it was" if n == 1 else "they were",
    )


# --- JavaScript's own text and number rules, so a digest here equals the TypeScript one ---------

# String.prototype.trim: WhiteSpace and LineTerminator of ECMAScript.
_JS_SPACE = "\t\n\v\f\r \u00a0\u1680\u2000\u2001\u2002\u2003\u2004\u2005\u2006\u2007\u2008\u2009\u200a\u2028\u2029\u202f\u205f\u3000\ufeff"


def js_trim(s: str) -> str:
    return s.strip(_JS_SPACE)


def js_len(s: str) -> int:
    """String length as JavaScript counts it: UTF-16 code units."""
    return len(s.encode("utf-16-le", "surrogatepass")) // 2


def js_number(n: float | int) -> str:
    """Number.prototype.toString / JSON.stringify of a finite number (ECMAScript Number::toString)."""
    from decimal import Decimal

    if isinstance(n, int) and abs(n) <= MAX_SAFE_INTEGER:
        return str(n)
    x = float(n)
    if x == 0:
        return "0"
    sign = "-" if x < 0 else ""
    # repr is the shortest decimal that reads back as the same double, as ECMAScript requires.
    t = Decimal(repr(abs(x))).as_tuple()
    digits = "".join(str(d) for d in t.digits)
    exp = int(t.exponent)
    stripped = digits.rstrip("0")
    exp += len(digits) - len(stripped)
    digits = stripped.lstrip("0") or "0"
    k = len(digits)
    nexp = exp + k  # value = 0.digits * 10^nexp
    if k <= nexp <= 21:
        out = digits + "0" * (nexp - k)
    elif 0 < nexp <= 21:
        out = digits[:nexp] + "." + digits[nexp:]
    elif -6 < nexp <= 0:
        out = "0." + "0" * (-nexp) + digits
    else:
        e2 = nexp - 1
        out = digits[0] + ("." + digits[1:] if k > 1 else "") + "e" + ("+" if e2 >= 0 else "-") + str(abs(e2))
    return sign + out


def _js_string(s: str) -> str:
    """JSON.stringify of a string (well-formed: a lone surrogate is escaped)."""
    out = ['"']
    for ch in s:
        c = ord(ch)
        if ch == '"':
            out.append('\\"')
        elif ch == "\\":
            out.append("\\\\")
        elif ch == "\b":
            out.append("\\b")
        elif ch == "\f":
            out.append("\\f")
        elif ch == "\n":
            out.append("\\n")
        elif ch == "\r":
            out.append("\\r")
        elif ch == "\t":
            out.append("\\t")
        elif c < 0x20 or 0xD800 <= c <= 0xDFFF:
            out.append("\\u%04x" % c)
        else:
            out.append(ch)
    out.append('"')
    return "".join(out)


class NotCanonical(Exception):
    pass


def _is_number(v: Any) -> bool:
    return isinstance(v, (int, float)) and not isinstance(v, bool)


def canonical_json(value: Any) -> str:
    """Keys sorted by UTF-16 code unit, no whitespace; anything JSON cannot hold exactly raises."""
    seen: set[int] = set()

    def walk(v: Any) -> str:
        if v is None:
            return "null"
        if isinstance(v, bool):
            return "true" if v else "false"
        if isinstance(v, str):
            return _js_string(v)
        if _is_number(v):
            if isinstance(v, float) and not math.isfinite(v):
                raise NotCanonical("a number that is not finite")
            return js_number(v)
        if isinstance(v, (list, tuple, dict)):
            if id(v) in seen:
                raise NotCanonical("a cycle")
            seen.add(id(v))
            if isinstance(v, dict):
                for k in v:
                    if not isinstance(k, str):
                        raise NotCanonical("a key that is not text")
                keys = sorted(v.keys(), key=lambda k: k.encode("utf-16-be", "surrogatepass"))
                out = "{" + ",".join(_js_string(k) + ":" + walk(v[k]) for k in keys) + "}"
            else:
                out = "[" + ",".join(walk(x) for x in v) + "]"
            seen.discard(id(v))
            return out
        raise NotCanonical("a " + type(v).__name__)

    return walk(value)


def sha256_hex(text: str) -> str:
    return hashlib.sha256(text.encode("utf-8", "surrogatepass")).hexdigest()


def call_digest(channel: str, sender: Optional[str], tool: str, operation: str, params: dict) -> str:
    text = canonical_json({"v": 1, "kind": "call", "channel": channel, "sender": sender, "tool": tool, "operation": operation, "params": params})
    if js_len(text) > MAX_CALL_JSON:
        raise NotCanonical("too large")
    return sha256_hex(text)


def action_key(operation: str, parts: Optional[dict]) -> Optional[str]:
    if parts is None:
        return None
    return sha256_hex(canonical_json({"v": 1, "kind": "key", "operation": operation, "parts": parts}))


def action_id(operation: str, parts: Optional[dict], params: dict) -> str:
    """What makes two calls the same action, for the plugin's own memory: the key the builder named, else the
    operation with every parameter. Never sent. See the TypeScript core's actionId."""
    key = action_key(operation, parts)
    if key is not None:
        return key
    text = canonical_json({"v": 1, "kind": "action", "operation": operation, "params": params})
    if js_len(text) > MAX_CALL_JSON:
        raise NotCanonical("too large")
    return sha256_hex(text)


def exact_call_id(tool: str, params: dict) -> str:
    """What makes two calls the very same call, for the plugin's own memory: the tool and every parameter, the key
    ignored (second attack review of #917, P5). Never sent. See the TypeScript core's exactCallId."""
    text = canonical_json({"v": 1, "kind": "exact", "tool": tool, "params": params})
    if js_len(text) > MAX_CALL_JSON:
        raise NotCanonical("too large")
    return sha256_hex(text)


def owner_digest(channel: str, sender: str) -> str:
    return sha256_hex("overtable-owner\n" + channel + "\n" + sender)


# --- Marks: which tool is which operation -------------------------------------------------------


def parse_marks(data: Any) -> dict:
    if not isinstance(data, dict):
        raise ValueError("marks: an object of tool names")
    out: dict = {}
    for tool, m in data.items():
        if not isinstance(m, dict):
            raise ValueError("marks.%s: an object" % tool)
        for k in m:
            if k not in ("operation", "fields", "key"):
                raise ValueError("marks.%s.%s: not a known key" % (tool, k))
        if not isinstance(m.get("operation"), str) or not m["operation"]:
            raise ValueError("marks.%s.operation: a name" % tool)
        mark: dict = {"operation": m["operation"]}
        if "fields" in m:
            if not isinstance(m["fields"], dict):
                raise ValueError("marks.%s.fields: an object" % tool)
            for name, path in m["fields"].items():
                if not isinstance(path, str) or not path:
                    raise ValueError("marks.%s.fields.%s: a parameter path" % (tool, name))
            mark["fields"] = dict(m["fields"])
        if "key" in m:
            if not isinstance(m["key"], list) or any(not isinstance(p, str) or not p for p in m["key"]):
                raise ValueError("marks.%s.key: a list of parameter paths" % tool)
            mark["key"] = list(m["key"])
        out[tool] = mark
    return out


_MISSING = object()


def _read(params: Any, path: str) -> Any:
    cur = params
    for part in path.split("."):
        if not isinstance(cur, dict) or part not in cur:
            return _MISSING
        cur = cur[part]
    return cur


def map_tool_call(marks: dict, tool: str, params: dict) -> dict:
    mark = marks.get(tool) if isinstance(marks, dict) else None
    operation = mark["operation"] if mark else tool
    if not operation or js_len(operation) > LIMITS["operation"] or not OPERATION.match(operation) or operation.endswith("\n"):
        return {"ok": False}
    fields: dict = {}
    declared = list((mark or {}).get("fields", {}).items())
    if len(declared) > LIMITS["fields"]:
        return {"ok": False}
    for name, path in declared:
        if not name or js_len(name) > LIMITS["field_name"]:
            return {"ok": False}
        value = _read(params, path)
        if value is _MISSING or value is None:
            continue
        if name in TEXT_FIELDS:
            if isinstance(value, str):
                text = value
            elif _is_number(value) and math.isfinite(value):
                text = js_number(value)
            else:
                return {"ok": False}
            if js_len(text) > LIMITS["field_text"]:
                return {"ok": False}
            fields[name] = text
            continue
        if isinstance(value, bool):
            fields[name] = value
        elif isinstance(value, str) and js_len(value) <= LIMITS["field_text"]:
            fields[name] = value
        elif _is_number(value) and math.isfinite(value):
            fields[name] = value
        else:
            return {"ok": False}
    key_parts = None
    if mark and mark.get("key"):
        key_parts = {}
        for path in mark["key"]:
            v = _read(params, path)
            key_parts[path] = None if v is _MISSING else v
    return {"ok": True, "operation": operation, "marked": mark is not None, "fields": fields, "key_parts": key_parts}


# --- Who asks -----------------------------------------------------------------------------------


def sender_id(raw: Any) -> Optional[str]:
    if raw is None or isinstance(raw, bool):
        return None
    if isinstance(raw, int):
        return str(raw) if 0 <= raw <= MAX_SAFE_INTEGER else None
    if isinstance(raw, float):
        return js_number(raw) if math.isfinite(raw) and raw.is_integer() and 0 <= raw <= MAX_SAFE_INTEGER else None
    if not isinstance(raw, str):
        return None
    s = js_trim(raw)
    if not s or js_len(s) > LIMITS["sender"] or not SENDER.match(s) or s.endswith("\n"):
        return None
    return s


def clean_say(say: Any, fallback: str) -> str:
    if not isinstance(say, str):
        return fallback
    text = unicodedata.normalize("NFKC", say)
    text = "".join(" " if unicodedata.category(ch) in ("Cc", "Cf", "Co", "Cn", "Cs", "Zl", "Zp") else ch for ch in text)
    text = js_trim(re.sub(r"[" + re.escape(_JS_SPACE) + r"]+", " ", text))
    if not text:
        return fallback
    if js_len(text) > SAY_MAX:
        cut = ""
        for ch in text:
            if js_len(cut + ch) > SAY_MAX - 1:
                break
            cut += ch
        return cut + "\u2026"
    return text


# --- The call -----------------------------------------------------------------------------------


def check_url(base: str) -> str:
    u = urllib.parse.urlsplit(base)
    host = (u.hostname or "").lower()
    loopback = host in ("localhost", "127.0.0.1", "::1")
    if not (u.scheme == "https" or (u.scheme == "http" and loopback)):
        raise ValueError("The Overtable address must start with https://")
    if u.username or u.password:
        raise ValueError("The Overtable address must not hold a user name or password")
    return urllib.parse.urlunsplit((u.scheme, u.netloc, PEOPLE_CHECK_PATH, "", ""))


def mode_url(base: str) -> str:
    u = urllib.parse.urlsplit(check_url(base))
    return urllib.parse.urlunsplit((u.scheme, u.netloc, PEOPLE_MODE_PATH, "", ""))


def result_url(base: str) -> str:
    u = urllib.parse.urlsplit(check_url(base))
    return urllib.parse.urlunsplit((u.scheme, u.netloc, PEOPLE_RESULT_PATH, "", ""))


# --- The tool's result (Founder Mode, F4); see the TypeScript core's result.ts ---------------------

RESULT_MAX_FIELDS = 16
RESULT_MAX_TEXT = 200
_RESULT_NAME = re.compile(r"[A-Za-z][A-Za-z0-9_]{0,63}")
# The longest a report waits for the relay, whatever the check's timeout (review of #684); the plugin also sends it in the background.
RESULT_TIMEOUT_MS = 1_500
_CONTROL = re.compile(r"[\u0000-\u001f\u007f]")


def result_fields(value: Any) -> dict:
    """The short scalar fields of a tool's answer (an object, or JSON text of one); {} when there are none. Never raises."""
    v = value
    if isinstance(v, str):
        if len(v) > 64 * 1024:
            return {}
        try:
            v = json.loads(v)
        except Exception:
            return {}
    if not isinstance(v, dict):
        return {}
    out: dict = {}
    for k, x in v.items():
        if len(out) >= RESULT_MAX_FIELDS:
            break
        # fullmatch: a "$" would let a name end in a newline (review of #684).
        if not isinstance(k, str) or not _RESULT_NAME.fullmatch(k):
            continue
        if isinstance(x, bool) or (isinstance(x, str) and js_len(x) <= RESULT_MAX_TEXT and not _CONTROL.search(x)):
            out[k] = x
            continue
        n = _result_number(x)
        if n is not None:
            out[k] = n
    return out


def _result_number(x: Any) -> Optional[float | int]:
    """A number as the TypeScript core holds it: finite, else dropped. An int too large for a float is
    dropped as JavaScript's Infinity would be, never an OverflowError (review of #684); one past 2**53 is
    sent as the float JavaScript would hold."""
    if isinstance(x, bool) or not isinstance(x, (int, float)):
        return None
    try:
        f = float(x)
    except OverflowError:
        return None
    if not math.isfinite(f):
        return None
    if isinstance(x, int) and abs(x) > MAX_SAFE_INTEGER:
        return f
    return x


def _post_result(url: str, agent_key: str, body: dict, timeout_ms: int, post: Post) -> Optional[str]:
    """One POST of a report: None when kept, else the failure."""
    try:
        raw = json.dumps(body, ensure_ascii=True, separators=(",", ":")).encode("ascii")
    except (ValueError, UnicodeError):
        return "malformed"
    res = _post(url, agent_key, raw, timeout_ms, post)
    return None if res["ok"] else res["failure"]


def report_result(url: str, agent_key: str, check: str, failed: bool, result: Any, timeout_ms: int, post: Post) -> dict:
    """Reports one tool's result: failed with nothing, or done with its short scalar fields; once more with none after a 400. Never raises."""
    target = result_url(url)
    timeout_ms = min(timeout_ms, RESULT_TIMEOUT_MS)
    if failed:
        failure = _post_result(target, agent_key, {"check": check, "status": "failed"}, timeout_ms, post)
        return {"event": "result", "check": check, "status": "failed", "fields": 0, "kept": failure is None, "failure": failure, "fallback": False}
    fields = result_fields(result)
    first = _post_result(target, agent_key, {"check": check, "status": "done", "result": fields}, timeout_ms, post)
    # Only the relay's 400 sends the report again with no field: never a timeout or any other failure, which is not retried.
    if first != "http_400" or not fields:
        return {"event": "result", "check": check, "status": "done", "fields": len(fields), "kept": first is None, "failure": first, "fallback": False}
    second = _post_result(target, agent_key, {"check": check, "status": "done", "result": {}}, timeout_ms, post)
    return {"event": "result", "check": check, "status": "done", "fields": 0, "kept": second is None, "failure": second or first, "fallback": True}


# --- confirm_identity: the one tool the plugin gives the model (Founder Mode, F5) ---------------
# The TypeScript core's packages/people-check/src/confirm.ts, word for word; the shared cases in
# packages/people-check/cases/confirm-cases.json are replayed by both.

# The channels anyone can write a sender on: there a code confirms one exact call, named by its check.
CLAIMED_CHANNELS = ("imessage", "phone", "sms", "mail")
PEOPLE_VERIFY_PATH = "/v1/people/verify"
PEOPLE_VERIFY_CONFIRM_PATH = "/v1/people/verify/confirm"
CONFIRM_TOOL = "confirm_identity"
CONFIRM_DESCRIPTION = (
    "Confirms who is writing. Use it when Overtable says the person must be confirmed first. Call it once to send a code "
    "to the email on file, then call it again with the code the person gives you."
)
CONFIRM_PARAMS = {
    "person": "the name the person says they are, as they gave it",
    "code": "the code the person gives you",
}
CONFIRM_SCHEMA = {
    "type": "object",
    "properties": {
        "person": {"type": "string", "description": CONFIRM_PARAMS["person"]},
        "code": {"type": "string", "description": CONFIRM_PARAMS["code"]},
    },
    "additionalProperties": False,
}
CONFIRM_SAY = {
    "sent": "If this person has a confirmed email on file, a code was sent there. Ask them to reply with it, and say that if nothing arrives in a few minutes, they can't be confirmed this way. Do not say which address.",
    "cannot": "This person can't be confirmed here. Say so kindly; nothing is done.",
    # The last call ran because the agent observes: "nothing is done" would not be true.
    "cannotRan": "This person can't be confirmed here. Say so kindly. The call has already run: don't run it again, and don't say it was refused.",
    "confirmed": "Confirmed. You can go on.",
    "confirmedOnce": "Confirmed for this request only. Make the same call again, with nothing changed.",
    "wrong": "That code didn't work. Ask the person to check it, or offer to send a new one.",
    "unavailable": "This can't be done right now. Ask the person to try again in a little while; nothing has been done.",
}
# On mail, what follows a confirmation: see MAIL_ANSWER_SAY in packages/people-check/src/confirm.ts.
MAIL_ANSWER_SAY = {"before": " Send the answer only to ", "unnamed": "the address you sent as sender", "after": ", never to a Reply-To or a Cc."}
# A plain address, ASCII only: no display name, quote, space or line break can be part of it.
_PLAIN_ADDRESS = re.compile(r"[A-Za-z0-9_+-]+(?:\.[A-Za-z0-9_+-]+)*@(?:[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?\.)+[A-Za-z]{2,24}")
_VERIFICATION = re.compile(r"[A-Za-z0-9_-]{1,64}")
# "Keep what you had": the reference a use of the tool leaves unchanged.
_KEEP = object()


def own_tool_args(params: Any) -> Optional[dict]:
    """The tool's own arguments, exactly: person and code, text (a code may be a whole number), nothing else. None for any other shape."""
    if not isinstance(params, dict):
        return None
    out: dict = {}
    for k, v in params.items():
        if k == "person" and isinstance(v, str) and js_len(v) <= 1_000:
            out["person"] = v
        elif k == "code" and ((isinstance(v, str) and js_len(v) <= 64) or (isinstance(v, int) and not isinstance(v, bool) and 0 <= v < 10**12)):
            out["code"] = v
        else:
            return None
    return out


def _cut(s: str, max_units: int) -> str:
    """At most max_units UTF-16 units, as the relay counts them, never splitting a character."""
    out = ""
    for ch in s:
        if js_len(out + ch) > max_units:
            break
        out += ch
    return out


def person_name(raw: Any) -> Optional[str]:
    """The name as the person gave it, fit to send: one line, no angle brackets, at most 80 UTF-16 units. Empty: None."""
    if not isinstance(raw, str):
        return None
    text = unicodedata.normalize("NFKC", raw)
    text = "".join(" " if ch in "<>" or unicodedata.category(ch) in ("Cc", "Cf", "Co", "Cn", "Cs", "Zl", "Zp") else ch for ch in text)
    text = js_trim(re.sub(r"[" + re.escape(_JS_SPACE) + r"]+", " ", text))
    if not text:
        return None
    return js_trim(_cut(text, 80)) or None


def code_text(raw: Any) -> Optional[str]:
    """The code as the person gave it: at most 32 UTF-16 units. Empty: None."""
    if isinstance(raw, int) and not isinstance(raw, bool) and raw >= 0:
        return str(raw)
    if not isinstance(raw, str):
        return None
    t = js_trim(raw)
    return _cut(t, 32) if t else None


def verify_url(base: str) -> str:
    u = urllib.parse.urlsplit(check_url(base))
    return urllib.parse.urlunsplit((u.scheme, u.netloc, PEOPLE_VERIFY_PATH, "", ""))


def verify_confirm_url(base: str) -> str:
    u = urllib.parse.urlsplit(check_url(base))
    return urllib.parse.urlunsplit((u.scheme, u.netloc, PEOPLE_VERIFY_CONFIRM_PATH, "", ""))


def _verification_ok(v: Any) -> bool:
    return isinstance(v, str) and v.startswith("pv_") and _VERIFICATION.fullmatch(v[3:]) is not None


def _post_json(url: str, agent_key: str, body: dict, timeout_ms: int, post: Post) -> dict:
    try:
        raw = json.dumps(body, ensure_ascii=True, separators=(",", ":")).encode("ascii")
    except (ValueError, UnicodeError):
        return {"ok": False, "failure": "malformed"}
    res = _post(url, agent_key, raw, timeout_ms, post)
    if not res["ok"]:
        return res
    if len(res["raw"]) > 4096:
        return {"ok": False, "failure": "malformed"}
    try:
        return {"ok": True, "body": json.loads(res["raw"].decode("utf-8"))}
    except Exception:
        return {"ok": False, "failure": "malformed"}


def mail_answer_say(sender: str) -> str:
    """The sentence on mail. Whoever sent the mail wrote its sender, and the agent reads this: the address is
    named only when it is a plain one, in lower case, as the relay reads it; anything else is never repeated."""
    plain = len(sender) <= 254 and sender.find("@") <= 64 and _PLAIN_ADDRESS.fullmatch(sender) is not None
    return MAIL_ANSWER_SAY["before"] + (sender.lower() if plain else MAIL_ANSWER_SAY["unnamed"]) + MAIL_ANSWER_SAY["after"]


def _check_ok(v: Any) -> bool:
    return isinstance(v, str) and v.startswith("pc_") and _VERIFICATION.fullmatch(v[3:]) is not None


def confirm_identity(url: str, agent_key: str, who: dict, args: Any, operation: Optional[str], verification: Optional[str], timeout_ms: int, post: Post, check: Optional[str] = None, ran: Any = False) -> dict:
    """One use of the tool: {"say", "verification" (a new reference, None to forget it, or _KEEP), "log"}. Never raises.
    ``check`` is the operation's check (pc_...): what a code is for on imessage, phone, sms and mail, where anyone can write the sender,
    when it is asked and when it is read back. ``ran``: the last call ran because
    the agent observes (ran_observing), so there is no call left to confirm, on any channel; "other" when
    the code is for another call than the one that ran: refused the same, without saying that the call has run."""
    a = args if isinstance(args, dict) else {}
    code = code_text(a.get("code"))
    step = "send" if code is None else "code"

    def out(said: str, failure: Optional[str], keep: Any = _KEEP) -> dict:
        return {"say": CONFIRM_SAY[said], "verification": keep, "log": {"event": "confirm", "step": step, "said": said, "failure": failure}}

    def failed(failure: str) -> str:
        return "cannot" if failure == "http_404" else "unavailable"

    try:
        # Before anything else, on every channel: after "You can go on." the agent would make the call that ran again.
        if ran is True or ran == "other":
            return out("cannot" if ran == "other" else "cannotRan", "no_operation")
        channel = who.get("channel") if isinstance(who, dict) else None
        if not isinstance(channel, str) or channel not in PEOPLE_CHANNELS:
            return out("cannot", "no_channel")
        raw_sender = who.get("sender")
        sender = js_trim(raw_sender) if isinstance(raw_sender, str) else ""
        if not sender or js_len(sender) > LIMITS["sender"] or not SENDER.fullmatch(sender):
            return out("cannot", "no_sender")
        w = {"channel": channel, "sender": sender}
        claimed = channel in CLAIMED_CHANNELS
        # On those channels a code is for one call, to be made again once: with none left to make, nothing is asked or read back.
        no_call = claimed and not _check_ok(check)

        if code is not None:
            if not _verification_ok(verification):
                return out("wrong", "no_request")
            if no_call:
                return out("cannot", "no_operation")
            res = _post_json(verify_confirm_url(url), agent_key, {"verification": verification, "who": w, "code": code}, timeout_ms, post)
            if not res["ok"]:
                return out(failed(res["failure"]), res["failure"])
            body = res["body"]
            if not (isinstance(body, dict) and body.get("confirmed") is True):
                return out("wrong", None)
            done = out("confirmedOnce" if claimed else "confirmed", None, None)
            if channel == "mail":
                done["say"] += mail_answer_say(sender)
            return done

        if operation is None or no_call:
            return out("cannot", "no_operation")
        person = person_name(a.get("person"))
        body = {"who": w}
        if person is not None:
            body["person"] = person
        body["what"] = {"operation": operation}
        # Sent only where the relay needs it, so a relay that does not know the field answers the other channels as before.
        if claimed:
            body["check"] = check
        res = _post_json(verify_url(url), agent_key, body, timeout_ms, post)
        if not res["ok"]:
            return out(failed(res["failure"]), res["failure"])
        ref = res["body"].get("verification") if isinstance(res["body"], dict) else None
        if not _verification_ok(ref):
            return out("unavailable", "malformed")
        return out("sent", None, ref)
    except Exception:
        return out("unavailable", "network")


_OBSERVING = frozenset(("observed", "unread_observed", "off_observed", "observing_unchecked"))


def ran_observing(d: dict) -> bool:
    """The tool ran because the agent observes, whatever the rules say. A code must never lead to that call being
    made again, so the plugin forgets the check it kept for confirm_identity. See the TypeScript core's ranObserving."""
    return d.get("action") == "run" and d.get("basis") in _OBSERVING


def read_answer(data: Any) -> Optional[dict]:
    if not isinstance(data, dict):
        return None
    check = data.get("check")
    if not isinstance(check, str) or not CHECK_REF.match(check) or check.endswith("\n"):
        return None
    outcome = data.get("outcome")
    if outcome not in ("allow", "deny", "escalate"):
        return None
    if not isinstance(data.get("say"), str):
        return None
    waits = None
    w = data.get("waits")
    if w is not None:
        if not isinstance(w, dict) or not isinstance(w.get("for"), str) or not isinstance(w.get("until"), str):
            return None
        until = w["until"]
        if not ISO_TIME.match(until) or until.endswith("\n"):
            return None
        iso = _iso_utc(until)
        if iso is None:
            return None
        waits = {"for": "owner" if w["for"] == "owner" else "other", "until": iso}
    # While the agent observes, the relay sends the rules' own escalate with nothing waiting: the tool runs (relay #629; round 3, N1).
    if outcome == "escalate" and waits is None and data.get("observing") is not True:
        return None
    return {"check": check, "outcome": outcome, "say": data["say"], "waits": waits, "owner": data.get("owner") is True, "observing": data.get("observing") is True}


def _iso_utc(text: str) -> Optional[str]:
    """The time as Date.prototype.toISOString writes it, in UTC with milliseconds."""
    from datetime import datetime, timezone

    t = text.replace("Z", "+00:00")
    m = re.match(r"^(.*T\d{2}:\d{2}(?::\d{2})?)(\.\d+)?([+-]\d{2}:\d{2})$", t)
    if not m:
        return None
    frac = (m.group(2) or ".0")[1:]
    ms = int((frac + "000")[:3])
    try:
        base = datetime.fromisoformat(m.group(1) + m.group(3))
    except ValueError:
        return None
    u = base.astimezone(timezone.utc)
    return u.strftime("%Y-%m-%dT%H:%M:%S") + ".%03dZ" % ms


class _NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *args, **kwargs):  # never follow: a redirect could carry the key elsewhere
        return None


# No redirect, and no proxy from the environment (as Node's fetch in the TypeScript core): the key
# goes only to the Overtable address the builder set.
_OPENER = urllib.request.build_opener(_NoRedirect, urllib.request.ProxyHandler({}))


def urllib_post(url: str, headers: dict, body: Optional[bytes], timeout_s: float) -> tuple[int, bytes]:
    """One POST, or one GET when there is no body (the mode question). Returns (status, body up to MAX_BODY + 1 bytes). Raises TimeoutError or OSError."""
    req = urllib.request.Request(url, data=body, headers=headers, method="POST" if body is not None else "GET")
    try:
        with _OPENER.open(req, timeout=timeout_s) as res:
            return res.status, res.read(MAX_BODY + 1)
    except urllib.error.HTTPError as e:
        code = e.code
        try:
            # Only a 404 is read: it may be Overtable's "people checks are off here" answer.
            raw = e.read(MAX_BODY + 1) if code == 404 else b""
        except Exception:
            raw = b""
        finally:
            e.close()
        return code, raw


Post = Callable[[str, dict, Optional[bytes], float], "tuple[int, bytes]"]


def _post(url: str, agent_key: str, body: Optional[bytes], timeout_ms: int, post: Post) -> dict:
    """One POST with the key, under one deadline: {"ok": True, "raw": bytes} for a 200, else a failure."""
    headers = {"authorization": "Bearer " + agent_key, "accept": "application/json"}
    if body is not None:
        headers["content-type"] = "application/json"
    # One deadline for the whole call: urllib's timeout is per socket operation and does not cover
    # name resolution, so the call runs in a thread and is given up on at the deadline.
    box: dict = {}

    def run() -> None:
        try:
            box["result"] = post(url, headers, body, timeout_ms / 1000.0)
        except BaseException as e:  # noqa: BLE001 - handed to the caller below
            box["error"] = e

    worker = threading.Thread(target=run, name="overtable-check", daemon=True)
    worker.start()
    worker.join(timeout_ms / 1000.0 + 0.25)
    if worker.is_alive():
        return {"ok": False, "failure": "timeout"}
    try:
        if "error" in box:
            raise box["error"]
        status, raw = box["result"]
    except TimeoutError:
        return {"ok": False, "failure": "timeout"}
    except urllib.error.URLError as e:  # the error itself is dropped: it can hold the URL or a proxy's text
        return {"ok": False, "failure": "timeout" if isinstance(e.reason, TimeoutError) else "network"}
    except Exception:
        return {"ok": False, "failure": "network"}
    if status != 200:
        off = _off_failure(status, raw)
        return {"ok": False, "failure": off if off is not None else "http_%d" % status}
    if len(raw) > MAX_BODY:
        return {"ok": False, "failure": "malformed"}
    return {"ok": True, "raw": raw}


def _off_failure(status: int, raw: Any) -> Optional[str]:
    """A 404 read once more: Overtable's "people checks are off here" answer (Founder Mode, switching off, (c)),
    or None for any other 404 (a bare 404 or a wrong address keeps the refusal of before). Unknown means enforcing."""
    if status != 404 or not isinstance(raw, (bytes, bytearray)) or len(raw) > MAX_BODY:
        return None
    try:
        body = json.loads(bytes(raw).decode("utf-8"))
    except Exception:
        return None
    if not isinstance(body, dict) or body.get("peopleOff") is not True:
        return None
    return "people_off_observing" if body.get("mode") == "observing" else "people_off"


def call_check(url: str, agent_key: str, request: dict, timeout_ms: int, post: Post) -> dict:
    try:
        # ASCII with \u escapes, as JSON.stringify writes a lone surrogate: the same request as the TypeScript core's.
        body = json.dumps(request, ensure_ascii=True, separators=(",", ":")).encode("ascii")
    except (ValueError, UnicodeError):
        return {"ok": False, "failure": "malformed"}
    res = _post(url, agent_key, body, timeout_ms, post)
    if not res["ok"]:
        return res
    try:
        data = json.loads(res["raw"].decode("utf-8"))
    except Exception:
        return {"ok": False, "failure": "malformed"}
    answer = read_answer(data)
    return {"ok": True, "answer": answer} if answer else {"ok": False, "failure": "malformed"}


def call_mode(url: str, agent_key: str, timeout_ms: int, post: Post) -> dict:
    """The agent's mode now, from GET /v1/people/mode (read only; never the route that registers): {"ok": True, "observing": bool}."""
    res = _post(url, agent_key, None, timeout_ms, post)
    if not res["ok"]:
        return res
    try:
        mode = json.loads(res["raw"].decode("utf-8")).get("mode")
    except Exception:
        mode = None
    if mode not in ("observing", "enforcing"):
        return {"ok": False, "failure": "malformed"}
    return {"ok": True, "observing": mode == "observing"}


def _is_outage(failure: str) -> bool:
    """Only a timeout, a failed connection, a 429 or a 5xx. Any other failure is Overtable refusing."""
    if failure in ("timeout", "network"):
        return True
    if failure.startswith("http_"):
        status = int(failure[5:])
        return status == 429 or status >= 500
    return False


def _forgets(failure: str) -> bool:
    return failure in ("http_401", "http_403", "http_423")


# --- State --------------------------------------------------------------------------------------


def state_binding(url: str, agent_key: str) -> str:
    """What binds a kept state to one relay and one agent key: a digest, never the key."""
    return sha256_hex("overtable-state\n%s\n%s" % (check_url(url), js_trim(agent_key)))


def state_file_name(url: str, agent_key: str) -> str:
    return "people-state-%s.json" % state_binding(url, agent_key)[:16]


def _finite(v: Any) -> bool:
    return _is_number(v) and math.isfinite(v)


def read_state(raw: Any, bind: str) -> dict:
    """A state checked field by field: anything odd, or another binding, is no state (the stricter case)."""
    state = {"bind": bind, "observing": None, "owners": {}, "missed": 0}
    if not isinstance(raw, dict) or raw.get("bind") != bind:
        return state
    if _finite(raw.get("observing")):
        state["observing"] = raw["observing"]
    owners = raw.get("owners")
    if isinstance(owners, dict):
        for k, v in owners.items():
            if isinstance(k, str) and DIGEST.match(k) and _finite(v):
                state["owners"][k] = v
    m = raw.get("missed")
    if _finite(m) and m >= 0:
        state["missed"] = int(math.floor(m))
    return state


class MemoryStateStore:
    def __init__(self) -> None:
        self._state: Optional[dict] = None

    def load(self) -> Optional[dict]:
        return self._state

    def save(self, state: dict) -> None:
        self._state = json.loads(json.dumps(state))

    def clear(self) -> None:
        self._state = None


class FileStateStore:
    """The state in a 0600 file, written whole by rename. Missing or unreadable: no state."""

    def __init__(self, path: str) -> None:
        self.path = path

    def load(self) -> Any:
        # The guard reads it field by field, and ignores a state bound to another key.
        try:
            with open(self.path, "r", encoding="utf-8") as f:
                return json.load(f)
        except Exception:
            return None

    def clear(self) -> None:
        try:
            os.remove(self.path)
        except FileNotFoundError:
            pass

    def save(self, state: dict) -> None:
        tmp = os.path.join(os.path.dirname(self.path), ".%s.%d.%d.tmp" % (os.path.basename(self.path), os.getpid(), threading.get_ident()))
        fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
        with os.fdopen(fd, "w", encoding="utf-8") as f:
            json.dump(state, f)
        os.chmod(tmp, 0o600)
        os.replace(tmp, self.path)


# --- The builder's machine ----------------------------------------------------------------------


class AgentKeyError(Exception):
    pass


def overtable_home(env: Optional[dict] = None) -> str:
    env = os.environ if env is None else env
    preferred = (env.get("OVERTABLE_HOME") or "").strip()
    # A relative folder would resolve against each process's working directory: the plugin and npx
    # overtable could each read another one (the core and the CLI refuse it the same way).
    if preferred and not os.path.isabs(preferred):
        raise ValueError("OVERTABLE_HOME must be an absolute path, such as /home/you/.overtable.")
    if preferred:
        return preferred
    return os.path.join(env.get("HOME") or os.path.expanduser("~"), ".overtable")


def load_agent_key(env: Optional[dict] = None) -> dict:
    """OVERTABLE_AGENT_KEY first, else the 0600 file; never a message holding the key."""
    env = os.environ if env is None else env
    from_env = (env.get(AGENT_KEY_ENV) or "").strip()
    if from_env:
        return {"key": from_env, "source": "env", "path": None}
    path = os.path.join(overtable_home(env), AGENT_KEY_FILE)
    try:
        st = os.lstat(path)
    except OSError:
        raise AgentKeyError('No agent key: set %s, or run "npx overtable connect" to write %s.' % (AGENT_KEY_ENV, path)) from None
    if not stat.S_ISREG(st.st_mode):
        raise AgentKeyError("%s is not a plain file." % path)
    if os.name != "nt" and (st.st_mode & 0o077) != 0:
        raise AgentKeyError("%s can be read by other users. Run: chmod 600 %s" % (path, path))
    with open(path, "r", encoding="utf-8") as f:
        key = f.read().strip()
    if not key or re.search(r"\s", key):
        raise AgentKeyError("%s does not hold one agent key." % path)
    return {"key": key, "source": "file", "path": path}


def load_marks(path: str) -> dict:
    try:
        with open(path, "r", encoding="utf-8") as f:
            text = f.read()
    except FileNotFoundError:
        return {}
    try:
        data = json.loads(text)
    except ValueError:
        raise ValueError("%s is not valid JSON." % path) from None
    return parse_marks(data)


# --- The guard ----------------------------------------------------------------------------------


@dataclass
class Guard:
    url: str
    agent_key: str
    marks: dict = field(default_factory=dict)
    channel_aliases: dict = field(default_factory=dict)
    timeout_ms: int = DEFAULTS["timeout_ms"]
    cooldown_ms: int = DEFAULTS["cooldown_ms"]
    state_max_age_ms: int = DEFAULTS["state_max_age_ms"]
    state_store: Any = None
    post: Post = urllib_post
    now: Callable[[], float] = field(default=lambda: time.time() * 1000)
    log: Callable[[dict], None] = field(default=lambda line: None)
    # One plain sentence for the builder on the machine. Never a key, an id or a value.
    notice: Callable[[str], None] = field(default=lambda text: None)

    def __post_init__(self) -> None:
        self._url = check_url(self.url)
        self._mode_url = mode_url(self.url)
        if not isinstance(self.agent_key, str) or not js_trim(self.agent_key):
            raise ValueError("An agent key is needed")
        self.agent_key = js_trim(self.agent_key)
        self._bind = state_binding(self.url, self.agent_key)
        if self.state_store is None:
            self.state_store = MemoryStateStore()
        self._quiet_until = 0.0
        # Hermes runs tool calls in parallel threads: the state's read, change and write are one step.
        self._state_lock = threading.Lock()

    # What counts as an answer: the owner's decision of 2 December (README of the TypeScript people check).
    def _load(self) -> dict:
        try:
            return read_state(self.state_store.load(), self._bind)
        except Exception:
            return read_state(None, self._bind)

    def _save(self, state: dict) -> None:
        try:
            self.state_store.save(state)
        except Exception:
            # A state that cannot be written must not leave an older one to be read back.
            try:
                clear = getattr(self.state_store, "clear", None)
                if clear is not None:
                    clear()
            except Exception:
                pass

    def _notify(self, text: str) -> None:
        try:
            self.notice(text)
        except Exception:
            pass

    def _fresh(self, at: float) -> bool:
        t = self.now()
        return t - at <= self.state_max_age_ms and at <= t + 60_000

    def _confirmed_owner(self, who: dict, channel: Optional[str], state: dict) -> bool:
        # On a channel anyone can claim, Overtable never confirms an owner: one kept from before is not believed (review of #918, F1).
        if who.get("owner") is not True or channel is None or channel in CLAIMED_CHANNELS:
            return False
        sender = sender_id(who.get("sender"))
        if sender is None:
            return False
        at = state["owners"].get(owner_digest(channel, sender))
        return at is not None and self._fresh(at)

    def _alone(self, who: dict, channel: Optional[str], refused: dict) -> dict:
        """No answer, or no check possible: the confirmed owner runs; an observing agent stays observing (counted); else refused."""
        with self._state_lock:
            state = self._load()
            if self._confirmed_owner(who, channel, state):
                return {"action": "run", "basis": "owner_unchecked", "check": None}
            if state["observing"] is not None and self._fresh(state["observing"]):
                state["missed"] += 1
                self._save(state)
                return {"action": "run", "basis": "observing_unchecked", "check": None}
            return dict(refused)

    def _remember_mode(self, state: dict, observing: bool, at: float) -> None:
        """Overtable answered: what was counted unchecked is reported, and its word on the mode replaces the cached one."""
        if state["missed"] > 0:
            self._notify(guard_notice_missed(state["missed"]))
        state["missed"] = 0
        state["observing"] = at if observing else None

    def _refused_by(self, failure: str) -> dict:
        """An answer that refuses (any 4xx but 429, a redirect, something unreadable): forgets on the kill switches, tells the builder of a refused key."""
        if _forgets(failure):
            with self._state_lock:
                self._save(read_state(None, self._bind))
        if failure in ("http_401", "http_403"):
            self._notify(GUARD_NOTICE_KEY_REFUSED)
        return {"action": "refuse", "basis": "rejected", "check": None, "say": LOCAL_SAY["unreadable"]}

    def _unread(self, failure: str) -> dict:
        """Overtable refused the request itself, or answered something unreadable: while observing nothing blocks (Founder Mode, F1(b)). See the TypeScript core's unread."""
        if _forgets(failure) or failure == "cancelled":
            return self._refused_by(failure)
        observed_run = {"action": "run", "basis": "unread_observed", "check": None}
        res = call_mode(self._mode_url, self.agent_key, self.timeout_ms, self.post)
        if not res["ok"]:
            if _is_outage(res["failure"]):
                self._quiet_until = self.now() + self.cooldown_ms
                cached = self._load()["observing"]
                return observed_run if cached is not None and self._fresh(cached) else self._refused_by(failure)
            return self._refused_by(res["failure"])
        with self._state_lock:
            fresher = self._load()
            self._remember_mode(fresher, res["observing"], self.now())
            self._save(fresher)
        return observed_run if res["observing"] else self._refused_by(failure)

    def _cannot_check(self, who: dict, channel: Optional[str]) -> tuple[dict, Optional[str]]:
        """A call that cannot be put into a check: a cached "observing" alone never runs it (attack re-review of #621, B1). See the TypeScript core's cannotCheck."""
        unreadable = {"action": "refuse", "basis": "unreadable", "check": None, "say": LOCAL_SAY["unreadable"]}
        state = self._load()
        # The confirmed owner's call is asked about too, so the kill switches reach it (round 3, the MEDIUM).
        owner = self._confirmed_owner(who, channel, state)
        if not owner and (state["observing"] is None or not self._fresh(state["observing"])):
            return unreadable, None
        if self.now() < self._quiet_until:
            return self._alone(who, channel, unreadable), "cooldown"
        res = call_mode(self._mode_url, self.agent_key, self.timeout_ms, self.post)
        if not res["ok"]:
            if _is_outage(res["failure"]):
                self._quiet_until = self.now() + self.cooldown_ms
                return self._alone(who, channel, unreadable), res["failure"]
            # People checks off: an observing agent runs, unchecked (Founder Mode, switching off, (c)).
            if res["failure"] == "people_off_observing":
                return {"action": "run", "basis": "off_observed", "check": None}, res["failure"]
            return self._refused_by(res["failure"]), res["failure"]
        with self._state_lock:
            fresher = self._load()
            self._remember_mode(fresher, res["observing"], self.now())
            self._save(fresher)
        if owner:
            return {"action": "run", "basis": "owner_unchecked", "check": None}, None
        return ({"action": "run", "basis": "observed", "check": None} if res["observing"] else unreadable), None

    def _remember(self, channel: str, sender: Optional[str], answer: dict) -> None:
        with self._state_lock:
            state = self._load()
            at = self.now()
            self._remember_mode(state, answer["observing"], at)
            if sender is not None:
                d = owner_digest(channel, sender)
                if answer["owner"]:
                    state["owners"][d] = at
                else:
                    state["owners"].pop(d, None)
            for d, t in list(state["owners"].items()):
                if not self._fresh(t):
                    del state["owners"][d]
            self._save(state)

    def _channel_of(self, name: str) -> Optional[str]:
        n = js_trim(name).lower()
        if n in PEOPLE_CHANNELS:
            return n
        alias = self.channel_aliases.get(n) if isinstance(self.channel_aliases, dict) else None
        return alias if isinstance(alias, str) and alias in PEOPLE_CHANNELS else None

    def _decide(self, who: dict, tool: str, params: dict) -> tuple[dict, Optional[str], Optional[str], Optional[str]]:
        unreadable = {"action": "refuse", "basis": "unreadable", "check": None, "say": LOCAL_SAY["unreadable"]}
        unreachable = {"action": "refuse", "basis": "unreachable", "check": None, "say": LOCAL_SAY["unavailable"]}
        if who.get("channel") is None:
            if who.get("local") is True and sender_id(who.get("sender")) is None:
                return {"action": "run", "basis": "local", "check": None}, None, None, None
            d, failure = self._cannot_check(who, None)
            return d, None, failure, None
        channel = self._channel_of(who["channel"]) if isinstance(who["channel"], str) else None
        mapped = map_tool_call(self.marks, tool, params)
        operation = mapped["operation"] if mapped["ok"] else None
        if channel is None or not mapped["ok"]:
            d, failure = self._cannot_check(who, channel)
            return d, operation, failure, None
        sender = sender_id(who.get("sender"))
        try:
            request = {
                "who": {"channel": channel, "sender": sender, "owner": who.get("owner") is True},
                "what": {"operation": operation, "fields": mapped["fields"]},
                "key": action_key(operation, mapped["key_parts"]),
                "digest": call_digest(channel, sender, tool, operation, params),
            }
        except (NotCanonical, RecursionError):
            d, failure = self._cannot_check(who, channel)
            return d, operation, failure, None
        if self.now() < self._quiet_until:
            return self._alone(who, channel, unreachable), operation, "cooldown", None
        res = call_check(self._url, self.agent_key, request, self.timeout_ms, self.post)
        if not res["ok"]:
            failure = res["failure"]
            if _is_outage(failure):
                self._quiet_until = self.now() + self.cooldown_ms
                return self._alone(who, channel, unreachable), operation, failure, None
            # People checks off (Founder Mode, switching off, (c)): the relay's word on the mode decides, at once.
            if failure == "people_off_observing":
                return {"action": "run", "basis": "off_observed", "check": None}, operation, failure, None
            if failure == "people_off":
                return {"action": "refuse", "basis": "people_off", "check": None, "say": LOCAL_SAY["unreadable"]}, operation, failure, None
            # An answer that refuses: the key or a kill switch of the owner's refuses; the request itself runs while observing.
            return self._unread(failure), operation, failure, None
        a = res["answer"]
        self._remember(channel, sender, a)
        if a["observing"]:
            return {"action": "run", "basis": "observed", "check": a["check"]}, operation, None, a["outcome"]
        if a["outcome"] == "allow":
            return {"action": "run", "basis": "checked", "check": a["check"]}, operation, None, None
        if a["outcome"] == "deny":
            return {"action": "refuse", "basis": "checked", "check": a["check"], "say": clean_say(a["say"], LOCAL_SAY["unreadable"])}, operation, None, None
        say = LOCAL_SAY["asked"] if a["waits"]["for"] == "owner" else LOCAL_SAY["decides"]
        return {"action": "wait", "basis": "checked", "check": a["check"], "say": say, "until": a["waits"]["until"]}, operation, None, None

    def report(self, check: str, failed: bool, result: Any = None) -> dict:
        """After a tool ran on a decision that named a check: its result to Overtable (Founder Mode, F4). Never raises."""
        try:
            return report_result(self.url, self.agent_key, check, failed, result, self.timeout_ms, self.post)
        except Exception:
            return {"event": "result", "check": check, "status": "failed" if failed else "done", "fields": 0, "kept": False, "failure": "network", "fallback": False}

    def operation_of(self, tool: str, params: Any) -> Optional[str]:
        """The operation a tool call is checked as, or None when it cannot be one. Never raises."""
        try:
            mapped = map_tool_call(self.marks, tool, params if isinstance(params, dict) else {})
            return mapped["operation"] if mapped.get("ok") else None
        except Exception:
            return None

    def action_of(self, tool: str, params: Any) -> Optional[str]:
        """What tells one action from another in the plugin's memory (action_id), or None when the call cannot be read. Never raises, never sent."""
        try:
            params = params if isinstance(params, dict) else {}
            mapped = map_tool_call(self.marks, tool, params)
            return action_id(mapped["operation"], mapped["key_parts"], params) if mapped.get("ok") else None
        except Exception:
            return None

    def call_of(self, tool: str, params: Any) -> Optional[str]:
        """The very call, its tool and every parameter (exact_call_id), or None when it cannot be read. Never raises, never sent."""
        try:
            return exact_call_id(tool, params if isinstance(params, dict) else {})
        except Exception:
            return None

    def confirm(self, who: dict, args: Any, operation: Optional[str], verification: Optional[str], check: Optional[str] = None, ran: Any = False) -> dict:
        """One use of the model's tool confirm_identity (Founder Mode, F5): the channel read through the check's aliases. Never raises."""
        try:
            raw = who.get("channel") if isinstance(who, dict) else None
            channel = self._channel_of(raw) if isinstance(raw, str) else None
            sender = who.get("sender") if isinstance(who, dict) else None
            return confirm_identity(self.url, self.agent_key, {"channel": channel, "sender": sender}, args, operation, verification, self.timeout_ms, self.post, check, ran)
        except Exception:
            return {"say": CONFIRM_SAY["unavailable"], "verification": _KEEP, "log": {"event": "confirm", "step": "send", "said": "unavailable", "failure": "network"}}

    def decide(self, who: dict, tool: str, params: Any) -> dict:
        started = self.now()
        params = params if isinstance(params, dict) else {}
        try:
            d, operation, failure, would = self._decide(who, tool, params)
        except Exception:
            d, operation, failure, would = {"action": "refuse", "basis": "unreadable", "check": None, "say": LOCAL_SAY["unreadable"]}, None, None, None
        try:
            self.log({"event": "decision", "tool": tool, "operation": operation, "action": d["action"], "basis": d["basis"], "check": d["check"], "would": would, "failure": failure, "ms": max(0, int(self.now() - started))})
        except Exception:
            pass
        return d
