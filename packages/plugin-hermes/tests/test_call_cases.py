"""The shared cases of the very call (packages/people-check/cases/call-cases.json), against the Python port.

The TypeScript core replays the same file (packages/people-check/src/call-cases.test.ts): both must give
one call the same id, and two calls different ones.
"""

import json
import os
import unittest

from overtable.people_check import exact_call_id

CASES_PATH = os.path.join(os.path.dirname(__file__), "..", "..", "people-check", "cases", "call-cases.json")


class SharedCallCases(unittest.TestCase):
    def test_every_call_has_the_id_of_the_typescript_core(self):
        with open(CASES_PATH, encoding="utf-8") as f:
            cases = json.load(f)["cases"]
        self.assertGreaterEqual(len(cases), 10)
        for case in cases:
            for params in case["params"]:
                with self.subTest(case=case["name"], params=params):
                    self.assertEqual(exact_call_id(case["tool"], params), case["id"])
        self.assertEqual(len({c["id"] for c in cases}), len(cases))


if __name__ == "__main__":
    unittest.main()
