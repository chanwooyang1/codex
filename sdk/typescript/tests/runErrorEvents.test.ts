import * as child_process from "node:child_process";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";

import { describe, expect, it } from "@jest/globals";

import { Codex } from "../src/codex";
import type { ThreadEvent, Usage } from "../src/events";

jest.mock("node:child_process", () => {
  const actual = jest.requireActual<typeof import("node:child_process")>("node:child_process");
  return { ...actual, spawn: jest.fn() };
});

const _actualChildProcess =
  jest.requireActual<typeof import("node:child_process")>("node:child_process");
const spawnMock = child_process.spawn as jest.MockedFunction<typeof _actualChildProcess.spawn>;

class FakeChildProcess extends EventEmitter {
  stdin = new PassThrough();
  stdout = new PassThrough();
  stderr = new PassThrough();
  killed = false;

  kill(): boolean {
    this.killed = true;
    return true;
  }
}

const usage: Usage = {
  input_tokens: 42,
  cached_input_tokens: 12,
  cache_write_input_tokens: 0,
  output_tokens: 5,
  reasoning_output_tokens: 0,
};

/** Makes the next `codex exec` invocation print `events` as JSONL and then exit. */
function mockCodexExec(events: ThreadEvent[], exit: { code?: number; stderr?: string } = {}): void {
  const child = new FakeChildProcess();
  setImmediate(() => {
    for (const event of events) {
      child.stdout.write(`${JSON.stringify(event)}\n`);
    }
    child.stderr.write(exit.stderr ?? "");
    child.emit("exit", exit.code ?? 0, null);
    child.stdout.end();
    child.stderr.end();
  });
  spawnMock.mockReturnValueOnce(child as unknown as child_process.ChildProcess);
}

function startThread() {
  return new Codex({ codexPathOverride: "codex" }).startThread();
}

describe("Thread.run() with stream error events", () => {
  it("rejects when the stream ends after an error event without completing the turn", async () => {
    mockCodexExec([
      { type: "thread.started", thread_id: "thread_1" },
      { type: "turn.started" },
      { type: "error", message: "stream disconnected before completion" },
    ]);

    await expect(startThread().run("hi")).rejects.toThrow("stream disconnected before completion");
  });

  it("resolves when the turn completes after a retried error event", async () => {
    mockCodexExec([
      { type: "thread.started", thread_id: "thread_1" },
      { type: "turn.started" },
      { type: "error", message: "Reconnecting... 1/5" },
      { type: "item.completed", item: { id: "item_0", type: "agent_message", text: "Hi!" } },
      { type: "turn.completed", usage },
    ]);

    await expect(startThread().run("hi")).resolves.toEqual({
      items: [{ id: "item_0", type: "agent_message", text: "Hi!" }],
      finalResponse: "Hi!",
      usage,
    });
  });

  it("reports the turn.failed error rather than an earlier error event", async () => {
    mockCodexExec([
      { type: "thread.started", thread_id: "thread_1" },
      { type: "turn.started" },
      { type: "error", message: "Reconnecting... 1/5" },
      { type: "turn.failed", error: { message: "exceeded retry limit" } },
    ]);

    await expect(startThread().run("hi")).rejects.toThrow("exceeded retry limit");
  });

  it("reports the exec failure when the CLI exits with a non-zero code after an error event", async () => {
    mockCodexExec([{ type: "error", message: "unexpected status 401 Unauthorized" }], {
      code: 1,
      stderr: "boom",
    });

    await expect(startThread().run("hi")).rejects.toThrow("Codex Exec exited with code 1: boom");
  });
});
