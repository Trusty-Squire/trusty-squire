import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  buildImportGraph,
  extractImportSpecs,
  hasBareDynamicImport,
  HUB_FILES,
  isHubFile,
  loadRealBrowserFiles,
  ownTestsFor,
  resolveSpecifier,
  selectDirectImportTests,
} from "./related-tests.mjs";

const packageRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const graph = buildImportGraph(packageRoot);
const realBrowserFiles = loadRealBrowserFiles(packageRoot);

function select(changed) {
  return selectDirectImportTests({
    packageRoot,
    changedFiles: Array.isArray(changed) ? changed : [changed],
    graph,
    realBrowserFiles,
  });
}

describe("direct-import selection", () => {
  it("maps a leaf module to its own test and direct importers without walking through hubs", () => {
    const { tests, notes } = select("src/bot/card-value-output-mask.ts");
    expect(tests).toContain("src/bot/__tests__/card-value-output-mask.test.ts");
    expect(notes).toContain("skipped-hub-hop:src/bot/driver/squirewright/driver.ts");
    expect(tests).not.toContain("src/bot/__tests__/connect-finish-real-chrome.test.ts");
    expect(tests.length).toBeLessThan(10);
  });

  it("follows a new URL module edge", () => {
    const specs = extractImportSpecs(
      [
        'import { fileURLToPath } from "node:url";',
        'const compiled = fileURLToPath(new URL("./browser-scope.js", import.meta.url));',
        'const source = fileURLToPath(new URL("./browser-scope.ts", import.meta.url));',
      ].join("\n"),
    );
    expect(specs).toEqual(["node:url", "./browser-scope.js", "./browser-scope.ts"]);
    expect(resolveSpecifier(packageRoot, "src/bot/browser-process-runtime.ts", "./browser-scope.ts"))
      .toBe("src/bot/browser-scope.ts");
  });

  it("treats vi.mock as a direct import and loads surviving real-browser tier paths", () => {
    expect(realBrowserFiles).not.toContain("src/bot/__tests__/autocomplete-commit-confirm.test.ts");
    expect(realBrowserFiles.every((file) => /\.test\.(ts|mjs)$/.test(file))).toBe(true);
    expect(realBrowserFiles).toContain("src/bot/__tests__/connect-finish-real-chrome.test.ts");
    const specs = extractImportSpecs('vi.mock("../google-login.js", async (importOriginal) => ({}));');
    expect(specs).toEqual(["../google-login.js"]);
  });

  it("does not treat runtime new URL(pageUrl) as a module edge", () => {
    expect(extractImportSpecs("const host = new URL(url).hostname;")).toEqual([]);
  });

  it("flags a bare dynamic import as unprovable", () => {
    expect(hasBareDynamicImport("await import(variableName)")).toBe(true);
    expect(hasBareDynamicImport('await import("./repl.js")')).toBe(false);
  });

  it("names collocated own tests only, not every test in the directory", () => {
    expect(ownTestsFor("src/bot/proxy.ts", graph.files)).toEqual([
      "src/bot/__tests__/proxy.test.ts",
    ]);
  });

  it("knows the hub overlay list the fail-closed planner will use", () => {
    expect(HUB_FILES).toContain("src/bot/driver/squirewright/driver.ts");
    expect(HUB_FILES).toContain("src/bot/broker/operator.ts");
    expect(isHubFile("src/bot/proxy.ts")).toBe(false);
  });
});
