# whyslow

**Why did my React app re-render?** Feed it the profile you saved from React DevTools and it tells you, in plain words, what re-rendered, why, and what to try first.

```
npx @dev-with-coffee/whyslow profile.json
```

```
whyslow · cascade-bad.json
4 commits · 7,228 component renders · median 48.8 ms · slowest 48.8 ms

Findings
  1. CONTEXT  CellA: 900 instances re-render per commit because a context changed
     3,600 context renders in 4 commits, triggered by AsWritten. If most of them don't use the value that changed, the context mixes fast and slow values. Split the context, or move the fast state down to where it's used. Everything under them re-renders too: Tile (900).
  2. SLOW  4 of 4 commits missed a frame
     Slowest commit 48.8 ms, 2.9x a 60 fps frame (16.7 ms). On a slower phone, multiply by 4-6x.

```

## Three commands

| | |
|---|---|
| `whyslow profile.json` | Findings and the components that cost the most |
| `whyslow before.json after.json` | Did your fix actually help? Same interaction, recorded twice |
| `whyslow profile.json --ai -o evidence.md` | An evidence pack to paste into ChatGPT, Claude or Copilot |

## What it finds

- **Context fan-out.** Hundreds of components re-rendering because one context value changed.
- **Render cascades.** Children re-rendering only because their parent did.
- **Broken memo.** A `memo` component whose prop (usually an inline object or function) is new every render.
- **Timers.** Something re-rendering on a steady interval while nobody touches the page.
- **Missed frames.** Commits over the 16.7 ms frame budget.
- **React Compiler coverage.** How many components in the tree it compiled.

Every finding is a hypothesis with counts behind it, not a verdict.

## What it can't see

A profile only records renders. Stale closures, leaked listeners, race conditions and network calls don't show up in one. Use the `react-hooks` lint rules, effect cleanups and a heap snapshot for those. The `--ai` pack says this to the AI too, so it doesn't invent an answer.

## Why the `--ai` pack

I asked an AI "typing in my 900-tile dashboard lags, why?" with no data. It gave five generic fixes: virtualize, debounce, memo, and so on. None named the real cause. Then I gave it the same question with the `--ai` pack. It named the component holding the state, the context that 900 cells read, and the fix, and it asked for one component's code to be sure.

Tools find it. AI explains it. You decide.

## Getting `profile.json`

1. React DevTools > **Profiler** > gear icon > tick **Record why each component rendered while profiling**.
2. Record the slow interaction, ideally with Chrome's CPU throttling at 4x or 6x.
3. Stop, then click **Save profile**.

The test fixtures are real exports of the demos from my talk "React Performance Patterns Developers Often Get Wrong" (WeAreDevelopers India, 2026), recorded with React DevTools 8 and React 19.

Zero dependencies. Node 18+. MIT.
