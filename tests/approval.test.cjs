const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const Module = require("node:module");
const path = require("node:path");
const { test } = require("node:test");
const ts = require("typescript");

// Run the actual PIM and ARM modules outside Raycast; only the host API is stubbed.
function loadPim() {
  const cache = new Map();
  const api = {
    getPreferenceValues: () => ({ justification: "Reviewed via Raycast" }),
    Color: {},
    Icon: {},
    LocalStorage: {
      getItem: async () =>
        JSON.stringify({
          accessToken: "test-token",
          expiresOn: Date.now() + 3_600_000,
          oid: "test-user",
        }),
    },
  };
  function load(filename) {
    if (cache.has(filename)) return cache.get(filename).exports;
    const compiled = new Module(filename, module);
    cache.set(filename, compiled);
    const nativeRequire = Module.createRequire(filename);
    compiled.require = (id) => {
      if (id === "@raycast/api") return api;
      if (id.startsWith("./")) {
        return load(path.resolve(path.dirname(filename), `${id}.ts`));
      }
      return nativeRequire(id);
    };
    const { outputText } = ts.transpileModule(readFileSync(filename, "utf8"), {
      compilerOptions: {
        module: ts.ModuleKind.CommonJS,
        target: ts.ScriptTarget.ES2022,
        esModuleInterop: true,
      },
    });
    compiled._compile(outputText, filename);
    return compiled.exports;
  }
  return load(path.resolve(__dirname, "../src/pim.ts"));
}

const request = {
  approvalId: "approval-id",
  requestor: "Requester",
  roleName: "Contributor",
  scopeName: "Test subscription",
  status: "PendingApproval",
};
const stagePath =
  "https://management.azure.com/providers/Microsoft.Authorization/roleAssignmentApprovals/approval-id/stages";
const apiVersion = "?api-version=2021-01-01-preview";

for (const decision of ["Approve", "Deny"]) {
  test(`${decision} sends a decision accepted by the ARM approval API`, async (t) => {
    const { decideOptimistically } = loadPim();
    const calls = [];
    t.mock.method(globalThis, "fetch", async (url, options) => {
      calls.push({ url, options });
      if (options.method === "GET") {
        assert.equal(url, `${stagePath}${apiVersion}`);
        return Response.json({
          nextLink: null,
          value: [
            { name: "done", properties: { status: "Completed" } },
            { name: "open", properties: { status: "InProgress" } },
          ],
        });
      }
      assert.equal(options.method, "PATCH");
      assert.equal(url, `${stagePath}/open${apiVersion}`);
      const body = JSON.parse(options.body);
      // Microsoft documents these fields at the root, unlike schedule requests.
      // https://learn.microsoft.com/entra/id-governance/privileged-identity-management/pim-resource-roles-approval-workflow
      if (!body.reviewResult) {
        return Response.json(
          {
            error: { code: "InvalidRequest", message: "Missing reviewResult" },
          },
          { status: 400 },
        );
      }
      assert.deepEqual(body, {
        reviewResult: decision,
        justification: "Reviewed via Raycast",
      });
      return new Response(null, { status: 204 });
    });
    let current = [request];
    const mutate = async (promise, options) => {
      const previous = current;
      current = options.optimisticUpdate(current);
      assert.equal(current.length, 0);
      try {
        return await promise;
      } catch (error) {
        current = previous;
        throw error;
      }
    };
    assert.equal(
      await decideOptimistically(mutate, request, decision),
      "decided",
    );
    assert.deepEqual(current, []);
    assert.equal(calls.length, 2);
  });
}
