import { expect, test } from "bun:test";
import { endLeaderEnvs, waitFor } from "../helpers/leader-env.ts";

// A failed or timed-out test's body keeps running after bun moves on: its waits must not poll a torn-down env.
test("a teardown stops a wait in progress: its check is never called again and the wait never settles", async () => {
  let checks = 0;
  let settled = false;
  void waitFor("something that never comes", 10_000, () => {
    checks++;
    return false;
  }).finally(() => {
    settled = true;
  });
  await Bun.sleep(100);
  expect(checks).toBeGreaterThan(0);
  await endLeaderEnvs();
  const atTeardown = checks;
  await Bun.sleep(200);
  expect(checks).toBe(atTeardown);
  expect(settled).toBe(false);
});

test("a wait begun after a teardown polls as usual", async () => {
  await endLeaderEnvs();
  let checks = 0;
  expect(await waitFor("the third check", 5_000, () => ++checks >= 3 && checks)).toBe(3);
});
