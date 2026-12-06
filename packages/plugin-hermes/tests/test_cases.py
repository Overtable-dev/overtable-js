"""The shared cases (packages/people-check/cases/guard-cases.json), replayed against the Python port.

The TypeScript core replays the same file (packages/people-check/src/cases.test.ts): both must give the
same decisions and send the same request bodies, digests included.
"""

import json
import os
import unittest

from overtable.people_check import Guard, parse_marks

CASES_PATH = os.path.join(os.path.dirname(__file__), "..", "..", "people-check", "cases", "guard-cases.json")


def replay(cases, steps):
    clock = [1_000_000]
    current = {"reply": None, "mode_reply": None, "sent": None}

    def post(url, headers, body, timeout_s):
        # The mode question is a GET with nothing in it, to the read-only route; never the one that registers.
        if body is None:
            assert url.endswith("/v1/people/mode") and "content-type" not in headers, url
            current["sent"] = {"get": "/v1/people/mode"}
            current["reply"] = current["mode_reply"]
        else:
            assert url.endswith("/v1/people/check"), url
            current["sent"] = json.loads(body.decode("utf-8"))
        reply = current["reply"]
        if reply is None:
            raise AssertionError("a call was made where none may be")
        if reply == "network":
            raise OSError("ECONNREFUSED")
        return reply["status"], json.dumps(reply["body"]).encode("utf-8")

    guard = Guard(
        url="https://relay.example",
        agent_key="k",
        marks=parse_marks(cases["marks"]),
        channel_aliases=cases["channelAliases"],
        post=post,
        now=lambda: clock[0],
    )
    out = []
    for step in steps:
        clock[0] += step.get("tick", 0)
        current["reply"] = step["reply"]
        current["mode_reply"] = step.get("modeReply", step["reply"])
        current["sent"] = None
        decision = guard.decide(step["call"]["who"], step["call"]["tool"], _expand(step["call"]["params"]))
        out.append((decision, current["sent"]))
    return out



def _expand(v):
    """{"$repeat": [text, count]} in a case is that text repeated: a value too large for the fixture file."""
    if isinstance(v, list):
        return [_expand(x) for x in v]
    if isinstance(v, dict):
        r = v.get("$repeat")
        if isinstance(r, list) and len(r) == 2 and isinstance(r[0], str) and isinstance(r[1], int):
            return r[0] * r[1]
        return {k: _expand(x) for k, x in v.items()}
    return v

class SharedCases(unittest.TestCase):
    def test_every_case(self):
        with open(CASES_PATH, encoding="utf-8") as f:
            cases = json.load(f)
        # Every case of the file, the same file the TypeScript core replays (src/cases.test.ts).
        self.assertGreaterEqual(len(cases["cases"]), 20)
        for case in cases["cases"]:
            with self.subTest(case=case["name"]):
                results = replay(cases, case["steps"])
                for i, step in enumerate(case["steps"]):
                    decision, sent = results[i]
                    for k, v in step["expect"].items():
                        self.assertEqual(decision.get(k), v, "%s, step %d, %s" % (case["name"], i, k))
                    if step["reply"] is None:
                        self.assertIsNone(sent, "%s, step %d: no call may be made" % (case["name"], i))
                    else:
                        self.assertIsNotNone(sent)
                    if "request" in step:
                        expected = dict(step["request"], key=step["runOnce"]) if "runOnce" in step else step["request"]
                        self.assertEqual(sent, expected, "%s, step %d: the request" % (case["name"], i))


if __name__ == "__main__":
    unittest.main()
