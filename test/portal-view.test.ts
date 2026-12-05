import assert from "node:assert/strict";
import { test } from "node:test";
import { createContext, runInContext } from "node:vm";
import { renderAppHtml } from "../src/dashboard.js";

test("the open Portal view owns its pending send and keeps rejected text out of history", async () => {
  const script = renderAppHtml("").match(/<script>([\s\S]*?)<\/script>/)?.[1];
  assert.ok(script);
  const elements = new Map<string, { innerHTML: string; value: string; disabled: boolean }>();
  const getElementById = (id: string) => {
    if (!elements.has(id)) {
      const element = {
        innerHTML: "", value: "", disabled: false, style: {},
        querySelectorAll: () => [],
        addEventListener() {},
      };
      elements.set(id, element);
    }
    return elements.get(id)!;
  };
  const sent: { complete: (response: unknown) => void; body: string }[] = [];
  const browser = createContext({
    navigator: {},
    confirm: () => true,
    document: { getElementById, querySelector: () => null, addEventListener() {} },
    EventSource: class {},
    fetch: (url: string, init?: { body: string }) => {
      if (url.startsWith("/portal/message")) {
        return new Promise((complete) => sent.push({ complete, body: init!.body }));
      }
      if (url.startsWith("/portal.json")) {
        return Promise.resolve({ ok: true, json: async () => ({ title: "Reopened", messages: [] }) });
      }
      if (url.startsWith("/portal/reset") || url.startsWith("/portal/delete")) {
        return Promise.resolve({
          ok: false,
          json: async () => ({ message: "Saved portal conversation contains invalid JSON" }),
        });
      }
      return new Promise(() => {});
    },
    setInterval() {},
    setTimeout() {},
  });
  const evaluate = (source: string) => runInContext(source, browser);
  evaluate(script);
  evaluate('state.activeConvoId = "fixture";');
  const original = evaluate('doSend("original text")');
  evaluate('input.value = "keep this draft"; submit();');
  assert.equal(sent.length, 1);
  assert.equal(getElementById("input").value, "keep this draft");

  await evaluate('openPortal("fixture")');
  sent[0].complete({
    ok: false, status: 409, json: async () => ({ error: "Conversation was reset" }),
  });
  await original;
  assert.equal(evaluate('state.currentMessages.length'), 0);

  evaluate('state.streaming = true; state.streamingTools = [{ name: "Read" }]; input.value = "";');
  const rejected = evaluate('doSend("busy draft")');
  assert.equal(sent.length, 2);
  sent[1].complete({
    ok: false, status: 409, json: async () => ({ error: "A reply is already running" }),
  });
  await rejected;
  assert.equal(evaluate('state.currentMessages.length'), 0);
  assert.equal(evaluate('state.streaming'), true);
  assert.equal(evaluate('state.streamingTools[0].name'), "Read");
  assert.equal(getElementById("input").value, "busy draft");

  const revision = evaluate('portalViewRevision');
  await evaluate('doReset("fixture")');
  await evaluate('doDelete("fixture")');
  assert.equal(evaluate('portalViewRevision'), revision);
  assert.equal(evaluate('state.activeConvoId'), "fixture");
  assert.equal(evaluate('state.streaming'), true);
  assert.match(evaluate('paneSub.textContent'), /contains invalid JSON/);
});
