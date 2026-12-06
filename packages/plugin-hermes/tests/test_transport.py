"""The port's own transport and state, on this machine's loopback only (attack re-review of #627, B2).

urllib_post is the one real transport of the Hermes plugin: every other test injects ``post``. Here it
talks to small HTTP servers on 127.0.0.1, started and closed by each test: a redirect is never
followed, so the key never reaches the address it points to; the proxy variables of the environment
are never used; any status comes back as it is; an answer over 64 KB is not read.
"""

import http.server
import json
import os
import subprocess
import sys
import threading
import unittest
from unittest import mock

from overtable import people_check as pc

KEY = "ot_agent_key_secret_value_123"


class _Server:
    """One loopback HTTP server; `reply(handler)` answers each request; `seen` keeps the headers it got."""

    def __init__(self, reply):
        self.seen = []
        outer = self

        class Handler(http.server.BaseHTTPRequestHandler):
            def _any(self):
                length = int(self.headers.get("content-length") or 0)
                if length:
                    self.rfile.read(length)
                outer.seen.append({"path": self.path, "authorization": self.headers.get("authorization"), "method": self.command, "length": length})
                reply(self)

            do_POST = _any
            do_GET = _any

            def log_message(self, *args):
                pass

        self.httpd = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self.port = self.httpd.server_address[1]
        # A short poll: each shutdown waits for it, and the whole Python run stays well under its 5 s.
        self.thread = threading.Thread(target=self.httpd.serve_forever, kwargs={"poll_interval": 0.02}, daemon=True)
        self.thread.start()

    @property
    def url(self):
        return "http://127.0.0.1:%d" % self.port

    def close(self):
        self.httpd.shutdown()
        self.httpd.server_close()
        self.thread.join(5)


def _send(handler, status, body=b"", headers=None):
    handler.send_response(status)
    for k, v in (headers or {}).items():
        handler.send_header(k, v)
    handler.send_header("content-length", str(len(body)))
    handler.end_headers()
    handler.wfile.write(body)


class Transport(unittest.TestCase):
    def server(self, reply):
        s = _Server(reply)
        self.addCleanup(s.close)
        return s

    def post(self, url):
        return pc.urllib_post(url + pc.PEOPLE_CHECK_PATH, {"authorization": "Bearer " + KEY, "content-type": "application/json"}, b"{}", 3.0)

    def test_a_redirect_is_never_followed_and_the_key_goes_nowhere_else(self):
        elsewhere = self.server(lambda h: _send(h, 200, b"{}"))
        for status in (301, 302, 303, 307, 308):
            with self.subTest(status=status):
                relay = self.server(lambda h, s=status: _send(h, s, b"", {"location": elsewhere.url + pc.PEOPLE_CHECK_PATH}))
                self.assertEqual(self.post(relay.url), (status, b""))
                self.assertEqual(len(relay.seen), 1)
        self.assertEqual(elsewhere.seen, [])
        # And through the guard: an answer that refuses, never an outage.
        relay = self.server(lambda h: _send(h, 302, b"", {"location": elsewhere.url}))
        guard = pc.Guard(url=relay.url, agent_key=KEY, marks={})
        d = guard.decide({"channel": "telegram", "sender": "1", "owner": False}, "web_search", {"q": "x"})
        self.assertEqual((d["action"], d["basis"]), ("refuse", "rejected"))
        self.assertEqual(elsewhere.seen, [])

    def test_the_proxy_of_the_environment_is_never_used(self):
        # In a child process started with the proxy variables set: the module's opener is built at
        # import, so only a process that starts with them shows what it does (round-3 re-review).
        proxy = self.server(lambda h: _send(h, 200, b"{}"))
        relay = self.server(lambda h: _send(h, 200, b"{}"))
        env = {k: v for k, v in os.environ.items() if k.lower() not in ("no_proxy", "http_proxy", "https_proxy", "all_proxy")}
        env.update({"http_proxy": proxy.url, "HTTP_PROXY": proxy.url, "https_proxy": proxy.url, "all_proxy": proxy.url})
        root = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
        code = (
            "import sys; sys.path.insert(0, sys.argv[1]); sys.dont_write_bytecode = True\n"
            "from overtable import people_check as pc\n"
            "status, _ = pc.urllib_post(sys.argv[2], {'authorization': 'Bearer ' + sys.argv[3]}, b'{}', 3.0)\n"
            "print(status)\n"
        )
        out = subprocess.run([sys.executable, "-I", "-B", "-c", code, root, relay.url + pc.PEOPLE_CHECK_PATH, KEY], env=env, capture_output=True, text=True, timeout=30)
        self.assertEqual((out.returncode, out.stdout.strip()), (0, "200"), out.stderr)
        self.assertEqual(proxy.seen, [])
        self.assertEqual([s["authorization"] for s in relay.seen], ["Bearer " + KEY])

    def test_the_mode_question_is_a_get_with_nothing_in_it(self):
        relay = self.server(lambda h: _send(h, 200, b'{"mode":"enforcing","line":"Enforcing: your rules decide."}'))
        res = pc.call_mode(relay.url + pc.PEOPLE_MODE_PATH, KEY, 3000, pc.urllib_post)
        self.assertEqual(res, {"ok": True, "observing": False})
        self.assertEqual([(s["method"], s["path"], s["length"]) for s in relay.seen], [("GET", "/v1/people/mode", 0)])

    def test_every_status_comes_back_as_it_is(self):
        for status in (400, 401, 403, 404, 423, 429, 500, 503):
            with self.subTest(status=status):
                relay = self.server(lambda h, s=status: _send(h, s, b'{"error":"x"}'))
                # Only a 404's body is read: it may be the "people checks are off here" answer.
                self.assertEqual(self.post(relay.url), (status, b'{"error":"x"}' if status == 404 else b""))

    def test_the_people_off_answer_carries_the_mode_and_a_bare_404_does_not(self):
        off = b'{"error":{"code":"people_off","message":"People checks are off here."},"peopleOff":true,"mode":"%s"}'
        for body, failure in ((off % b"observing", "people_off_observing"), (off % b"enforcing", "people_off"), (b"Not found", "http_404"), (b"{}", "http_404")):
            with self.subTest(body=body):
                relay = self.server(lambda h, b=body: _send(h, 404, b))
                self.assertEqual(pc.call_check(relay.url + pc.PEOPLE_CHECK_PATH, KEY, {}, 3000, pc.urllib_post), {"ok": False, "failure": failure})
                relay = self.server(lambda h, b=body: _send(h, 404, b))
                self.assertEqual(pc.call_mode(relay.url + pc.PEOPLE_MODE_PATH, KEY, 3000, pc.urllib_post), {"ok": False, "failure": failure})

    def test_an_answer_over_64_kb_is_not_read(self):
        big = json.dumps({"check": "chk_1", "outcome": "allow", "say": "x" * 70_000, "waits": None}).encode()
        relay = self.server(lambda h: _send(h, 200, big))
        status, raw = self.post(relay.url)
        self.assertEqual(status, 200)
        self.assertEqual(len(raw), pc.MAX_BODY + 1)
        res = pc.call_check(relay.url + pc.PEOPLE_CHECK_PATH, KEY, {"a": 1}, 3000, pc.urllib_post)
        self.assertEqual(res, {"ok": False, "failure": "malformed"})


class State(unittest.TestCase):
    def test_a_failed_save_clears_the_old_state(self):
        bind = pc.state_binding("https://relay.example", KEY)
        kept = {"value": {"bind": bind, "observing": 1_000_000, "owners": {}, "missed": 0}}

        class Store:
            def load(self):
                return kept["value"]

            def save(self, state):
                raise OSError("disk full")

            def clear(self):
                kept["value"] = None

        replies = [{"status": 200, "body": {"check": "chk_1", "outcome": "deny", "say": "Refused.", "waits": None, "owner": False, "observing": False}}]

        def post(url, headers, body, timeout_s):
            if not replies:
                raise OSError("ECONNREFUSED")
            r = replies.pop(0)
            return r["status"], json.dumps(r["body"]).encode()

        guard = pc.Guard(url="https://relay.example", agent_key=KEY, marks={}, state_store=Store(), post=post, now=lambda: 1_000_010)
        who = {"channel": "telegram", "sender": "1", "owner": False}
        self.assertEqual(guard.decide(who, "web_search", {"q": "x"})["action"], "refuse")
        self.assertIsNone(kept["value"])
        self.assertEqual(guard.decide(who, "web_search", {"q": "x"})["basis"], "unreachable")

    def test_a_state_dated_in_the_future_is_not_trusted(self):
        bind = pc.state_binding("https://relay.example", KEY)
        ahead = 1_000_000 + 2 * 3600 * 1000
        sender = "11223344"
        state = {"bind": bind, "observing": ahead, "owners": {pc.owner_digest("telegram", sender): ahead}, "missed": 0}
        store = pc.MemoryStateStore()
        store.save(state)

        def down(url, headers, body, timeout_s):
            raise OSError("ECONNREFUSED")

        guard = pc.Guard(url="https://relay.example", agent_key=KEY, marks={}, state_store=store, post=down, now=lambda: 1_000_000)
        d = guard.decide({"channel": "telegram", "sender": sender, "owner": True}, "web_search", {"q": "x"})
        self.assertEqual((d["action"], d["basis"]), ("refuse", "unreachable"))


if __name__ == "__main__":
    unittest.main()
