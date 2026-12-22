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
- **Real server:** not tested yet.
- Changes that other extensions make to requests are repeated only with OpenAI-style chat completions. With other APIs the summary still works, but
  such changes can cost the cache.
- Headers that other extensions add to requests (`before_provider_headers`) are not sent with the summary. If a gateway needs such a header as its login, it
  refuses the summary: the compaction is cancelled and the conversation stays as it is.
- The user's requests are kept word for word only up to a limit: 40,000 characters in total, or about a tenth of the context window if that is
  less. Beyond it, the longest lose their middle, and with very many requests the oldest after the first are left out.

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
