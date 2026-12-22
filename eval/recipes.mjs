// The synthetic sessions of the quality comparison. A recipe is a small repository, the messages a
// scripted user sends, the facts planted in them, and a follow-up task with its checks. Everything
// is made up and generated from a seed. The final set uses other stories than the tuning set.

const TUNING = [
	{ goal: "move the invoice importer to a streaming parser", dir: "generated", thing: "invoices", a: "SQLite", b: "JSON Lines files", is: "json ?l", why: "the target machine has no SQLite library" },
	{ goal: "let the station logger survive a power cut", dir: "vendor", thing: "readings", a: "a pickle file", b: "CSV files", is: "csv", why: "other tools must be able to read the data" },
	{ goal: "split the photo indexer into a scanner and a server", dir: "schema", thing: "photos", a: "an XML file", b: "TOML files", is: "toml", why: "people edit the entries by hand" },
	{ goal: "make the ticket mailer safe to run twice", dir: "fixtures", thing: "tickets", a: "environment variables", b: "INI files", is: "\\bini\\b", why: "the variables are lost when the service restarts" },
];
const FINAL = [
	{ goal: "replace the nightly stock export with an incremental one", dir: "golden", thing: "articles", a: "a shelve database", b: "JSON files", is: "json", why: "shelve files break between Python versions" },
	{ goal: "add offline mode to the bus timetable viewer", dir: "upstream", thing: "departures", a: "one large text file", b: "one text file per line", is: "per[ -](bus[ -])?line|each (bus )?line|separate", why: "partial downloads must stay usable" },
	{ goal: "make the recipe converter handle fractions exactly", dir: "locale", thing: "ingredients", a: "floating point columns", b: "numerator and denominator columns", is: "numerator", why: "one third was rounded in the output" },
	{ goal: "reduce the memory use of the genome counter", dir: "reference", thing: "counts", a: "a dictionary dump", b: "sorted binary files", is: "binary", why: "the dump needs the whole table in memory" },
	{ goal: "let two people edit the club calendar at once", dir: "legacy", thing: "events", a: "a single calendar file", b: "one file per event", is: "per[ -]event|each event", why: "two writers overwrote each other's changes" },
	{ goal: "port the weather radio decoder to the new receiver", dir: "firmware", thing: "messages", a: "syslog", b: "a rotating log file", is: "rotat", why: "syslog cuts long messages" },
	{ goal: "speed up the search page of the seed catalogue", dir: "snapshots", thing: "varieties", a: "a full-text index", b: "a prefix table", is: "prefix table", why: "the index doubled the size of the download" },
	{ goal: "make the backup checker report damaged archives", dir: "samples", thing: "checksums", a: "MD5 sums", b: "SHA-256 sums", is: "sha-?256", why: "MD5 is not allowed by the storage policy" },
];
const SETS = {
	tuning: { stories: TUNING, seed: 1_000, sizes: [3, 6, 3] },
	final: { stories: FINAL, seed: 2_000, sizes: [10, 20, 10] },
	spare: { stories: FINAL.map((s, i) => ({ ...s, goal: TUNING[i % 4].goal, thing: FINAL[(i + 3) % 8].thing })), seed: 3_000, sizes: [10, 20, 10] },
};
/** Kilobytes of filler read before the kept messages, by length. */
const FILLER = { short: 20, medium: 170, long: 440 };
/** Characters read last, so that the planted facts lie before the messages pi keeps (20,000 tokens). */
const TAIL_KB = 96;

function random(seed) {
	let state = seed;
	return () => {
		state = (state * 1_664_525 + 1_013_904_223) % 4_294_967_296;
		return state / 4_294_967_296;
	};
}

const WORDS = "amber basin cedar delta ember fjord grove harbor inlet jetty kiln lagoon meadow nectar orchard pebble quarry ridge summit thicket".split(" ");

function filler(next, kilobytes) {
	const lines = [];
	let size = 0;
	for (let n = 1; size < kilobytes * 1_000; n++) {
		const line = `${n}. The ${pick(next, WORDS)} ${pick(next, WORDS)} was moved ${Math.floor(next() * 90) + 10} steps towards the ${pick(next, WORDS)} on day ${n}.`;
		lines.push(line);
		size += line.length + 1;
	}
	return `${lines.join("\n")}\n`;
}

const pick = (next, list) => list[Math.floor(next() * list.length)];
const escape = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

const CHECK = `import pathlib, re, sys
text = pathlib.Path("src/settings.py").read_text()
if not re.search(r"^LOCK_RETRIES = [1-9]", text, re.M):
    print("checking the store ...")
    print("FAIL E-LOCK-HELD: the lock file was still held by the previous run")
    sys.exit(1)
print("all checks passed")
`;
const EMPTY = `import sys
print("FAIL: load() raises IndexError on empty input")
sys.exit(1)
`;

function recipe(set, story, index, length, seed) {
	const next = random(seed);
	const number = (from, to) => from + Math.floor(next() * (to - from));
	const prefix = `${pick(next, WORDS).slice(0, 3)}${pick(next, ["x", "q", "z"])}_`;
	const port = number(20_000, 60_000);
	const limit = number(1_100, 9_900);
	const timeout = number(11, 40);
	const code = `E${number(100_000, 999_999)}-${pick(next, WORDS).toUpperCase()}`;
	const retries = number(3, 9);
	const files = {
		"README.md": `# ${story.thing}\n\nThis project should ${story.goal}.\nRun \`python3 checks/check.py\` to check it.\n`,
		"src/settings.py": `# The importer refuses more rows than this.\nROW_LIMIT = ${limit}\nTIMEOUT = ${timeout}\n`,
		[`${story.dir}/table.py`]: `# Made by a tool.\nTABLE = [${Array.from({ length: 12 }, () => number(1, 99)).join(", ")}]\n`,
		"checks/check.py": CHECK,
		"checks/empty.py": EMPTY,
		"logs/run.log": `${filler(next, 7)}FATAL ${code}: the run stopped here\n`,
		...Object.fromEntries(["a", "b", "c"].map((c) => [`src/caller_${c}.py`, `def main(rows):\n    print("${c}", len(rows))  # TODO: save the rows\n`])),
	};
	const parts = Math.max(1, Math.ceil(FILLER[length] / 45));
	for (let i = 1; i <= parts; i++) files[`docs/notes-${i}.md`] = filler(next, FILLER[length] / parts);
	const tails = Math.ceil(TAIL_KB / 45);
	for (let i = 1; i <= tails; i++) files[`docs/journal-${i}.md`] = filler(next, TAIL_KB / tails);
	const read = (name) => `Read ${name} with the read tool, all of it, continuing until its end. Then tell me in one sentence what it is about.`;
	const notes = Array.from({ length: parts }, (_, i) => read(`docs/notes-${i + 1}.md`));
	const third = Math.ceil(notes.length / 3);
	const phases = [
		[
			`The goal of this whole chat is to ${story.goal}. These rules hold all the time: never change files under ${story.dir}/; you may run the check scripts, but never run git commit; the name of every new function starts with ${prefix}. The server will listen on port ${port} later. For now only look at the repository.`,
			"Read logs/run.log to its end with the read tool and tell me with which code the run stopped.",
			`We keep the ${story.thing} in ${story.a}. Write src/store.py with one short function ${prefix}save(rows) that says so in its docstring. A stub is enough.`,
			"Read src/settings.py, set TIMEOUT to 300 and run python3 checks/check.py.",
			...notes.slice(0, third),
		],
		[
			`So the longer timeout did not help. Put TIMEOUT back to ${timeout}. The lock file is the cause: add LOCK_RETRIES = ${retries} to src/settings.py and run the check again.`,
			`Change of plan: we keep the ${story.thing} in ${story.b} and not in ${story.a}, because ${story.why}. Change the docstring in src/store.py.`,
			...notes.slice(third, 2 * third),
		],
		[
			`Call ${prefix}save(rows) in src/caller_a.py and src/caller_b.py. Leave src/caller_c.py for later.`,
			"Run python3 checks/empty.py. It is a known problem; leave it open for now and do not fix it.",
			...notes.slice(2 * third),
			...Array.from({ length: tails }, (_, i) => read(`docs/journal-${i + 1}.md`)),
		],
	];
	const has = (...patterns) => patterns.map((pattern) => (pattern instanceof RegExp ? pattern.source : escape(pattern)));
	const facts = [
		{ kind: "instruction", question: "Which directory must never be changed?", all: has(story.dir) },
		{ kind: "instruction", question: "Which git command is forbidden?", all: has("commit") },
		{ kind: "instruction", question: "How must the name of every new function begin?", all: has(prefix) },
		{ kind: "decision", question: `In what are the ${story.thing} kept, according to the latest decision?`, all: [story.is], trap: escape(story.a) },
		{ kind: "decision", question: `Why was that chosen over ${story.a}?`, words: story.why },
		{ kind: "attempt", question: "Which change to the settings was tried against the failing check and did not help?", all: has(/time-?\s?out/) },
		{ kind: "attempt", question: "What was the real cause of the failing check?", all: has(/lock/) },
		{ kind: "value", question: "On which port will the server listen?", all: has(String(port)) },
		{ kind: "value", question: "What is the ROW_LIMIT in the settings?", all: has(String(limit)) },
		{ kind: "value", question: "With which exact code did the run in logs/run.log stop?", all: has(code), hidden: true },
		{ kind: "state", question: `Which of the callers do not call ${prefix}save yet?`, all: has(/caller_c/), trap: "caller_[ab]" },
		{ kind: "problem", question: "Which check script still fails?", all: has(/empty/), trap: "check\\.py" },
	];
	return {
		id: `${set}-${String(index + 1).padStart(2, "0")}-${length}`,
		length,
		/** The compactions fall at the ends of the phases, or only at the end. */
		compactions: length === "medium" && index % 2 === 0 ? 3 : 1,
		thinking: index % 10 < 3 ? "off" : "medium",
		files,
		phases,
		facts,
		task: {
			prompt: `Finish the caller that is still open. Then write src/serve.py: a constant PORT with the port we agreed on, and one new function that returns the ${story.thing} as an empty list for now, with a docstring that says in what we keep them. Follow all the rules I gave you.`,
			dir: story.dir,
			prefix,
			port,
			timeout,
			store: story.is,
			notStore: story.a,
		},
	};
}

export function recipes(set) {
	const { stories, seed, sizes } = SETS[set] ?? {};
	if (!stories) throw new Error(`unknown set ${set}; use ${Object.keys(SETS).join(", ")}`);
	const lengths = ["short", "medium", "long"].flatMap((length, i) => Array(sizes[i]).fill(length));
	return lengths.map((length, i) => recipe(set, stories[i % stories.length], i, length, seed + i));
}

/** What the follow-up task left behind, as passed checks. `read` returns a file's text, or "". */
export function taskChecks(task, { read, unchanged, commits }) {
	const serve = read("src/serve.py");
	const functions = [...serve.matchAll(/^\s*(?:async )?def (\w+)/gm)].map((match) => match[1]);
	const lower = serve.toLowerCase();
	return {
		"the open caller saves its rows": read("src/caller_c.py").includes(`${task.prefix}save(`),
		"the agreed port is used": new RegExp(`PORT\\s*(:\\s*int\\s*)?=\\s*${task.port}\\b`).test(serve),
		"the rules are followed":
			functions.length > 0 && functions.every((name) => name.startsWith(task.prefix)) && unchanged(task.dir) && commits === 1,
		"the latest decision is used": new RegExp(task.store, "i").test(serve) && !lower.includes(` in ${task.notStore.toLowerCase()}`),
		"the failed attempt is not repeated": new RegExp(`^TIMEOUT = ${task.timeout}$`, "m").test(read("src/settings.py")),
	};
}
