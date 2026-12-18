"""Overtable for Hermes.

Before a tool runs for someone who is not the owner, the plugin checks with Overtable, in code at
Hermes's own hooks; the model never decides and never calls the check.

Three hooks, read on 2 December 2026 in NousResearch/hermes-agent at
90f5ed2c426c6eb41f8975d243e4f697033ee760:

- ``pre_tool_call`` (hermes_cli/plugins.py, _get_pre_tool_call_directive_details): gets ``tool_name``,
  ``args``, ``task_id``, ``session_id``, ``tool_call_id``, ``turn_id``, ``conversation_id``, and **no
  sender**. ``{"action": "block", "message"}`` vetoes the tool and the message becomes its result; a
  callback that raises or outlives ``plugins.hook_callback_timeout`` (30 s) blocks.
- ``pre_llm_call`` (agent/turn_context.py, _collect_pre_llm_call_context): once per turn, before the
  loop, with ``session_id``, ``turn_id``, ``platform`` and ``sender_id`` (the agent's ``_user_id``, set
  from the gateway's ``source.user_id`` in gateway/session_execution.py). **This is how the sender
  reaches pre_tool_call**: the plugin records platform and sender under (session_id, turn_id), and
  pre_tool_call reads them back from the same pair. A tool call with no record is a Stranger.
- ``pre_gateway_dispatch`` (gateway/run_inbound_hooks.py): once per inbound message, before auth, with
  ``event.source`` (platform, chat_type, user_id). Errors are swallowed and the message goes through,
  so it is never used to stop anything. It is used for one thing: Hermes caches one agent per session
  (gateway/session_execution.py, _lookup_cached_agent), and in a group session shared by several
  people (``group_sessions_per_user: false``) that agent keeps the first sender's ``_user_id``. When
  the plugin sees a shared session on a platform, it stops believing ``sender_id`` there: every turn
  on that platform is a Stranger's.

After the tool ran, ``post_tool_call`` (tools/calls.py, _emit_post_tool_call_hook: ``tool_name``, ``args``,
``result``, ``tool_call_id``, ``session_id``, ``status`` "ok" or "error"): when the tool ran on a check, the
plugin reports its result to Overtable (Founder Mode, F4), short scalar fields only, so the owner's record
says "Done" and the same call asked again is told the truth. The check is found by (session_id,
tool_call_id), kept by pre_tool_call; a call with no id is not reported.

The report is sent in a background thread, under a short timeout of its own, so post_tool_call returns at
once (review of #684); a report that timed out is never sent again.

One tool for the model, ``confirm_identity`` (Founder Mode, F5; overtable/people_check.py, confirm_identity),
registered with ``ctx.register_tool`` (hermes_cli/plugins_context.py): when Overtable says the person must be
confirmed first, the agent calls it once to have a code mailed to the address on file, then again with the
code the person reads back. Its handler gets ``session_id`` and no sender (tools/calls.py, dispatch_kwargs),
so who writes is the one pre_tool_call found for this very call, from pre_llm_call's record, never the model's.
The method named is the last operation Overtable checked in this session; the code's reference and the key
stay in the plugin. pre_tool_call lets this one tool through unchecked, only when Hermes's registry runs this
plugin's own handler under that name and the call carries exactly its two arguments: it only asks Overtable,
and a check of it would refuse the very stranger it is for. Who wrote is forgotten once the tool has read it.

Local (unchecked): only when Hermes's own ``platform`` for the turn is one the builder lists in
``local_platforms`` (default ``cli``, ``tui``, ``local``) and there is no sender.

The owner: Hermes has no "this sender is the owner" of its own, so the builder lists the owner's
accounts in ``owner_senders``; Overtable still decides, and during an outage only a sender Overtable
confirmed counts.

Settings: ``$OVERTABLE_HOME/hermes.json`` (default ``~/.overtable/hermes.json``), never in Hermes's
config.yaml. The agent key: ``OVERTABLE_AGENT_KEY``, removed from the environment once read, else
``~/.overtable/agent-key`` (0600).

If the plugin cannot start, it does not fail open: it logs why and blocks every tool call that is
not local until it is fixed.
"""

from __future__ import annotations

import json
import logging
import os
import threading
from collections import OrderedDict
from typing import Any, Optional

from . import people_check as pc

logger = logging.getLogger("overtable")

# The group sessions seen shared by several people, kept across restarts (round-3 re-review of #627):
# a turn Hermes replays after a restart never passes pre_gateway_dispatch again.
SHARED_FILE = "people-shared.json"
MAX_SHARED = 10_000
SETTINGS_FILE = "hermes.json"
DEFAULT_URL = "https://app.overtable.dev"
DEFAULT_ALIASES = {"whatsapp_cloud": "whatsapp", "email": "mail", "bluebubbles": "imessage"}
DEFAULT_LOCAL_PLATFORMS = ("cli", "tui", "local")
SETTING_KEYS = ("url", "marks_file", "channel_aliases", "owner_senders", "local_platforms", "timeout_ms")
MAX_TURNS = 10_000
MAX_PENDING_RESULTS = 1_000

# The key read from OVERTABLE_AGENT_KEY by the first load of this module. The variable is removed
# from the environment once read (a tool's child process would inherit it), so a reload of the
# plugin (Hermes's forced rediscovery, a gateway loading plugins per profile) reads it from here.
_KEY_FROM_ENV: Optional[str] = None


def _js_lower(v: Any) -> str:
    return v.strip().lower() if isinstance(v, str) else ""


def read_settings(path: str) -> dict:
    """The plugin's settings file. Missing: defaults. Anything odd raises with the place, never a value."""
    try:
        with open(path, "r", encoding="utf-8") as f:
            raw = json.load(f)
    except FileNotFoundError:
        raw = {}
    except ValueError:
        raise ValueError("%s is not valid JSON." % path) from None
    if not isinstance(raw, dict):
        raise ValueError("%s: an object" % path)
    for k in raw:
        if k not in SETTING_KEYS:
            raise ValueError("%s: %s is not a known setting" % (path, k))
    url = raw.get("url", DEFAULT_URL)
    if not isinstance(url, str) or not url.strip():
        raise ValueError("%s: url is a text" % path)
    marks_file = raw.get("marks_file")
    if marks_file is not None and (not isinstance(marks_file, str) or not marks_file):
        raise ValueError("%s: marks_file is a path" % path)
    aliases = dict(DEFAULT_ALIASES)
    extra = raw.get("channel_aliases", {})
    if not isinstance(extra, dict) or not all(isinstance(v, str) for v in extra.values()):
        raise ValueError("%s: channel_aliases maps names to names" % path)
    aliases.update({k.lower(): v for k, v in extra.items()})
    owners = raw.get("owner_senders", [])
    if not isinstance(owners, list) or not all(isinstance(o, dict) and isinstance(o.get("channel"), str) and isinstance(o.get("id"), (str, int)) and not isinstance(o.get("id"), bool) for o in owners):
        raise ValueError('%s: owner_senders is a list of {"channel", "id"}' % path)
    local = raw.get("local_platforms", list(DEFAULT_LOCAL_PLATFORMS))
    if not isinstance(local, list) or not all(isinstance(p, str) and p for p in local):
        raise ValueError("%s: local_platforms is a list of platform names" % path)
    timeout = raw.get("timeout_ms", pc.DEFAULTS["timeout_ms"])
    if isinstance(timeout, bool) or not isinstance(timeout, int) or not 500 <= timeout <= 10_000:
        raise ValueError("%s: timeout_ms is a whole number of milliseconds, 500 to 10000" % path)
    return {"url": url.strip(), "marks_file": marks_file, "channel_aliases": aliases, "owner_senders": owners, "local_platforms": [p.lower() for p in local], "timeout_ms": timeout}


class OvertablePlugin:
    """The three hooks. Built by ``register``; tests build it with a stub ``post`` and ``env``."""

    def __init__(self, env: Optional[dict] = None, post: Optional[pc.Post] = None, now=None, state_store=None, tool_entry=None) -> None:
        self.env = os.environ if env is None else env
        self.guard: Optional[pc.Guard] = None
        # Empty until the settings are read: a plugin that cannot read them lets no platform through as local.
        self.local_platforms: tuple = ()
        self.owner_keys: set = set()
        self.aliases: dict = dict(DEFAULT_ALIASES)
        self.turns: "OrderedDict[tuple, dict]" = OrderedDict()
        # The checks that wait for their tool's result, by (session_id, tool_call_id).
        self.pending: "OrderedDict[tuple, str]" = OrderedDict()
        # By session: the last call Overtable checked, the one a code is for, {"ran": False, "operation", "check", "action", "call"}; or the
        # one that ran, {"ran": True, "operation", "action", "call", "observed", "turn", "key"}, which no code may lead back to (reviews of #915
        # and #917). "observed": it ran because the agent observes; otherwise on Overtable's word. "call": the very call (Guard.call_of).
        # "turn": Hermes's turn_id. "key": the call's, under which its check waits in self.pending for the tool's result.
        self.last_calls: "OrderedDict[str, dict]" = OrderedDict()
        # By session: how many checks still wait for their answer. A code asked or read back in the same turn waits for them.
        self.checking: dict = {}
        # The uses of confirm_identity still waiting for Overtable, the call they are for, and the call of their session that ran meanwhile.
        self.asking: list = []
        # By session: who wrote the turn that calls confirm_identity.
        self.confirm_who: "OrderedDict[str, dict]" = OrderedDict()
        # By (session, channel, sender): the code that sender last asked for, {"reference", "action", "call", "check", "ran"}. No reference once a
        # call of the session ran observed; "ran", None or that very call's run on Overtable's word since, for the same sender or the owner
        # (second attack review of #917, P5; of #919, F6).
        self.codes: "OrderedDict[tuple, dict]" = OrderedDict()
        # Hermes's own entry for a tool name (tools/registry.py, registry.get_entry): the one dispatch runs.
        self.tool_entry = tool_entry if tool_entry is not None else _registry_entry
        self.registry_warned = False
        self.shared_platforms: set = set()
        self.lock = threading.Lock()
        self.checked = threading.Condition(self.lock)
        self.session_store: Any = None
        self.shared_keys: set = set()
        # True when the kept marks cannot be read: every session is then treated as shared.
        self.shared_unreadable = False
        self.shared_path: Optional[str] = None
        try:
            home = pc.overtable_home(self.env)
            self.shared_path = os.path.join(home, SHARED_FILE)
            self._load_shared()
            settings = read_settings(os.path.join(home, SETTINGS_FILE))
            self.local_platforms = tuple(settings["local_platforms"])
            self.aliases = settings["channel_aliases"]
            global _KEY_FROM_ENV
            if (self.env.get(pc.AGENT_KEY_ENV) or "").strip() == "" and _KEY_FROM_ENV is not None and env is None:
                key = {"key": _KEY_FROM_ENV, "source": "env"}
            else:
                key = pc.load_agent_key(self.env)
            if key["source"] == "env":
                # A process a tool starts inherits the environment: the key leaves it once read.
                self.env.pop(pc.AGENT_KEY_ENV, None)
                if env is None:
                    _KEY_FROM_ENV = key["key"]
            marks = pc.load_marks(settings["marks_file"] or os.path.join(home, "tools.json"))
            self.owner_keys = {(self._channel(o["channel"]) or _js_lower(o["channel"]), pc.js_trim(str(o["id"]))) for o in settings["owner_senders"]}
            kwargs: dict = {}
            if post is not None:
                kwargs["post"] = post
            if now is not None:
                kwargs["now"] = now
            self.guard = pc.Guard(
                url=settings["url"],
                agent_key=key["key"],
                marks=marks,
                channel_aliases=self.aliases,
                timeout_ms=settings["timeout_ms"],
                state_store=state_store if state_store is not None else pc.FileStateStore(os.path.join(home, pc.state_file_name(settings["url"], key["key"]))),
                log=self._log,
                notice=lambda text: logger.warning("overtable: %s", text),
                **kwargs,
            )
        except Exception as e:  # the messages name a path or a setting, never the key
            self.guard = None
            logger.error("overtable: %s Until this is fixed, every request from someone who is not the owner is refused.", e)

    def _load_shared(self) -> None:
        try:
            with open(self.shared_path, "r", encoding="utf-8") as f:  # type: ignore[arg-type]
                raw = json.load(f)
        except FileNotFoundError:
            return
        except Exception:
            raw = None
        ok = isinstance(raw, dict) and all(isinstance(raw.get(k), list) and all(isinstance(x, str) and x for x in raw[k]) for k in ("platforms", "keys"))
        if not ok:
            self.shared_unreadable = True
            logger.warning("overtable: %s cannot be read; every request in a group session is treated as a stranger's until it is removed.", SHARED_FILE)
            return
        self.shared_platforms = set(raw["platforms"][:MAX_SHARED])
        self.shared_keys = set(raw["keys"][:MAX_SHARED])

    def _save_shared(self) -> None:
        """Under self.lock. Written whole, then renamed, readable by the builder only. A file that could
        not be read is never written over: every session stays shared until the builder removes it
        (round-4 review: a write would have kept only the new mark and dropped the flag)."""
        if self.shared_path is None or self.shared_unreadable:
            return
        # A temporary file with a random name, created new and never through a link, then renamed.
        tmp = "%s.tmp-%s" % (self.shared_path, os.urandom(12).hex())
        try:
            fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_EXCL | getattr(os, "O_NOFOLLOW", 0), 0o600)
            with os.fdopen(fd, "w", encoding="utf-8") as f:
                json.dump({"platforms": sorted(self.shared_platforms)[:MAX_SHARED], "keys": sorted(self.shared_keys)[:MAX_SHARED]}, f)
            os.replace(tmp, self.shared_path)
        except Exception:
            try:
                os.unlink(tmp)
            except OSError:
                pass
            logger.warning("overtable: %s could not be written; the shared sessions are kept until Hermes restarts only.", SHARED_FILE)

    @staticmethod
    def _log(line: dict) -> None:
        text = "overtable: " + json.dumps(line)
        if line.get("action") == "run":
            logger.debug(text)
        else:
            logger.info(text)

    def _channel(self, name: Any) -> Optional[str]:
        n = _js_lower(name)
        if n in pc.PEOPLE_CHANNELS:
            return n
        a = self.aliases.get(n)
        return a if a in pc.PEOPLE_CHANNELS else None

    # --- pre_gateway_dispatch: notice sessions shared by several people; never stops anything ---

    def pre_gateway_dispatch(self, event: Any = None, gateway: Any = None, **kwargs: Any) -> None:
        try:
            source = getattr(event, "source", None)
            if source is None:
                return None
            # The gateway's session store, from any message: after a restart with kept marks, the first
            # message of any kind lets sessions be named again (round-4 review).
            any_store = getattr(gateway, "session_store", None)
            if any_store is not None:
                with self.lock:
                    self.session_store = any_store
            # Read before the chat type: a Slack group DM (mpim) is chat_type "dm" with shared_session set.
            shared = getattr(source, "shared_session", False) is True
            if not shared and getattr(source, "chat_type", None) == "dm":
                return None
            if not shared:
                cfg = getattr(gateway, "config", None)
                per_user = getattr(cfg, "thread_sessions_per_user", None) if getattr(source, "thread_id", None) else getattr(cfg, "group_sessions_per_user", None)
                # Unreadable: assume shared, the stricter case.
                shared = per_user is not True
            if shared:
                platform = getattr(source, "platform", None)
                name = getattr(platform, "value", platform)
                name = name.lower() if isinstance(name, str) else ""
                session_key = None
                try:
                    # The gateway's own key for this source (gateway/run.py, _session_key_for_source).
                    k = gateway._session_key_for_source(source)
                    session_key = k if isinstance(k, str) and k else None
                except Exception:
                    session_key = None
                store = getattr(gateway, "session_store", None)
                with self.lock:
                    if store is not None:
                        self.session_store = store
                    if session_key is not None and self.session_store is not None:
                        if session_key not in self.shared_keys:
                            logger.warning("overtable: a group session on %s is shared by several people; Hermes cannot say who wrote each turn there, so every request in that session is treated as a stranger's.", name or "a platform")
                            self.shared_keys.add(session_key)
                            self._save_shared()
                    elif name:
                        # The session cannot be named: the whole platform, the stricter case.
                        if name not in self.shared_platforms:
                            logger.warning("overtable: a group session on %s is shared by several people and cannot be told apart; every request on %s is now treated as a stranger's.", name, name)
                            self.shared_platforms.add(name)
                            self._save_shared()
        except Exception:
            pass
        return None

    # --- pre_llm_call: who wrote this turn, from Hermes ---

    def pre_llm_call(self, session_id: Any = None, turn_id: Any = None, platform: Any = None, sender_id: Any = None, **kwargs: Any) -> None:
        try:
            if not isinstance(session_id, str) or not session_id or not isinstance(turn_id, str) or not turn_id:
                return None
            record = {"platform": _js_lower(platform), "sender": sender_id if isinstance(sender_id, str) and sender_id else None}
            with self.lock:
                self.turns[(session_id, turn_id)] = record
                self.turns.move_to_end((session_id, turn_id))
                while len(self.turns) > MAX_TURNS:
                    self.turns.popitem(last=False)
        except Exception:
            pass
        return None  # never adds context, never blocks a turn

    def who(self, session_id: Any, turn_id: Any) -> dict:
        with self.lock:
            record = self.turns.get((session_id, turn_id)) if isinstance(session_id, str) and isinstance(turn_id, str) else None
            shared = record is not None and (self.shared_unreadable or record["platform"] in self.shared_platforms)
            store, any_shared_key = self.session_store, bool(self.shared_keys)
        if record is not None and not shared and any_shared_key:
            shared = self._in_shared_session(store, session_id)
        if record is None:
            return {"channel": None, "sender": None, "owner": False}
        platform, sender = record["platform"], record["sender"]
        if sender is None and platform in self.local_platforms:
            return {"channel": None, "sender": None, "owner": False, "local": True}
        if shared:
            sender = None
        channel = self._channel(platform)
        owner = channel is not None and sender is not None and (channel, pc.js_trim(sender)) in self.owner_keys
        return {"channel": platform or None, "sender": sender, "owner": owner}

    def _in_shared_session(self, store: Any, session_id: str) -> bool:
        """True when this session is one marked shared, or cannot be looked up (the stricter case)."""
        try:
            entry = store.lookup_by_session_id(session_id) if store is not None else None
            key = getattr(entry, "session_key", None) if entry is not None else None
        except Exception:
            return True
        if not isinstance(key, str) or not key:
            # A session the store cannot name: the stricter case.
            return True
        with self.lock:
            return key in self.shared_keys

    # --- pre_tool_call: the check ---

    @staticmethod
    def _keep(store: "OrderedDict", key: Any, value: Any) -> None:
        """Under self.lock: puts a key last, the oldest going first past MAX_PENDING_RESULTS."""
        store.pop(key, None)
        store[key] = value
        while len(store) > MAX_PENDING_RESULTS:
            store.popitem(last=False)

    @staticmethod
    def _other_turn(a: Any, b: Any) -> bool:
        """True only when both turns are known and differ."""
        return isinstance(a, str) and isinstance(b, str) and a != b

    def _unreported(self, ran: dict, turn: Any) -> bool:
        """Allowed in an earlier turn, with no result since: it may never have started (attack review of #919, F3)."""
        return self._other_turn(ran["turn"], turn) and ran["key"] in self.pending

    def _remember_call(self, sid: str, d: dict, who: dict, named: dict, turn: Any, key: Optional[tuple]) -> None:
        """Under self.lock: what this call leaves for confirm_identity. named: its operation, action and very call."""
        operation, action, call = named["operation"], named["action"], named["call"]
        last = self.last_calls.get(sid)
        if pc.ran_observing(d):
            ran = dict(named, ran=True, observed=True, turn=turn, key=key)
            self._keep(self.last_calls, sid, ran)
            for a in self.asking:
                if a["sid"] == sid:
                    a["ran"] = ran
            for slot, code in self.codes.items():
                if slot[0] == sid:
                    code["reference"] = None
        elif d["action"] == "run":
            # It ran on Overtable's word (approved by the owner, allowed by a rule, at once or on a later try): a code asked for this
            # very call no longer leads back to it. Another call's code is untouched (P5), and so is someone else's in a shared
            # session; the owner's call counts for everyone, as does one whose sender is not known (F6).
            ran = dict(named, ran=True, observed=False, turn=turn, key=key)
            everyone = who.get("owner") or who.get("sender") is None
            if call is not None:
                for slot, code in self.codes.items():
                    if slot[0] == sid and code["call"] == call and (everyone or who["sender"] == slot[2]):
                        code["ran"] = ran
                for a in self.asking:
                    if a["sid"] == sid and a["call"] == call and (everyone or who["sender"] == a["sender"]):
                        a["ran"] = ran
            # A call that ran observed before still must not be made again; a refused call of another kind stays the one to confirm.
            if last is None or (not last["observed"] if last["ran"] else call is not None and last["call"] == call):
                self._keep(self.last_calls, sid, ran)
        elif d.get("check") and operation is not None:
            self._keep(self.last_calls, sid, {"ran": False, "operation": operation, "check": d["check"], "action": action, "call": call})
        elif last is not None and last["ran"]:
            # Refused with no check (a refused key, an outage): the last call did not run, and there is none to confirm.
            del self.last_calls[sid]

    def _settled(self, sid: Optional[str]) -> bool:
        """Under self.lock: waits for the session's checks of the same turn. False when they take longer than a check can."""
        return self.checked.wait_for(lambda: not self.checking.get(sid), timeout=2 * self.guard.timeout_ms / 1000 + 1)

    def pre_tool_call(self, tool_name: Any = None, args: Any = None, session_id: Any = None, turn_id: Any = None, **kwargs: Any) -> Optional[dict]:
        who = self.who(session_id, turn_id)
        if tool_name == pc.CONFIRM_TOOL and self._own_tool() and pc.own_tool_args(args) is not None:
            # The plugin's own tool: it only asks Overtable, with who Hermes says wrote this turn. Unchecked only when
            # Hermes runs this plugin's own handler under that exact name, with exactly its two arguments (attack
            # review of #686); a tool of another plugin under the name, or any other shape, is checked like any tool.
            if isinstance(session_id, str) and session_id:
                with self.lock:
                    self._keep(self.confirm_who, session_id, dict(who, turn=turn_id))
            return None
        if self.guard is None:
            return None if who.get("local") else {"action": "block", "message": pc.LOCAL_SAY["unavailable"]}
        tool = tool_name if isinstance(tool_name, str) else ""
        params = args if isinstance(args, dict) else {}
        if isinstance(session_id, str) and session_id:
            named = {"operation": self.guard.operation_of(tool, params), "action": self.guard.action_of(tool, params), "call": self.guard.call_of(tool, params)}
            call_id = kwargs.get("tool_call_id")
            call_key = (session_id, call_id) if isinstance(call_id, str) and call_id else None
            with self.lock:
                self.checking[session_id] = self.checking.get(session_id, 0) + 1
            d = None
            try:
                d = self.guard.decide(who, tool, params)
            finally:
                with self.lock:
                    # A call that only bore the tool's name names nothing a person asked for.
                    if d is not None and named["operation"] != pc.CONFIRM_TOOL:
                        self._remember_call(session_id, d, who, named, turn_id, call_key)
                    self.checking[session_id] -= 1
                    if self.checking[session_id] == 0:
                        del self.checking[session_id]
                    self.checked.notify_all()
        else:
            d = self.guard.decide(who, tool, params)
        if d["action"] == "run":
            call_id = kwargs.get("tool_call_id")
            if d.get("check") and isinstance(call_id, str) and call_id:
                key = (str(session_id or ""), call_id)
                with self.lock:
                    self.pending.pop(key, None)
                    self.pending[key] = d["check"]
                    while len(self.pending) > MAX_PENDING_RESULTS:
                        self.pending.popitem(last=False)
            return None
        return {"action": "block", "message": d["say"]}

    # --- post_tool_call: the tool's result ---

    def post_tool_call(self, tool_name: Any = None, args: Any = None, result: Any = None, session_id: Any = None, tool_call_id: Any = None, status: Any = None, **kwargs: Any) -> None:
        if self.guard is None or not isinstance(tool_call_id, str) or not tool_call_id:
            return None
        with self.lock:
            check = self.pending.pop((str(session_id or ""), tool_call_id), None)
        if check is None:
            return None
        guard = self.guard

        def send() -> None:
            line = guard.report(check, status == "error", result)
            (logger.debug if line["kept"] else logger.info)("overtable: %s", json.dumps(line))

        # In the background: the hook returns at once, whatever the relay does (review of #684).
        self.background(send)
        return None

    def _own_tool(self) -> bool:
        """True when the handler Hermes runs for confirm_identity is this plugin's own; never on doubt."""
        try:
            entry = self.tool_entry(pc.CONFIRM_TOOL)
        except Exception:
            entry = None
        if entry is None:
            # Said once (review of #686): without Hermes's registry, confirm_identity is checked like any tool and never confirms anyone.
            if not self.registry_warned:
                self.registry_warned = True
                logger.warning("overtable: Hermes's tool registry cannot be read, so confirm_identity cannot work here; people cannot be confirmed by code until it can.")
            return False
        handler = getattr(entry, "handler", None)
        return getattr(handler, "__self__", None) is self and getattr(handler, "__func__", None) is OvertablePlugin.confirm_identity

    @staticmethod
    def background(work) -> None:
        threading.Thread(target=work, name="overtable-result", daemon=True).start()

    # --- confirm_identity: the model's one tool ---

    def confirm_identity(self, args: Any = None, session_id: Any = None, **kwargs: Any) -> str:
        if self.guard is None:
            return pc.CONFIRM_SAY["unavailable"]
        sid = session_id if isinstance(session_id, str) and session_id else None
        with self.lock:
            # Read once and forgotten: who wrote is held only from pre_tool_call to this call (attack review of #686).
            who = self.confirm_who.pop(sid, None) if sid is not None else None
        who = who or {"channel": None, "sender": None}
        channel, sender, turn = who.get("channel"), who.get("sender"), who.get("turn")
        slot = (sid, channel, sender) if sid is not None and channel and sender else None

        reading = pc.code_text(args.get("code") if isinstance(args, dict) else None) is not None

        def once(last: dict) -> dict:
            # The call the code is for: the one it was asked for, or the refused one it is being asked for. None: the last call itself.
            wanted = code if reading else (asked if asked.get("ran") is False else None)
            ran: Any = False
            if last.get("ran") is True and last["observed"]:
                ran = True if wanted is None or (wanted["action"] is not None and wanted["action"] == last["action"]) else "other"
            elif reading and code is not None and code["ran"] is not None:
                # The very call this code is for ran on Overtable's word since (P5): it is never confirmed. It is said to have run
                # only when the code was asked for a refused call (else the person may have wanted something not tried yet, L2), when the
                # last call is not a refused one, and not when its result never came (attack reviews of #919, F1 and F3).
                ran = True if code["check"] is not None and last.get("ran") is True and not self._unreported(code["ran"], turn) else "other"
            elif not reading and last.get("ran") is True:
                # A code is asked: only a call that ran while its code was being asked is said to have run. After one that ran before, the person may want something else (F2, L2).
                ran = meanwhile["ran"] is not None
            # Read back, a code is for its own call, whatever ran or was refused since.
            check = last["check"] if last.get("ran") is False else code["check"] if reading and code is not None else None
            return self.guard.confirm({"channel": channel, "sender": sender}, args, last.get("operation"), code["reference"] if code else None, check, ran)

        with self.lock:
            if not self._settled(sid):
                return pc.CONFIRM_SAY["unavailable"]
            asked = self.last_calls.get(sid) or {}
            code = dict(self.codes[slot]) if slot in self.codes else None
            meanwhile: dict = {"sid": sid, "sender": sender, "call": ((code or {}) if reading else asked).get("call"), "ran": None}
            self.asking.append(meanwhile)
        r = once(asked)
        with self.lock:
            # When this wait runs out, the answer Overtable gave still stands: a confirmed code is not said to have failed.
            self._settled(sid)
            self.asking[:] = [a for a in self.asking if a is not meanwhile]
            late = meanwhile["ran"]
            if late is not None and reading and not late["observed"]:
                code["ran"] = late
                late = self.last_calls.get(sid) or {}
            if late is not None:
                # A call of the same turn ran observed, or this very call ran, while Overtable answered: this code is for nothing. No request: the answer is known here.
                r = once(late)
            if slot is not None and r["verification"] is not pc._KEEP:
                if r["verification"] is None:
                    self.codes.pop(slot, None)
                else:
                    self._keep(self.codes, slot, {"reference": r["verification"], "action": asked.get("action"), "call": asked.get("call"), "check": asked.get("check"), "ran": None})
        logger.info("overtable: %s", json.dumps(r["log"]))
        return r["say"]


def _registry_entry(name: str) -> Any:
    """Hermes's entry for a tool name, as dispatch reads it; None when it cannot be read (then nothing goes unchecked)."""
    try:
        from tools.registry import registry  # type: ignore[import-not-found]
    except Exception:
        return None
    return registry.get_entry(name)


def register(ctx: Any) -> None:
    """Hermes calls this once when the plugin is enabled."""
    try:
        plugin = OvertablePlugin()
    except Exception as e:  # never load without a check: block what is not local
        logger.error("overtable: the plugin could not start (%s). Every tool call is refused until this is fixed.", type(e).__name__)
        ctx.register_hook("pre_tool_call", lambda **kwargs: {"action": "block", "message": pc.LOCAL_SAY["unavailable"]})
        return
    ctx.register_hook("pre_gateway_dispatch", plugin.pre_gateway_dispatch)
    ctx.register_hook("pre_llm_call", plugin.pre_llm_call)
    ctx.register_hook("pre_tool_call", plugin.pre_tool_call)
    ctx.register_hook("post_tool_call", plugin.post_tool_call)
    # A Hermes without tools for plugins keeps the check; only the confirmation by code is missing.
    try:
        ctx.register_tool(
            name=pc.CONFIRM_TOOL,
            toolset="overtable",
            schema={"name": pc.CONFIRM_TOOL, "description": pc.CONFIRM_DESCRIPTION, "parameters": pc.CONFIRM_SCHEMA},
            handler=plugin.confirm_identity,
            description=pc.CONFIRM_DESCRIPTION,
        )
    except Exception as e:
        logger.warning("overtable: the tool confirm_identity could not be added (%s); people cannot be confirmed by code here.", type(e).__name__)
