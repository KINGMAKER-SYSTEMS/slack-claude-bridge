import assert from "node:assert/strict";
import { test } from "node:test";
import { SlackMentions } from "../src/slack-mentions.js";

test("repeated deliveries of one message stay deduped after the reply finishes", () => {
  const mentions = new SlackMentions();
  assert.equal(mentions.admit("C1:1", "C1:2", 0), "start");
  assert.equal(mentions.admit("C1:1", "C1:2", 1), "duplicate");
  mentions.finish("C1:1", 2);
  assert.equal(mentions.admit("C1:1", "C1:2", 3), "duplicate");
  assert.equal(mentions.admit("C2:1", "C2:2", 3), "start");
});

test("a distinct mention in a busy thread gets one busy acknowledgement", () => {
  const mentions = new SlackMentions();
  assert.equal(mentions.admit("C1:1", "C1:2", 0), "start");
  assert.equal(mentions.admit("C1:1", "C1:3", 1), "busy");
  assert.equal(mentions.admit("C1:1", "C1:3", 2), "duplicate");
  mentions.finish("C1:1", 3);
  assert.equal(mentions.admit("C1:1", "C1:3", 4), "duplicate");
  assert.equal(mentions.admit("C1:1", "C1:4", 5), "start");
});

test("active messages stay deduped even if their deliveries disagree about the thread", () => {
  const mentions = new SlackMentions();
  assert.equal(mentions.admit("C1:1", "C1:2", 0), "start");
  assert.equal(mentions.admit("C1:2", "C1:2", 300_001), "duplicate");
  mentions.finish("C1:1", 300_002);
  assert.equal(mentions.admit("C1:2", "C1:2", 600_001), "duplicate");
  assert.equal(mentions.admit("C1:2", "C1:2", 600_002), "start");
});
