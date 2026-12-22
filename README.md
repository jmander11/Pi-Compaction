# Pi-Compaction

An extension for [pi](https://github.com/earendil-works/pi) that writes the compaction summary as the next turn of the
conversation. The model server can reuse its cache, the model sees everything, and the user's requests, changed files and last test
results follow every summary word for word. [DESIGN.md](DESIGN.md) explains how and why.

Made for pi 1.10.0. It has been tested with a mock server only.

## Use

```
pi -e /path/to/Pi-Compaction        # for one run
pi install /path/to/Pi-Compaction   # always
pi remove /path/to/Pi-Compaction
```

There are no settings. While it is loaded, it handles every compaction, automatic ones and `/compact`. If a summary cannot be
had, the conversation stays as it is and a message says why. After each compaction, a message shows how much of the prompt came from the cache.

If another extension changes requests before they are sent, load it before this one. Use only one compaction extension.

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

## License

GPL-3.0-or-later. Parts are adapted from exocortex (GPL-3.0-or-later) and opencode (MIT); see [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
