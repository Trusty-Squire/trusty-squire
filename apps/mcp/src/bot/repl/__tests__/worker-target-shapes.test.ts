// The REPL page API accepts the target forms `page.observe()` returns: a bare
// `ref_...` string or an observed element object both reach the broker as
// `{ kind: "ref", ref }`. Explicit targets pass through unchanged.

import { afterEach, describe, expect, it } from "vitest";
import type { BrokerRpcMethod } from "../../broker/protocol.js";
import { ReplWorkerHost } from "../worker-host.js";

describe("REPL worker page target shapes", () => {
  const hosts: ReplWorkerHost[] = [];
  afterEach(async () => {
    while (hosts.length > 0) await hosts.pop()!.close();
  });

  it("turns observed refs and elements into ref targets", async () => {
    const calls: Array<{ method: BrokerRpcMethod; params: Record<string, unknown> }> = [];
    const host = new ReplWorkerHost({
      dispatchRpc: async (callId, method, params) => {
        calls.push({ method, params });
        return {
          ok: true,
          result: {},
          receipt: {
            version: 1,
            callId,
            method,
            status: "ok",
            principal: { agentId: "agent", clientId: "client" },
            startedAt: 0,
            finishedAt: 0,
          },
        };
      },
    });
    hosts.push(host);
    await host.ensureStarted();

    const element = {
      ref: "ref_element",
      tag: "button",
      visibleText: "Sign in with Google",
      frameOrigin: "https://challenges.cloudflare.com",
    };
    const turn = await host.eval(`
      const el = ${JSON.stringify(element)};
      await page.click("ref_bare");
      await page.click(el);
      await page.type("ref_input", "hello");
      await page.select(el, "Canada");
      await page.fillIdentity("ref_first", "first_name");
      await page.scroll("down", "ref_box");
      await page.click({ kind: "selector", selector: "#submit" });
      await page.click({ kind: "ref", ref: "ref_explicit", frame: { framePath: "1", frameOrigin: "https://a.test", frameUrl: "https://a.test/" } });
      return "done";
    `);
    expect(turn.ok).toBe(true);

    expect(calls.map((c) => [c.method, c.params.target])).toEqual([
      ["page.click", { kind: "ref", ref: "ref_bare" }],
      ["page.click", { kind: "ref", ref: "ref_element" }],
      ["page.type", { kind: "ref", ref: "ref_input" }],
      ["page.select", { kind: "ref", ref: "ref_element" }],
      ["page.fillIdentity", { kind: "ref", ref: "ref_first" }],
      ["page.scroll", { kind: "ref", ref: "ref_box" }],
      ["page.click", { kind: "selector", selector: "#submit" }],
      [
        "page.click",
        {
          kind: "ref",
          ref: "ref_explicit",
          frame: { framePath: "1", frameOrigin: "https://a.test", frameUrl: "https://a.test/" },
        },
      ],
    ]);
    expect(calls[2]?.params.text).toBe("hello");
    expect(calls[3]?.params.optionMatcher).toBe("Canada");
    expect(calls[4]?.params.field).toBe("first_name");
  });
});
