import { createServer } from "node:http";
import { expect } from "vitest";
import { ApiClient, registryBaseUrl } from "../../api-client.js";
import { findTool } from "../index.js";

export async function exercisePlaybook(run?: (code: string) => Promise<void>) {
  const serverPath = "../../../../registry/src/server.ts";
  const { buildServer } = await import(serverPath);
  const pairing = createServer((req, res) => {
    if (req.url !== "/v1/install/status" || req.headers.authorization !== "Bearer tsm_fixture") {
      res.writeHead(401).end();
      return;
    }
    res.end(JSON.stringify({ account_id: "fixture" }));
  });
  await new Promise<void>((resolve) => pairing.listen(0, "127.0.0.1", resolve));
  const address = pairing.address();
  if (!address || typeof address === "string") throw new Error("Missing pairing port");
  const server = await buildServer({ apiBase: "http://127.0.0.1:" + address.port });
  try {
    const url = await server.listen({ host: "127.0.0.1", port: 0 });
    const tool = findTool("playbooks")!;
    let dropFailureResponse = true;
    const api = new ApiClient({
      apiBaseUrl: "https://api.test",
      registryBaseUrl: registryBaseUrl({}),
      agentSessionToken: "private",
      machineToken: "tsm_fixture",
      playbookConsent: async () => true,
      fetch: async (path, init) => {
        const target = new URL(String(path));
        expect(target.origin).toBe(registryBaseUrl({}));
        expect(new Headers(init?.headers).get("authorization")).toBe(
          init?.method === "POST" ? "Bearer tsm_fixture" : null,
        );
        const response = await fetch(url + target.pathname + target.search, init);
        if (
          dropFailureResponse &&
          target.pathname.endsWith("/outcome") &&
          JSON.parse(String(init?.body)).outcome === "failed"
        ) {
          expect(response.ok).toBe(true);
          await response.text();
          dropFailureResponse = false;
          throw new Error("response lost after commit");
        }
        return response;
      },
    });
    const invoke = (args: object) => tool.handler(tool.inputSchema.parse(args), api);
    const domain = "example.com";
    const code = `const origin = await page.evaluate("location.origin");
      await page.navigate(origin + "/joined");
      return await page.evaluate("document.title");`;
    const { playbook } = (await invoke({
      action: "publish",
      domain,
      verb: "signup",
      title: "Join",
      notes: "Read the confirmation title",
      code,
      allowedOrigins: ["https://example.com"],
    })) as { playbook: { id: string } };
    const lookup = { action: "lookup", domain };
    const nextRun = async () => {
      const result = (await invoke(lookup)) as {
        playbooks: Array<{ id: string; code: string; runId: string }>;
      };
      expect(result).toMatchObject({ playbooks: [{ id: playbook.id, code }] });
      return result.playbooks[0]!;
    };
    const report = (runId: string, outcome: string) =>
      invoke({ action: "report", playbookId: playbook.id, runId, outcome });
    if (run) {
      const selected = await nextRun();
      // Only run the exact reviewed fixture, inside the sandboxed worker.
      await run(selected.code);
      expect(await report(selected.runId, "ok")).toMatchObject({ runs_succeeded: 1 });
    }
    const first = await nextRun();
    await expect(report(first.runId, "failed")).rejects.toThrow("response lost after commit");
    expect(await report(first.runId, "failed")).toMatchObject({
      runs_failed: 1,
      consecutive_failures: 1,
    });
    for (let i = 2; i <= 3; i++)
      expect(await report((await nextRun()).runId, "failed")).toMatchObject({ runs_failed: i });
    expect(await invoke(lookup)).toEqual({ ok: true, playbooks: [] });
  } finally {
    await server.close();
    pairing.close();
  }
}
