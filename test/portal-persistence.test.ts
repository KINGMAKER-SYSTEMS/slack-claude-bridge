// node --experimental-test-module-mocks --import tsx --test test/portal-persistence.test.ts
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

test("portal persistence preserves concurrent changes and damaged files", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "portal-persistence-"));
  const previousDirectory = process.env.PORTAL_DIR;
  const previousLog = process.env.LOG_FILE;
  process.env.PORTAL_DIR = root;
  process.env.LOG_FILE = join(root, "fixture.log");
  t.after(async () => {
    if (previousDirectory === undefined) delete process.env.PORTAL_DIR;
    else process.env.PORTAL_DIR = previousDirectory;
    if (previousLog === undefined) delete process.env.LOG_FILE;
    else process.env.LOG_FILE = previousLog;
    await rm(root, { force: true, recursive: true });
  });

  const paused = new Map<string, { started: () => void; wait: Promise<void> }>();
  const pauseTurn = (prompt: string) => {
    const entered = Promise.withResolvers<void>();
    const hold = Promise.withResolvers<void>();
    paused.set(prompt, { started: entered.resolve, wait: hold.promise });
    return { entered: entered.promise, release: hold.resolve };
  };
  t.mock.module("@anthropic-ai/claude-agent-sdk", {
    namedExports: {
      tool: () => ({}),
      createSdkMcpServer: () => ({}),
      query: ({ prompt }: { prompt: string }) => ({
        close() {},
        async *[Symbol.asyncIterator]() {
          const gate = paused.get(prompt);
          if (gate) {
            gate.started();
            await gate.wait;
          }
          yield { type: "result", subtype: "success", result: "Fixture reply", session_id: "fixture-session" };
        },
      }),
    },
  });

  const {
    createPortal, deletePortal, listPortals, loadPortal,
    renamePortal, resetPortal, savePortal, sendPortalMessage,
  } = await import("../src/portal.js");

  await t.test("the final reply retains a concurrent rename", async () => {
    const { id } = await createPortal();
    const hold = pauseTurn("Wait for the rename");
    const turn = sendPortalMessage("Wait for the rename", id);
    await hold.entered;
    try {
      await renamePortal(id, "Renamed during a turn");
    } finally {
      hold.release();
    }
    await turn;

    const saved = await loadPortal(id);
    assert.equal(saved.title, "Renamed during a turn");
    assert.deepEqual(saved.messages.map((message) => message.role), ["user", "assistant"]);
    assert.equal(saved.sessionId, "fixture-session");
  });

  await t.test("a competing send leaves the active history alone", async () => {
    const { id } = await createPortal();
    const hold = pauseTurn("First message");
    const turn = sendPortalMessage("First message", id);
    await hold.entered;
    try {
      await assert.rejects(sendPortalMessage("Second message", id), /reply is already running/);
    } finally {
      hold.release();
      await turn;
    }
    assert.deepEqual((await loadPortal(id)).messages.map((message) => message.text), [
      "First message", "Fixture reply",
    ]);
  });

  await t.test("a legacy case-variant file still lists with healthy conversations", async () => {
    const working = await createPortal("Working");
    const legacy = join(root, "Main.json");
    const original = JSON.stringify({ id: "Main", title: "Legacy main", messages: [] });
    await writeFile(legacy, original);
    try {
      const entries = await listPortals();
      assert.ok(entries.some((portal) => portal.id === working.id));
      assert.ok(entries.some((portal) => portal.id === "Main"));
      assert.equal(entries.some((portal) => portal.id === "main"), false);
      assert.equal((await readdir(root)).includes("main.json"), false);
      assert.equal((await loadPortal("Main")).title, "Legacy main");
      assert.equal(await readFile(legacy, "utf8"), original);
    } finally {
      await rm(legacy);
    }
  });

  await t.test("case aliases cannot bypass the active turn or default conversation rules", async () => {
    const hold = pauseTurn("Waiting in the default conversation");
    const turn = sendPortalMessage("Waiting in the default conversation", "main");
    await hold.entered;
    try {
      await assert.rejects(deletePortal("MAIN"), /Use lowercase main|Use the saved conversation ID/);
      await assert.rejects(sendPortalMessage("Different case", "Main"), /reply is already running/);
    } finally {
      hold.release();
      await turn;
    }
    assert.deepEqual((await loadPortal()).messages.map((message) => message.role), [
      "user", "assistant",
    ]);

    const custom = pauseTurn("Waiting in an uppercase conversation");
    const customTurn = sendPortalMessage("Waiting in an uppercase conversation", "Example");
    await custom.entered;
    try {
      await assert.rejects(sendPortalMessage("Different case", "example"), /reply is already running/);
    } finally {
      custom.release();
      await customTurn;
    }
  });

  for (const action of ["reset", "deleted"] as const) {
    await t.test(`a late reply cannot restore a conversation after it was ${action}`, async () => {
      const { id } = await createPortal();
      const prompt = `Pending before ${action}`;
      const hold = pauseTurn(prompt);
      const turn = sendPortalMessage(prompt, id);
      const outcome = turn.then(() => undefined, (error: unknown) => error);
      await hold.entered;
      try {
        if (action === "reset") await resetPortal(id);
        else await deletePortal(id);
      } finally {
        hold.release();
      }

      const error = await outcome;
      assert.ok(error instanceof Error);
      assert.equal(error.message, `Conversation was ${action}`);
      if (action === "reset") {
        const reset = await loadPortal(id);
        assert.deepEqual(reset.messages, []);
        assert.equal(reset.sessionId, null);
      } else {
        await assert.rejects(readFile(join(root, `${id}.json`)), { code: "ENOENT" });
      }
    });
  }

  await t.test("normal reads and sends never replace truncated JSON", async () => {
    const working = await createPortal("Working");
    const broken = join(root, "main.json");
    const original = '{"messages":[';
    await writeFile(broken, original);
    assert.ok((await listPortals()).some((portal) => portal.id === working.id));
    await assert.rejects(loadPortal("main"), /contains invalid JSON/);
    await assert.rejects(sendPortalMessage("For the damaged file"), /contains invalid JSON/);
    await assert.rejects(resetPortal("main"), /contains invalid JSON/);
    await assert.rejects(deletePortal("main"), /contains invalid JSON/);
    assert.equal(await readFile(broken, "utf8"), original);
  });

  await t.test("a failed atomic replace leaves its existing destination and no temporary file", async () => {
    const state = await loadPortal("blocked-write");
    const destination = join(root, "blocked-write.json");
    await mkdir(destination);
    await assert.rejects(savePortal(state));
    assert.ok((await stat(destination)).isDirectory());
    assert.ok((await readdir(root)).every((file) => !file.endsWith(".tmp")));
  });
});
