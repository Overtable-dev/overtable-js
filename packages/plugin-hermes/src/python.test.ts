import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";

/**
 * The Hermes plugin is Python. Its tests (tests/test_cases.py: the shared cases of the core;
 * tests/test_plugin.py: the plugin in a stub of Hermes) run here in one python3 process, once, so they
 * run on every pull request that touches either core. No python3 on the machine is a failure, never a
 * skip: the CI container (node:22-bookworm) has one.
 */
it("the Hermes plugin's Python tests pass", () => {
  const cwd = fileURLToPath(new URL("..", import.meta.url));
  const r = spawnSync("python3", ["-I", "-B", "-m", "unittest", "discover", "-v", "-s", "tests", "-t", "."], {
    cwd,
    encoding: "utf8",
    timeout: 120_000,
    env: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: process.env.HOME ?? "/tmp", PYTHONDONTWRITEBYTECODE: "1" },
  });
  if (r.error) throw new Error(`python3 could not run: ${r.error.message}. The Hermes plugin's tests need python3 3.10 or later.`);
  const out = `${r.stdout}\n${r.stderr}`;
  expect(out, out).toMatch(/\nOK\b/);
  // "Ran 0 tests" ends in OK too: a discovery that found nothing is a failure. And the parity with the
  // TypeScript core must be there by name: the shared cases, and the real transport (attack re-review of #627).
  const ran = /\nRan (\d+) tests? in /.exec(out);
  expect(Number(ran?.[1] ?? 0), out).toBeGreaterThanOrEqual(29);
  for (const name of ["test_every_case (tests.test_cases.SharedCases", "test_a_redirect_is_never_followed_and_the_key_goes_nowhere_else (tests.test_transport"]) {
    expect(out.split("\n").some((l) => l.startsWith(name) && l.endsWith("... ok")), name).toBe(true);
  }
  expect(out, out).not.toMatch(/\bskipped\b|expected failure/);
  expect(r.status, out).toBe(0);
});
