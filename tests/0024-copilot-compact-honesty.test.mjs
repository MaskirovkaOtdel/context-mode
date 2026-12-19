// tests/0024-copilot-compact-honesty.test.mjs
// Area: LA-3 (Loop-A compaction audit): the copilot-cli row advertised compactDelivery
// "pending-flag" and RECALL_ROWS membership, but Copilot CLI's verified hook surface has
// no compact signal at all, so neither could ever run:
// - the adapter header (spike-hooks-verified §2, Copilot CLI 1.0.96) and NATIVE_EVENTS list
//   exactly sessionStart / userPromptSubmitted / preToolUse / postToolUse (+failure variant)
//   in both casings; decode throws on any other event name, "preCompact" included;
// - tests/fixtures/host-schemas/copilot-cli.json (Copilot CLI 1.0.105 copilot-sdk types.d.ts)
//   lists hook outputs for those four events only;
// - the shipped template plugins/claude-code/hooks/copilot-cli.json registers those four only;
// - COPILOT_SOURCES maps startup/resume/new only ("No compact re-fire"), so a SessionStart
//   with source "compact" never occurs either (impl/10 §1.4 says the same: no PreCompact hook).
// With no PreCompact the pending marker is never set (dispatch preCompact is the only setter),
// and with no compact source markCompacted never runs, so recall() always bails at the
// compacted-meta check. The honest row state is compactDelivery "none" + no recall
// membership - the Kiro shape, except Kiro keeps recall because its SessionStart does
// decode source "compact" and copilot's cannot.
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { ADAPTERS, getAdapter, hasRecall } from "../src/adapters/table.ts";
import { decode as copilotDecode } from "../src/adapters/copilot-cli.ts";

describe("LA-3: copilot-cli compact capabilities match its verified hook surface", () => {
  test("the copilot row advertises no compact delivery", () => {
    assert.equal(getAdapter("copilot-cli").compactDelivery, "none");
  });

  test("the copilot row is not a recall row", () => {
    assert.equal(hasRecall(getAdapter("copilot-cli")), false);
  });

  test("copilot decode rejects a compact event in both casings (no such host event)", () => {
    assert.throws(() => copilotDecode({ hookEventName: "preCompact", sessionId: "c1", cwd: "/tmp" }));
    assert.throws(() => copilotDecode({ hook_event_name: "PreCompact", session_id: "c1", cwd: "/tmp" }));
  });

  test("copilot SessionStart never decodes a compact source", () => {
    const ev = copilotDecode({ hookEventName: "sessionStart", sessionId: "c1", cwd: "/tmp", source: "compact" });
    assert.equal(ev.source, undefined);
  });

  // The general invariant LA-3 violated, held for every row: a "pending-flag" delivery
  // promise is only honest when the row's eventMap can actually produce a PreCompact
  // event for setup to install and dispatch to consume.
  test("every pending-flag row has a PreCompact entry in its eventMap", () => {
    for (const r of ADAPTERS) {
      if (r.compactDelivery === "pending-flag") {
        assert.ok("PreCompact" in r.eventMap, `${r.id}: pending-flag with no PreCompact event`);
      }
    }
  });

  // And the converse guard for this fix: a row with no compact signal of any kind
  // (no PreCompact event, delivery "none") must not sit in RECALL_ROWS, because
  // markCompacted could never run for it. Sessionstart rows are exempt by shape:
  // their markCompacted path is the SessionStart(compact) decode, not the eventMap.
  test("no delivery-none row without a PreCompact event claims recall", () => {
    for (const r of ADAPTERS) {
      if (r.compactDelivery === "none" && !("PreCompact" in r.eventMap) && r.id !== "kiro") {
        assert.equal(hasRecall(r), false, `${r.id}: recall claimed with no compact signal`);
      }
    }
  });
});
