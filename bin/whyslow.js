#!/usr/bin/env node
// whyslow: read a React DevTools Profiler export and say why your app re-rendered.
// Zero dependencies. Works on the file you get from Profiler > "Save profile...".
//
//   whyslow profile.json              findings + top components
//   whyslow before.json after.json    did the fix actually help?
//   whyslow profile.json --ai         an evidence pack to paste into any AI chat
//   whyslow profile.json --json       machine-readable summary
import { readFileSync, writeFileSync, realpathSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { basename } from "node:path";

const FRAME_MS = 16.7;
const DEMO = "https://raw.githubusercontent.com/himanshuSri24/whyslow/master/test/fixtures/";
const MEMO = 8, FORWARD_REF = 6, HOST = 7; // DevTools element types we care about
const BLIND_SPOTS = "A profile only shows renders. It cannot show stale closures, leaked listeners or subscriptions, race conditions, or network calls. For those: the react-hooks lint rules, effect cleanups, and a heap snapshot.";

// ---------- read ----------
export function load(path) {
  let text;
  try { text = readFileSync(path, "utf8"); }
  catch (e) { fail(`Could not read ${path}: ${e.message}`); }
  return parse(text, path);
}
// A profile can also be an http(s) URL, so the demo needs no download step (Node 18+ has fetch).
async function loadAny(path) {
  if (!/^https?:\/\//.test(path)) return load(path);
  let res;
  try { res = await fetch(path); } catch (e) { fail(`Could not download ${path}: ${e.message}`); }
  if (!res.ok) fail(`Could not download ${path}: HTTP ${res.status}`);
  return parse(await res.text(), path);
}
function parse(text, path) {
  let data;
  try { data = JSON.parse(text); }
  catch (e) { fail(`Could not read ${path}: ${e.message}`); }
  if (!data || !Array.isArray(data.dataForRoots)) fail(`${path} doesn't look like a React DevTools Profiler export (no dataForRoots). In DevTools: Profiler tab > record > stop > the down-arrow "Save profile" button.`);
  return data;
}

// ---------- analyse ----------
export function analyse(data, name = "profile") {
  const comps = new Map();   // displayName -> stats
  const commits = [];
  let compiled = 0, components = 0, missingWhy = true;

  for (const root of data.dataForRoots) {
    const snap = new Map(root.snapshots || []);
    for (const [, s] of snap) if (s.type !== HOST && s.displayName) { components++; if (s.compiledWithForget) compiled++; }
    const label = id => {
      const s = snap.get(id);
      if (!s) return null;
      const memo = s.type === MEMO || (s.hocDisplayNames || []).includes("Memo");
      return { name: s.displayName || "Anonymous", memo, host: s.type === HOST };
    };
    for (const c of root.commitData) {
      const self = new Map(c.fiberSelfDurations || []);
      const why = new Map(c.changeDescriptions || []);
      if (c.changeDescriptions) missingWhy = false;
      const commit = { at: c.timestamp, ms: c.duration, updaters: (c.updaters || []).map(u => u.displayName || "Anonymous"), renders: 0, reasons: {} };
      for (const [id] of c.fiberActualDurations || []) {
        const l = label(id);
        if (l && l.host) continue;
        const nm = l ? l.name : `Unknown#${id}`;
        const cs = comps.get(nm) || { name: nm, memo: false, renders: 0, selfMs: 0, commits: new Set(), reasons: {}, props: {} };
        cs.memo ||= !!(l && l.memo);
        cs.renders++; cs.selfMs += self.get(id) || 0; cs.commits.add(commits.length);
        const r = reason(why.get(id));
        cs.reasons[r.kind] = (cs.reasons[r.kind] || 0) + 1;
        for (const p of r.props) cs.props[p] = (cs.props[p] || new Set()).add(commits.length);
        commit.reasons[r.kind] = (commit.reasons[r.kind] || 0) + 1;
        commit.renders++;
        comps.set(nm, cs);
      }
      commits.push(commit);
    }
  }
  const list = [...comps.values()].map(c => ({ ...c, commits: c.commits.size, props: Object.fromEntries(Object.entries(c.props).map(([k, v]) => [k, v.size])) }))
    .sort((a, b) => b.selfMs - a.selfMs || b.renders - a.renders);
  const out = { name, commits, components: list, compiled, totalComponents: components, missingWhy };
  out.findings = findings(out);
  return out;
}

function reason(cd) {
  if (!cd) return { kind: "unknown", props: [] };
  if (cd.isFirstMount) return { kind: "mounted", props: [] };
  const props = cd.props || [];
  if (cd.context === true || (Array.isArray(cd.context) && cd.context.length)) return { kind: "context", props };
  if (cd.didHooksChange || (cd.hooks && cd.hooks.length)) return { kind: "state", props };
  if (cd.state && cd.state.length) return { kind: "state", props };
  if (props.length) return { kind: "props", props };
  return { kind: "parent", props: [] };
}

// Each finding is a hypothesis backed by counts from the profile, never a verdict.
function findings(a) {
  const f = [], n = a.commits.length;
  if (!n) return f;
  const slow = a.commits.filter(c => c.ms > FRAME_MS);
  const worst = Math.max(...a.commits.map(c => c.ms));
  if (slow.length) f.push({ kind: "slow", score: 100 + worst, title: `${slow.length} of ${n} commits missed a frame`,
    detail: `Slowest commit ${fmt(worst)} ms, ${(worst / FRAME_MS).toFixed(1)}x a 60 fps frame (16.7 ms). On a slower phone, multiply by 4-6x.` });

  for (const c of a.components) {
    const ctx = c.reasons.context || 0, parent = c.reasons.parent || 0;
    if (ctx >= 20 && ctx / c.renders > 0.5) f.push({ kind: "context", who: c.name, per: Math.round(ctx / c.commits), score: ctx, title: `${c.name}: ${fmtN(Math.round(ctx / c.commits))} instances re-render per commit because a context changed`,
      detail: `${fmtN(ctx)} context renders in ${c.commits} commits${trig(a, c)}. If most of them don't use the value that changed, the context mixes fast and slow values. Split the context, or move the fast state down to where it's used.` });
    else if (parent >= 20 && parent / c.renders > 0.5 && !c.memo) f.push({ kind: "parent", commits: c.commits, who: c.name, per: Math.round(parent / c.commits), score: parent * 0.8, title: `${c.name}: ${fmtN(Math.round(parent / c.commits))} instances re-render per commit only because their parent rendered`,
      detail: `Their props, state and context did not change (${fmtN(parent)} renders). React re-renders children by default. Options, cheapest first: move the state that changes down, pass these as children, or wrap ${c.name} in memo.` });
    if (c.memo) for (const [p, k] of Object.entries(c.props)) if (k >= 3 && k / c.commits >= 0.75) f.push({ kind: "churn", commits: c.commits, score: 60 + k, title: `${c.name} is memo'd, but its \`${p}\` prop changed in ${k} of ${c.commits} commits`,
      detail: `memo compares props with Object.is. If \`${p}\` is an inline object, array or function, it's new every render and memo never skips. Hoist it, or wrap it in useMemo/useCallback where it's created. React Compiler does this for you.` });
  }

  // a cascade whose size matches a context finding is that finding's children, not a separate cause
  for (const c of f.filter(x => x.kind === "context" || x.kind === "churn")) {
    const kids = f.filter(x => x.kind === "parent" && (c.kind === "context" ? x.per === c.per : x.commits === c.commits));
    if (kids.length) { c.detail += ` ${c.kind === "churn" ? "Everything under it" : "Everything under them"} re-renders too: ${kids.map(k => `${k.who} (${fmtN(k.per)})`).join(", ")}.`; kids.forEach(k => f.splice(f.indexOf(k), 1)); }
  }
  // timer-shaped commits: same trigger, steady gaps, nobody typing
  const byUpd = {};
  a.commits.forEach(c => { const k = c.updaters.join(",") || "?"; (byUpd[k] ||= []).push(c.at); });
  for (const [u, ts] of Object.entries(byUpd)) {
    if (ts.length < 5 || u === "?") continue;
    const gaps = ts.slice(1).map((t, i) => t - ts[i]);
    const mean = gaps.reduce((x, y) => x + y, 0) / gaps.length;
    const sd = Math.sqrt(gaps.reduce((x, g) => x + (g - mean) ** 2, 0) / gaps.length);
    if (mean > 30 && sd / mean < 0.2) f.push({ kind: "timer", score: 50 + ts.length, title: `${u} re-renders on a timer, every ~${Math.round(mean)} ms`,
      detail: `${ts.length} commits at steady gaps. Everything below ${u} re-renders with it. If a child has an effect that depends on an object or function created during render, that effect re-runs on every tick.` });
  }
  if (a.compiled) f.push({ kind: "compiler", score: 1, title: `React Compiler compiled ${a.compiled} of ${a.totalComponents} components in this tree`,
    detail: `Components it skipped render normally. Check the compiler's output (eslint-plugin-react-hooks) for what it bailed out on.` });
  return f.sort((x, y) => y.score - x.score);
}
const trig = (a, c) => { const u = new Set(); a.commits.forEach((cm, i) => cm.updaters.forEach(x => u.add(x))); return u.size ? `, triggered by ${[...u].slice(0, 3).join(", ")}` : ""; };

// ---------- print ----------
const tty = process.stdout.isTTY && !process.env.NO_COLOR;
const col = (c, s) => tty ? `\x1b[${c}m${s}\x1b[0m` : s;
const B = s => col(1, s), D = s => col(2, s), Y = s => col(33, s), G = s => col(32, s), R = s => col(31, s);
const fmt = x => (Math.round(x * 10) / 10).toString();
const fmtN = x => x.toLocaleString("en-US");
const TAG = { slow: R("SLOW"), context: Y("CONTEXT"), parent: Y("CASCADE"), churn: Y("MEMO"), timer: Y("TIMER"), compiler: G("COMPILER") };

function totals(a) {
  return { commits: a.commits.length, renders: a.commits.reduce((x, c) => x + c.renders, 0), worst: Math.max(0, ...a.commits.map(c => c.ms)),
    median: [...a.commits.map(c => c.ms)].sort((x, y) => x - y)[a.commits.length >> 1] || 0 };
}

export function report(a) {
  const t = totals(a), L = [];
  L.push(`${B("whyslow")} ${D("·")} ${a.name}`);
  L.push(`${t.commits} commits ${D("·")} ${fmtN(t.renders)} component renders ${D("·")} median ${fmt(t.median)} ms ${D("·")} slowest ${t.worst > FRAME_MS ? R(fmt(t.worst) + " ms") : fmt(t.worst) + " ms"}`);
  if (a.missingWhy) L.push(Y(`\nTip: turn on "Record why each component rendered while profiling" (Profiler settings, gear icon) and record again. Without it I can't say why.`));
  L.push(`\n${B("Findings")}`);
  if (!a.findings.length) L.push(D("  Nothing stood out. Record the slow interaction itself, ideally with 4x or 6x CPU slowdown on."));
  a.findings.slice(0, 6).forEach((f, i) => L.push(`  ${i + 1}. ${TAG[f.kind]}  ${f.title}\n     ${D(f.detail)}`));
  L.push(`\n${B("Top components")} ${D("(by self time)")}`);
  L.push(D(`  ${"component".padEnd(28)}${"renders".padStart(9)}${"self ms".padStart(10)}   why`));
  for (const c of a.components.slice(0, 8)) {
    const why = Object.entries(c.reasons).sort((x, y) => y[1] - x[1]).map(([k, v]) => `${k} ${v}`).join(", ");
    L.push(`  ${(c.name + (c.memo ? " (memo)" : "")).slice(0, 27).padEnd(28)}${fmtN(c.renders).padStart(9)}${fmt(c.selfMs).padStart(10)}   ${D(why)}`);
  }
  L.push(D(`\n${BLIND_SPOTS}`));
  L.push(D(`Paste this into an AI chat: whyslow ${a.name} --ai`));
  return L.join("\n");
}

export function compare(a, b) {
  const x = totals(a), y = totals(b), L = [];
  const pct = (p, q) => p ? Math.round((q - p) / p * 100) : 0;
  const row = (label, p, q, unit = "") => { const d = pct(p, q); const s = d === 0 ? D("same") : d < 0 ? G(`${d}%`) : R(`+${d}%`); return `  ${label.padEnd(22)}${(fmt(p) + unit).padStart(10)}  →${(fmt(q) + unit).padStart(10)}   ${s}`; };
  L.push(`${B("whyslow")} ${D("·")} ${a.name} ${D("→")} ${b.name}`);
  L.push(row("slowest commit", x.worst, y.worst, " ms"));
  L.push(row("median commit", x.median, y.median, " ms"));
  L.push(row("renders per commit", x.renders / Math.max(1, x.commits), y.renders / Math.max(1, y.commits)));
  const names = new Map(); a.components.forEach(c => names.set(c.name, [c.renders, 0])); b.components.forEach(c => names.set(c.name, [(names.get(c.name) || [0])[0], c.renders]));
  const moved = [...names].map(([n, [p, q]]) => ({ n, p, q, d: q - p })).filter(m => m.d).sort((m, k) => m.d - k.d).slice(0, 6);
  if (moved.length) { L.push(`\n${B("Biggest changes in renders")}`); moved.forEach(m => L.push(`  ${m.n.padEnd(28)}${fmtN(m.p).padStart(8)}  →${fmtN(m.q).padStart(8)}`)); }
  const after = new Set(b.findings.map(f => f.title.split(":")[0] + f.kind));
  const fixed = a.findings.filter(f => f.kind !== "slow" && !after.has(f.title.split(":")[0] + f.kind));
  if (fixed.length) { L.push(`\n${B("Gone after the change")}`); fixed.forEach(f => L.push(`  ${G("✓")} ${f.title}`)); }
  L.push(D(`\nSame interaction both times? Otherwise this comparison means nothing.`));
  return L.join("\n");
}

// An evidence pack for an AI: counts, not code, with rules that stop it guessing.
export function evidence(a) {
  const t = totals(a), L = [];
  L.push(`# React render evidence (from a React DevTools Profiler export, summarised by whyslow)`);
  L.push(``);
  L.push(`Rules for you, the assistant: Use only this evidence. For every claim, name the component and the counted reason. If you need source code to be sure, ask for that one component's code instead of guessing. ${BLIND_SPOTS} Say so if the problem might be one of those.`);
  L.push(``);
  L.push(`## Totals`);
  L.push(`- ${t.commits} commits, ${t.renders} component renders, median commit ${fmt(t.median)} ms, slowest ${fmt(t.worst)} ms (frame budget 16.7 ms)`);
  if (a.compiled) L.push(`- React Compiler compiled ${a.compiled} of ${a.totalComponents} components`);
  if (a.missingWhy) L.push(`- "Why did this render" was NOT recorded, so reasons are unknown`);
  L.push(``);
  L.push(`## Heuristic findings (hypotheses, check them)`);
  a.findings.forEach(f => L.push(`- [${f.kind}] ${f.title}. ${f.detail}`));
  L.push(``);
  L.push(`## Components (top 25 by self time)`);
  L.push(`| component | memo | renders | commits rendered in | self ms | reasons | props that changed (commits) |`);
  L.push(`|---|---|---|---|---|---|---|`);
  for (const c of a.components.slice(0, 25)) L.push(`| ${c.name} | ${c.memo ? "yes" : ""} | ${c.renders} | ${c.commits}/${t.commits} | ${fmt(c.selfMs)} | ${Object.entries(c.reasons).map(([k, v]) => `${k} ${v}`).join(", ")} | ${Object.entries(c.props).map(([k, v]) => `${k} (${v})`).join(", ")} |`);
  L.push(``);
  L.push(`## Commits`);
  L.push(`| # | at ms | duration ms | triggered by | renders | reasons |`);
  L.push(`|---|---|---|---|---|---|`);
  a.commits.slice(0, 40).forEach((c, i) => L.push(`| ${i + 1} | ${Math.round(c.at)} | ${fmt(c.ms)} | ${c.updaters.join(", ") || "?"} | ${c.renders} | ${Object.entries(c.reasons).map(([k, v]) => `${k} ${v}`).join(", ")} |`));
  if (a.commits.length > 40) L.push(`| … | ${a.commits.length - 40} more commits | | | | |`);
  L.push(``);
  L.push(`Reason key: parent = re-rendered only because its parent did (props, state, context unchanged); context = a context it reads changed; props = listed props changed identity; state = its own state or hooks changed; mounted = first render.`);
  return L.join("\n");
}

// ---------- cli ----------
function fail(msg) { console.error(`whyslow: ${msg}`); process.exit(1); }
const HELP = `whyslow: why did my React app re-render?

  whyslow profile.json              findings + top components
  whyslow before.json after.json    compare two recordings of the same interaction
  whyslow profile.json --ai [-o f]  evidence pack to paste into an AI chat
  whyslow profile.json --json       machine-readable summary
  whyslow --demo                    try it on a real profile from a laggy 900-tile demo

A profile can be a file path or an http(s) URL.

Get profile.json: React DevTools > Profiler > gear > tick "Record why each component
rendered", record the slow interaction, stop, then "Save profile".`;

let isMain = false;
try { isMain = import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href; } catch {}
if (isMain) {
  const args = process.argv.slice(2);
  if (!args.length || args.includes("-h") || args.includes("--help")) { console.log(HELP); process.exit(0); }
  const outIdx = args.indexOf("-o"), outFile = outIdx >= 0 ? args[outIdx + 1] : null;
  const demo = args.includes("--demo");
  const files = demo ? [DEMO + "cascade-bad.json", DEMO + "cascade-fixed.json"] : args.filter((x, i) => !x.startsWith("-") && args[i - 1] !== "-o");
  if (!files.length) fail("give me a profile.json");
  if (demo) console.log(D("Downloading two real React DevTools profiles of a 900-tile dashboard that lags while you type...\n"));
  const as = await Promise.all(files.map(async f => analyse(await loadAny(f), basename(f))));
  let text;
  if (demo) text = report(as[0]) + "\n\n" + B("After the fix (the same typing, recorded again):") + "\n" + compare(as[0], as[1]) + "\n\n" + D("Your turn: record your own app in React DevTools > Profiler, Save profile, then run whyslow on that file.");
  else if (as.length === 2) text = compare(as[0], as[1]);
  else if (args.includes("--ai")) text = evidence(as[0]);
  else if (args.includes("--json")) text = JSON.stringify(as[0], null, 2);
  else text = report(as[0]);
  if (outFile) { writeFileSync(outFile, text.replace(/\x1b\[\d+m/g, "")); console.log(`wrote ${outFile}`); } else console.log(text);
}
