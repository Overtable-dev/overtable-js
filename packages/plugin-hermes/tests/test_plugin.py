"""The Hermes plugin in a stub of Hermes: register(ctx) and the hooks' own kwargs (tests/fixtures).

No Hermes process, no model, no network: the relay is a stub ``post``. The stub resolves
pre_tool_call returns as hermes_cli/plugins.py does: a block needs a message, which becomes the tool's
result; a callback that raises blocks.
"""

import copy
import json
import os
import shutil
import stat
import tempfile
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
        self.sent.append({"url": url, "auth": headers.get("authorization"), "body": json.loads(body.decode("utf-8")), "timeout": timeout_s})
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
