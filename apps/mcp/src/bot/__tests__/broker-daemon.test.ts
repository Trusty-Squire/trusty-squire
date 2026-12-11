import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { BrokerClientRegistry, retryableBrokerShutdown } from "../broker/daemon.js";
import { MultiProfileBrokerCustody } from "../broker/runtime.js";

it("does not count a status probe as an active broker client", () => {
  const clients = new BrokerClientRegistry();
  clients.admit("probe-1", true);
  expect(clients.idle()).toBe(true);
  expect(clients.counts("probe-1")).toBe(false);
  clients.touch("probe-1");
  expect(clients.idle()).toBe(true);
  clients.retire("probe-1");
  expect(clients.idle()).toBe(true);
});

it("stays non-idle while an ordinary client is connected", () => {
  const clients = new BrokerClientRegistry();
  clients.admit("client-1", false);
  expect(clients.counts("client-1")).toBe(true);
  expect(clients.idle()).toBe(false);
  clients.admit("probe-1", true);
  expect(clients.idle()).toBe(false);
  clients.retire("probe-1");
  expect(clients.idle()).toBe(false);
  clients.retire("client-1");
  expect(clients.idle()).toBe(true);
});

it("counts a client that first appears on a call, not a connect", () => {
  const clients = new BrokerClientRegistry();
  clients.touch("client-1");
  expect(clients.idle()).toBe(false);
});

it("allows a later signal to retry after cleanup cannot prove closure", async () => {
  let attempts = 0;
  const shutdown = retryableBrokerShutdown(async () => ++attempts === 2);
  await shutdown.run();
  expect(attempts).toBe(1);
  expect(shutdown.closing()).toBe(false);
  await shutdown.run();
  expect(attempts).toBe(2);
  expect(shutdown.closing()).toBe(true);
  await shutdown.run();
  expect(attempts).toBe(2);
});

it("a close that cannot drain while sessions remain leaves custody serving", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ts-daemon-custody-"));
  try {
    const custody = new MultiProfileBrokerCustody({
      defaultProfileDir: dir,
      preAcquiredProfiles: [dir],
    });
    let closed = false;
    const handle = await custody.acquireExternalCell({
      profileDir: dir,
      launch: async () => ({
        driver: { kind: "fake" },
        proxyKey: null,
        isClosed: () => closed,
        isProcessExited: () => closed,
        close: async () => {
          closed = true;
        },
      }),
    });
    await expect(custody.close()).resolves.toBe(false);
    expect(custody.custodyStatus().draining).toBe(false);
    await handle.release();
    await expect(custody.close()).resolves.toBe(true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
