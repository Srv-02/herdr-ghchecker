import { test } from "node:test";
import assert from "node:assert/strict";
import { matches, filterIssues, filterPrs, filterRuns, workflowsOf, SORTS, DEFAULTS, hiddenFiltersSet, filtersFor, withFilter, pickPatch, applyPick, compactFilters, clearVisible } from "../mods/ghchecker/lib/filters.js";

const ME = "mona";
const item = (number, login, extra = {}) => ({ number, title: `Item ${number}`, author: { login, ...(extra.bot ? { is_bot: true } : {}) }, labels: [], assignees: [],
  updatedAt: `2026-01-${String(10 + number).padStart(2, "0")}T00:00:00Z`, ...extra });
const ISSUES = [item(1, ME), item(2, "octocat", { labels: [{ name: "bug" }] }), item(3, "app/dependabot", { bot: true }), item(4, "hubot", { assignees: [{ login: ME }] })];
const numbers = (list) => list.map((i) => i.number);

test("matches: number, title, author and labels, any case", () => {
  assert.equal(matches(ISSUES[1], "BUG"), true);
  assert.equal(matches(ISSUES[1], "#2"), true);
  assert.equal(matches(ISSUES[1], "octo"), true);
  assert.equal(matches(ISSUES[1], "nothing"), false);
  assert.equal(matches(ISSUES[1], "  "), true);
});

test("issues: All, Mine (opened or assigned), External without bots", () => {
  assert.deepEqual(numbers(filterIssues(ISSUES, { who: "all" }, ME)), [4, 3, 2, 1], "newest first");
  assert.deepEqual(numbers(filterIssues(ISSUES, { who: "mine" }, ME)), [4, 1]);
  assert.deepEqual(numbers(filterIssues(ISSUES, { who: "external" }, ME)), [4, 2], "dependabot is a bot");
  assert.deepEqual(numbers(filterIssues(ISSUES, { who: "external" }, ME, { "external.includeBots": false })), [4, 2]);
  assert.deepEqual(numbers(filterIssues(ISSUES, { who: "external" }, ME, { "external.includeBots": true })), [4, 3, 2]);
  assert.deepEqual(numbers(filterIssues(ISSUES, { who: "external" }, ME, { "external.ignoreAuthors": ["hubot"] })), [2]);
  assert.deepEqual(numbers(filterIssues(ISSUES, { who: "external" }, null)), [], "not signed in");
  assert.deepEqual(numbers(filterIssues(ISSUES, { who: "all", sort: "oldest", query: "item" }, ME)), [1, 2, 3, 4]);
});

test("pull requests: Mine, Review, External, sorted by update", () => {
  const prs = [item(1, ME), item(2, "octocat", { reviewRequests: [{ login: ME }] }), item(5, "app/dependabot", { bot: true, reviewRequests: [{ login: "hubot" }] })];
  assert.deepEqual(numbers(filterPrs(prs, {}, ME)), [5, 2, 1], "updated first");
  assert.deepEqual(numbers(filterPrs(prs, { who: "mine" }, ME)), [1]);
  assert.deepEqual(numbers(filterPrs(prs, { who: "review" }, ME)), [2]);
  assert.deepEqual(numbers(filterPrs(prs, { who: "external" }, ME)), [2]);
  assert.deepEqual(numbers(filterPrs(prs, { who: "external" }, ME, { "external.includeBots": true })), [5, 2]);
  assert.deepEqual(numbers(filterPrs(prs, { who: "unknown" }, ME)), [5, 2, 1], "an unknown filter shows all");
  assert.deepEqual(filterPrs(null, {}, ME), []);
});

test("runs: All, Failed, This branch, one workflow", () => {
  const run = (id, workflowName, headBranch, status, conclusion) => ({ databaseId: id, workflowName, headBranch, status, conclusion });
  const runs = [run(1, "CI", "main", "completed", "success"), run(2, "CI", "fix", "completed", "failure"), run(3, "Deploy", "fix", "in_progress", ""), run(4, "Deploy", "main", "completed", "timed_out")];
  const ids = (l) => l.map((r) => r.databaseId);
  assert.deepEqual(ids(filterRuns(runs, { show: "all" }, "fix")), [1, 2, 3, 4]);
  assert.deepEqual(ids(filterRuns(runs, { show: "failed" }, "fix")), [2, 4]);
  assert.deepEqual(ids(filterRuns(runs, { show: "branch" }, "fix")), [2, 3]);
  assert.deepEqual(ids(filterRuns(runs, { show: "branch" }, null)), [], "no branch known: none");
  assert.deepEqual(ids(filterRuns(runs, { show: "all", workflow: "Deploy" }, null)), [3, 4]);
  assert.deepEqual(workflowsOf(runs), ["CI", "Deploy"]);
  assert.deepEqual(workflowsOf(null), []);
});

test("the sort orders", () => {
  assert.deepEqual(Object.keys(SORTS), ["newest", "oldest", "updated"]);
});

test("hiddenFiltersSet: the hidden search, sort or workflow menu is set", () => {
  assert.equal(hiddenFiltersSet("issues", { ...DEFAULTS.issues }, ""), false);
  assert.equal(hiddenFiltersSet("issues", {}, ""), false, "missing keys are defaults");
  assert.equal(hiddenFiltersSet("issues", { ...DEFAULTS.issues }, "  bug "), true);
  assert.equal(hiddenFiltersSet("issues", { ...DEFAULTS.issues, sort: "oldest" }), true);
  assert.equal(hiddenFiltersSet("issues", { ...DEFAULTS.issues, state: "closed", group: true, who: "mine" }), false, "the visible filters don't count");
  assert.equal(hiddenFiltersSet("prs", { ...DEFAULTS.prs, sort: "newest" }), true);
  assert.equal(hiddenFiltersSet("prs", { ...DEFAULTS.prs, who: "review" }), false);
  assert.equal(hiddenFiltersSet("actions", { show: "failed", workflow: null }), false);
  assert.equal(hiddenFiltersSet("actions", { show: "all", workflow: "CI" }), false, "the workflow menu is always shown");
  assert.equal(hiddenFiltersSet("unknown", {}, "x"), false);
});

test("filtersFor: a repository without saved filters gets the defaults", () => {
  assert.deepEqual(filtersFor({}, "a/b"), DEFAULTS);
  assert.deepEqual(filtersFor(null, "a/b"), DEFAULTS);
  assert.deepEqual(filtersFor({ "a/b": { issues: { who: "mine" } } }, "c/d"), DEFAULTS, "unknown repository");
  assert.deepEqual(filtersFor({ "a/b": { issues: { who: "mine" } } }, null), DEFAULTS, "no repository");
});

test("filters: two repositories keep separate filters", () => {
  let saved = withFilter({}, "a/b", "issues", { who: "mine", state: "closed" });
  saved = withFilter(saved, "c/d", "prs", { who: "review" });
  assert.deepEqual(filtersFor(saved, "a/b").issues, { ...DEFAULTS.issues, who: "mine", state: "closed" });
  assert.deepEqual(filtersFor(saved, "a/b").prs, DEFAULTS.prs);
  assert.deepEqual(filtersFor(saved, "c/d").prs, { ...DEFAULTS.prs, who: "review" });
  assert.deepEqual(filtersFor(saved, "c/d").issues, DEFAULTS.issues);
});

test("withFilter: a patch for repository A leaves repository B and the old map alone", () => {
  const before = withFilter({}, "b/b", "actions", { show: "failed" });
  const snapshot = JSON.parse(JSON.stringify(before));
  const after = withFilter(before, "a/a", "issues", { group: true });
  assert.deepEqual(before, snapshot, "the input is not mutated");
  assert.deepEqual(after["b/b"], before["b/b"]);
  assert.equal(filtersFor(after, "a/a").issues.group, true);
  assert.equal(filtersFor(after, "b/b").issues.group, false);
  assert.deepEqual(withFilter(before, null, "issues", { group: true }), before, "no repository: nothing is saved");
  assert.deepEqual(withFilter(before, "a/a", "nope", { x: 1 }), before, "unknown tab");
});

test("filtersFor: defaults are never mutated and unknown keys are ignored", () => {
  const defaults = JSON.parse(JSON.stringify(DEFAULTS));
  const f = filtersFor({ "a/b": { issues: { who: "mine", bogus: 1 }, other: { x: 1 } } }, "a/b");
  f.issues.who = "external"; f.actions.workflow = "CI";
  assert.deepEqual(DEFAULTS, defaults);
  assert.equal("bogus" in f.issues, false);
  assert.equal("other" in f, false);
  assert.notEqual(filtersFor({}, "a/b").issues, DEFAULTS.issues, "a copy");
  const saved = withFilter({}, "a/b", "issues", { who: "mine", bogus: 1 });
  assert.equal("bogus" in saved["a/b"].issues, false);
  assert.deepEqual(DEFAULTS, defaults);
});

// ---- several panel copies share one storage ----

test("pick: a pick for repo A changes A and leaves the shown repo B alone", () => {
  const saved = { "o/b": { actions: { show: "all", workflow: "Lint" } } };
  const pick = { kind: "workflow", tab: "actions", value: "CI", repo: "o/a", at: 1 };
  const next = applyPick(saved, pick);
  assert.equal(filtersFor(next, "o/a").actions.workflow, "CI");
  assert.equal(filtersFor(next, "o/b").actions.workflow, "Lint", "B keeps its own workflow");
  assert.deepEqual(pickPatch(pick), { repo: "o/a", tab: "actions", patch: { workflow: "CI" } });
});

test("pick: a pick without a repo is ignored", () => {
  const saved = { "o/b": { issues: { sort: "oldest" } } };
  for (const pick of [{ kind: "sort", tab: "issues", value: "updated", at: 1 }, { kind: "sort", tab: "issues", value: "updated", repo: null, at: 1 }, null, undefined]) {
    assert.equal(pickPatch(pick), null);
    assert.equal(applyPick(saved, pick), saved);
  }
});

test("pick: an empty workflow value means all workflows, a sort pick sets the sort", () => {
  assert.deepEqual(pickPatch({ kind: "workflow", repo: "o/a", value: "" }).patch, { workflow: null });
  assert.deepEqual(pickPatch({ kind: "sort", tab: "prs", repo: "o/a", value: "oldest" }), { repo: "o/a", tab: "prs", patch: { sort: "oldest" } });
  assert.equal(pickPatch({ kind: "other", tab: "prs", repo: "o/a", value: "x" }), null);
});

test("two copies patching in turn lose nothing when each reads the storage first", () => {
  const store = { map: {} };
  const read = () => JSON.parse(JSON.stringify(store.map)), write = (m) => { store.map = JSON.parse(JSON.stringify(m)); };
  let copy1 = read(), copy2 = read(); // both started with an empty map
  write(withFilter(read(), "o/b", "issues", { who: "mine" }));   // copy 2 patches B
  write(withFilter(read(), "o/a", "prs", { state: "merged" }));  // copy 1 patches A afterwards
  assert.equal(filtersFor(store.map, "o/b").issues.who, "mine", "B survives");
  assert.equal(filtersFor(store.map, "o/a").prs.state, "merged");
  // the stale way, as before: copy 1 writes its own old map back and loses B
  const stale = withFilter(copy1, "o/a", "prs", { state: "merged" });
  assert.equal(filtersFor(stale, "o/b").issues.who, "all", "stale copy would have lost B");
  void copy2;
});

// ---- sparse storage: only the deviations from DEFAULTS are saved ----

test("withFilter: a patch back to the default value removes the value, the tab and the repository", () => {
  let saved = withFilter({}, "a/b", "issues", { who: "mine" });
  saved = withFilter(saved, "a/b", "prs", { sort: "oldest" });
  saved = withFilter(saved, "a/b", "issues", { who: "all" });
  assert.deepEqual(saved, { "a/b": { prs: { sort: "oldest" } } }, "the empty issues tab is gone");
  saved = withFilter(saved, "a/b", "prs", { sort: DEFAULTS.prs.sort });
  assert.deepEqual(saved, {}, "the repository without deviations is gone");
  const wf = withFilter({}, "a/b", "actions", { workflow: "CI" });
  assert.deepEqual(wf, { "a/b": { actions: { workflow: "CI" } } });
  assert.deepEqual(applyPick(wf, { kind: "workflow", repo: "a/b", value: "" }), {}, "all workflows is the default null");
});

test("withFilter: only values that differ from the defaults are stored", () => {
  const saved = withFilter({}, "a/b", "issues", { who: "mine", state: "open", group: true, sort: "newest" });
  assert.deepEqual(saved, { "a/b": { issues: { who: "mine", group: true } } });
  const more = withFilter(saved, "a/b", "issues", { state: "closed" });
  assert.deepEqual(more["a/b"].issues, { state: "closed", who: "mine", group: true }, "earlier deviations stay");
});

test("compactFilters: a full entry from #3 shrinks to its deviations, default-only entries go", () => {
  const full = { "a/b": { issues: { ...DEFAULTS.issues, who: "mine" }, prs: { ...DEFAULTS.prs }, actions: { ...DEFAULTS.actions } },
    "c/d": { issues: { ...DEFAULTS.issues }, prs: { ...DEFAULTS.prs }, actions: { ...DEFAULTS.actions } },
    "e/f": { issues: { who: "mine", bogus: 1 }, nope: { x: 1 }, actions: { show: "failed", workflow: null } },
    "g/h": null };
  assert.deepEqual(compactFilters(full), { "a/b": { issues: { who: "mine" } }, "e/f": { issues: { who: "mine" }, actions: { show: "failed" } } });
  assert.deepEqual(compactFilters(null), {});
  assert.deepEqual(compactFilters([1]), {});
  assert.deepEqual(compactFilters(compactFilters(full)), compactFilters(full), "idempotent");
});

test("filtersFor: a sparse entry yields the full set with the defaults filled in", () => {
  const f = filtersFor({ "a/b": { issues: { who: "mine" }, actions: { workflow: "CI" } } }, "a/b");
  assert.deepEqual(f, { issues: { ...DEFAULTS.issues, who: "mine" }, prs: DEFAULTS.prs, actions: { show: "all", workflow: "CI" } });
});

test("compactFilters and withFilter do not mutate their input", () => {
  const full = { "a/b": { issues: { ...DEFAULTS.issues, who: "mine" }, prs: { ...DEFAULTS.prs } }, "c/d": { prs: { ...DEFAULTS.prs } } };
  const snapshot = JSON.parse(JSON.stringify(full));
  const compact = compactFilters(full);
  assert.deepEqual(full, snapshot);
  withFilter(full, "a/b", "issues", { who: "all" });
  withFilter(full, "c/d", "prs", { who: "mine" });
  assert.deepEqual(full, snapshot);
  compact["a/b"].issues.who = "x";
  assert.deepEqual(full, snapshot, "the result shares nothing with the input");
});

test("clearVisible: the clear button shows only while the filter field holds text", () => {
  assert.equal(clearVisible(""), false);
  assert.equal(clearVisible(undefined), false);
  assert.equal(clearVisible("bug"), true);
  assert.equal(clearVisible(" "), true, "blanks are text too");
});
