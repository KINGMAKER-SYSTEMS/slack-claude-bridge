// node --experimental-test-module-mocks --import tsx --test test/portal-tool-results.test.ts
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createContext, runInContext } from "node:vm";

test("portal records out-of-order results for repeated uses of the same tool", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "portal-tool-results-"));
  const oldPortalDir = process.env.PORTAL_DIR;
  const oldLogFile = process.env.LOG_FILE;
  process.env.PORTAL_DIR = join(root, "conversations");
  process.env.LOG_FILE = join(root, "bridge.log");
  t.after(async () => {
    if (oldPortalDir === undefined) delete process.env.PORTAL_DIR;
    else process.env.PORTAL_DIR = oldPortalDir;
    if (oldLogFile === undefined) delete process.env.LOG_FILE;
    else process.env.LOG_FILE = oldLogFile;
    await rm(root, { recursive: true, force: true });
  });

  t.mock.module("@anthropic-ai/claude-agent-sdk", {
    namedExports: {
      tool: () => ({}),
      createSdkMcpServer: () => ({}),
      query: async function* () {
        yield { type: "assistant", message: { content: [
          { type: "tool_use", id: "use_first", name: "Read", input: { file_path: "first" } },
          { type: "tool_use", id: "use_second", name: "Read", input: { file_path: "second" } },
        ] } };
        yield { type: "user", message: { content: [
          { type: "tool_result", tool_use_id: "use_second", is_error: true },
          { type: "tool_result", tool_use_id: "unknown", is_error: true },
          { type: "tool_result", tool_use_id: "use_first" },
        ] } };
        yield { type: "result", subtype: "success", result: "Finished" };
      },
    },
  });

  const { bus } = await import("../src/events.js");
  const { loadPortal, sendPortalMessage } = await import("../src/portal.js");
  const events: import("../src/events.js").BridgeEvent[] = [];
  t.after(bus.subscribe((event) => events.push(event)));

  const result = await sendPortalMessage("Read both fixture files", "tool-fixture");
  assert.deepEqual(result.toolUses.map((use) => use.isError), [false, true]);
  assert.deepEqual(
    (await loadPortal("tool-fixture")).messages.at(-1)?.toolUses,
    result.toolUses,
  );
  assert.deepEqual(
    events.flatMap((event) => event.kind === "portal_tool_result"
      ? [[event.toolUseId, event.name, event.isError]]
      : []),
    [["use_second", "Read", true], ["use_first", "Read", false]],
  );
});

test("the dashboard updates the corresponding live tool card", async () => {
  const { renderAppHtml } = await import("../src/dashboard.js");
  const script = renderAppHtml("").match(/<script>([\s\S]*?)<\/script>/)?.[1];
  assert.ok(script);

  const elements = new Map<string, { innerHTML: string }>();
  const getElementById = (id: string) => {
    if (!elements.has(id)) {
      const element = {
        innerHTML: "",
        querySelectorAll: () => [],
        addEventListener() {},
      };
      elements.set(id, element);
    }
    return elements.get(id)!;
  };
  let stream: { onmessage?: (event: { data: string }) => void } | undefined;
  const browser = createContext({
    navigator: {},
    document: { getElementById, querySelector: () => null, addEventListener() {} },
    EventSource: class {
      onmessage?: (event: { data: string }) => void;
      constructor() { stream = this; }
    },
    fetch: () => new Promise(() => {}),
    setInterval() {},
  });
  runInContext(script, browser);
  runInContext('state.activeConvoId = "fixture";', browser);

  const emit = (kind: string, fields: Record<string, unknown> = {}) => {
    assert.ok(stream?.onmessage);
    stream.onmessage({ data: JSON.stringify({ kind, convoId: "fixture", ...fields }) });
  };
  const statuses = () =>
    [...getElementById("chat-scroll").innerHTML.matchAll(/class="tc-status">([^<]+)</g)]
      .map((match) => match[1]);

  emit("portal_assistant_start");
  emit("portal_tool_use", { toolUseId: "first", name: "Read" });
  emit("portal_tool_use", { toolUseId: "second", name: "Read" });
  assert.deepEqual(statuses(), ["running…", "running…"]);
  emit("portal_tool_result", { toolUseId: "first", name: "Read", isError: true });
  assert.deepEqual(statuses(), ["error", "running…"]);
  emit("portal_tool_result", { toolUseId: "second", name: "Read", isError: false });
  emit("portal_assistant_done", { text: "Finished", ts: 1 });
  assert.deepEqual(statuses(), ["error", "done"]);
});
