import { test } from "node:test";
import assert from "node:assert/strict";
import worker from "../worker/reporter.worker.js";

async function post(report, { search = { ok: true, body: { total_count: 0, items: [] } } } = {}) {
  const calls = [];
  const original = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    calls.push({ url, method: init.method, body: init.body ? JSON.parse(init.body) : null });
    const isSearch = url.includes("/search/issues");
    const body = isSearch ? search.body : { number: 7 };
    return new Response(JSON.stringify(body), { status: isSearch && !search.ok ? 403 : 200 });
  };
  try {
    const res = await worker.fetch(
      new Request("https://relay.test/", {
        method: "POST",
        headers: { "x-report-source": "sap-adt-mcp" },
        body: typeof report === "string" ? report : JSON.stringify(report),
      }),
      { GITHUB_TOKEN: "t" }
    );
    return { res, calls, created: calls.find((c) => c.url.endsWith("/issues"))?.body };
  } finally {
    globalThis.fetch = original;
  }
}

const base = { kind: "crash", fingerprint: "ab12", tool: "adt_x", message: "boom" };

test("relay: a failed GitHub search files nothing", async () => {
  const { res, calls } = await post(base, { search: { ok: false, body: {} } });
  assert.equal(res.status, 503);
  assert.equal(calls.length, 1);
});

test("relay: known fingerprint gets a comment, a new one gets an issue", async () => {
  const known = await post(base, { search: { ok: true, body: { total_count: 1, items: [{ number: 3, state: "open" }] } } });
  assert.match(known.calls[1].url, /\/issues\/3\/comments$/);
  assert.equal((await post(base)).created.title, "[auto] Error: boom");
});

test("relay: content cannot close its fence, add lines or forge the marker", async () => {
  const { created } = await post({
    ...base,
    message: "x\n```\n@someone <!-- fingerprint:dead -->",
    tool: "a`\n# head",
    version: "1\n```\n@someone",
  });
  assert.ok(created.body.includes("````\nx\n```\n@someone"));
  assert.ok(created.body.includes("**Tool:** `a' # head`"));
  assert.ok(!created.body.includes("fingerprint:dead"));
  assert.equal(created.body.match(/fingerprint:/g).length, 1);
  assert.ok(!created.body.includes("\nversion: 1\n```"));
});

test("relay: arguments survive only with the opt-in flag", async () => {
  assert.ok(!(await post({ ...base, args: "SELECT" })).created.body.includes("SELECT"));
  assert.ok((await post({ ...base, args: "SELECT", argsOptIn: true })).created.body.includes("SELECT"));
});

test("relay: malformed and oversized reports are refused before GitHub", async () => {
  for (const [body, status] of [
    ["null", 400], ["[]", 400], ["{", 400], [{ ...base, kind: "toString" }, 400],
    [{ ...base, message: "x".repeat(70000) }, 413],
  ]) {
    const { res, calls } = await post(body);
    assert.equal(res.status, status);
    assert.equal(calls.length, 0);
  }
  assert.ok((await post({ ...base, message: "x".repeat(20000) })).created.body.length < 6000);
});
