// node --experimental-test-module-mocks --import tsx --test test/agent-limits.test.ts
import assert from "node:assert/strict";
import { test } from "node:test";
import { setImmediate } from "node:timers/promises";
import type { Options } from "@anthropic-ai/claude-agent-sdk";

test("the turn limits stop stalled or partial runs", async (t) => {
  const previousToken = process.env.SLACK_BOT_TOKEN;
  process.env.SLACK_BOT_TOKEN = "fixture-token";
  t.after(() => {
    if (previousToken === undefined) delete process.env.SLACK_BOT_TOKEN;
    else process.env.SLACK_BOT_TOKEN = previousToken;
  });
  const optionsSeen: Options[] = [];
  let release: (() => void) | undefined;
  const stalled = new Promise<void>((resolve) => { release = resolve; });
  let releaseLookup: (() => void) | undefined;
  const pendingLookup = new Promise<void>((resolve) => { releaseLookup = resolve; });
  let posts = 0;
  t.mock.module("@slack/web-api", {
    namedExports: {
      WebClient: class {
        conversations = {
          list: async () => {
            await pendingLookup;
            return { channels: [{ id: "CFIXTURE", name: "fixture", is_member: true }] };
          },
        };
        chat = { postMessage: async () => { posts++; return { ts: "1.0" }; } };
      },
    },
  });
  let closeCount = 0;
  t.mock.module("@anthropic-ai/claude-agent-sdk", {
    namedExports: {
      tool: (name: string, _description: unknown, _schema: unknown, handler: unknown) =>
        ({ name, handler }),
      createSdkMcpServer: (configuration: unknown) => configuration,
      query: ({ prompt, options }: { prompt: string; options: Options }) => {
        optionsSeen.push(options);
        return {
          close: () => { closeCount++; },
          async *[Symbol.asyncIterator]() {
            if (prompt === "stalled") {
              await stalled;
              yield { type: "assistant", message: { content: [{ type: "text", text: "late" }] } };
            } else if (prompt === "cancel during output") {
              yield {
                type: "assistant",
                message: { content: [
                  { type: "text", text: "first" },
                  { type: "text", text: "unwanted second" },
                ] },
              };
            } else if (prompt === "turn limit" || prompt.includes("budget limit")) {
              yield { type: "assistant", message: { content: [{ type: "text", text: "partial" }] } };
              yield {
                type: "result",
                subtype: prompt === "turn limit" ? "error_max_turns" : "error_max_budget_usd",
              };
            } else {
              yield { type: "result", subtype: "success", result: "Finished" };
            }
          },
        };
      },
    },
  });

  const { runAgentTurn } = await import("../src/agent.js");
  const { runClaude } = await import("../src/spawn.js");
  const { squash } = await import("../src/context.js");
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const chunks: string[] = [];
  const stalledTurn = runAgentTurn({
    mode: "slack",
    prompt: "stalled",
    onAssistantText: (chunk) => chunks.push(chunk),
  });
  const outcome = Promise.race([
    stalledTurn.then(() => undefined, (error: unknown) => error),
    setImmediate(),
  ]);
  const slackServer = optionsSeen[0].mcpServers?.slack as unknown as {
    tools: { name: string; handler: (input: { channel: string; text: string }) => Promise<unknown> }[];
  };
  const postTool = slackServer.tools.find((tool) => tool.name === "slack_post_message");
  assert.ok(postTool);
  const waitingPost = assert.rejects(
    postTool.handler({ channel: "#fixture", text: "fixture message" }),
    /timed out after 10 minutes/,
  );
  t.mock.timers.tick(10 * 60_000 - 1);
  assert.equal(optionsSeen[0].abortController?.signal.aborted, false);
  t.mock.timers.tick(1);
  const error = await outcome;
  assert.ok(error instanceof Error, "stalled SDK stream did not release its caller");
  assert.match(error.message, /timed out after 10 minutes/);
  assert.equal(optionsSeen[0].abortController?.signal.aborted, true);
  assert.equal(optionsSeen[0].maxTurns, 20);
  assert.equal(optionsSeen[0].maxBudgetUsd, 1);
  assert.equal(closeCount, 1);
  releaseLookup?.();
  await waitingPost;
  assert.equal(posts, 0);

  release?.();
  assert.equal((await runClaude("fresh Slack turn")).text, "Finished");
  assert.deepEqual(chunks, []);
  assert.equal(optionsSeen[1].abortController?.signal.aborted, false);
  assert.equal(closeCount, 1);

  const caller = new AbortController();
  const cancellation = new Error("caller cancelled");
  await assert.rejects(runAgentTurn({
    prompt: "cancel during output",
    abortSignal: caller.signal,
    onAssistantText: (chunk) => {
      chunks.push(chunk);
      caller.abort(cancellation);
    },
  }), (error) => error === cancellation);
  assert.deepEqual(chunks, ["first"]);
  assert.equal(optionsSeen[2].abortController?.signal.reason, cancellation);
  assert.equal(closeCount, 2);

  await assert.rejects(runClaude("turn limit"), /reached the SDK turn limit/);
  await assert.rejects(squash({
    priorSummary: "budget limit",
    messagesToFold: [{ ts: "1.0", user: "fixture", text: "fixture message" }],
    botUserId: "fixture-bot",
  }), /reached the SDK budget limit/);
});
