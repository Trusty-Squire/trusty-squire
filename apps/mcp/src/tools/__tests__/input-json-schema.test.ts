import { describe, expect, it } from "vitest";
import { AjvJsonSchemaValidator } from "@modelcontextprotocol/sdk/validation/ajv-provider.js";
import type { JsonSchemaType } from "@modelcontextprotocol/sdk/validation/types.js";
import { buildToolRegistry } from "../index.js";
import { inputJsonSchema } from "../input-json-schema.js";

const tools = buildToolRegistry({ TRUSTY_SQUIRE_DIAGNOSTICS: "1" });

function advertised(name: string) {
  const tool = tools.find((entry) => entry.name === name)!;
  return inputJsonSchema(tool.inputSchema);
}

describe("generated tool input schemas", () => {
  it("advertises only object roots with explicit properties", () => {
    for (const tool of tools) {
      const schema = inputJsonSchema(tool.inputSchema);
      expect(schema, tool.name).toMatchObject({ type: "object" });
      expect(schema.properties, tool.name).toBeTypeOf("object");
      expect(schema.anyOf, tool.name).toBeUndefined();
      expect(schema.oneOf, tool.name).toBeUndefined();
    }
  });

  it("validates repl tool input bounds", () => {
    const validator = new AjvJsonSchemaValidator();
    const repl = validator.getValidator(advertised("repl") as JsonSchemaType);
    expect(repl({ code: "return await page.observe();" }).valid).toBe(true);
    expect(repl({ code: "", timeoutMs: 1000 }).valid).toBe(false);
    expect(repl({ code: "return 1;", timeoutMs: 50 }).valid).toBe(false);
  });
});
