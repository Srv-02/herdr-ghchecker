// What a list shows: the text filter, All / Mine / Review / External, the sort order, and the Actions filters.
import { isExternal } from "./status.js";

const lower = (s) => String(s ?? "").toLowerCase();

export const SORTS = {
  newest: { label: "Newest", by: (a, b) => b.number - a.number },
  oldest: { label: "Oldest", by: (a, b) => a.number - b.number },
  updated: { label: "Updated", by: (a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt) },
};

// Title, #number, author and labels contain the text (case does not matter).
export function matches(item, query) {
  const q = lower(query).trim();
  if (!q) return true;
  return lower(`#${item.number} ${item.title} ${item.author?.login ?? ""} ${(item.labels ?? []).map((l) => l.name).join(" ")}`).includes(q);
}

// The clear button of the filter field shows while the field holds any text (blanks count: they are still in the way).
export const clearVisible = (query) => typeof query === "string" && query.length > 0;

// Issues: "mine" means opened by or assigned to the signed-in person, "external" opened by someone else
// (bots only with external.includeBots, see isExternal in lib/status.js).
export function filterIssues(items, { query = "", who = "all", sort = "newest" } = {}, me = null, settings = {}) {
  const mine = (i) => i.author?.login === me || (i.assignees ?? []).some((a) => a.login === me);
  const keep = { all: () => true, mine, external: (i) => isExternal(i, me, settings) }[who] ?? (() => true);
  return (items ?? []).filter((i) => matches(i, query) && keep(i)).sort((SORTS[sort] ?? SORTS.newest).by);
}

// Pull requests: "mine" are opened by the signed-in person, "review" ask them for a review, "external" are
// opened by someone else (as for issues).
export function filterPrs(items, { query = "", who = "all", sort = "updated" } = {}, me = null, settings = {}) {
  const keep = {
    all: () => true,
    mine: (p) => p.author?.login === me,
    review: (p) => (p.reviewRequests ?? []).some((r) => r.login === me),
    external: (p) => isExternal(p, me, settings),
  }[who] ?? (() => true);
  return (items ?? []).filter((p) => matches(p, query) && keep(p)).sort((SORTS[sort] ?? SORTS.updated).by);
}

// Runs: All / Failed / This branch (the local checkout's branch), and one workflow or all.
export function filterRuns(runs, { show = "all", workflow = null } = {}, branch = null) {
  return (runs ?? []).filter((r) => (!workflow || r.workflowName === workflow)
    && (show !== "failed" || (lower(r.status) === "completed" && /^(failure|timed_out|startup_failure)$/.test(lower(r.conclusion))))
    && (show !== "branch" || (branch && r.headBranch === branch)));
}

// The workflows that appear in the runs, for the workflow menu.
export const workflowsOf = (runs) => [...new Set((runs ?? []).map((r) => r.workflowName).filter(Boolean))].sort();

// The defaults of each tab's filters.
export const DEFAULTS = {
  issues: { state: "open", who: "all", sort: "newest", group: false },
  prs: { state: "open", who: "all", sort: "updated" },
  actions: { show: "all", workflow: null },
};

// The filters of one repository: the defaults with that repository's saved values on top, as a deep copy.
// `saved` is { [slug]: { issues, prs, actions } }; unknown tabs and keys are ignored.
export function filtersFor(saved, repo) {
  const mine = (repo && saved && typeof saved === "object" ? saved[repo] : null) ?? {};
  return Object.fromEntries(Object.entries(DEFAULTS).map(([tab, base]) => [tab,
    Object.fromEntries(Object.entries(base).map(([k, v]) => [k, mine[tab]?.[k] !== undefined ? mine[tab][k] : v]))]));
}

// One repository's saved filters reduced to the values that differ from DEFAULTS. Tabs without a deviation are left
// out, so the result may be {}. Unknown tabs and keys are dropped. A new object, the input stays as it is.
function sparse(entry) {
  const out = {};
  for (const [tab, base] of Object.entries(DEFAULTS)) {
    const diff = Object.fromEntries(Object.entries(base).filter(([k, v]) => entry?.[tab]?.[k] !== undefined && entry[tab][k] !== v).map(([k]) => [k, entry[tab][k]]));
    if (Object.keys(diff).length) out[tab] = diff;
  }
  return out;
}

// A whole saved map reduced to the deviations from DEFAULTS: values equal to the default, unknown tabs and keys, and
// repositories left empty are removed. A new map (also for entries that older versions saved in full); not a map gives {}.
export function compactFilters(saved) {
  if (!saved || typeof saved !== "object" || Array.isArray(saved)) return {};
  return Object.fromEntries(Object.entries(saved).map(([repo, entry]) => [repo, sparse(entry)]).filter(([, entry]) => Object.keys(entry).length));
}

// The saved map with `patch` applied to one tab of one repository. A new map: the input and the other repositories
// stay as they are. Only values that differ from DEFAULTS are saved; a repository left without any is removed.
// Without a repository (or for an unknown tab) nothing can be saved, so the map comes back as it was.
export function withFilter(saved, repo, tab, patch) {
  const map = saved && typeof saved === "object" ? saved : {};
  if (!repo || !(tab in DEFAULTS)) return map;
  const next = filtersFor(map, repo);
  next[tab] = Object.fromEntries(Object.keys(DEFAULTS[tab]).map((k) => [k, patch && k in patch ? patch[k] : next[tab][k]]));
  const { [repo]: _old, ...others } = map;
  const entry = sparse(next);
  return Object.keys(entry).length ? { ...others, [repo]: entry } : others;
}

// What a menu pick changes: { repo, tab, patch }, or null. The pick names the repository the menu was opened for, so
// a copy of the panel that shows another repository does not change that one. A pick without a repository is ignored.
export function pickPatch(pick) {
  if (!pick?.repo) return null;
  if (pick.kind === "sort") return { repo: pick.repo, tab: pick.tab, patch: { sort: pick.value } };
  if (pick.kind === "workflow") return { repo: pick.repo, tab: "actions", patch: { workflow: pick.value || null } };
  return null;
}

// The saved map with a menu pick applied (the map as it was when the pick changes nothing).
export function applyPick(saved, pick) {
  const p = pickPatch(pick);
  return p ? withFilter(saved, p.repo, p.tab, p.patch) : saved;
}

// The filter button hides the text filter and the sort menu of Issues and PRs (Actions has neither). While they
// are hidden, it is marked when one of them is set, so nothing filters unnoticed.
export function hiddenFiltersSet(tab, f = {}, query = "") {
  if (tab !== "issues" && tab !== "prs") return false;
  const base = DEFAULTS[tab];
  return Boolean(base) && (Boolean(String(query ?? "").trim()) || (f.sort ?? base.sort) !== base.sort);
}
