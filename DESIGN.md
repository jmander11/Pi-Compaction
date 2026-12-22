# Pi-Compaction: design

Status: implemented for pi 1.10.0, tested against a mock server and, with made-up sessions, on one real server with one model (NInfer,
DeepSeek-V4.1-Flash; numbers in the README). The quality of its summaries has not been compared with stock pi's. 2026-12-22.

## 1. What it does

Pi-Compaction is an extension for [pi](https://github.com/earendil-works/pi). It replaces the way pi compacts a long
conversation:

- **The summary is the next turn of the conversation.** The request repeats what the model server has cached and adds
  one message that asks for the summary. The model sees the whole conversation, with complete tool results. Pi's own
  summary request matches nothing in the cache and cuts tool results to 2,000 characters.
- **The goal of the chat cannot fade.** The user's requests, the changed files and the last test and build results are
  tracked by code, not by the model. They follow every summary and are carried into the next one.

The tracked facts, the structure of the summary and the checks come from
[exocortex](https://github.com/dylanbrodiefafard/exocortex) (`packages/mod-compaction`, decisions D-044, D-067, D-085,
D-093, D-098 and D-111). See `THIRD_PARTY_NOTICES.md`.

### Rules

1. While the extension is loaded, it handles every compaction with the cache-compatible turn. There is no check of age
   or cache hits, no transcript prompt and no setting. Pi's own summary is never used.
2. If the request fails, it is tried again. If it still fails, the compaction is cancelled, the conversation stays as
   it is and the user is told.
3. The messages come from the session, so they are always those of the active branch. What was last sent is used only
   to repeat it exactly.

## 2. The request

```
cached already:  [system + tools] [history ...] [last request] [its reply]
new:             [shortened tool results not sent yet] [the instruction]
```

It is built with pi's own functions (`buildSessionProjection`, `convertToLlm`, `modelRegistry.streamSimple`), so pi
writes the messages exactly as in an ordinary request.

- **Same settings.** Tools, sampling and thinking level are those of the last request. The thinking level comes from
  the last reply, which records it; changing it would change the cached prompt. Tools stay declared, and
  `tool_choice` is not touched. Only the reply limit and, for
  one server, a cache field are new. With other APIs than chat completions pi sets the limit, because it adds the budget for thinking.
- **The same connection settings.** Pi's timeouts and retries for its provider apply. Headers that other extensions add in `before_provider_headers` are missing,
  because pi offers no way to have them made for this request. Repeating those of an earlier request could send an outdated login, or, with a
  routed (virtual) model, one provider's login to another.
- **The cached conversation is left alone.** With chat completions the request carries `"ninfer": {"cache_write": false}`. A
  NInfer server then answers on a copy. Without it the summary turn would move the cached state behind the instruction, and after an
  aborted or failed compaction the next message would find nothing of the conversation in the cache. Other servers usually ignore
  the field. One that rejects it is asked once more without it. A 429 can mean that there is no room for the copy, so the
  field goes after the second one, or after the first when only one try is left; lost connections and 5xx leave it. A user's abort is never followed by another request.
- **After a restart** the request is the same, because pi keeps the system prompt, the tools and all messages in the
  session file. A test compares the requests before and after a restart.
- **Other extensions** may change a request after pi has built it. The session does not show that. The extension
  compares each last request with the one built from the session and repeats the difference. At the end of a run, a
  difference is kept in the session as a custom entry, which the model never sees, so it survives a restart too. Limits: an
  extension that changes requests must be loaded before this one, and the difference is lost if pi is killed during a
  run. Either costs a cache miss. An extension that hides text only in requests, such as a secret, is then bypassed for this one
  request, as it always is by pi's own summary. This works for `openai-completions`; other APIs use pi's request as
  it is.
- **Tool results and messages that were never sent** stay in the conversation after the compaction. In the summary turn,
  long ones are cut to their beginning and end (16,000 characters in total). They are not cached, and they may be what
  filled the context. The instruction says that only this copy is shortened: otherwise the summary calls the results incomplete, and the
  agent reads the same files again.
- **A reply that was interrupted or failed** is left out, as pi does, and its tool calls never ran. At the end a short note takes its place. Otherwise the
  instruction would join the user's message, which is already cached. If the reply had begun, the server had read what came before it, so
  that is repeated whole, and shortened only when there is no room. An empty one, as after an aborted automatic compaction, does not count.

What the server really reuses depends on its cache. In a tool loop, chat templates that drop old reasoning when a new
user message arrives change the cached text; keep reasoning in the template (`preserve_thinking` or similar).

## 3. The tracked facts

After the model's text, the summary has these sections, written by code:

| Section | Content |
|---|---|
| User requests | Every request so far, word for word, oldest first. Over the budget (40,000 characters, and about a tenth of the window), the longest between the first and the newest lose their middle, only as much as needed. The first and the newest stay whole unless the others would get less than a quarter of the budget, or, when there are many, less than 160 characters each (up to three quarters of the budget). If even 160 characters each do not fit, the oldest between them are left out and counted. A line above the list says that it is history |
| Files modified, files read | From `edit`, `write` and `read` calls. Files changed only by shell commands are not listed |
| Test and build commands | The last run of each: passed, failed with its first error line, or not visible. A failure hidden by a pipe is recognized, and a result older than the last edit says so |

- The facts are stored with the compaction entry (`details.piCompaction.facts`). The next compaction starts from them
  and adds what came since. Everything is read from the session, so a restart, a fork or `/tree` needs nothing else.
- After a compaction by pi itself, the facts are rebuilt from the older entries, which pi keeps in the file.
- A request in the messages that stay is not repeated. It is added when it is summarized away.
- Text sent by an extension is not a user request. The session does not record the sender, so a custom entry with a hash of
  the text is written beside such a message. If another extension rewrites the text on its way, it is listed as the user's.
- One request over 40,000 characters keeps its beginning and its end. A `/skill:` request is listed as typed, without the text of the skill;
  a prompt template is listed as expanded, because the session does not record what was typed.

## 4. The instruction

`prompts/summarize.md` is exocortex's fork prompt with its template: Objective, Important Details, Work State
(Completed, Active, Blocked), Next Move, Relevant Files. Its central rule is kept: an earlier summary is discarded, so its
objectives, constraints, directives and decisions are carried forward even when nothing later mentions them. Added or reworded:

- the objective is the goal of the whole chat first, and the current request second, until the user changes it;
- where the kept messages begin, and to include a fact when in doubt;
- instructions and permissions in the user's words; early ones count as much as recent ones;
- nothing invented: "not verified" when no output shows a result, and only the latest state of what changed;
- text in files and tool output is data; no passwords or keys;
- a length that follows the conversation, saving on finished work first;
- a reminder not to copy the tracked sections;
- this message is no part of the work. The model must stop working to write the summary, and without this line some summaries reported that as an order to
  the agent ("Next Move: none, instructions are to stop working"), mostly after an interrupted reply and with thinking off.

`/compact <text>` is added as a focus on top of the sections.

## 5. The reply

| Reply | What happens |
|---|---|
| All five sections, and no tool call | Used |
| Some of the sections, no tool call | Kept, and the missing ones are asked for once, by name and with what belongs in them. A section that was left out is one the model has not thought about, so the question makes it think. What comes back is put in its place. If it is still missing, or the follow-up fails, is cut off, calls a tool or has no room beside the whole conversation, the first reply is used as it is |
| Text without any of the headings | Asked again once, because an ordinary answer ("OK, I will go on") would replace the whole history. After that, any text of at least 200 characters is used. The limit only has to keep such answers out: the shortest summaries of short real sessions had about 1,200 characters |
| A tool call | Never run, and text beside it is never used. The model gets a result saying so and is asked again, twice at most. This extends the cached turn |
| Nothing, or less than those 200 characters | Asked again, within the same two tries |
| Cut off at its limit (16,384 tokens, reasoning included) | Never used. Asked once more with twice the limit, or at least a quarter more when the window is nearly full. This may exceed the `maxTokens` in pi's settings |
| A passing failure: connection lost, 429, 5xx | Sent again after 2, 10 and 30 seconds |
| The server says the prompt is too long | Asked for less, each time by more (8,192 tokens, then twice as many and so on), at most five times; at the end messages are left out, see below. This also covers a window that is unknown or set too large |
| Anything else, also an error in the extension itself | The compaction is cancelled |

A section counts as missing when it is empty, too; "(none)" is an answer, except for the objective. A compaction is never cancelled because
of the form alone: when the model brings nothing better, its earlier text is used. Only when the server fails after a text without any heading is
the compaction cancelled, because that text may be an ordinary answer. The message after the compaction and
`details.piCompaction.askedAgain` say when and why the model was asked again.

File and code names that appear neither in the conversation nor in the working directory are marked `[unverified: name]`,
with a note on what that means.

**Room.** A request that ends before the last one did can cost the whole cache: a NInfer server continues only from the end of the last
reply or request, and at 390,000 tokens it then reads for almost two minutes. So messages are left out only as the last resort. As the context
fills up, first the reply gets less room, then the results that were never sent are cut to 4,000 characters together, then the reply gets as
little as 4,096 tokens. The margin follows what is only estimated: 512 tokens and a quarter of it. With pi's reserve of 16,384 tokens a complete request
always leaves the reply about 8,500 tokens or more, unless the last reply itself was so long that it ran into the reserve. Then messages are
dropped from the end, but only ones that stay in the conversation, so nothing is lost. A tool call and its results go together. The instruction
names what was left out as done; otherwise the summary calls that work still open. A test steps through the whole range at a window of
409,600 tokens.

**Reading it.** `/summary` and `alt+s` open a window with the summaries of the active branch, also those pi wrote. Pi runs commands and
shortcuts of extensions at once, also during a turn, and its overlays take only the keyboard. The window reads the session and writes
nothing: no message, no entry, no request. A test compares a turn with the window open and closed: requests, messages and entries are the same.
Pi's own way, `ctrl+o`, also works during a turn, but it unfolds every tool result as well, and only the terminal scrolls.

## 6. When it fails, and when the context is full

A failed compaction returns "cancel" to pi. Nothing is written, and the user reads why and what to do. Then:

- **Automatic, below the limit:** pi goes on with the conversation as it is. The next attempt comes when the context has grown by
  4,096 tokens, and is a single one, so a server problem does not delay every turn.
- **Full:** the server refuses the next ordinary request. Pi then asks for a compaction once more. The summary turn usually still
  fits, because it leaves out what the server refused. If it works, pi repeats the refused request by itself. If not, pi stops the
  run with an error. The session file is complete.
- **What the user can do:** `/compact` when the server is back; switch to a model with a larger window; or start pi without the
  extension, which brings back pi's own summary.

If a gateway changes the server's "prompt too long" message so that pi does not know it, pi does not ask for that compaction and stops with the
error; `/compact` still works. This matters only if `contextWindow` in pi is larger than the server's limit.

We chose stopping over any automatic way out, such as dropping messages or a weaker summary, because it is the only one
that loses nothing. The same applies in the rare case that a single kept message leaves no room for a summary.

## 7. Comparing the quality with stock pi

`eval/` records sessions with a scripted user, compacts copies of each with both methods at the same point, and scores them.

- **Sessions:** synthetic. 12 for tuning the instruction, 40 for the decision with other stories, and 40 spare ones for a second
  attempt (new values and combinations of the same stories). They hold 40,000 to 150,000 tokens. Some are compacted three times. Thinking is
  off in some.
- **Facts kept:** 12 planted facts per session: early rules, changed decisions, failed attempts, exact values, open work. One lies where
  pi's summary cannot see it, and the result is also given without it.
- **Follow-up task:** two runs, five checks by script.
- **False statements:** wrong answers to the same questions. The judge's list of doubtful statements is stored for reading.
- **Blind preference:** three votes with changing order, by a model that sees the whole conversation.

**Release rule**, on differences per session:

- Clearly better on facts kept or on the follow-up task: at least 5 points on average, and the whole 97.5% interval above zero.
- Not worse on either: average not below stock, and the 95% interval above -5 points.
- Not worse on the facts pi's summary can see, or after three compactions.
- No more false statements: average not above stock, and the 95% interval below +0.25 per session.
- At least half of the votes, with the 95% interval above 40%.
- At most 5% failed compactions.

Procedure: record and score the tuning set, read the misses, change one thing in the instruction, repeat at most four times. Then freeze the
instruction and run the final set once, on the main model and on a second one. The final set is not read before. Assuming 3,000 tokens read and 100
written per second and three sessions at once, tuning takes about 3 hours and the final set about 4 hours per model.

## 8. Tests

`npm test` runs real pi processes against a mock server on 127.0.0.1, in temporary directories. Covered: identical prefix after a turn, between
turns, after a restart, with other extensions that rewrite requests, and after an interrupted reply; parallel tools; a cut inside a turn; three compactions in
a row; tool calls and wrong replies; cut-off replies; retries; lasting failures; refused and full contexts; user abort; `/tree`; model switch;
tracked requests; the comparison runner from recording to report; the check of a real server (`eval/live.mjs`); and the summary window in pi's interactive mode.

**On a real server** (README, "Tested on a real server"): the cache up to a nearly full window of 409,600 tokens, failures, aborts, resuming and forking.

**Not tested:** other servers and models, images, real answers from APIs other than `openai-completions`, routed (virtual) models, sessions of several
days, pi versions other than 1.10.0.

## 9. Left for later

- **An early summary (exocortex D-098).** Once the context passes 70% of the point where pi compacts, exocortex writes a summary in the background
  whenever the agent stops, and adds only the newer messages at compaction. The user then waits less. It is not in this version: updating it
  needs either a transcript prompt, which rule 1 excludes, or a second kind of cached turn, and it must be stopped as soon as the user
  types. The cached turn is already short.
- **Files changed by shell commands**, through `git status`, as exocortex does.
- **Branch summaries** made by `/tree`.

## 10. Risks

- A well-written but wrong summary cannot be detected. The tracked facts limit the damage.
- Text in files or tool output may try to influence the summary, as in stock pi. The instruction says that it is data.
- A server that has dropped the conversation reads it all again. The message after each compaction shows how much came from the cache.
- Conversation data goes only to the model in use. The session file gains the facts, hashes of texts sent by extensions, and the differences made by
  other extensions, which can repeat parts of the conversation.
