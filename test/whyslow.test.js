// Fixtures are real React DevTools exports, recorded from the talk demos (see README).
import { test } from "node:test";
import assert from "node:assert/strict";
import { analyse, load, compare, evidence } from "../bin/whyslow.js";
const a = n => analyse(load(new URL(`./fixtures/${n}.json`, import.meta.url)), n);

test("context fan-out: 900 cells re-render because one context changes", () => {
  const r = a("cascade-bad");
  assert.equal(r.findings[0].kind, "context");
  assert.match(r.findings[0].title, /^CellA: 900 instances/);
  assert.match(r.findings[0].detail, /Tile \(900\)/);              // the children are folded in, not a second cause
  assert.ok(!r.findings.some(f => f.kind === "parent"));
  assert.ok(r.findings.some(f => f.kind === "slow"));
});
test("broken memo: List is memo'd but gets a new style every commit", () => {
  const f = a("memo-broken").findings.find(f => f.kind === "churn");
  assert.match(f.title, /List is memo'd, but its `style` prop changed in 8 of 8/);
});
test("timer: steady re-renders with nobody typing", () => {
  assert.match(a("deps-bad").findings[0].title, /Deps re-renders on a timer, every ~250 ms/);
});
test("compare: the fix removes the cascade", () => {
  const out = compare(a("cascade-bad"), a("cascade-fixed"));
  assert.match(out, /CellA: 900 instances/);
  assert.match(out, /-99%/);
});
test("evidence pack tells the AI what a profile can't see", () => {
  assert.match(evidence(a("cascade-bad")), /cannot show stale closures/);
});
