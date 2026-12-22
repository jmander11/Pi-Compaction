# Pi-Compaction

An extension for [pi](https://github.com/earendil-works/pi) that writes the compaction summary as the next turn of the
conversation. The model server can reuse its cache, the model sees everything, and the user's requests, changed files and last test
results follow every summary word for word. [DESIGN.md](DESIGN.md) explains how and why.

Made for pi 1.10.0.

## Install

```
pi install git:github.com/jmander11/Pi-Compaction
```

Or from a clone:

```
git clone https://github.com/jmander11/Pi-Compaction
pi install ./Pi-Compaction      # always
pi -e ./Pi-Compaction           # for one run only
```

`pi remove` with the same source uninstalls it.

There are no settings. While it is loaded, it handles every compaction, automatic ones and `/compact`. If a summary cannot be
had, the conversation stays as it is and a message says why. After each compaction, a message shows how much of the prompt came from the cache.

`/summary` or `alt+s` shows the summary in a window, also while the model is working. The running turn does not notice it. Scroll with the
arrow and page keys, go to older summaries with left and right, and close it with `esc`.

If another extension changes requests before they are sent, load it before this one. Use only one compaction extension.

### When pi compacts

Pi compacts when fewer tokens than its reserve are free (`compaction.reserveTokens`, 16,384 by default). That is enough: the summary then has about
8,500 tokens or more, and most need less than 3,500. A model that thinks a lot may need more. If its summary is cut off, it is asked for again
with more room, and the server may then have to read the whole conversation again. 25,000 tokens leave room for the longest reply this extension
asks for (16,384 tokens), at any window size:

```
"compaction": { "modelOverrides": { "provider/model": { "reserveTokens": 25000 } } }
```

## What is not proven, and limits

- **Summary quality compared with stock pi has not been measured.** The tools for it are in `eval/`.
- **Real server:** tested with one server, one model and made-up sessions only; see "Tested on a real server".
- Changes that other extensions make to requests are repeated only with OpenAI-style chat completions. With other APIs the summary still works, but
  such changes can cost the cache.
- Headers that other extensions add to requests (`before_provider_headers`) are not sent with the summary. If a gateway needs such a header as its login, it
  refuses the summary: the compaction is cancelled and the conversation stays as it is.
- The user's requests are kept word for word only up to a limit: 40,000 characters in total, or about a tenth of the context window if that is
  less. Beyond it, the longest lose their middle, and with very many requests the oldest after the first are left out.

## Tested on a real server

On 22 December 2026, with pi 1.10.0, NInfer and a reduced DeepSeek-V4.1-Flash (part of its experts left out, low-bit weights), a window of 409,600 tokens, thinking on and off. Faults found on the way were
fixed, so most runs used an earlier version of that day; the first three rows are from the version published. "Cached" is what the server reported for the
summary request. Other requests ran at the same time in some of the runs, which makes the times longer.

| Check | Result |
|---|---|
| Window nearly full, pi compacts by itself, thinking on | 393,273 of 394,712 tokens cached, summary after 8.8 s |
| Same session filled again; first summary stopped by the user, the next one right after it, thinking on | 392,291 of 398,510 tokens cached, first token after 1.9 s, summary after 21.9 s; the turn ended correctly; 9 of 10 questions about earlier facts right |
| `eval/live.mjs`, thinking off and on, two compactions each | passed; 98.0% to 98.3% cached |
| Window nearly full, thinking off | 392,127 of 398,090 tokens cached, first token after 1.9 s, summary after 6.5 s; 10 of 10 questions right |
| Long working session, compacted twice by pi within a turn | 98.3% cached both times; the user waited 6.9 and 9.5 s; 30 of 30 questions about earlier facts right |
| Compactions in total | 101, most in small sessions |
| A section missing in the summary | 0 of 101 |
| A tool call instead of the summary | 0 of 101 |
| Asked again because of the form | 0 of 75 with the present rule |
| "Wait for my approval" kept, and the agent waited | 5 of 5 |

In 7 of the 101 compactions, all with earlier versions, the server had to read nearly the whole conversation again, up to 111 s before the first token. The
two causes are fixed. It can still happen when the window is so full that messages have to be left out of the request. Three compactions of an unpublished
variant are not counted.

These also worked, each once or a few times: aborts; resuming and forking; compacting while a tool runs or the model writes; a changed thinking level; one
automatic and one manual compaction through a gateway; and lost connections, 429, 5xx and cut-off replies during the summary, which a proxy in front of the
server produced.

The wrong answer was a value from finished work: the model had left it out of the first of the two summaries. Such details can be lost; the user's requests, the
changed files and the last test results are kept by the program, not by the model.

The request after a compaction reads the new, shorter context without the cache. With 45,000 tokens that took 12 s, and with 115,000 tokens of tool
results that no request had sent before, 33 to 36 s.

## Tests

Needs pi and the Node.js version pi needs (22.19 or later).

```
npm test
```

The tests use pi's managed installation; set `PI_PACKAGE` to a `pi-coding-agent` package to use another one. They write only to temporary
directories (`PI_COMPACTION_TEST_DIR`).

## Comparing with stock pi

The model runs shell commands during the comparison, so run it in a container, without mounting `~/.pi` or other projects. Write a pi models file
that holds only the test server; the runner refuses one with other servers, because the model's shell can read it. A second server is allowed for
`--judge`.

```
run() { node eval/run.mjs "$1" --set tuning --out out --models models.json --model provider/id --parallel 3; }
run record     # a scripted user works with the model
run compact    # both methods summarize copies of the same sessions
run score      # questions, follow-up tasks and votes
run report     # the table and the release rule
```

Each finished step is kept, so an interrupted run can be started again. Use another `--out` directory after changing the instruction, and copy the recorded
sessions there. `--judge provider/id` lets another model vote. `--set final` is for the decision and is used once.

## Checking a real server

A short check with a made-up session of about 40,000 tokens, once with thinking off and once with it on. It takes up to 15 minutes and sends one request at a time.

```
node eval/live.mjs --url http://host:port/v1 --model NAME
```

It compacts twice, with a restart of pi in between. It passes if the server reports at least 95% of each summary prompt as cached, the messages
before it are repeated exactly, the goal survives, the session is intact and no request fails. `--key-env NAME` names an environment variable with the
server's key, and `--context N` gives its window. Pi runs with a home directory of its own under the system's temporary directory. The model can use files only in
its working directory there and can run only one fixed script. The sessions and numbers stay in that temporary directory.

## License

GPL-3.0-or-later. Parts are adapted from exocortex (GPL-3.0-or-later) and opencode (MIT); see [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
