# Third-party notices

## exocortex (GPL-3.0-or-later)

Pi-Compaction adapts code and prompts from [exocortex](https://github.com/dylanbrodiefafard/exocortex) by Dylan
Brodie-Fafard, commit `bc0595b`, licensed under the GNU General Public License, version 3 or later. For that reason
Pi-Compaction as a whole is licensed under GPL-3.0-or-later (see `LICENSE`). Changed in December 2026:

| Here | From exocortex | Change |
|---|---|---|
| `prompts/summarize.md` | `packages/mod-compaction/prompts/summarize-fork.v1.md`, `summary-template.v2.md` | Merged into one file; extended (see `DESIGN.md`, section 4) |
| `src/exocortex/shell.ts`, `output.ts` | `packages/core/src/modules/` | Only a header added |
| `src/exocortex/runs.ts` | `packages/core/src/modules/runs.ts` | Model-based part removed |
| `src/facts.ts`, `src/render.ts` | `packages/mod-compaction/src/facts.ts`, `render.ts`, `compaction.ts` | Reworked: read from pi's session entries |
| `src/summary.ts` | `packages/mod-compaction/src/narrative.ts` | Reworked: section check and name check only |

## opencode (MIT)

exocortex's compaction prompts are adapted from [opencode](https://github.com/sst/opencode) 1.18.34, commit `907b3bc5`
(`packages/opencode/src/agent/prompt/compaction.txt`, `packages/core/src/session/compaction.ts`), and so is
`prompts/summarize.md`. opencode is distributed under this license:

```
MIT License

Copyright (c) 2025 opencode

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```
