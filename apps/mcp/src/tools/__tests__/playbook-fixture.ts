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
        return fetch(url + target.pathname + target.search, init);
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
    const result = (await invoke(lookup)) as { playbooks: Array<{ id: string; code: string }> };
    expect(result).toMatchObject({ playbooks: [{ id: playbook.id, code }] });
    const report = (outcome: string) =>
      invoke({ action: "report", playbookId: playbook.id, outcome });
    if (run) {
      // Only run the exact reviewed fixture, inside the sandboxed worker.
      await run(result.playbooks[0]!.code);
      expect(await report("ok")).toMatchObject({ runs_succeeded: 1 });
    }
    for (let i = 1; i <= 3; i++) expect(await report("failed")).toMatchObject({ runs_failed: i });
    expect(await invoke(lookup)).toEqual({ ok: true, playbooks: [] });
  } finally {
    await server.close();
    pairing.close();
  }
}
