"""The Hermes plugin in a stub of Hermes: register(ctx) and the hooks' own kwargs (tests/fixtures).

No Hermes process, no model, no network: the relay is a stub ``post``. The stub resolves
pre_tool_call returns as hermes_cli/plugins.py does: a block needs a message, which becomes the tool's
result; a callback that raises blocks.
"""

import copy
import functools
import json
import os
import shutil
import stat
import tempfile
import threading
import time
import unittest
from types import SimpleNamespace
from unittest import mock

import overtable
from overtable import people_check as pc

KEY = "ot_agent_key_secret_value_123"
MARKS = {"refund_order": {"operation": "money.refund", "fields": {"amount": "amount", "currency": "currency"}, "key": ["order.id"]}}
with open(os.path.join(os.path.dirname(__file__), "fixtures", "turns.json"), encoding="utf-8") as _f:
    FIX = json.load(_f)


def answer(**over):
    body = {"check": "chk_1", "outcome": "allow", "say": "", "waits": None, "owner": False, "observing": False}
    body.update(over)
    return {"status": 200, "body": body}


class Relay:
    def __init__(self, replies):
        self.replies = list(replies)
        self.sent = []

    def post(self, url, headers, body, timeout_s):
        self.sent.append({"url": url, "auth": headers.get("authorization"), "body": json.loads(body.decode("utf-8")) if body is not None else None, "timeout": timeout_s})
        r = self.replies.pop(0) if self.replies else "network"
        if r == "network":
            raise OSError("ECONNREFUSED")
        return r["status"], json.dumps(r["body"]).encode("utf-8")


class Hermes:
    """register(ctx) and the pre_tool_call directive rules of hermes_cli/plugins.py."""

    def __init__(self, plugin):
        self.hooks = {}
        ctx = SimpleNamespace(register_hook=lambda name, fn: self.hooks.setdefault(name, []).append(fn))
        for name in ("pre_gateway_dispatch", "pre_llm_call", "pre_tool_call", "post_tool_call"):
            ctx.register_hook(name, getattr(plugin, name))

    def after(self, kwargs):
        """post_tool_call, as tools/calls.py _emit_post_tool_call_hook invokes it: an observer, its errors swallowed."""
        for fn in self.hooks["post_tool_call"]:
            fn(**copy.deepcopy(kwargs))

    def dispatch(self, source, group_sessions_per_user=True, sessions=None):
        """sessions: {session_key: session_id} as the gateway's store holds them; None: a gateway without them."""
        src = SimpleNamespace(**{**source, "platform": SimpleNamespace(value=source["platform"])})
        gateway = SimpleNamespace(config=SimpleNamespace(group_sessions_per_user=group_sessions_per_user, thread_sessions_per_user=False))
        if sessions is not None:
            gateway._session_key_for_source = lambda s: "agent:main:%s:%s:%s%s" % (s.platform.value, s.chat_type, s.chat_id, (":" + s.thread_id) if s.thread_id else "")
            by_id = {v: SimpleNamespace(session_key=k, session_id=v) for k, v in sessions.items()}
            gateway.session_store = SimpleNamespace(lookup_by_session_id=lambda sid: by_id.get(sid))
        for fn in self.hooks["pre_gateway_dispatch"]:
            fn(event=SimpleNamespace(source=src, text="hi"), gateway=gateway, session_store=None)

    def turn(self, kwargs):
        return [fn(**copy.deepcopy(kwargs)) for fn in self.hooks["pre_llm_call"]]

    def tool(self, kwargs):
        for fn in self.hooks["pre_tool_call"]:
            try:
                r = fn(**copy.deepcopy(kwargs))
            except Exception as e:
                return {"blocked": True, "message": "hook failed: %s" % e}
            if isinstance(r, dict) and r.get("action") == "block" and r.get("message"):
                return {"blocked": True, "message": r["message"]}
        return {"blocked": False}


class Base(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)

    def home(self, key=KEY, mode=0o600, marks=MARKS, settings=None):
        d = tempfile.mkdtemp(dir=self.tmp.name)
        if key is not None:
            p = os.path.join(d, "agent-key")
            with open(p, "w") as f:
                f.write(key + "\n")
            os.chmod(p, mode)
        with open(os.path.join(d, "tools.json"), "w") as f:
            json.dump(marks, f)
        if settings is not None:
            with open(os.path.join(d, "hermes.json"), "w") as f:
                json.dump(settings, f)
        return d

    def setup(self, replies, env=None, **home):
        relay = Relay(replies)
        env = env if env is not None else {"OVERTABLE_HOME": self.home(**home)}
        with self.assertLogs("overtable", level="DEBUG") as logs:
            plugin = overtable.OvertablePlugin(env=env, post=relay.post, state_store=pc.MemoryStateStore())
            overtable.logger.debug("start")
        # The report runs where the test can see it; the plugin's own runs in a thread (OnlyInTheBackground below).
        plugin.background = lambda work: work()
        # Hermes's registry, as dispatch reads it: this plugin's own handler for confirm_identity.
        plugin.tool_entry = lambda name: SimpleNamespace(handler=plugin.confirm_identity) if name == pc.CONFIRM_TOOL else None
        self.start_logs = logs.output
        return Hermes(plugin), relay, plugin


class WhoAsks(Base):
    def test_register_hooks_the_four_and_one_tool(self):
        names, tools = [], []
        with mock.patch.dict(os.environ, {"OVERTABLE_HOME": self.home(key=None)}, clear=False), self.assertLogs("overtable", level="ERROR"):
            overtable.register(SimpleNamespace(register_hook=lambda name, fn: names.append(name), register_tool=lambda **kw: tools.append(kw)))
        self.assertEqual(names, ["pre_gateway_dispatch", "pre_llm_call", "pre_tool_call", "post_tool_call"])
        self.assertEqual([t["name"] for t in tools], ["confirm_identity"])
        self.assertEqual(tools[0]["toolset"], "overtable")
        self.assertEqual(tools[0]["schema"], {"name": "confirm_identity", "description": pc.CONFIRM_DESCRIPTION, "parameters": pc.CONFIRM_SCHEMA})
        # A Hermes with no tools for plugins still gets the four hooks.
        names.clear()
        with mock.patch.dict(os.environ, {"OVERTABLE_HOME": self.home(key=None)}, clear=False), self.assertLogs("overtable", level="WARNING"):
            overtable.register(SimpleNamespace(register_hook=lambda name, fn: names.append(name)))
        self.assertEqual(len(names), 4)

    def test_the_sender_reaches_pre_tool_call_through_the_turn(self):
        h, relay, _ = self.setup([answer(outcome="deny", say="Refused. This cannot be done here.")])
        f = FIX["telegram_stranger_refund"]
        self.assertEqual(h.turn(f["pre_llm_call"]), [None])
        self.assertEqual(h.tool(f["pre_tool_call"]), {"blocked": True, "message": "Refused. This cannot be done here."})
        sent = relay.sent[0]
        self.assertEqual(sent["url"], "https://app.overtable.dev/v1/people/check")
        self.assertEqual(sent["auth"], "Bearer " + KEY)
        self.assertEqual(sent["body"]["who"], {"channel": "telegram", "sender": "48213377", "owner": False})
        self.assertEqual(sent["body"]["what"], {"operation": "money.refund", "fields": {"amount": "500", "currency": "EUR"}})
        self.assertNotIn("owner said", json.dumps(sent["body"]))
        self.assertLessEqual(sent["timeout"], 3.0)

    def test_a_tool_call_with_no_turn_record_is_a_stranger_and_refused(self):
        h, relay, _ = self.setup([])
        self.assertEqual(h.tool(FIX["subagent_no_turn"]["pre_tool_call"]), {"blocked": True, "message": pc.LOCAL_SAY["unreadable"]})
        self.assertEqual(relay.sent, [])

    def test_local_only_on_hermes_platform_and_no_sender(self):
        h, relay, _ = self.setup([])
        f = FIX["cli_local"]
        h.turn(f["pre_llm_call"])
        self.assertEqual(h.tool(f["pre_tool_call"]), {"blocked": False})
        self.assertEqual(relay.sent, [])
        # The same platform with a sender is not local.
        h.turn({**f["pre_llm_call"], "turn_id": "turn-2", "sender_id": "999"})
        self.assertTrue(h.tool({**f["pre_tool_call"], "turn_id": "turn-2"})["blocked"])

    def test_the_owner_is_the_builders_list_and_overtable_decides(self):
        h, relay, _ = self.setup([answer(owner=True)], settings={"owner_senders": [{"channel": "telegram", "id": "11223344"}]})
        f = FIX["telegram_owner_search"]
        h.turn(f["pre_llm_call"])
        self.assertEqual(h.tool(f["pre_tool_call"]), {"blocked": False})
        self.assertEqual(relay.sent[0]["body"]["who"], {"channel": "telegram", "sender": "11223344", "owner": True})

    def test_a_shared_group_session_makes_every_sender_on_that_platform_a_stranger(self):
        h, relay, _ = self.setup([answer(), answer()], settings={"owner_senders": [{"channel": "telegram", "id": "11223344"}]})
        f = FIX["telegram_owner_search"]
        h.turn(f["pre_llm_call"])
        h.tool(f["pre_tool_call"])
        self.assertEqual(relay.sent[0]["body"]["who"]["sender"], "11223344")
        with self.assertLogs("overtable", level="WARNING") as logs:
            h.dispatch(FIX["group_message"]["source"], group_sessions_per_user=False)
        self.assertNotIn("48213377", "\n".join(logs.output))
        h.tool(f["pre_tool_call"])
        self.assertEqual(relay.sent[1]["body"]["who"], {"channel": "telegram", "sender": None, "owner": False})

    def test_a_shared_thread_makes_only_its_own_session_a_strangers(self):
        h, relay, _ = self.setup([answer(), answer(), answer()], settings={"owner_senders": [{"channel": "telegram", "id": "11223344"}]})
        thread = {**FIX["group_message"]["source"], "thread_id": "77"}
        shared_id = "20261202_110000_shared"
        sessions = {"agent:main:telegram:group:-100123:77": shared_id, "agent:main:telegram:dm:11223344": FIX["telegram_owner_search"]["pre_llm_call"]["session_id"]}
        with self.assertLogs("overtable", level="WARNING"):
            h.dispatch(thread, group_sessions_per_user=True, sessions=sessions)
        # The owner's DM keeps its sender.
        o = FIX["telegram_owner_search"]
        h.turn(o["pre_llm_call"])
        h.tool(o["pre_tool_call"])
        self.assertEqual(relay.sent[0]["body"]["who"], {"channel": "telegram", "sender": "11223344", "owner": True})
        # A turn in the shared thread, even one Hermes credits to the owner, is a stranger's.
        h.turn({**o["pre_llm_call"], "session_id": shared_id})
        h.tool({**o["pre_tool_call"], "session_id": shared_id})
        self.assertEqual(relay.sent[1]["body"]["who"], {"channel": "telegram", "sender": None, "owner": False})
        # A session the store cannot name, while a shared one exists: the stricter case.
        h.turn({**o["pre_llm_call"], "session_id": "unknown_session"})
        h.tool({**o["pre_tool_call"], "session_id": "unknown_session"})
        self.assertEqual(relay.sent[2]["body"]["who"]["sender"], None)

    def test_a_per_user_group_or_a_dm_changes_nothing(self):
        h, _, plugin = self.setup([])
        h.dispatch(FIX["group_message"]["source"], group_sessions_per_user=True)
        h.dispatch({**FIX["group_message"]["source"], "chat_type": "dm"}, group_sessions_per_user=False)
        self.assertEqual(plugin.shared_platforms, set())
        # Unreadable gateway settings count as shared.
        with self.assertLogs("overtable", level="WARNING"):
            plugin.pre_gateway_dispatch(event=SimpleNamespace(source=SimpleNamespace(platform=SimpleNamespace(value="discord"), chat_type="group", thread_id=None)), gateway=None)
        self.assertEqual(plugin.shared_platforms, {"discord"})

    def test_a_slack_group_dm_is_shared_though_hermes_calls_it_a_dm(self):
        h, relay, plugin = self.setup([answer()], settings={"owner_senders": [{"channel": "slack", "id": "U0OWNER"}]})
        mpim = {"platform": "slack", "chat_id": "G0MPIM", "chat_type": "dm", "user_id": "U0STRANGER", "thread_id": None, "shared_session": True}
        sessions = {"agent:main:slack:dm:G0MPIM": "20261202_120000_mpim"}
        with self.assertLogs("overtable", level="WARNING"):
            h.dispatch(mpim, group_sessions_per_user=True, sessions=sessions)
        self.assertEqual(plugin.shared_keys, {"agent:main:slack:dm:G0MPIM"})
        # Kept across a restart (round-3 re-review): a new plugin on the same home reads the marks back,
        # and until the gateway's session store is known again, every session counts as shared.
        again = overtable.OvertablePlugin(env=dict(plugin.env), state_store=pc.MemoryStateStore())
        self.assertEqual(again.shared_keys, {"agent:main:slack:dm:G0MPIM"})
        again.pre_llm_call(session_id="20261202_120000_mpim", turn_id="t1", platform="slack", sender_id="U0OWNER")
        self.assertIsNone(again.who("20261202_120000_mpim", "t1")["sender"])
        self.assertTrue(again._in_shared_session(None, "any"))
        with open(again.shared_path, "w") as f:
            f.write("not json")
        with self.assertLogs("overtable", level="WARNING"):
            broken = overtable.OvertablePlugin(env=dict(plugin.env), state_store=pc.MemoryStateStore())
        self.assertTrue(broken.shared_unreadable)
        # A turn there that Hermes credits to the owner is a stranger's.
        o = FIX["telegram_owner_search"]
        turn = {**o["pre_llm_call"], "session_id": "20261202_120000_mpim", "platform": "slack", "sender_id": "U0OWNER"}
        h.turn(turn)
        h.tool({**o["pre_tool_call"], "session_id": "20261202_120000_mpim"})
        self.assertEqual(relay.sent[0]["body"]["who"], {"channel": "slack", "sender": None, "owner": False})

    def test_settings_that_cannot_be_read_let_no_platform_through_as_local(self):
        home = self.home()
        with open(os.path.join(home, "hermes.json"), "w") as f:
            f.write("{not json")
        relay = Relay([])
        with self.assertLogs("overtable", level="ERROR"):
            plugin = overtable.OvertablePlugin(env={"OVERTABLE_HOME": home}, post=relay.post, state_store=pc.MemoryStateStore())
        self.assertEqual(plugin.local_platforms, ())
        h = Hermes(plugin)
        c = FIX["cli_local"]
        h.turn(c["pre_llm_call"])
        self.assertEqual(h.tool(c["pre_tool_call"]), {"blocked": True, "message": pc.LOCAL_SAY["unavailable"]})
        self.assertEqual(relay.sent, [])

    def test_waits_with_the_right_sentence(self):
        until = "2026-12-02T15:00:00.000Z"
        h, _, _ = self.setup([answer(outcome="escalate", waits={"for": "owner", "until": until}), answer(outcome="escalate", waits={"for": "member:x", "until": until})])
        f = FIX["telegram_stranger_refund"]
        h.turn(f["pre_llm_call"])
        self.assertEqual(h.tool(f["pre_tool_call"])["message"], pc.LOCAL_SAY["asked"])
        self.assertEqual(h.tool(f["pre_tool_call"])["message"], pc.LOCAL_SAY["decides"])


KEPT = {"status": 200, "body": {"check": "chk_1", "status": "done", "at": "2026-12-06T10:00:00.000Z", "shown": "Done"}}
RESULT = "https://app.overtable.dev/v1/people/check/result"


def after_of(f, **over):
    pre = f["pre_tool_call"]
    kw = {"tool_name": pre["tool_name"], "args": pre["args"], "result": None, "task_id": pre["task_id"], "session_id": pre["session_id"], "tool_call_id": pre["tool_call_id"], "turn_id": pre["turn_id"], "duration_ms": 12, "status": "ok", "error_type": None, "error_message": None, "middleware_trace": []}
    kw.update(over)
    return kw


class ToolResult(Base):
    """Founder Mode, F4: after the tool ran on a check, its result goes to Overtable, short scalar fields only."""

    def run_allowed(self, replies):
        h, relay, _ = self.setup([answer()] + replies)
        f = FIX["telegram_stranger_refund"]
        h.turn(f["pre_llm_call"])
        self.assertEqual(h.tool(f["pre_tool_call"]), {"blocked": False})
        return h, relay, f

    def test_done_with_short_scalar_fields_only_once(self):
        h, relay, f = self.run_allowed([KEPT])
        with self.assertLogs("overtable", level="DEBUG"):
            h.after(after_of(f, result=json.dumps({"done": True, "refund": "rf_77", "amount": 500, "nested": {"id": "x"}, "list": [1], "long": "y" * 201, "bad key": 1})))
        self.assertEqual([s["url"] for s in relay.sent], ["https://app.overtable.dev/v1/people/check", RESULT])
        self.assertEqual(relay.sent[1]["body"], {"check": "chk_1", "status": "done", "result": {"done": True, "refund": "rf_77", "amount": 500}})
        self.assertEqual(relay.sent[1]["auth"], "Bearer " + KEY)
        h.after(after_of(f, result="{}"))
        self.assertEqual(len(relay.sent), 2)

    def test_an_error_is_reported_failed_with_nothing_else(self):
        h, relay, f = self.run_allowed([KEPT])
        with self.assertLogs("overtable", level="DEBUG"):
            h.after(after_of(f, result=json.dumps({"error": "card declined"}), status="error"))
        self.assertEqual(relay.sent[1]["body"], {"check": "chk_1", "status": "failed"})

    def test_a_400_is_reported_once_more_with_no_field(self):
        h, relay, f = self.run_allowed([{"status": 400, "body": {}}, KEPT])
        with self.assertLogs("overtable", level="DEBUG") as logs:
            h.after(after_of(f, result={"refund": "rf_77"}))
        self.assertEqual([s["body"] for s in relay.sent[1:]], [{"check": "chk_1", "status": "done", "result": {"refund": "rf_77"}}, {"check": "chk_1", "status": "done", "result": {}}])
        self.assertIn('"fallback": true', "\n".join(logs.output))
        self.assertNotIn(KEY, "\n".join(logs.output))

    def test_nothing_for_a_blocked_call_another_id_or_a_500_twice(self):
        h, relay, _ = self.setup([answer(outcome="deny", say="Refused."), answer(), {"status": 500, "body": {}}])
        f = FIX["telegram_stranger_refund"]
        h.turn(f["pre_llm_call"])
        self.assertTrue(h.tool(f["pre_tool_call"])["blocked"])
        h.after(after_of(f, result={"done": True}))
        self.assertEqual(len(relay.sent), 1)
        h.tool(f["pre_tool_call"])
        h.after(after_of(f, tool_call_id="call_99", result={"done": True}))
        self.assertEqual(len(relay.sent), 2)
        with self.assertLogs("overtable", level="INFO"):
            h.after(after_of(f, result={"done": True}))
        self.assertEqual([s["url"] == RESULT for s in relay.sent], [False, False, True])


class WhenItCannotStart(Base):
    def test_never_fails_open_and_never_logs_the_key(self):
        cases = [
            # (the home, why it cannot start, whether a local run still runs: only when the settings were read)
            ({"key": None}, "No agent key", True),
            ({"mode": 0o644}, "chmod 600", True),
            ({"marks": {"refund_order": {"operation": 5}}}, "marks", True),
            ({"settings": {"url": "http://relay.example"}}, "https", True),
            ({"settings": {"agent_key": KEY}}, "not a known setting", False),
        ]
        for home, why, local_runs in cases:
            with self.subTest(why=why):
                relay = Relay([])
                with self.assertLogs("overtable", level="ERROR") as logs:
                    plugin = overtable.OvertablePlugin(env={"OVERTABLE_HOME": self.home(**home)}, post=relay.post, state_store=pc.MemoryStateStore())
                h = Hermes(plugin)
                for name in ("telegram_stranger_refund", "telegram_owner_search"):
                    h.turn(FIX[name]["pre_llm_call"])
                    self.assertEqual(h.tool(FIX[name]["pre_tool_call"]), {"blocked": True, "message": pc.LOCAL_SAY["unavailable"]})
                h.turn(FIX["cli_local"]["pre_llm_call"])
                self.assertEqual(h.tool(FIX["cli_local"]["pre_tool_call"])["blocked"], not local_runs)
                self.assertEqual(relay.sent, [])
                text = "\n".join(logs.output)
                self.assertIn(why, text)
                self.assertNotIn(KEY, text)

    def test_a_key_from_the_environment_leaves_it(self):
        env = {"OVERTABLE_HOME": self.home(key=None), "OVERTABLE_AGENT_KEY": "ot_from_env_999"}
        h, relay, _ = self.setup([answer()], env=env)
        self.assertNotIn("OVERTABLE_AGENT_KEY", env)
        f = FIX["telegram_stranger_refund"]
        h.turn(f["pre_llm_call"])
        h.tool(f["pre_tool_call"])
        self.assertEqual(relay.sent[0]["auth"], "Bearer ot_from_env_999")

    def test_a_reload_keeps_the_key_read_from_the_environment(self):
        home = self.home(key=None)
        with mock.patch.dict(os.environ, {"OVERTABLE_HOME": home, "OVERTABLE_AGENT_KEY": "ot_from_env_reload"}), mock.patch.object(overtable, "_KEY_FROM_ENV", None):
            first = overtable.OvertablePlugin(state_store=pc.MemoryStateStore())
            self.assertNotIn("OVERTABLE_AGENT_KEY", os.environ)
            second = overtable.OvertablePlugin(state_store=pc.MemoryStateStore())
        self.assertIsNotNone(first.guard)
        self.assertIsNotNone(second.guard)
        self.assertEqual(second.guard.agent_key, "ot_from_env_reload")

    def test_register_never_loads_without_a_check(self):
        hooks = {}
        with mock.patch.object(overtable, "OvertablePlugin", side_effect=RuntimeError("boom")), self.assertLogs("overtable", level="ERROR"):
            overtable.register(SimpleNamespace(register_hook=lambda name, fn: hooks.setdefault(name, fn)))
        self.assertEqual(list(hooks), ["pre_tool_call"])
        self.assertEqual(hooks["pre_tool_call"](tool_name="terminal", args={}), {"action": "block", "message": pc.LOCAL_SAY["unavailable"]})


class Outage(Base):
    def test_outsider_refused_confirmed_owner_runs_and_nothing_private_in_the_log(self):
        h, relay, _ = self.setup([answer(owner=True), "network"], settings={"owner_senders": [{"channel": "telegram", "id": "11223344"}]})
        o, s = FIX["telegram_owner_search"], FIX["telegram_stranger_refund"]
        with self.assertLogs("overtable", level="DEBUG") as logs:
            h.turn(o["pre_llm_call"])
            self.assertEqual(h.tool(o["pre_tool_call"]), {"blocked": False})
            h.turn(s["pre_llm_call"])
            self.assertEqual(h.tool(s["pre_tool_call"]), {"blocked": True, "message": pc.LOCAL_SAY["unavailable"]})
            self.assertEqual(h.tool(o["pre_tool_call"]), {"blocked": False})
        text = "\n".join(logs.output)
        for secret in (KEY, "48213377", "11223344", "1042"):
            self.assertNotIn(secret, text)

    def test_a_call_that_hangs_is_given_up_at_the_deadline(self):
        import threading
        import time as _time

        release = threading.Event()
        self.addCleanup(release.set)

        def hang(url, headers, body, timeout_s):
            release.wait(5)
            raise OSError("late")

        plugin = overtable.OvertablePlugin(env={"OVERTABLE_HOME": self.home(settings={"timeout_ms": 500})}, post=hang, state_store=pc.MemoryStateStore())
        h = Hermes(plugin)
        s = FIX["telegram_stranger_refund"]
        h.turn(s["pre_llm_call"])
        started = _time.monotonic()
        self.assertEqual(h.tool(s["pre_tool_call"]), {"blocked": True, "message": pc.LOCAL_SAY["unavailable"]})
        self.assertLess(_time.monotonic() - started, 2.0)

    def test_parallel_checks_keep_one_readable_state(self):
        from concurrent.futures import ThreadPoolExecutor

        home = self.home()
        relay = Relay([answer(observing=True) for _ in range(16)])
        plugin = overtable.OvertablePlugin(env={"OVERTABLE_HOME": home}, post=relay.post)
        h = Hermes(plugin)
        s = FIX["telegram_stranger_refund"]
        h.turn(s["pre_llm_call"])
        with ThreadPoolExecutor(max_workers=8) as pool:
            list(pool.map(lambda _: h.tool(s["pre_tool_call"]), range(16)))
        names = [n for n in os.listdir(home) if n.startswith("people-state-")]
        self.assertEqual(names, [pc.state_file_name("https://app.overtable.dev", KEY)])
        with open(os.path.join(home, names[0])) as f:
            state = json.load(f)
        self.assertEqual(state["bind"], pc.state_binding("https://app.overtable.dev", KEY))
        self.assertIsNotNone(state["observing"])
        self.assertEqual([n for n in os.listdir(home) if n.endswith(".tmp")], [])

    def test_the_state_file_is_0600_and_holds_no_id(self):
        home = self.home(settings={"owner_senders": [{"channel": "telegram", "id": "11223344"}]})
        relay = Relay([answer(owner=True)])
        plugin = overtable.OvertablePlugin(env={"OVERTABLE_HOME": home}, post=relay.post)
        h = Hermes(plugin)
        o = FIX["telegram_owner_search"]
        h.turn(o["pre_llm_call"])
        h.tool(o["pre_tool_call"])
        path = os.path.join(home, pc.state_file_name("https://app.overtable.dev", KEY))
        self.assertEqual(stat.S_IMODE(os.stat(path).st_mode), 0o600)
        with open(path) as f:
            text = f.read()
        self.assertNotIn("11223344", text)
        self.assertNotIn(KEY, text)

    def test_a_state_written_under_another_key_is_ignored(self):
        home = self.home(settings={"owner_senders": [{"channel": "telegram", "id": "11223344"}]})
        o = FIX["telegram_owner_search"]
        first = Hermes(overtable.OvertablePlugin(env={"OVERTABLE_HOME": home}, post=Relay([answer(owner=True, observing=True)]).post))
        first.turn(o["pre_llm_call"])
        first.tool(o["pre_tool_call"])
        # The same state, copied under the file name of another key: the guard of that key ignores it.
        other = "ot_another_agent_key_456"
        with open(os.path.join(home, pc.state_file_name("https://app.overtable.dev", KEY))) as f:
            kept = f.read()
        with open(os.path.join(home, pc.state_file_name("https://app.overtable.dev", other)), "w") as f:
            f.write(kept)
        second = Hermes(overtable.OvertablePlugin(env={"OVERTABLE_HOME": home, "OVERTABLE_AGENT_KEY": other}, post=Relay(["network"]).post))
        second.turn(o["pre_llm_call"])
        self.assertEqual(second.tool(o["pre_tool_call"]), {"blocked": True, "message": pc.LOCAL_SAY["unavailable"]})
        # Under its own key the same owner runs in the outage.
        third = Hermes(overtable.OvertablePlugin(env={"OVERTABLE_HOME": home}, post=Relay(["network"]).post))
        third.turn(o["pre_llm_call"])
        self.assertEqual(third.tool(o["pre_tool_call"]), {"blocked": False})

    def test_a_refused_key_blocks_and_tells_the_builder_without_the_key(self):
        h, _, _ = self.setup([{"status": 401, "body": {}}])
        s = FIX["telegram_stranger_refund"]
        with self.assertLogs("overtable", level="DEBUG") as logs:
            h.turn(s["pre_llm_call"])
            self.assertEqual(h.tool(s["pre_tool_call"]), {"blocked": True, "message": pc.LOCAL_SAY["unreadable"]})
        text = "\n".join(logs.output)
        self.assertIn("Overtable refused this agent's key; nothing was run", text)
        self.assertNotIn(KEY, text)

    def test_an_observing_agent_never_blocks_and_reports_what_ran_unchecked(self):
        clock = [1_000_000]
        relay = Relay([answer(outcome="deny", say="Refused.", observing=True), "network", answer(observing=True)])
        plugin = overtable.OvertablePlugin(env={"OVERTABLE_HOME": self.home()}, post=relay.post, now=lambda: clock[0], state_store=pc.MemoryStateStore())
        h = Hermes(plugin)
        s = FIX["telegram_stranger_refund"]
        with self.assertLogs("overtable", level="DEBUG") as logs:
            h.turn(s["pre_llm_call"])
            # Overtable would refuse; the agent observes, so the tool runs.
            self.assertEqual(h.tool(s["pre_tool_call"]), {"blocked": False})
            clock[0] += 10
            # Overtable cannot be reached: still observing, nothing blocked, counted.
            self.assertEqual(h.tool(s["pre_tool_call"]), {"blocked": False})
            self.assertNotIn("not checked", "\n".join(logs.output))
            clock[0] += 6_000
            self.assertEqual(h.tool(s["pre_tool_call"]), {"blocked": False})
        self.assertIn(pc.guard_notice_missed(1), "\n".join(logs.output))




class KeptSharedMarks(unittest.TestCase):
    """The shared sessions and platforms, kept in people-shared.json across a restart (round-4 review of #627)."""

    def setUp(self):
        self.home = tempfile.mkdtemp(prefix="ot-shared-")
        self.addCleanup(shutil.rmtree, self.home, True)
        with open(os.path.join(self.home, "agent-key"), "w") as f:
            f.write("ot_agent_key_secret_value_123\n")
        os.chmod(os.path.join(self.home, "agent-key"), 0o600)
        self.path = os.path.join(self.home, overtable.SHARED_FILE)

    def plugin(self):
        return overtable.OvertablePlugin(env={"OVERTABLE_HOME": self.home}, state_store=pc.MemoryStateStore())

    def notice_platform(self, plugin, name="discord"):
        with self.assertLogs("overtable", level="WARNING"):
            plugin.pre_gateway_dispatch(event=SimpleNamespace(source=SimpleNamespace(platform=SimpleNamespace(value=name), chat_type="group", thread_id=None)), gateway=None)

    def test_a_shared_platform_is_written_0600_and_read_back_after_a_restart(self):
        self.notice_platform(self.plugin())
        self.assertEqual(os.stat(self.path).st_mode & 0o777, 0o600)
        with open(self.path) as f:
            self.assertEqual(json.load(f), {"platforms": ["discord"], "keys": []})
        again = self.plugin()
        self.assertEqual(again.shared_platforms, {"discord"})
        again.pre_llm_call(session_id="s1", turn_id="t1", platform="discord", sender_id="U0OWNER")
        self.assertIsNone(again.who("s1", "t1")["sender"])

    def test_an_unreadable_file_makes_every_session_shared_and_is_never_written_over(self):
        with open(self.path, "w") as f:
            f.write("not json")
        with self.assertLogs("overtable", level="WARNING"):
            plugin = self.plugin()
        plugin.pre_llm_call(session_id="dm", turn_id="t1", platform="telegram", sender_id="11223344")
        self.assertIsNone(plugin.who("dm", "t1")["sender"])
        # Another shared group: noticed in memory, and the broken file stays as it was.
        self.notice_platform(plugin, "slack")
        with open(self.path) as f:
            self.assertEqual(f.read(), "not json")
        with self.assertLogs("overtable", level="WARNING"):
            self.assertTrue(self.plugin().shared_unreadable)

    def test_any_message_teaches_the_session_store_after_a_restart(self):
        with open(self.path, "w") as f:
            json.dump({"platforms": [], "keys": ["agent:main:telegram:group:-1001"]}, f)
        plugin = self.plugin()
        store = SimpleNamespace(lookup_by_session_id=lambda sid: SimpleNamespace(session_key="agent:main:telegram:dm:42") if sid == "dm" else None)
        dm = SimpleNamespace(source=SimpleNamespace(platform=SimpleNamespace(value="telegram"), chat_type="dm", thread_id=None))
        plugin.pre_gateway_dispatch(event=dm, gateway=SimpleNamespace(session_store=store, config=SimpleNamespace()))
        plugin.pre_llm_call(session_id="dm", turn_id="t1", platform="telegram", sender_id="11223344")
        self.assertEqual(plugin.who("dm", "t1")["sender"], "11223344")

    def test_a_relative_overtable_home_cannot_start_the_plugin(self):
        with self.assertLogs("overtable", level="ERROR") as logs:
            plugin = overtable.OvertablePlugin(env={"OVERTABLE_HOME": "relative/.overtable"}, state_store=pc.MemoryStateStore())
        self.assertIsNone(plugin.guard)
        self.assertIn("absolute path", "\n".join(logs.output))
        self.assertEqual(plugin.pre_tool_call(tool_name="web_search", args={}, session_id="x", turn_id="y")["action"], "block")

if __name__ == "__main__":
    unittest.main()


class ConfirmIdentity(Base):
    """Founder Mode, F5: the model's one tool. Who writes is Hermes's, the key and the reference stay in the plugin."""

    VERIFY = "https://app.overtable.dev/v1/people/verify"
    CONFIRM = "https://app.overtable.dev/v1/people/verify/confirm"
    REFUSED = answer(outcome="deny", say="Refused. This cannot be done here.")

    def call(self, h, plugin, f, args, turn_id=None):
        """The model calls confirm_identity in the turn of fixture f: pre_tool_call, then the tool, as tools/calls.py dispatches it."""
        pre = dict(f["pre_tool_call"], tool_name="confirm_identity", args=args, tool_call_id="call_c")
        if turn_id is not None:
            pre["turn_id"] = turn_id
        self.assertEqual(h.tool(pre), {"blocked": False})
        with self.assertLogs("overtable", level="INFO") as logs:
            said = plugin.confirm_identity(args, task_id=pre["task_id"], session_id=pre["session_id"], conversation_id=pre["session_id"], user_task="")
        self.logs.extend(logs.output)
        return said

    def setUp(self):
        super().setUp()
        self.logs = []

    def test_a_code_for_the_last_operation_checked_then_the_code_read_back(self):
        h, relay, plugin = self.setup([self.REFUSED, self.REFUSED, {"status": 200, "body": {"verification": "pv_abc123", "until": "", "say": "x"}}, {"status": 200, "body": {"confirmed": False}}, {"status": 200, "body": {"confirmed": True}}])
        f = FIX["telegram_stranger_refund"]
        h.turn(f["pre_llm_call"])
        self.assertTrue(h.tool(f["pre_tool_call"])["blocked"])
        # The model naming a channel and a sender of its own is not the tool's call: it is checked like any tool.
        self.assertTrue(h.tool(dict(f["pre_tool_call"], tool_name="confirm_identity", args={"person": "Jonas Weber", "channel": "mail", "sender": "boss@example.com"}))["blocked"])
        said = self.call(h, plugin, f, {"person": "Jonas Weber"})
        self.assertEqual(said, pc.CONFIRM_SAY["sent"])
        self.assertEqual(relay.sent[2]["url"], self.VERIFY)
        self.assertEqual(relay.sent[2]["auth"], "Bearer " + KEY)
        self.assertEqual(relay.sent[2]["body"], {"who": {"channel": "telegram", "sender": "48213377"}, "person": "Jonas Weber", "what": {"operation": "money.refund"}})
        self.assertEqual(self.call(h, plugin, f, {"code": "111111"}), pc.CONFIRM_SAY["wrong"])
        self.assertEqual(relay.sent[3], {"url": self.CONFIRM, "auth": "Bearer " + KEY, "body": {"verification": "pv_abc123", "who": {"channel": "telegram", "sender": "48213377"}, "code": "111111"}, "timeout": relay.sent[3]["timeout"]})
        self.assertEqual(self.call(h, plugin, f, {"code": " 222222 "}), pc.CONFIRM_SAY["confirmed"])
        # Confirmed: the reference is forgotten, so another code is sent nowhere.
        self.assertEqual(self.call(h, plugin, f, {"code": "333333"}), pc.CONFIRM_SAY["wrong"])
        self.assertEqual(len(relay.sent), 5)
        text = "\n".join(self.logs)
        for secret in (KEY, "48213377", "Jonas", "pv_abc123", "111111", "222222"):
            self.assertNotIn(secret, text)

    def test_cannot_be_confirmed_only_when_the_plugin_knows_it(self):
        h, relay, plugin = self.setup([self.REFUSED, {"status": 404, "body": {}}, {"status": 500, "body": {}}])
        f = FIX["telegram_stranger_refund"]
        # No turn recorded for this call: no channel, no sender.
        self.assertEqual(self.call(h, plugin, f, {}), pc.CONFIRM_SAY["cannot"])
        h.turn(f["pre_llm_call"])
        # Nothing checked yet in this session.
        self.assertEqual(self.call(h, plugin, f, {}), pc.CONFIRM_SAY["cannot"])
        self.assertEqual(relay.sent, [])
        h.tool(f["pre_tool_call"])
        self.assertEqual(self.call(h, plugin, f, {}), pc.CONFIRM_SAY["cannot"])
        self.assertEqual(self.call(h, plugin, f, {}), pc.CONFIRM_SAY["unavailable"])
        self.assertEqual(len(relay.sent), 3)

    CLAIMED = (("mail", "jonas@atlas.example"), ("sms", "+4915550001"), ("phone", "+4915550001"), ("imessage", "+4915550001"))
    SENT_CODE = {"status": 200, "body": {"verification": "pv_claimed"}}

    def on(self, platform, sender):
        """The stranger's refund, written on another platform."""
        f = copy.deepcopy(FIX["telegram_stranger_refund"])
        f["pre_llm_call"].update(platform=platform, sender_id=sender)
        return f

    def test_a_call_that_ran_because_the_agent_observes_is_never_the_one_to_confirm(self):
        """Review of #915, N1: on mail, sms and phone, the agent would be told to make a call that already ran again."""
        ran = answer(check="pc_ran", outcome="deny", say="Refused.", observing=True)
        refused = answer(check="pc_refused", outcome="deny", say="Refused.")
        confirmed = {"status": 200, "body": {"confirmed": True}}
        for platform, sender in self.CLAIMED:
            with self.subTest(platform):
                f = self.on(platform, sender)
                # Observed: the refund ran. No code is asked.
                h, relay, plugin = self.setup([ran, self.SENT_CODE, confirmed])
                h.turn(f["pre_llm_call"])
                self.assertEqual(h.tool(f["pre_tool_call"]), {"blocked": False})
                self.assertEqual(relay.sent[0]["body"]["who"]["channel"], platform)
                self.assertEqual(self.call(h, plugin, f, {"person": "Jonas Weber"}), pc.CONFIRM_SAY["cannotRan"])
                self.assertEqual(len(relay.sent), 1)
                # Refused and a code asked, then the owner switches to observing and the same call runs: the code is too late.
                h, relay, plugin = self.setup([refused, self.SENT_CODE, ran, confirmed])
                h.turn(f["pre_llm_call"])
                self.assertTrue(h.tool(f["pre_tool_call"])["blocked"])
                self.assertEqual(self.call(h, plugin, f, {}), pc.CONFIRM_SAY["sent"])
                self.assertEqual(h.tool(f["pre_tool_call"]), {"blocked": False})
                self.assertEqual(self.call(h, plugin, f, {"code": "123456"}), pc.CONFIRM_SAY["cannotRan"])
                self.assertEqual(len(relay.sent), 3)
                # Enforcing again: the next refused call can be confirmed.
                h, relay, plugin = self.setup([ran, refused, self.SENT_CODE])
                h.turn(f["pre_llm_call"])
                h.tool(f["pre_tool_call"])
                h.tool(f["pre_tool_call"])
                self.assertEqual(self.call(h, plugin, f, {}), pc.CONFIRM_SAY["sent"])
                self.assertEqual(relay.sent[2]["body"]["check"], "pc_refused")

    def test_a_call_that_ran_unchecked_while_observing_leaves_no_earlier_call_to_confirm(self):
        f = self.on("mail", "jonas@atlas.example")
        # Refused and a code asked; then Overtable refuses to read the same call and says the agent observes, so it runs.
        h, relay, plugin = self.setup([answer(check="pc_refused", outcome="deny", say="Refused."), self.SENT_CODE, {"status": 400, "body": {}}, {"status": 200, "body": {"mode": "observing", "line": "x"}}])
        h.turn(f["pre_llm_call"])
        h.tool(f["pre_tool_call"])
        self.assertEqual(self.call(h, plugin, f, {}), pc.CONFIRM_SAY["sent"])
        self.assertEqual(h.tool(f["pre_tool_call"]), {"blocked": False})
        self.assertEqual(self.call(h, plugin, f, {"code": "123456"}), pc.CONFIRM_SAY["cannotRan"])

    def test_on_a_channel_its_platform_vouches_for_an_observed_call_is_not_made_again_after_a_code_either(self):
        ran = answer(check="pc_ran", outcome="deny", say="Refused.", observing=True)
        confirmed = {"status": 200, "body": {"confirmed": True}}
        for platform in ("telegram", "whatsapp", "signal", "discord", "slack"):
            with self.subTest(platform):
                f = self.on(platform, "48213377")
                # Refused and a code asked, then the owner switches to observing and the same call runs: "You can go on." would run it twice.
                h, relay, plugin = self.setup([self.REFUSED, self.SENT_CODE, ran, confirmed])
                h.turn(f["pre_llm_call"])
                h.tool(f["pre_tool_call"])
                self.assertEqual(self.call(h, plugin, f, {}), pc.CONFIRM_SAY["sent"])
                self.assertEqual(h.tool(f["pre_tool_call"]), {"blocked": False})
                self.assertEqual(self.call(h, plugin, f, {"code": "123456"}), pc.CONFIRM_SAY["cannotRan"])
                # Observing from the start: no code is asked, and none is read back.
                h, relay, plugin = self.setup([ran, self.SENT_CODE, confirmed])
                h.turn(f["pre_llm_call"])
                h.tool(f["pre_tool_call"])
                self.assertEqual(self.call(h, plugin, f, {}), pc.CONFIRM_SAY["cannotRan"])
                self.assertEqual(self.call(h, plugin, f, {"code": "123456"}), pc.CONFIRM_SAY["cannotRan"])
                self.assertEqual(len(relay.sent), 1)

    def test_the_call_has_already_run_is_said_only_of_the_last_call(self):
        ran = answer(check="pc_ran", outcome="deny", say="Refused.", observing=True)
        f = self.on("mail", "jonas@atlas.example")
        # Observed, then the key is refused: that call did not run, and there is no check to name.
        h, relay, plugin = self.setup([ran, {"status": 401, "body": {}}])
        h.turn(f["pre_llm_call"])
        h.tool(f["pre_tool_call"])
        self.assertTrue(h.tool(f["pre_tool_call"])["blocked"])
        self.assertEqual(self.call(h, plugin, f, {}), pc.CONFIRM_SAY["cannot"])
        # A refused call is still the one to confirm after a call that only bore the tool's name ran.
        h, relay, plugin = self.setup([answer(check="pc_refused", outcome="deny", say="Refused."), ran, self.SENT_CODE])
        h.turn(f["pre_llm_call"])
        h.tool(f["pre_tool_call"])
        self.assertEqual(h.tool(dict(f["pre_tool_call"], tool_name="confirm_identity", args={"other": 1})), {"blocked": False})
        self.assertEqual(self.call(h, plugin, f, {}), pc.CONFIRM_SAY["sent"])
        self.assertEqual(relay.sent[2]["body"]["check"], "pc_refused")

    def test_the_tool_is_never_checked_and_a_code_belongs_to_its_sender(self):
        h, relay, plugin = self.setup([self.REFUSED, {"status": 200, "body": {"verification": "pv_one"}}])
        f = FIX["telegram_stranger_refund"]
        h.turn(f["pre_llm_call"])
        h.tool(f["pre_tool_call"])
        self.assertEqual(self.call(h, plugin, f, {}), pc.CONFIRM_SAY["sent"])
        # Another person writes in the same session (a new turn): the code asked by the first one is not theirs.
        h.turn(dict(f["pre_llm_call"], turn_id="turn-2", sender_id="99999999"))
        self.assertEqual(self.call(h, plugin, f, {"code": "123456"}, turn_id="turn-2"), pc.CONFIRM_SAY["wrong"])
        self.assertEqual([s["url"] for s in relay.sent], ["https://app.overtable.dev/v1/people/check", self.VERIFY])


class IMessageIsClaimed(Base):
    """An SMS or RCS reaches Apple Messages too, and Hermes gives both as imessage: there a code confirms one check."""

    SENT_CODE = {"status": 200, "body": {"verification": "pv_claimed"}}
    REFUSED = answer(check="pc_refused", outcome="deny", say="Refused.")
    call, on = ConfirmIdentity.call, ConfirmIdentity.on

    def setUp(self):
        super().setUp()
        self.logs = []

    def test_photon_is_refused_unsent_and_aliased_to_imessage_it_names_its_check(self):
        f = self.on("photon", "+4915550199")
        h, relay, plugin = self.setup([self.REFUSED])
        h.turn(f["pre_llm_call"])
        self.assertTrue(h.tool(f["pre_tool_call"])["blocked"])
        self.assertEqual(self.call(h, plugin, f, {}), pc.CONFIRM_SAY["cannot"])
        self.assertEqual(relay.sent, [])
        for platform, settings in (("photon", {"channel_aliases": {"photon": "imessage"}}), ("bluebubbles", None)):
            with self.subTest(platform):
                f = self.on(platform, "+4915550199")
                h, relay, plugin = self.setup([self.REFUSED, self.SENT_CODE, {"status": 200, "body": {"confirmed": True}}], settings=settings)
                h.turn(f["pre_llm_call"])
                self.assertTrue(h.tool(f["pre_tool_call"])["blocked"])
                self.assertEqual(relay.sent[0]["body"]["who"], {"channel": "imessage", "sender": "+4915550199", "owner": False})
                self.assertEqual(self.call(h, plugin, f, {}), pc.CONFIRM_SAY["sent"])
                self.assertEqual((relay.sent[1]["body"]["who"]["channel"], relay.sent[1]["body"]["check"]), ("imessage", "pc_refused"))
                self.assertEqual(self.call(h, plugin, f, {"code": "123456"}), pc.CONFIRM_SAY["confirmedOnce"])


class OwnerKeptOnAClaimedChannel(unittest.TestCase):
    """Attack review of #918, F1: the same three tests as packages/people-check/src/owner-claimed.test.ts."""

    def play(self, after):
        n = [0]

        def post(url, headers, body, timeout_s):
            n[0] += 1
            if n[0] > 1 and after == "down":
                raise OSError("down")
            reply = {"mode": "enforcing", "line": "x"} if url.endswith("/mode") else answer(owner=n[0] == 1, outcome="allow" if n[0] == 1 else "deny")["body"]
            return 200, json.dumps(reply).encode("utf-8")

        marks = pc.parse_marks({"refund": {"operation": "money.refund", "fields": {"amount": "amount"}}})
        return pc.Guard(url="https://relay.example", agent_key=KEY, marks=marks, post=post)

    def decide(self, guard, channel, amount):
        return guard.decide({"channel": channel, "sender": "+4915550177", "owner": True}, "refund", {"amount": amount})["action"]

    def test_a_kept_from_before_then_an_outage(self):
        for channel in ("imessage", "phone", "sms"):
            with self.subTest(channel):
                g = self.play("down")
                self.assertEqual(self.decide(g, channel, 1), "run")
                self.assertEqual(self.decide(g, channel, 999), "refuse")

    def test_b_kept_from_before_then_a_call_that_cannot_be_put_into_a_check(self):
        for channel in ("imessage", "phone", "sms"):
            with self.subTest(channel):
                g = self.play("up")
                self.assertEqual(self.decide(g, channel, 1), "run")
                self.assertEqual(self.decide(g, channel, {"v": 999}), "refuse")

    def test_c_one_checked_answer_ends_it(self):
        for channel in ("imessage", "phone", "sms"):
            with self.subTest(channel):
                g = self.play("up")
                self.decide(g, channel, 1)
                self.decide(g, channel, 2)
                self.assertEqual(self.decide(g, channel, {"v": 999}), "refuse")

    def test_on_a_channel_the_platform_vouches_for_the_confirmed_owner_still_runs_in_an_outage(self):
        g = self.play("down")
        self.decide(g, "whatsapp", 1)
        self.assertEqual(self.decide(g, "whatsapp", 2), "run")


class NeverBackToACallThatRan(Base):
    """Attack review of #917: on a platform channel, a code never leads back to a call that ran while observing."""

    RAN = answer(check="pc_ran", outcome="deny", say="Refused.", observing=True)
    REFUSED_ONE = answer(check="pc_refused", outcome="deny", say="Refused.")
    NO_CHECK = [{"status": 400, "body": {}}, {"status": 200, "body": {"mode": "enforcing", "line": "x"}}]
    OK = {"status": 200, "body": {"confirmed": True}}

    SENT_CODE = {"status": 200, "body": {"verification": "pv_claimed"}}
    call = ConfirmIdentity.call

    def setUp(self):
        super().setUp()
        self.logs = []

    def start(self, replies):
        h, relay, plugin = self.setup(replies)
        f = FIX["telegram_stranger_refund"]
        h.turn(f["pre_llm_call"])
        other = dict(f["pre_tool_call"], tool_name="order_status", args={})
        return h, relay, plugin, f, other

    def test_h1_then_another_call_is_refused_with_no_check(self):
        h, relay, plugin, f, other = self.start([self.RAN, *self.NO_CHECK, self.SENT_CODE, self.OK])
        self.assertFalse(h.tool(f["pre_tool_call"])["blocked"])
        self.assertTrue(h.tool(other)["blocked"])
        self.assertEqual(self.call(h, plugin, f, {}), pc.CONFIRM_SAY["cannot"])
        self.assertEqual(self.call(h, plugin, f, {"code": "123456"}), pc.CONFIRM_SAY["wrong"])
        self.assertEqual(len(relay.sent), 3)

    def test_h1b_a_code_asked_before_the_call_ran_is_forgotten(self):
        h, relay, plugin, f, other = self.start([self.REFUSED_ONE, self.SENT_CODE, self.RAN, *self.NO_CHECK, self.OK])
        h.tool(f["pre_tool_call"])
        self.assertEqual(self.call(h, plugin, f, {}), pc.CONFIRM_SAY["sent"])
        self.assertFalse(h.tool(f["pre_tool_call"])["blocked"])
        self.assertTrue(h.tool(other)["blocked"])
        self.assertEqual(self.call(h, plugin, f, {"code": "123456"}), pc.CONFIRM_SAY["wrong"])
        self.assertEqual(len(relay.sent), 5)

    def test_h8_then_the_owners_call_runs_unchecked_in_an_outage_or_checked(self):
        for later in ("network", answer(check="pc_own2", owner=True)):
            with self.subTest(str(later)[:7]):
                h, relay, plugin = self.setup([answer(check="pc_own", owner=True, observing=True), self.RAN, later, self.SENT_CODE, self.OK], settings={"owner_senders": [{"channel": "telegram", "id": "11223344"}]})
                f = FIX["telegram_stranger_refund"]
                # One group conversation: the owner's turns and the stranger's, in the same session.
                h.turn(f["pre_llm_call"])
                h.turn(dict(f["pre_llm_call"], turn_id="turn-own", sender_id="11223344"))
                own = dict(f["pre_tool_call"], turn_id="turn-own", tool_name="order_status", args={})
                self.assertFalse(h.tool(own)["blocked"])
                self.assertFalse(h.tool(f["pre_tool_call"])["blocked"])
                self.assertFalse(h.tool(own)["blocked"])
                self.assertEqual(self.call(h, plugin, f, {}), pc.CONFIRM_SAY["cannotRan"])
                self.assertEqual(self.call(h, plugin, f, {"code": "123456"}), pc.CONFIRM_SAY["cannotRan"])
                self.assertEqual(len(relay.sent), 3)

    def test_a_later_call_refused_with_a_check_is_the_one_to_confirm(self):
        h, relay, plugin, f, other = self.start([self.RAN, self.REFUSED_ONE, self.SENT_CODE, self.OK])
        h.tool(f["pre_tool_call"])
        h.tool(other)
        self.assertEqual(self.call(h, plugin, f, {}), pc.CONFIRM_SAY["sent"])
        self.assertEqual(relay.sent[2]["body"]["what"], {"operation": "order_status"})
        self.assertEqual(self.call(h, plugin, f, {"code": "123456"}), pc.CONFIRM_SAY["confirmed"])

    def test_h3_a_code_asked_for_a_refused_call_then_another_one_runs(self):
        elsewhere = copy.deepcopy(FIX["telegram_stranger_refund"]["pre_tool_call"])
        elsewhere["args"]["order"] = {"id": "ANOTHER"}
        for second in (None, elsewhere):
            with self.subTest("another tool" if second is None else "another order"):
                h, relay, plugin, f, other = self.start([self.REFUSED_ONE, self.SENT_CODE, self.RAN, self.OK])
                self.assertTrue(h.tool(f["pre_tool_call"])["blocked"])
                self.assertEqual(self.call(h, plugin, f, {}), pc.CONFIRM_SAY["sent"])
                self.assertFalse(h.tool(second or other)["blocked"])
                self.assertEqual(self.call(h, plugin, f, {"code": "123456"}), pc.CONFIRM_SAY["cannot"])
                self.assertEqual(len(relay.sent), 3)

    def held(self, replies, nth):
        """As start, with the relay's nth request held until go is set."""
        h, relay, plugin, f, _ = self.start(replies)
        reached, go, real = threading.Event(), threading.Event(), plugin.guard.post

        def post(url, headers, body, timeout_s):
            out = real(url, headers, body, timeout_s)
            if len(relay.sent) == nth and not reached.is_set():
                reached.set()
                go.wait(2)
            return out

        plugin.guard.post = post
        self.addCleanup(go.set)
        return h, relay, plugin, f, reached, go

    def later(self, work):
        out = []
        t = threading.Thread(target=lambda: out.append(work()), daemon=True)
        t.start()

        def done():
            t.join(5)
            self.assertFalse(t.is_alive())
            return out[0]

        return done

    def read_back(self, h, plugin, f, args):
        pre = dict(f["pre_tool_call"], tool_name="confirm_identity", args=args, tool_call_id="call_c")
        self.assertEqual(h.tool(pre), {"blocked": False})
        return lambda: plugin.confirm_identity(args, session_id=pre["session_id"])

    def test_in_the_same_turn_a_code_waits_for_the_calls_pending_check(self):
        h, relay, plugin, f, reached, go = self.held([self.REFUSED_ONE, self.SENT_CODE, self.RAN, self.OK], 3)
        h.tool(f["pre_tool_call"])
        self.assertEqual(self.call(h, plugin, f, {}), pc.CONFIRM_SAY["sent"])
        ran = self.later(lambda: h.tool(f["pre_tool_call"]))
        self.assertTrue(reached.wait(2))
        said = self.later(self.read_back(h, plugin, f, {"code": "123456"}))
        time.sleep(0.05)
        go.set()
        self.assertEqual(ran(), {"blocked": False})
        self.assertEqual(said(), pc.CONFIRM_SAY["cannotRan"])
        self.assertEqual(len(relay.sent), 3)

    def test_in_the_same_turn_a_call_that_runs_while_its_code_is_asked_or_read_back_is_not_confirmed(self):
        h, relay, plugin, f, reached, go = self.held([self.REFUSED_ONE, self.SENT_CODE, self.OK, self.RAN], 3)
        h.tool(f["pre_tool_call"])
        self.assertEqual(self.call(h, plugin, f, {}), pc.CONFIRM_SAY["sent"])
        said = self.later(self.read_back(h, plugin, f, {"code": "123456"}))
        self.assertTrue(reached.wait(2))
        self.assertEqual(h.tool(f["pre_tool_call"]), {"blocked": False})
        go.set()
        self.assertEqual(said(), pc.CONFIRM_SAY["cannotRan"])

        h, relay, plugin, f, reached, go = self.held([self.REFUSED_ONE, self.SENT_CODE, self.RAN, self.OK], 2)
        h.tool(f["pre_tool_call"])
        said = self.later(self.read_back(h, plugin, f, {}))
        self.assertTrue(reached.wait(2))
        self.assertEqual(h.tool(f["pre_tool_call"]), {"blocked": False})
        go.set()
        self.assertEqual(said(), pc.CONFIRM_SAY["cannotRan"])
        self.assertEqual(self.call(h, plugin, f, {"code": "123456"}), pc.CONFIRM_SAY["cannotRan"])
        self.assertEqual(len(relay.sent), 3)

        # Another call runs while the code for the refused one is being asked: the refused one is not said to have run.
        h, relay, plugin, f, reached, go = self.held([self.REFUSED_ONE, self.SENT_CODE, self.RAN], 2)
        h.tool(f["pre_tool_call"])
        said = self.later(self.read_back(h, plugin, f, {}))
        self.assertTrue(reached.wait(2))
        self.assertEqual(h.tool(dict(f["pre_tool_call"], tool_name="order_status", args={})), {"blocked": False})
        go.set()
        self.assertEqual(said(), pc.CONFIRM_SAY["cannot"])

        # It runs, then another call is refused, all while its code is being asked: that code is for nothing.
        h, relay, plugin, f, reached, go = self.held([self.REFUSED_ONE, self.SENT_CODE, self.RAN, self.REFUSED_ONE, self.OK], 2)
        h.tool(f["pre_tool_call"])
        said = self.later(self.read_back(h, plugin, f, {}))
        self.assertTrue(reached.wait(2))
        self.assertEqual(h.tool(f["pre_tool_call"]), {"blocked": False})
        self.assertTrue(h.tool(dict(f["pre_tool_call"], tool_name="order_status", args={}))["blocked"])
        go.set()
        self.assertEqual(said(), pc.CONFIRM_SAY["cannotRan"])
        self.assertEqual(self.call(h, plugin, f, {"code": "123456"}), pc.CONFIRM_SAY["wrong"])

    def test_a_code_overtable_confirmed_is_said_confirmed_when_the_last_wait_runs_out(self):
        # Second review of #917, N3: the checks of the conversation overlap without a gap, so the wait after the answer ends by its limit.
        h, relay, plugin, f, _, _ = self.held([self.REFUSED_ONE, self.SENT_CODE, self.OK], 99)
        h.tool(f["pre_tool_call"])
        self.assertEqual(self.call(h, plugin, f, {}), pc.CONFIRM_SAY["sent"])
        sid, post = f["pre_tool_call"]["session_id"], plugin.guard.post

        def checks_start(*args):
            # From the moment the code is read back, the conversation always has a check pending.
            with plugin.lock:
                plugin.checking[sid] = 1
            return post(*args)

        plugin.guard.post = checks_start
        plugin.guard.timeout_ms = 1
        self.logs.clear()
        self.assertEqual(self.call(h, plugin, f, {"code": "123456"}), pc.CONFIRM_SAY["confirmed"])
        self.assertEqual(len(self.logs), 1)
        # The code is used, as after any confirmation.
        del plugin.checking[sid]
        self.assertEqual(self.call(h, plugin, f, {"code": "123456"}), pc.CONFIRM_SAY["wrong"])
        self.assertEqual(len(relay.sent), 3)

    def test_when_the_last_wait_runs_out_a_call_that_ran_meanwhile_is_still_said_to_have_run(self):
        h, relay, plugin, f, reached, go = self.held([self.REFUSED_ONE, self.SENT_CODE, self.OK, self.RAN], 3)
        h.tool(f["pre_tool_call"])
        self.assertEqual(self.call(h, plugin, f, {}), pc.CONFIRM_SAY["sent"])
        waits = iter([True, False])
        plugin._settled = lambda sid: next(waits)
        said = self.later(self.read_back(h, plugin, f, {"code": "123456"}))
        self.assertTrue(reached.wait(2))
        self.assertEqual(h.tool(f["pre_tool_call"]), {"blocked": False})
        go.set()
        self.assertEqual(said(), pc.CONFIRM_SAY["cannotRan"])

    def test_when_the_first_wait_runs_out_nothing_is_asked_of_overtable(self):
        h, relay, plugin, f, _, _ = self.held([self.REFUSED_ONE, self.SENT_CODE], 99)
        h.tool(f["pre_tool_call"])
        plugin._settled = lambda sid: False
        self.assertEqual(self.read_back(h, plugin, f, {})(), pc.CONFIRM_SAY["unavailable"])
        self.assertEqual(len(relay.sent), 1)


def on_both_channels(test):
    """Runs the test on a channel its platform vouches for, then on one where anyone can write the sender."""

    @functools.wraps(test)
    def run(self):
        for platform, sender, go in self.CHANNELS:
            with self.subTest(platform=platform):
                test(self, platform, sender, go)

    return run


class NeverBackToACallThatRanEnforcing(Base):
    """Second attack review of #917, P5, and attack review of #919: on an enforcing agent, a code never leads back to the very
    call that ran since it was asked, and a call that did not run is never said to have run."""

    NO_KEY = {"refund_order": {"operation": "money.refund", "fields": {"amount": "amount", "currency": "currency"}}}
    WAITS = answer(check="pc_wait", outcome="escalate", waits={"for": "owner", "until": "2026-12-17T12:00:00.000Z"})
    REFUSED_ONE = answer(check="pc_refused", outcome="deny", say="Refused.")
    ALLOWED = answer(check="pc_run", outcome="allow")
    SENT_CODE = {"status": 200, "body": {"verification": "pv_x"}}
    OK = {"status": 200, "body": {"confirmed": True}}
    REPORTED = {"status": 200, "body": {}}
    READ = {"code": "123456"}
    ORDER2 = {"order": {"id": "2000"}}
    # A platform that vouches for its sender, and one where anyone can write it.
    CHANNELS = (("telegram", "48213377", pc.CONFIRM_SAY["confirmed"]), ("mail", "jonas@atlas.example", pc.CONFIRM_SAY["confirmedOnce"] + pc.mail_answer_say("jonas@atlas.example")))

    def start(self, replies, platform, sender, marks=None, **home):
        h, relay, plugin = self.setup(replies, marks=marks or self.NO_KEY, **home)
        self.h, self.relay, self.plugin, self.platform, self.sender, self.n = h, relay, plugin, platform, sender, 0
        return h, relay, plugin

    def pre(self, turn, sender=None, **over):
        """A tool call in a turn of its own choice, after that turn's pre_llm_call, with an id of its own."""
        f = copy.deepcopy(FIX["telegram_stranger_refund"])
        self.h.turn(dict(f["pre_llm_call"], platform=self.platform, sender_id=sender or self.sender, turn_id=turn))
        self.n += 1
        return dict(f["pre_tool_call"], turn_id=turn, tool_call_id="call_%d" % self.n, **over)

    def refund(self, turn, over=None, tool=None, sender=None):
        pre = self.pre(turn, sender)
        pre["args"].update(over or {})
        if tool is not None:
            pre["tool_name"] = tool
        return pre

    def run_(self, pre):
        """True when the tool may run."""
        return not self.h.tool(pre)["blocked"]

    def result(self, pre, **over):
        self.h.after(after_of({"pre_tool_call": pre}, **over))

    def confirm(self, turn, args):
        pre = self.pre(turn, tool_name="confirm_identity", args=args)
        self.assertEqual(self.h.tool(pre), {"blocked": False})
        return self.plugin.confirm_identity(args, session_id=pre["session_id"])

    def during(self, path, nth, work):
        """Runs work while the relay's nth answer on path is on its way."""
        real, seen = self.plugin.guard.post, []

        def post(url, *rest):
            out = real(url, *rest)
            if url.endswith(path):
                seen.append(url)
                if len(seen) == nth:
                    work()
            return out

        self.plugin.guard.post = post

    def confirms(self):
        return [s for s in self.relay.sent if s["url"].endswith("/verify/confirm")]

    def asks(self):
        return [s for s in self.relay.sent if s["url"].endswith("/verify")]

    @on_both_channels
    def test_a_code_is_asked_then_the_call_runs(self, platform, sender, go):
        for first, over in ((self.WAITS, {"result": '{"refunded": true}'}), (self.REFUSED_ONE, {"result": "{}"}), (self.WAITS, {"status": "error", "result": "the payment service did not answer"})):
            self.start([first, self.SENT_CODE, self.ALLOWED, self.REPORTED, self.OK], platform, sender)
            self.assertFalse(self.run_(self.refund("t1")))
            self.assertEqual(self.confirm("t1", {}), pc.CONFIRM_SAY["sent"])
            ran = self.refund("t2")
            self.assertTrue(self.run_(ran))
            self.result(ran, **over)
            self.assertEqual(self.confirm("t3", self.READ), pc.CONFIRM_SAY["cannotRan"])
            self.assertEqual(self.confirm("t4", self.READ), pc.CONFIRM_SAY["cannotRan"])
            self.assertEqual(self.confirms(), [])

    def asked_with_no_refused_call(self, platform, turn):
        """A code is sent where it confirms the person; elsewhere a code is for one refused call, and there is none."""
        mail = platform == "mail"
        self.assertEqual(self.confirm(turn, {}), pc.CONFIRM_SAY["cannot" if mail else "sent"])
        self.assertEqual(len(self.asks()), 0 if mail else 1)

    @on_both_channels
    def test_a_code_asked_in_the_turn_where_a_call_ran(self, platform, sender, go):
        for first in ([], [self.WAITS]):
            self.start([*first, self.ALLOWED, self.SENT_CODE], platform, sender)
            for _ in first:
                self.run_(self.refund("t1"))
            self.assertTrue(self.run_(self.refund("t2")))
            self.asked_with_no_refused_call(platform, "t2")

    @on_both_channels
    def test_after_two_calls_that_ran_in_different_turns_the_code_names_the_last_one(self, platform, sender, go):
        self.start([self.ALLOWED, self.ALLOWED, self.SENT_CODE], platform, sender)
        self.run_(self.refund("t1", tool="order_status"))
        self.run_(self.refund("t2"))
        self.asked_with_no_refused_call(platform, "t2")
        if platform != "mail":
            self.assertEqual(self.asks()[0]["body"]["what"], {"operation": "money.refund"})

    # Second attack review of #919, L2.
    @on_both_channels
    def test_a_lookup_ran_then_in_the_same_turn_a_code_is_asked_for_a_refund_not_tried_yet(self, platform, sender, go):
        self.start([self.ALLOWED, self.SENT_CODE, self.OK], platform, sender)
        self.run_(self.refund("t1", tool="order_status"))
        self.asked_with_no_refused_call(platform, "t1")
        if platform != "mail":
            self.assertEqual(self.confirm("t2", self.READ), go)

    def test_a_lookup_ran_a_code_is_asked_the_same_lookup_runs_again(self):
        self.start([self.ALLOWED, self.SENT_CODE, self.ALLOWED, self.REPORTED, self.OK], *self.CHANNELS[0][:2])
        self.run_(self.refund("t1", tool="order_status"))
        self.assertEqual(self.confirm("t2", {}), pc.CONFIRM_SAY["sent"])
        again = self.refund("t2", tool="order_status")
        self.run_(again)
        self.result(again, result="{}")
        self.assertEqual(self.confirm("t3", self.READ), pc.CONFIRM_SAY["cannot"])
        self.assertEqual(self.confirms(), [])

    @on_both_channels
    def test_in_the_same_turn_the_call_runs_while_its_code_is_asked_or_read_back(self, platform, sender, go):
        self.start([self.WAITS, self.SENT_CODE, self.ALLOWED], platform, sender)
        self.run_(self.refund("t1"))
        self.during("/verify", 1, lambda: self.assertTrue(self.run_(self.refund("t2"))))
        self.assertEqual(self.confirm("t2", {}), pc.CONFIRM_SAY["cannotRan"])
        self.start([self.WAITS, self.SENT_CODE, self.OK, self.ALLOWED], platform, sender)
        self.run_(self.refund("t1"))
        self.confirm("t1", {})
        self.during("/verify/confirm", 1, lambda: self.assertTrue(self.run_(self.refund("t2"))))
        self.assertEqual(self.confirm("t2", self.READ), pc.CONFIRM_SAY["cannotRan"])

    @on_both_channels
    def test_a_confirmation_stays_legitimate_while_the_call_has_not_run(self, platform, sender, go):
        # Still waiting, or refused again with no check (an outage).
        for meanwhile in (self.WAITS, "network"):
            self.start([self.WAITS, self.SENT_CODE, meanwhile, self.OK], platform, sender)
            self.run_(self.refund("t1"))
            self.confirm("t1", {})
            self.assertFalse(self.run_(self.refund("t2")))
            self.assertEqual(self.confirm("t2", self.READ), go)

    @on_both_channels
    def test_only_the_very_call_that_ran(self, platform, sender, go):
        # With the order as the key, as the builder marks it: the same order with another amount is the same action, yet another call.
        for marks, over, tool in ((self.NO_KEY, {}, "order_status"), (self.NO_KEY, self.ORDER2, None), (MARKS, {"amount": 20}, None)):
            self.start([self.WAITS, self.SENT_CODE, self.ALLOWED, self.OK], platform, sender, marks)
            self.run_(self.refund("t1"))
            self.assertEqual(self.confirm("t1", {}), pc.CONFIRM_SAY["sent"])
            self.assertTrue(self.run_(self.refund("t2", over, tool)))
            self.assertEqual(self.confirm("t3", self.READ), go)
            self.assertEqual(len(self.confirms()), 1)

    # Attack review of #919.
    @on_both_channels
    def test_f1_one_request_ran_the_refused_one_is_another_or_the_same_refused_again(self, platform, sender, go):
        for replies, calls in (
            ([self.REFUSED_ONE, self.ALLOWED], [self.ORDER2, {}]),
            ([self.ALLOWED, self.REFUSED_ONE], [{}, self.ORDER2]),
            ([self.ALLOWED, self.REFUSED_ONE], [{}, {}]),
            # Refused with no check: an outage.
            ([self.ALLOWED, "network"], [{}, self.ORDER2]),
        ):
            self.start([self.WAITS, self.SENT_CODE, *replies, self.OK], platform, sender)
            self.run_(self.refund("t1"))
            self.confirm("t1", {})
            for over in calls:
                self.run_(self.refund("t2", over))
            self.assertEqual(self.confirm("t3", self.READ), pc.CONFIRM_SAY["cannot"])
            self.assertEqual(self.confirms(), [])

    def test_f1_the_request_runs_while_its_code_is_read_back_and_the_refused_one_is_another(self):
        self.start([self.WAITS, self.SENT_CODE, self.REFUSED_ONE, self.OK, self.ALLOWED], *self.CHANNELS[0][:2])
        self.run_(self.refund("t1"))
        self.confirm("t1", {})
        self.run_(self.refund("t1", self.ORDER2))
        self.during("/verify/confirm", 1, lambda: self.assertTrue(self.run_(self.refund("t2"))))
        self.assertEqual(self.confirm("t2", self.READ), pc.CONFIRM_SAY["cannot"])

    @on_both_channels
    def test_f2_in_a_later_turn_a_code_asked_before_the_call_is_tried(self, platform, sender, go):
        # A lookup ran, then a refund not tried yet; a refund ran, then the same one is wanted again.
        for tool in ("order_status", None):
            self.start([self.ALLOWED, self.SENT_CODE, self.OK], platform, sender)
            self.assertTrue(self.run_(self.refund("t1", tool=tool)))
            if platform == "mail":
                # There a code is for one refused call, and there is none.
                self.assertEqual(self.confirm("t2", {}), pc.CONFIRM_SAY["cannot"])
                self.assertEqual(self.asks(), [])
            else:
                self.assertEqual(self.confirm("t2", {}), pc.CONFIRM_SAY["sent"])
                self.assertEqual(self.confirm("t3", self.READ), go)

    def test_f2_a_code_sent_with_no_refused_call_is_not_confirmed_once_the_call_it_names_runs(self):
        self.start([self.ALLOWED, self.SENT_CODE, self.ALLOWED, self.OK], *self.CHANNELS[0][:2])
        self.run_(self.refund("t1"))
        self.assertEqual(self.confirm("t2", {}), pc.CONFIRM_SAY["sent"])
        self.run_(self.refund("t3"))
        self.assertEqual(self.confirm("t3", self.READ), pc.CONFIRM_SAY["cannot"])
        self.assertEqual(self.confirms(), [])

    @on_both_channels
    def test_a_code_read_back_with_none_asked_is_only_a_wrong_code(self, platform, sender, go):
        self.start([self.ALLOWED], platform, sender)
        self.run_(self.refund("t1", tool="order_status"))
        self.assertEqual(self.confirm("t1", self.READ), pc.CONFIRM_SAY["wrong"])

    def test_a_call_that_runs_while_its_own_code_is_asked_leaves_an_earlier_code(self):
        self.start([self.WAITS, self.SENT_CODE, self.WAITS, self.SENT_CODE, self.ALLOWED, self.OK], *self.CHANNELS[0][:2])
        self.run_(self.refund("t1"))
        self.confirm("t1", {})
        self.run_(self.refund("t2", self.ORDER2))
        self.during("/verify", 1, lambda: self.assertTrue(self.run_(self.refund("t2", self.ORDER2))))
        self.assertEqual(self.confirm("t2", {}), pc.CONFIRM_SAY["cannotRan"])
        self.assertEqual(self.confirm("t3", self.READ), pc.CONFIRM_SAY["confirmed"])

    @on_both_channels
    def test_the_same_request_later_the_call_tried_first(self, platform, sender, go):
        self.start([self.REFUSED_ONE, self.SENT_CODE, self.OK, self.ALLOWED, self.REFUSED_ONE, self.SENT_CODE, self.OK], platform, sender)
        for a, b in (("t1", "t2"), ("t4", "t5")):
            self.assertFalse(self.run_(self.refund(a)))
            self.assertEqual(self.confirm(a, {}), pc.CONFIRM_SAY["sent"])
            self.assertEqual(self.confirm(b, self.READ), go)
            if a == "t1":
                self.assertTrue(self.run_(self.refund("t3")))

    @on_both_channels
    def test_f3_allowed_but_no_result_came_by_a_later_turn(self, platform, sender, go):
        """Another plugin registered after ours blocks the allowed call: Hermes never runs it, so no result comes."""
        h, _, _ = self.start([self.WAITS, self.SENT_CODE, self.ALLOWED, self.OK], platform, sender)
        self.run_(self.refund("t1"))
        self.confirm("t1", {})
        h.hooks["pre_tool_call"].append(lambda **kw: {"action": "block", "message": "another plugin"})
        self.assertFalse(self.run_(self.refund("t2")))
        h.hooks["pre_tool_call"].pop()
        # In its own turn the tool may still be running.
        self.assertEqual(self.confirm("t2", self.READ), pc.CONFIRM_SAY["cannotRan"])
        self.assertEqual(self.confirm("t3", self.READ), pc.CONFIRM_SAY["cannot"])
        self.assertEqual(self.confirms(), [])

    @on_both_channels
    def test_f4_a_code_still_confirms_after_another_call_ran_and_an_outage(self, platform, sender, go):
        self.start([self.REFUSED_ONE, self.SENT_CODE, self.REFUSED_ONE, self.ALLOWED, "network", self.OK], platform, sender)
        self.run_(self.refund("t1"))
        self.confirm("t1", {})
        self.run_(self.refund("t2", self.ORDER2))
        self.assertTrue(self.run_(self.refund("t2", self.ORDER2)))
        self.assertFalse(self.run_(self.refund("t2", tool="order_status")))
        self.assertEqual(self.confirm("t3", self.READ), go)

    @on_both_channels
    def test_f6_in_a_shared_conversation_the_same_call_made_by_someone_else_or_by_the_owner(self, platform, sender, go):
        for other, owner in (("777", False), ("900", True)):
            self.start([self.REFUSED_ONE, self.SENT_CODE, self.ALLOWED, self.REPORTED, self.OK], platform, sender, settings={"owner_senders": [{"channel": platform, "id": "900"}]})
            self.run_(self.refund("t1", tool="my_orders"))
            self.confirm("t1", {})
            theirs = self.refund("t2", tool="my_orders", sender=other)
            self.assertTrue(self.run_(theirs))
            self.result(theirs, result="{}")
            self.assertEqual(self.confirm("t3", self.READ), pc.CONFIRM_SAY["cannotRan"] if owner else go)


class OnlyTheOwnToolGoesUnchecked(Base):
    """Attack review of #686: confirm_identity goes unchecked only as this plugin's own handler, with exactly its two arguments."""

    REFUSED = answer(outcome="deny", say="Refused. This cannot be done here.")

    def test_anything_else_under_the_name_is_checked_like_any_tool(self):
        h, relay, plugin = self.setup([self.REFUSED] * 6)
        f = FIX["telegram_stranger_refund"]
        h.turn(f["pre_llm_call"])
        call = lambda name, args: h.tool(dict(f["pre_tool_call"], tool_name=name, args=args))
        # Another case of the name: another tool.
        self.assertTrue(call("Confirm_Identity", {"person": "Jonas"})["blocked"])
        # Any other argument.
        self.assertTrue(call("confirm_identity", {"person": "Jonas", "command": "rm -rf /"})["blocked"])
        self.assertTrue(call("confirm_identity", {"code": True})["blocked"])
        # Another plugin's handler under the name (an override), or a registry that cannot be read.
        other = SimpleNamespace(confirm_identity=lambda *a, **k: "")
        plugin.tool_entry = lambda name: SimpleNamespace(handler=other.confirm_identity)
        self.assertTrue(call("confirm_identity", {"person": "Jonas"})["blocked"])
        plugin.tool_entry = lambda name: None
        # A registry that cannot be read is said once, as a warning: the tool then never works.
        with self.assertLogs("overtable", level="WARNING") as said:
            self.assertTrue(call("confirm_identity", {"person": "Jonas"})["blocked"])
        self.assertEqual(sum("registry cannot be read" in line for line in said.output), 1)
        plugin.tool_entry = overtable._registry_entry
        with self.assertNoLogs("overtable", level="WARNING"):
            self.assertTrue(call("confirm_identity", {"person": "Jonas"})["blocked"])
        self.assertEqual(len(relay.sent), 6)
        # The own handler, exactly its arguments: through, nothing asked.
        plugin.tool_entry = lambda name: SimpleNamespace(handler=plugin.confirm_identity)
        self.assertEqual(call("confirm_identity", {"person": "Jonas", "code": 123456}), {"blocked": False})
        self.assertEqual(len(relay.sent), 6)

    def test_who_wrote_is_read_once(self):
        h, relay, plugin = self.setup([self.REFUSED, {"status": 200, "body": {"verification": "pv_one"}}])
        f = FIX["telegram_stranger_refund"]
        h.turn(f["pre_llm_call"])
        h.tool(f["pre_tool_call"])
        self.assertEqual(h.tool(dict(f["pre_tool_call"], tool_name="confirm_identity", args={})), {"blocked": False})
        with self.assertLogs("overtable", level="INFO"):
            self.assertEqual(plugin.confirm_identity({}, session_id=f["pre_tool_call"]["session_id"]), pc.CONFIRM_SAY["sent"])
        # A second run of the tool with no pre_tool_call of its own has no one to confirm.
        with self.assertLogs("overtable", level="INFO"):
            self.assertEqual(plugin.confirm_identity({}, session_id=f["pre_tool_call"]["session_id"]), pc.CONFIRM_SAY["cannot"])
        self.assertEqual(len(relay.sent), 2)


class OnlyInTheBackground(Base):
    """Review of #684: the report never holds up post_tool_call, and a report that timed out is never sent again."""

    def test_post_tool_call_returns_at_once_and_the_report_goes_in_a_thread(self):
        h, relay, plugin = self.setup([answer(), KEPT])
        del plugin.background  # the plugin's own: a thread
        threads = []
        real = overtable.threading.Thread

        def spy(*a, **kw):
            t = real(*a, **kw)
            threads.append(t)
            return t

        f = FIX["telegram_stranger_refund"]
        h.turn(f["pre_llm_call"])
        h.tool(f["pre_tool_call"])
        with mock.patch.object(overtable.threading, "Thread", side_effect=spy), self.assertLogs("overtable", level="DEBUG"):
            h.after(after_of(f, result={"done": True}))
            # The hook started the report's thread and returned; that thread makes the call (its deadline thread is "overtable-check").
            self.assertEqual(threads[0].name, "overtable-result")
            threads[0].join(5)
        self.assertEqual(relay.sent[1]["url"], RESULT)

    def test_a_report_waits_at_most_1_5_s_and_is_not_sent_again(self):
        calls = []

        def slow(url, headers, body, timeout_s):
            calls.append(timeout_s)
            raise TimeoutError()

        line = pc.report_result("https://app.overtable.dev", KEY, "chk_1", False, {"done": True}, 10_000, slow)
        self.assertEqual(calls, [1.5])
        self.assertEqual((line["kept"], line["failure"], line["fallback"]), (False, "timeout", False))


class ResultFieldsLikeTypeScript(unittest.TestCase):
    """Review of #684: the Python port keeps what the TypeScript core keeps."""

    def test_a_huge_int_is_dropped_never_raised_and_the_rest_is_kept(self):
        self.assertEqual(pc.result_fields({"huge": 10**400, "big": 2**60, "n": 3, "done": True}), {"big": float(2**60), "n": 3, "done": True})
        self.assertEqual(pc.result_fields(json.dumps({"huge": 10**400, "ok": "yes"})), {"ok": "yes"})

    def test_a_name_ending_in_a_newline_is_not_a_plain_name(self):
        self.assertEqual(pc.result_fields({"done\n": True, "ok": 1}), {"ok": 1})
