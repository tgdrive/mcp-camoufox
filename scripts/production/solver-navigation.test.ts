import { expect, test } from "bun:test";
import type { Page } from "playwright-core";
import { S } from "../../src/state.js";
import { toolRegistry } from "../../src/server.js";
import "../../src/tools/solver.js";

async function solveWithPage(failure: "inspection" | "content" | "fatal") {
  const previous = { pages: S.pages, activePage: S.activePage, browserUp: S.browserUp };
  let failed = false, navigations = 0, detached = false;
  const page = {
    on() {},
    off() { detached = true; },
    async bringToFront() {},
    async goto() { navigations++; },
    async evaluate(expression: unknown) {
      if (expression === "document.readyState") return "complete";
      if (String(expression).includes("navigator.userAgent")) return "fixture";
      if (!failed && failure !== "content") {
        failed = true;
        throw new Error(failure === "fatal" ? "Target page has been closed" :
          "evaluate: Execution context was destroyed, most likely because of a navigation");
      }
      return { challenge: false, token: false };
    },
    async content() {
      if (!failed && failure === "content") {
        failed = true;
        throw new Error("Execution context was destroyed, most likely because of a navigation");
      }
      return "<title>Ready</title>";
    },
    url() { return "https://example.test/"; },
    context() { return { cookies: async () => [] }; },
  } as unknown as Page;
  S.pages = [page];
  S.activePage = 0;
  S.browserUp = true;
  try {
    const result = await toolRegistry.get("solve")!.handler({
      url: "https://example.test/", maxTimeout: 5000, reveal_values: true,
    }, {});
    expect(navigations).toBe(1);
    expect(detached).toBe(true);
    return result;
  } finally { Object.assign(S, previous); }
}

for (const phase of ["inspection", "content"] as const) {
  test(`solver tolerates navigation during ${phase} without navigating again`, async () => {
    const result = await solveWithPage(phase);
    expect(result.isError).not.toBe(true);
    expect(JSON.parse(result.content[0].text).response).toContain("Ready");
  });
}

test("solver still surfaces a closed page instead of retrying it", async () => {
  const result = await solveWithPage("fatal");
  expect(result.isError).toBe(true);
  expect(result.content[0].text).toContain("Target page has been closed");
});
