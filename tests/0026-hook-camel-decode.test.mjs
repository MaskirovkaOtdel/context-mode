// tests/0026-hook-camel-decode.test.mjs
// Loop-D D2/D3/D4: camelCase failure completions and camel tool keys in the hook decode layer.
// D2 copilot-cli: an unnamed camel failure payload (toolName + error, no toolResult) inferred
// preToolUse by key presence, so the already-run failed call went through deny logic and got no
// toolerr row. D3 vscode: CAMEL_EVENTS had no postToolUseFailure at all - a named camel failure
// threw "unknown hook event" (fail-open allow, never journaled) and the unnamed one misdecoded
// the same way as D2. D4 zcode: the camel twins stopped at the event/session keys, so a full
// camelCase payload decoded to tool {name:"", input:{}} and policy + journal silently skipped it.
// The fix routes camel failure completions to PostToolUse with isError on copilot + vscode and
// completes the zcode twins for the tool keys. snake_case behaviour is unchanged (guards below).
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import * as copilotCli from "../src/adapters/copilot-cli.ts";
import * as vscode from "../src/adapters/vscode.ts";
import * as zcode from "../src/adapters/zcode.ts";

describe("D2 copilot-cli camel failure decode", () => {
  test("unnamed camel failure (toolName + error, no toolResult) is PostToolUse with isError", () => {
    const ev = copilotCli.decode({ sessionId: "s", cwd: "/p", toolName: "bash", toolArgs: { command: "false" }, error: "exit 1" });
    assert.equal(ev.event, "PostToolUse");
    assert.equal(ev.tool?.name, "bash");
    assert.equal(ev.tool?.canonicalName, "Bash");
    assert.equal(ev.tool?.input.command, "false");
    assert.equal(ev.result?.isError, true);
    assert.ok(ev.result?.text.includes("exit 1"), ev.result?.text);
  });

  test("named camel failure keeps the toolResult text", () => {
    const ev = copilotCli.decode({ hookEventName: "postToolUseFailure", sessionId: "s", cwd: "/p", toolName: "bash", toolArgs: { command: "false" }, toolResult: { resultType: "failure", textResultForLlm: "boom" } });
    assert.equal(ev.event, "PostToolUse");
    assert.equal(ev.result?.isError, true);
    assert.equal(ev.result?.text, "boom");
  });

  test("guard: unnamed camel preToolUse (no error key) still infers PreToolUse, no result", () => {
    const ev = copilotCli.decode({ sessionId: "s", cwd: "/p", toolName: "bash", toolArgs: { command: "ls" } });
    assert.equal(ev.event, "PreToolUse");
    assert.equal(ev.result, undefined);
  });

  test("guard: unnamed camel success completion still decodes via toolResult, not an error", () => {
    const ev = copilotCli.decode({ sessionId: "s", cwd: "/p", toolName: "bash", toolArgs: { command: "ls" }, toolResult: { resultType: "success", textResultForLlm: "ok" } });
    assert.equal(ev.event, "PostToolUse");
    assert.equal(ev.result?.isError, false);
    assert.equal(ev.result?.text, "ok");
  });

  test("guard: snake failure stays PostToolUse with isError", () => {
    const ev = copilotCli.decode({ hook_event_name: "PostToolUseFailure", session_id: "s", cwd: "/p", tool_name: "bash", tool_input: { command: "false" }, tool_result: { result_type: "failure", text_result_for_llm: "boom" } });
    assert.equal(ev.event, "PostToolUse");
    assert.equal(ev.result?.isError, true);
    assert.equal(ev.result?.text, "boom");
  });
});

describe("D3 vscode camel failure decode", () => {
  test("named camel failure does not throw and is PostToolUse with isError", () => {
    const ev = vscode.decode({ hookEventName: "postToolUseFailure", sessionId: "s", cwd: "/p", toolName: "bash", toolArgs: { command: "false" }, error: "exit 1" });
    assert.equal(ev.event, "PostToolUse");
    assert.equal(ev.tool?.name, "bash");
    assert.equal(ev.result?.isError, true);
    assert.ok(ev.result?.text.includes("exit 1"), ev.result?.text);
  });

  test("unnamed camel failure (toolName + error, no toolResult) is PostToolUse with isError", () => {
    const ev = vscode.decode({ sessionId: "s", cwd: "/p", toolName: "bash", toolArgs: { command: "false" }, error: "exit 1" });
    assert.equal(ev.event, "PostToolUse");
    assert.equal(ev.result?.isError, true);
  });

  test("guard: camel preToolUse unchanged", () => {
    const ev = vscode.decode({ hookEventName: "preToolUse", sessionId: "s", cwd: "/p", toolName: "bash", toolArgs: { command: "ls" } });
    assert.equal(ev.event, "PreToolUse");
    assert.equal(ev.result, undefined);
  });

  test("guard: camel success completion unchanged", () => {
    const ev = vscode.decode({ hookEventName: "postToolUse", sessionId: "s", cwd: "/p", toolName: "bash", toolArgs: { command: "ls" }, toolResult: { resultType: "success", textResultForLlm: "ok" } });
    assert.equal(ev.event, "PostToolUse");
    assert.equal(ev.result?.isError, false);
    assert.equal(ev.result?.text, "ok");
  });

  test("guard: snake PreToolUse + PostToolUse unchanged", () => {
    const pre = vscode.decode({ hook_event_name: "PreToolUse", session_id: "s", cwd: "/p", tool_name: "run_in_terminal", tool_input: { command: "ls" } });
    assert.equal(pre.event, "PreToolUse");
    assert.equal(pre.tool?.canonicalName, "Bash");
    const post = vscode.decode({ hook_event_name: "PostToolUse", session_id: "s", cwd: "/p", tool_name: "run_in_terminal", tool_input: { command: "ls" }, tool_response: "done" });
    assert.equal(post.event, "PostToolUse");
    assert.equal(post.result?.isError, false);
    assert.equal(post.result?.text, "done");
  });
});

describe("D4 zcode camel tool keys", () => {
  test("full camel PreToolUse decodes the tool name and input", () => {
    const ev = zcode.decode({ hookEventName: "PreToolUse", sessionId: "s", cwd: "/p", toolName: "Bash", toolInput: { command: "ls" } });
    assert.equal(ev.event, "PreToolUse");
    assert.equal(ev.sessionId, "s");
    assert.equal(ev.tool?.name, "Bash");
    assert.equal(ev.tool?.canonicalName, "Bash");
    assert.equal(ev.tool?.input.command, "ls");
  });

  test("camel PostToolUse decodes the tool and the response", () => {
    const ev = zcode.decode({ hookEventName: "PostToolUse", sessionId: "s", cwd: "/p", toolName: "Bash", toolInput: { command: "ls" }, toolResponse: "file.txt" });
    assert.equal(ev.event, "PostToolUse");
    assert.equal(ev.tool?.name, "Bash");
    assert.equal(ev.result?.text, "file.txt");
    assert.equal(ev.result?.isError, false);
  });

  test("camel PostToolUseFailure decodes the tool and the error", () => {
    const ev = zcode.decode({ hookEventName: "PostToolUseFailure", sessionId: "s", cwd: "/p", toolName: "Bash", toolInput: { command: "false" }, error: "boom" });
    assert.equal(ev.event, "PostToolUse");
    assert.equal(ev.tool?.name, "Bash");
    assert.equal(ev.result?.isError, true);
    assert.equal(ev.result?.text, "boom");
  });

  test("guard: snake payload unchanged, snake keys win over camel twins", () => {
    const ev = zcode.decode({ hook_event_name: "PreToolUse", session_id: "s", cwd: "/p", tool_name: "Bash", tool_input: { command: "ls" }, toolName: "Read", toolInput: { file_path: "/x" } });
    assert.equal(ev.event, "PreToolUse");
    assert.equal(ev.tool?.name, "Bash");
    assert.equal(ev.tool?.input.command, "ls");
  });
});
