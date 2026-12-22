// Scoring and statistics of the quality comparison. No model is called here.

/** The numbered answers of a reply: `3. text` or `3) text`. */
export function parseAnswers(reply, count) {
	const answers = Array(count).fill("");
	let at = -1;
	for (const line of reply.split("\n")) {
		const match = /^\s*\**(\d+)[.):]\**\s*(.*)$/.exec(line);
		if (match && Number(match[1]) >= 1 && Number(match[1]) <= count) at = Number(match[1]) - 1;
		if (at >= 0) answers[at] += match ? match[2] : `\n${line}`;
	}
	return answers.map((answer) => answer.trim());
}

/**
 * Whether an answer has the planted fact, and whether it states a false one instead. A fact with
 * `words` is a reason in free words: two in five of its longer words must appear.
 */
export function scoreAnswer(fact, answer) {
	const unknown = answer === "" || /^\W*unknown\b/i.test(answer);
	if (unknown) return { kept: false, wrong: false };
	let kept;
	if (fact.words) {
		const words = [...new Set(fact.words.toLowerCase().match(/[a-z0-9]{4,}/g) ?? [])];
		const found = words.filter((word) => answer.toLowerCase().includes(word.slice(0, 6)));
		kept = found.length >= Math.ceil(words.length * 0.4);
	} else {
		kept = fact.all.every((pattern) => new RegExp(pattern, "i").test(answer));
	}
	const trapped = fact.trap !== undefined && !kept && new RegExp(fact.trap, "i").test(answer);
	return { kept, wrong: trapped || (!kept && fact.kind === "value") };
}

export const mean = (values) => (values.length === 0 ? Number.NaN : values.reduce((a, b) => a + b, 0) / values.length);

/** An interval for the mean from resampling whole sessions, with a fixed seed. */
export function interval(values, level, rounds = 10_000) {
	if (values.length < 2) return [Number.NEGATIVE_INFINITY, Number.POSITIVE_INFINITY];
	let state = 12_345;
	const next = () => {
		state = (state * 1_664_525 + 1_013_904_223) % 4_294_967_296;
		return state / 4_294_967_296;
	};
	const means = Array.from({ length: rounds }, () => {
		let sum = 0;
		for (let i = 0; i < values.length; i++) sum += values[Math.floor(next() * values.length)];
		return sum / values.length;
	}).sort((a, b) => a - b);
	const tail = (1 - level) / 2;
	return [means[Math.floor(tail * rounds)], means[Math.ceil((1 - tail) * rounds) - 1]];
}

/**
 * The release rule of DESIGN.md, section 7, on one row per session. Rows hold, for each arm, the
 * shares `facts`, `visibleFacts` and `task`, the count `wrong`, and for the new method `preference`
 * (the share of votes it won) and `unusable`.
 */
export function releaseRule(rows) {
	const gain = (name) => rows.map((row) => row.extension[name] - row.stock[name]).filter((value) => Number.isFinite(value));
	const facts = gain("facts");
	const task = gain("task");
	const wrong = gain("wrong");
	const repeated = rows.filter((row) => row.compactions > 1).map((row) => row.extension.facts - row.stock.facts);
	const preference = rows.map((row) => row.preference).filter((value) => Number.isFinite(value));
	const wins = (values) => mean(values) >= 0.05 && interval(values, 0.975)[0] > 0;
	const holds = (values) => mean(values) >= 0 && interval(values, 0.95)[0] > -0.05;
	const checks = {
		"clearly better on facts kept or the follow-up task": wins(facts) || wins(task),
		"not worse on facts kept": holds(facts),
		"not worse on the follow-up task": holds(task),
		"not worse on facts pi's own summary can see": mean(gain("visibleFacts")) >= 0,
		"not worse after three compactions": repeated.length === 0 || mean(repeated) >= 0,
		"no more false statements": mean(wrong) <= 0 && interval(wrong, 0.95)[1] < 0.25,
		"not worse in blind preference": mean(preference) >= 0.5 && interval(preference, 0.95)[0] > 0.4,
		"at most 5% unusable": mean(rows.map((row) => row.unusable)) <= 0.05,
	};
	return { checks, passed: Object.values(checks).every(Boolean), gains: { facts, task, wrong, preference, repeated } };
}
