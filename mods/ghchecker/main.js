// GitHub Checker: a side panel that follows the focused tab and shows its repository's issues, pull requests
// and Actions runs. A click opens the item in a large overlay (viewer.js, run.js).
// One mod, several roles by props: the panel (none), its button in the tab bar ({ button: true }), and as
// overlays of the panel the issue or pull request ({ item }), the run ({ run }) and the small menus ({ menu }).
import { View, div } from "gpui-kit";
import { v_flex, h_flex, InputState, Input, v_virtual_list, Scrollbar } from "gpui-base";
import { spaces, panes, focused, home, appHome, readTextFile, writeTextFile, layout, theme, openOverlay, closeOverlay, props, shared, setShared, run, nextCommand, checking, notify, window as hostWindow } from "herdr";
import { account, repoOf } from "./gh.js";
import { Store } from "./store.js";
import { Viewer } from "./viewer.js";
import { RunView } from "./run.js";
import { SettingsDialog } from "./settings.js";
import { Switcher, remember } from "./switcher.js";
import { tones, alpha, glyph, glyphOf, button, segmented, chip, labelChip, blankslate, openUrl, MONO, CLEAR, GOLD } from "./ui.js";
import { issueState, prState, runState, checksSummary, reviewOf, actionsDot, running } from "./lib/status.js";
import { ago, age, day, duration } from "./lib/time.js";
import { groupByMilestone } from "./lib/milestones.js";
import { SORTS, clearVisible, filterIssues, filterPrs, filterRuns, workflowsOf, hiddenFiltersSet, filtersFor, withFilter, pickPatch, compactFilters } from "./lib/filters.js";
import { locationOf, locationKey, shortPath, repoUrl } from "./lib/location.js";
import { loadSettings, saveSettings, defaults } from "./lib/settings.js";
import { createUpdateGate, updateCheck, fetchLatest, localVersion, gearState } from "./lib/update.js";
import { leaseNext } from "./lib/lease.js";
import { statsOf, statsDue } from "./lib/stats.js";
import { visibleLabels, labelHex } from "./lib/labels.js";

const MOD = "ghchecker";
const TICK = 3000;     // how often the panel looks at the focused folder and at what is due
const SYNC = 60000;    // a full sync of the shown repository
const LIVE = 12000;    // the runs while one is queued or in progress
const FRESH = 15000;   // switching to a repository synced this recently fetches nothing
const MISS = 30000;    // a folder without a GitHub remote is asked again after this
const TABS = [["issues", "Issues", "issue-open"], ["prs", "PRs", "pr-open"], ["actions", "Actions", "actions"]];

// An author as GitHub shows one: apps without their "app/" prefix, a deleted account as "ghost".
const who = (author) => String(author?.login ?? "ghost").replace(/^app\//, "");
const remembered = (key, fallback) => { try { return JSON.parse(localStorage.getItem(key) ?? "null") ?? fallback; } catch { return fallback; } };
const keep = (key, value) => { try { localStorage.setItem(key, JSON.stringify(value)); } catch { /* storage full: memory only */ } };

function find(node, id) {
  if (node?.id === id) return node;
  for (const child of node?.children ?? []) { const f = find(child, id); if (f) return f; }
  return null;
}

// As one of the side panels, only the shown one works. The panel's block is found by its mod, whatever its id.
// Adapted from jankeesvw/herdr-issues (MIT), mods/issues/main.js, hidden().
function hidden() {
  const root = layout(), body = find(root, "panel-body"), mine = body?.children?.find((c) => c.content?.mod === MOD && !c.content?.props?.button);
  if (!mine) return false;
  if (body.type !== "stack") return Boolean(find(root, "panel")?.hidden || mine.hidden);
  return Boolean(find(root, "panel")?.hidden || body.active !== mine.id);
}

export default class GhChecker extends View {
  init(_props, cx) {
    const p = props() ?? {};
    if (p.item) { this.viewer = new Viewer(p.item, p.overlay, cx); return; }
    if (p.run) { this.runView = new RunView(p.run, p.overlay, cx); return; }
    if (p.menu) { this.menu = { ...p.menu, overlay: p.overlay }; return; }
    if (p.switcher) { this.switcher = new Switcher(p.switcher, p.overlay, cx); return; }
    if (p.settings) { this.dialog = new SettingsDialog(p.overlay, cx); return; }
    if (p.button) {
      // The tab bar restores each space's panel only if it is one of these.
      const panels = shared("workspace.panels") ?? ["files", "changes"];
      if (!panels.includes(MOD)) setShared("workspace.panels", [...panels, MOD]);
      this.button = true;
      return;
    }
    this.store = new Store();
    this.settings = defaults(); // ghchecker.json, read again with every full sync (lib/settings.js)
    this.repos = {};          // locationKey -> { slug, at }: the folder's repository, asked of git once
    this.tab = remembered("tab", "issues");
    try { localStorage.removeItem("filters"); } catch { /* no storage */ } // the one global filter set of older versions: filters belong to a repository now
    // slug -> { tab: { key: value } }, only the deviations from the defaults. Entries of older versions hold full sets: compact once.
    const stored = remembered("filtersByRepo", {});
    this.byRepo = compactFilters(stored);
    if (JSON.stringify(this.byRepo) !== JSON.stringify(stored)) keep("filtersByRepo", this.byRepo);
    this.query = { issues: "", prs: "" }; this.filtering = remembered("filtering", false);
    this.inputs = {};
    for (const [tab, placeholder] of [["issues", "Filter issues"], ["prs", "Filter pull requests"]]) {
      const input = InputState.new({ placeholder });
      input.on("change", (_e, cx) => { this.query[tab] = input.value(); cx.notify(); });
      this.inputs[tab] = input;
    }
    this.pickedAt = shared("ghchecker.pick")?.at; this.changedAt = shared("ghchecker.changed")?.at;
    if (checking()) return; // herdr-app check runs init: no gh calls there
    cx.spawn(async (cx) => { this.account = await account(); cx.notify(); });
    this.readSettings(cx, true);
    this.configAt = shared("ghchecker.config")?.at;
    readTextFile(`${appHome()}/mods/ghchecker/mod.json`).then((text) => { this.version = localVersion(text); cx.notify(); }, () => null);
    this.watchUpdates(cx);
    cx.timer.every(TICK, (cx) => this.tick(cx));
    // keys.json: "alt-g i": "ghchecker:issues", or prs, actions, refresh, open (the first row), group (by milestone),
    // failed (the failed runs), compact (one line per row, or two), filter (show or hide search and sort), settings.
    cx.spawn(async (cx) => {
      for (;;) {
        const c = await nextCommand();
        if (TABS.some(([k]) => k === c)) this.setTab(c, cx);
        else if (c === "refresh") this.sync(cx, true);
        else if (c === "open") this.openFirst();
        else if (c === "group") this.setFilter("issues", { group: !this.f.issues.group }, cx);
        else if (c === "compact") this.setCompact(!this.compact, cx);
        else if (c === "settings") this.openSettings();
        else if (c === "switch") this.openSwitcher(cx);
        else if (c === "filter") this.setFiltering(!this.filtering, cx);
        else if (c === "failed") { this.setFilter("actions", { show: "failed" }, cx); this.setTab("actions", cx); }
        cx.notify();
      }
    });
  }

  // ---- where the focused tab is ----
  where() { return (this.here ??= (this.last = locationOf({ spaces: spaces(), focused: focused(), panes: panes() }, this.last))); }

  // The repository of the focused folder: a slug, null (none), or undefined while git is asked.
  repo(cx) {
    const pin = this.pinned();
    if (pin) return pin;
    return this.hereRepo(cx);
  }
  // A repository picked in the switcher (shared "ghchecker.pinned"), else null: follow the focused tab.
  pinned() { const s = shared("ghchecker.pinned"); return repoUrl(s) ? s : null; }
  hereRepo(cx) {
    const loc = this.where(), key = locationKey(loc);
    if (!key) return null;
    const known = this.repos[key];
    if (known && (known.slug || Date.now() - known.at < MISS)) return known.slug;
    if (!this.asking?.[key]) {
      (this.asking ??= {})[key] = true;
      cx.spawn(async (cx) => {
        const slug = await repoOf(loc.cwd, loc.on);
        this.repos[key] = { slug, at: Date.now() }; delete this.asking[key];
        cx.notify();
      });
    }
    return known?.slug ?? undefined;
  }

  // ---- syncing ----
  // The parts every full sync fetches, plus the closed or merged lists while one of them is shown.
  parts() {
    const out = ["issues:open", "prs:open", "runs", "milestones", "info"];
    if (statsDue(this.data().stats)) out.push("stats");
    if (this.f.issues.state !== "open") out.push(`issues:${this.f.issues.state}`);
    if (this.f.prs.state !== "open") out.push(`prs:${this.f.prs.state}`);
    return out;
  }
  // ghchecker.json, read at start, with every full sync and when the Settings dialog saved. `first`: the compact
  // choice of version 0.x (kept in the mod's storage) moves into the file once.
  readSettings(cx, first = false) {
    cx.spawn(async (cx) => {
      this.settings = (await loadSettings(readTextFile, appHome)).values;
      if (first && remembered("compact", false) === true && !this.settings.compact_rows) {
        this.settings.compact_rows = true;
        await saveSettings({ compact_rows: true }, { readTextFile, writeTextFile, appHome }).catch(() => null);
      }
      if (first) keep("compact", null);
      cx.notify();
    });
  }
  get compact() { return this.settings?.compact_rows === true; }
  setCompact(on, cx) {
    this.settings = { ...this.settings, compact_rows: on }; cx.notify();
    saveSettings({ compact_rows: on }, { readTextFile, writeTextFile, appHome })
      .then(() => setShared("ghchecker.config", { at: Date.now() }), (e) => notify({ title: "Compact rows", body: String(e?.message ?? e), level: "error" }));
  }

  // The daily update check (lib/update.js): one panel copy holds the lease (lib/lease.js) and asks GitHub at most
  // once a day; the result goes to shared "ghchecker.update" for every copy. From filer-pro's update pass.
  watchUpdates(cx) {
    const me = (Math.random().toString(36).slice(2) + "00000000").slice(0, 8), gate = createUpdateGate(Date.now);
    const beat = (cx) => {
      const next = leaseNext(shared("ghchecker.lease"), me, Date.now());
      if (!next.mine) { gate.take(false); return; }
      if (next.write) setShared("ghchecker.lease", { owner: next.owner, at: next.at });
      if (gate.take(true)) cx.spawn(async (cx) => { try { await this.updatePass(cx); } catch { /* silent: a failed check counts as one */ } finally { gate.done(); } });
    };
    beat(cx);
    cx.timer.every(30000, beat);
  }
  async updatePass(cx) {
    const enabled = (await loadSettings(readTextFile, appHome)).values.update_check;
    const local = enabled ? localVersion(await readTextFile(`${appHome()}/mods/ghchecker/mod.json`).catch(() => null)) : null;
    const out = await updateCheck({ enabled, state: shared("ghchecker.update"), local, now: Date.now(), fetch: () => fetchLatest(globalThis.fetch, (ms) => cx.sleep(ms)) });
    if (out.state !== undefined) setShared("ghchecker.update", out.state);
  }
  // The overlay is only the room (at most 90 % of the window, no frame); the dialog inside is as tall as its content
  // at any font and zoom, and its body scrolls when the room is smaller.
  openSettings() {
    openOverlay({ mod: MOD, kind: "dialog", modal: true, frame: "none", width: 620, height: 0.9, props: { settings: true } });
  }
  sync(cx, full = true, parts = this.parts()) {
    const repo = this.shown;
    if (full) this.readSettings(cx);
    if (!repo || this.account?.state !== "ready") return;
    cx.spawn(async (cx) => { const p = this.store.sync(repo, parts, { full }); cx.notify(); await p; cx.notify(); });
  }
  tick(cx) {
    // Nothing to do while the panel is hidden or the window can't be seen (minimized, covered, another Space).
    if (hidden() || hostWindow()?.visible === false) { this.away = true; return; }
    // A cd in the terminal changes no state herdr re-renders for: compare the folder here.
    this.here = null;
    const ctx = locationKey(this.where());
    this.here = null;
    if (ctx !== this.ctx || this.away) { this.ctx = ctx; cx.notify(); return; }
    const repo = this.shown;
    if (!repo) return;
    const e = this.store.entry(repo), now = Date.now();
    if (!e.syncing && now - e.at > SYNC) this.sync(cx);
    else if (!e.syncing && (e.data.runs ?? []).some(running) && now - e.runsAt > LIVE) this.sync(cx, false, ["runs"]);
    else if (now - (this.drawnAt ?? 0) > 30000) cx.notify(); // "Updated 2m ago" moves on
  }

  setFiltering(on, cx) { this.filtering = on; keep("filtering", on); cx.notify(); }
  setTab(tab, cx) { this.tab = tab; keep("tab", tab); cx.notify(); }
  // The list filters of the shown repository (the defaults without one). Switching repositories switches them.
  get f() { return filtersFor(this.byRepo, this.shown); }
  // Other copies of the panel write the same storage, so the map is read fresh before it is patched.
  setFilter(tab, patch, cx, repo = this.shown) {
    if (!repo) return; // nothing to attach a filter to
    this.byRepo = withFilter(remembered("filtersByRepo", {}), repo, tab, patch);
    keep("filtersByRepo", this.byRepo);
    if (repo === this.shown) this.syncStates(cx, [tab]);
    cx.notify();
  }
  // Fetches the closed or merged list a tab shows now, if the cache does not hold it yet.
  syncStates(cx, tabs = ["issues", "prs"]) {
    if (!this.shown) return;
    const f = this.f, data = this.store.entry(this.shown).data;
    const missing = tabs.filter((t) => t === "issues" || t === "prs").map((t) => `${t}:${f[t].state}`).filter((p) => !(p in data));
    if (missing.length) this.sync(cx, false, missing);
  }

  // ---- opening ----
  openItem(item, kind) {
    openOverlay({ mod: MOD, kind: "dialog", width: 0.88, height: 0.9, props: { item: { kind, repo: this.shown, number: item.number, me: this.account?.login ?? null, data: item,
      labels: { "labels.show": this.settings["labels.show"], "labels.color": this.settings["labels.color"] } } } });
  }
  openRun(r) {
    openOverlay({ mod: MOD, kind: "dialog", width: 0.86, height: 0.88, props: { run: { repo: this.shown, run: r } } });
  }
  openFirst() {
    const rows = this.rows();
    if (!rows?.length) return;
    if (this.tab === "actions") this.openRun(rows[0]); else this.openItem(rows[0], this.tab === "prs" ? "pr" : "issue");
  }
  // A popup menu under the pointer; the pick comes back through shared "ghchecker.pick".
  openSwitcher(cx) {
    const here = this.hereRepo(cx);
    openOverlay({ mod: MOD, kind: "popup", width: 340, height: 420, props: { switcher: { pinned: this.pinned(), here: here ?? null } } });
  }
  openMenu(kind, tab, items, value) {
    openOverlay({ mod: MOD, kind: "popup", width: 220, height: 12 + items.length * 30, props: { menu: { kind, tab, items, value, repo: this.shown } } });
  }

  // ---- what the lists show ----
  data() { return this.shown ? this.store.entry(this.shown).data : {}; }
  me() { return this.account?.login ?? null; }
  rows() {
    const d = this.data(), f = this.f[this.tab];
    if (this.tab === "issues") return d[`issues:${f.state}`] && filterIssues(d[`issues:${f.state}`], { ...f, query: this.query.issues }, this.me(), this.settings);
    if (this.tab === "prs") return d[`prs:${f.state}`] && filterPrs(d[`prs:${f.state}`], { ...f, query: this.query.prs }, this.me(), this.settings);
    return d.runs && filterRuns(d.runs, f, this.where().branch);
  }

  // ---- drawing: rows ----
  // Rows have a fixed height (one line in compact view, two otherwise) so the list can be virtual: only what is
  // on screen is drawn, which keeps scrolling smooth with hundreds of issues. A virtual list's rows take no
  // handlers; the list reports clicks by key (list() below). Each row carries its key as id: GPUI repaints a hover
  // change only for an element with an identity, so without it the hover background waited for the next unrelated
  // repaint (scripts/hoverids.mjs checks every .hover() for an id).
  row(key, size, t) {
    return h_flex().id(key).h(size).w_full().flex_none().px(8).gap(9).items_center().rounded(7).cursor_pointer().overflow_hidden().hover((s) => s.bg(t.hover));
  }
  // Title line and meta line of a two-line row; the meta line never wraps.
  lines(title, meta, chips, t, extra = null) {
    return v_flex().flex_1().min_w(0).gap(3)
      .child(div().truncate().font_medium().child(title))
      .child(h_flex().gap(6).items_center().overflow_hidden().text_size(11).text_color(t.muted)
        .child(div().flex_none().child(meta)).children(chips)
        .when(Boolean(extra), (e) => e.child(div().min_w(0).truncate().text_color(t.dim).font_family(MONO).child(extra))));
  }
  side(t, top, bottom) {
    return v_flex().flex_none().items_end().gap(3).text_size(11).text_color(t.muted).child(top).when(Boolean(bottom), (e) => e.child(bottom));
  }

  issueRow(i, t, c, size, key) {
    const s = issueState(i), comments = i.commentCount > 0
      ? h_flex().gap(3).items_center().child(glyph("comment", 12, t.muted)).child(String(i.commentCount)) : div();
    if (this.compact) return this.row(key, size, t).child(glyph(s.icon, 14, c[s.tone]))
      .child(div().w(42).flex_none().text_size(11).text_color(t.muted).child(`#${i.number}`))
      .child(div().flex_1().min_w(0).truncate().child(i.title))
      .child(div().flex_none().text_size(11).text_color(t.muted).child(comments));
    return this.row(key, size, t).child(glyph(s.icon, 15, c[s.tone]))
      .child(this.lines(i.title, `#${i.number} · ${ago(i.createdAt)} by ${who(i.author)}`, visibleLabels(i.labels, this.settings, 3).map((l) => labelChip(l, t, labelHex(l, this.settings))), t))
      .child(this.side(t, comments));
  }

  prRow(p, t, c, size, key) {
    const s = prState(p), checks = checksSummary(p), review = reviewOf(p), open = String(p.state).toUpperCase() === "OPEN";
    const head = p.isCrossRepository && p.headRepositoryOwner?.login ? `${p.headRepositoryOwner.login}:${p.headRefName}` : p.headRefName;
    const dot = h_flex().gap(4).items_center().text_color(c[checks.tone]).child(div().size(7).rounded(4).bg(c[checks.tone])).child(checks.label);
    if (this.compact) return this.row(key, size, t).child(glyph(s.icon, 14, c[s.tone]))
      .child(div().w(42).flex_none().text_size(11).text_color(t.muted).child(`#${p.number}`))
      .child(div().flex_1().min_w(0).truncate().child(p.title))
      .child(div().flex_none().text_size(11).child(dot));
    const chips = [...(p.isDraft ? [chip("draft", t.muted)] : []), ...visibleLabels(p.labels, this.settings, 2).map((l) => labelChip(l, t, labelHex(l, this.settings)))];
    return this.row(key, size, t).child(glyph(s.icon, 15, c[s.tone]))
      .child(this.lines(p.title, `#${p.number} · ${ago(p.updatedAt)} by ${who(p.author)}`, chips, t, `${head} → ${p.baseRefName}`))
      .child(this.side(t, dot, open ? div().text_color(c[review.tone]).child(review.label) : null));
  }

  runRow(r, t, c, size, key) {
    const s = runState(r), done = !running(r);
    const took = done ? duration(r.startedAt ?? r.createdAt, r.updatedAt) : duration(r.startedAt ?? r.createdAt, null);
    const time = done ? `${took} · ${age(r.createdAt)}` : took;
    if (this.compact) return this.row(key, size, t).child(glyphOf(s.icon, 14, c[s.tone]))
      .child(div().flex_1().min_w(0).truncate().child(r.displayTitle))
      .child(div().flex_none().text_size(11).text_color(c[s.tone]).child(s.label))
      .child(div().flex_none().text_size(11).text_color(t.muted).child(time));
    return this.row(key, size, t).child(glyphOf(s.icon, 15, c[s.tone]))
      .child(this.lines(r.displayTitle, `${r.workflowName} #${r.number} · ${r.event}`, [], t, r.headBranch ?? ""))
      .child(this.side(t, div().text_color(c[s.tone]).child(s.label), div().child(time)));
  }

  // A milestone's heading: its name, when it is due, how many of its issues are done, and a bar.
  groupHeading(g, t, c, size) {
    const share = g.total ? Math.round((g.done * 100) / g.total) : 0;
    return v_flex().h(size).w_full().flex_none().px(8).pt(10).gap(5)
      .child(h_flex().gap(8).items_center().text_size(12)
        .child(div().min_w(0).truncate().font_semibold().text_color(g.progress ? t.foreground : t.muted).child(g.title))
        .when(Boolean(g.progress), (e) => e.child(div().flex_none().text_color(t.muted).child(g.due ? `due ${day(g.due)}` : "no due date")))
        .child(div().flex_1())
        .when(Boolean(g.progress), (e) => e.child(div().flex_none().text_color(t.muted).child(g.progress))))
      .when(Boolean(g.progress), (e) => e.child(div().h(4).w_full().rounded(2).bg(t.raised).overflow_hidden()
        .child(div().h_full().w(`${share}%`).bg(c.success))));
  }

  // ---- drawing: bars ----
  // The top, as Filer Pro's: the title, the repository dim on the right (a link to it), 24 px icon buttons without a
  // border. No status text: the refresh icon turns while a sync runs and turns red when the last one failed (the
  // reason and the last update in its tooltip).
  header(t, c, repo) {
    const e = repo ? this.store.entry(repo) : null, failed = Boolean(e?.error) && !e?.syncing;
    const gear = gearState(shared("ghchecker.update"), this.version);
    const where = repo === null ? shortPath(this.where().cwd, home()) : repo;
    return h_flex().h(42).flex_none().px(14).gap(8).items_center().border_b(1).border_color(t.border)
      .child(h_flex().flex_none().gap(7).items_center().font_semibold().child(glyph("github", 14, t.foreground)).child("GitHub"))
      .child(h_flex().flex_1().min_w(0).justify_end().text_size(12).text_color(t.dim)
        // The repository picker, as GitHub's: the name and a chevron; a pinned repository in the foreground color.
        .child(h_flex().id("repo-switch").min_w(0).h(24).px(6).gap(5).items_center().rounded(6).cursor_pointer()
          .text_color(this.pinned() ? t.foreground : t.dim)
          .tooltip(this.pinned() ? "Pinned repository · click to switch" : "Following the focused tab · click to switch")
          .hover((s) => s.bg(t.hover)).on_mouse_down("left", (_e, cx) => cx.stop_propagation())
          .on_click((_e, cx) => this.openSwitcher(cx))
          .child(glyph(this.pinned() ? "repo" : "link", 12, this.pinned() ? t.foreground : t.muted))
          .child(div().min_w(0).truncate().child(where ?? "Choose a repository"))
          .child(glyph("chevron-down", 12, t.muted))))
      .when(Boolean(repoUrl(repo)), (x) => x.child(this.headButton("repo-open", "external", false, false, "Open on GitHub", () => openUrl(repoUrl(repo)), t, c)))
      .when(Boolean(repo), (x) => x
        .child(this.headButton("refresh", "refresh", false, false,
          e?.syncing ? "Syncing…" : failed ? `Sync failed: ${e.error}. Click to try again.` : e?.at ? `Refresh · updated ${ago(new Date(e.at).toISOString())}` : "Refresh",
          (cx) => this.sync(cx), t, c, { spin: Boolean(e?.syncing), alarm: failed }))
        // The same on every tab; Actions has no search or sort, so there it changes nothing.
        .child(this.headButton("filter", "filter", this.filtering, hiddenFiltersSet(this.tab, this.f[this.tab], this.query[this.tab]) && !this.filtering,
          this.filtering ? "Hide search and sort" : "Search and sort", (cx) => this.setFiltering(!this.filtering, cx), t, c)))
      // Settings, also without a repository; gold with a slow shine while a newer release is out.
      .child(this.headButton("settings", "settings", false, false, gear.tip, () => this.openSettings(), t, c, { gold: gear.update }));
  }

  // A header button as Filer Pro's: a 14 px icon in a 24 px hit area; on: the selected background. `marked`: a grey
  // dot (a hidden search or sort is set); `alarm`: the icon and a dot in red; `gold`: an update is out (icon, dot, shine).
  headButton(id, name, on, marked, tip, onClick, t, c, { spin = false, alarm = false, gold = false } = {}) {
    const icon = glyph(name, 14, alarm ? c.failure : gold ? GOLD : on ? t.foreground : t.muted);
    return div().id(id).relative().w(24).h(24).flex_none().flex().items_center().justify_center().rounded(6)
      .when(on, (e) => e.bg(t.selected)).when(gold, (e) => e.bg(alpha(GOLD, "1a"))).tooltip(tip)
      .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
      .cursor_pointer().hover((s) => s.bg(gold ? alpha(GOLD, "33") : on ? t.selected : t.hover)).on_click((_e, cx) => onClick(cx))
      // The shine: a gold layer that breathes every 2.4 s, natively (no render runs for it).
      .when(gold, (e) => e.child(div().absolute().top(0).left(0).size(24).rounded(6).bg(alpha(GOLD, "38")).loop("opacity", { from: 0.15, to: 1, period: 2400 })))
      .child(spin ? icon.spin(900) : icon)
      .when(marked || alarm || gold, (e) => e.child(div().absolute().top(2).right(2).size(6).rounded(3).bg(gold ? GOLD : alarm ? c.failure : t.muted)));
  }

  tabs(t, c) {
    const d = this.data(), dot = actionsDot(d.runs, d.info?.defaultBranchRef?.name);
    return h_flex().h(32).flex_none().px(8).gap(2).items_center().border_b(1).border_color(t.border)
      .children(TABS.map(([key, label, name]) => {
        const on = key === this.tab;
        return h_flex().id(`tab-${key}`).flex_1().min_w(0).h(24).gap(6).text_size(12).items_center().justify_center().rounded(6).cursor_pointer()
          .bg(on ? t.selected : CLEAR).text_color(on ? t.foreground : t.muted).when(on, (e) => e.font_medium())
          .hover((s) => s.bg(on ? t.selected : t.hover))
          .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
          .on_click((_e, cx) => this.setTab(key, cx))
          .child(glyph(name, 12, on && key !== "actions" ? c.open : on ? t.foreground : t.muted))
          .child(label)
          .when(key === "actions" && Boolean(dot), (e) => e.child(div().size(6).flex_none().rounded(3).bg(dot === "running" ? c.running : c.failure)));
      }));
  }

  // Empties the filter text of one tab: the field and the stored query, set directly in case set_value raises no change.
  clearQuery(tab, cx) {
    this.inputs[tab].set_value("");
    this.query[tab] = "";
    cx.notify();
  }

  filterInput(tab, t, sortKey) {
    return h_flex().gap(6)
      .child(div().id(`filter-${tab}`).flex_1().min_w(0).h(24).px(8).flex().items_center().rounded(6).border_1().border_color(t.border).cursor_text()
        .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
        // Escape in the field clears it, but only while there is text: an empty field leaves the key to whoever else wants it.
        .on_key_down((e, cx) => { if (e.keystroke === "escape" && clearVisible(this.query[tab])) { this.clearQuery(tab, cx); cx.stop_propagation(); } })
        .child(Input.new(this.inputs[tab]).flex_1().min_w(0).h_full().text_size(12).text_color(t.foreground))
        .when(clearVisible(this.query[tab]), (e) => e.child(div().id(`filter-clear-${tab}`).size(16).flex_none().flex().items_center().justify_center().rounded(4)
          .tooltip("Clear filter").cursor_pointer().hover((s) => s.bg(t.hover))
          .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
          .on_click((_e, cx) => this.clearQuery(tab, cx))
          .child(glyph("close", 12, t.muted)))))
      .child(this.dropButton(`sort-${tab}`, SORTS[sortKey]?.label ?? "Newest", t,
        () => this.openMenu("sort", tab, Object.entries(SORTS).map(([k, s]) => [k, s.label]), sortKey)));
  }
  dropButton(id, label, t, onClick, grow = false) {
    return h_flex().id(id).h(24).px(8).gap(4).items_center().rounded(6).text_size(12).text_color(t.muted)
      .when(grow, (e) => e.flex_1().min_w(0).justify_between()).when(!grow, (e) => e.flex_none())
      .cursor_pointer().hover((s) => s.bg(t.hover).text_color(t.foreground))
      .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
      .on_click(onClick)
      .child(div().truncate().child(label)).child(glyph("chevron-down", 12, t.muted));
  }

  filterBar(t, c) {
    const d = this.data(), bar = v_flex().flex_none().px(8).py(6).gap(6).border_b(1).border_color(t.border);
    if (this.tab === "issues") {
      const f = this.f.issues;
      return bar.when(this.filtering, (x) => x.child(this.filterInput("issues", t, f.sort)))
        .child(h_flex().gap(6).items_center()
          .child(segmented("issue-state", [["open", "Open"], ["closed", "Closed"]], f.state, t, (k, cx) => this.setFilter("issues", { state: k }, cx)))
          .child(div().flex_1())
          .child(h_flex().id("group-toggle").h(22).px(8).gap(5).flex_none().items_center().rounded(6).text_size(12).cursor_pointer()
            .bg(f.group ? t.selected : CLEAR).text_color(f.group ? t.foreground : t.muted)
            .hover((s) => s.bg(f.group ? t.selected : t.hover)).tooltip("Group by milestone")
            .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
            .on_click((_e, cx) => this.setFilter("issues", { group: !f.group }, cx))
            .child(glyph("milestone", 12, f.group ? t.foreground : t.muted)).child("Milestones"))
          .child(div().flex_1())
          .child(segmented("issue-who", [["all", "All"], ["mine", "Mine"], ["external", "External"]], f.who, t, (k, cx) => this.setFilter("issues", { who: k }, cx))));
    }
    if (this.tab === "prs") {
      const f = this.f.prs;
      return bar.when(this.filtering, (x) => x.child(this.filterInput("prs", t, f.sort)))
        .child(h_flex().gap(6).items_center()
          .child(segmented("pr-state", [["open", "Open"], ["merged", "Merged"], ["closed", "Closed"]], f.state, t, (k, cx) => this.setFilter("prs", { state: k }, cx)))
          .child(div().flex_1())
          .child(segmented("pr-who", [["all", "All"], ["mine", "Mine"], ["review", "Review"], ["external", "External"]], f.who, t, (k, cx) => this.setFilter("prs", { who: k }, cx))));
    }
    const f = this.f.actions, flows = workflowsOf(d.runs);
    return bar.child(h_flex().gap(6).items_center()
      .child(this.dropButton("workflow", f.workflow ?? "All workflows", t,
        () => this.openMenu("workflow", "actions", [["", "All workflows"], ...flows.map((w) => [w, w])], f.workflow ?? ""), true))
      .child(segmented("run-show", [["all", "All"], ["failed", "Failed"], ["branch", "This branch"]], f.show, t, (k, cx) => this.setFilter("actions", { show: k }, cx))));
  }

  // The status bar: the same on every tab. Open issues and pull requests jump to their tab, filtered to Open.
  statusBar(t) {
    const d = this.data(), { entries, release } = statsOf(d.stats, { issues: d["issues:open"], prs: d["prs:open"] });
    const item = (name, tip, value) => h_flex().flex_none().gap(5).items_center().tooltip(tip).child(glyph(name, 13, t.muted)).child(String(value));
    return h_flex().id("status-bar").h(30).flex_none().px(14).gap(12).items_center().border_t(1).border_color(t.border).bg(t.chrome ?? t.background)
      .text_size(11.5).text_color(t.muted)
      .children(entries.map((e) => item(e.icon, e.tip, e.value).id(`stat-${e.key}`)
        .when(Boolean(e.tab), (x) => x.cursor_pointer().hover((s) => s.text_color(t.foreground))
          .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
          .on_click((_e, cx) => { this.setFilter(e.tab, { state: "open" }, cx); this.setTab(e.tab, cx); }))))
      .child(div().flex_1())
      .when(Boolean(release), (x) => x.child(item("tag", "Latest release", release).id("stat-release")));
  }

  // ---- drawing: the list ----
  empty(t, text) { return div().px(16).py(28).text_size(12).text_center().text_color(t.dim).child(text); }

  // The rows as entries { key, size, draw, open }: what the virtual list places and what a click opens.
  entries(rows, t, c) {
    const tab = this.tab, size = this.compact ? 28 : 46, entry = (key, draw, open) => ({ key, size, draw: (sz) => draw(sz, key), open });
    if (tab === "issues" && this.f.issues.group) {
      return groupByMilestone(rows, this.data().milestones ?? []).flatMap((g) => [
        { key: `g:${g.key}`, size: g.progress ? 40 : 32, draw: (sz) => this.groupHeading(g, t, c, sz), open: null },
        ...g.items.map((i) => entry(`i:${i.number}`, (sz, key) => this.issueRow(i, t, c, sz, key), () => this.openItem(i, "issue"))),
      ]);
    }
    if (tab === "issues") return rows.map((i) => entry(`i:${i.number}`, (sz, key) => this.issueRow(i, t, c, sz, key), () => this.openItem(i, "issue")));
    if (tab === "prs") return rows.map((p) => entry(`p:${p.number}`, (sz, key) => this.prRow(p, t, c, sz, key), () => this.openItem(p, "pr")));
    return rows.map((r) => entry(`r:${r.databaseId}`, (sz, key) => this.runRow(r, t, c, sz, key), () => this.openRun(r)));
  }

  list(t, c) {
    const e = this.store.entry(this.shown), rows = this.rows(), tab = this.tab, f = this.f[tab];
    const box = v_flex().flex_1().min_h(0).relative().px(6).py(4);
    if (!rows) return box.child(e.error && !e.syncing ? this.empty(t, e.error) : this.empty(t, tab === "actions" ? "Loading runs…" : tab === "prs" ? "Loading pull requests…" : "Loading issues…"));
    if (!rows.length) {
      const what = tab === "actions" ? (f.show === "failed" ? "No failed runs" : f.show === "branch" ? `No runs on ${this.where().branch ?? "this branch"}` : "No workflow runs")
        : tab === "prs" ? (this.query.prs.trim() ? "No pull requests match" : `No ${f.state} pull requests${{ mine: " by you", review: " waiting for your review", external: " by others" }[f.who] ?? ""}`)
        : this.query.issues.trim() ? "No issues match" : `No ${f.state} issues${{ mine: " of yours", external: " by others" }[f.who] ?? ""}`;
      return box.child(this.empty(t, what));
    }
    const items = this.entries(rows, t, c), byKey = new Map(items.map((x) => [x.key, x]));
    const id = `list-${tab}`;
    return box
      .child(v_virtual_list(id, items.length, items.map((x) => x.size), (n) => items[n].key,
        (range) => items.slice(range.start, range.end).map((x) => x.draw(x.size)))
        .size_full()
        .on_item_click((key) => byKey.get(key)?.open?.()))
      .child(Scrollbar.vertical(id).absolute().inset_0());
  }

  shell(t) {
    return v_flex().id(MOD).size_full().min_h(0).rounded(10).overflow_hidden().bg(t.background).border_1().border_color(t.border).text_color(t.foreground).text_size(13);
  }

  // ---- the tab bar button ----
  // Adapted from jankeesvw/herdr-issues (MIT), mods/issues/main.js, toolbar().
  toolbar(t) {
    const root = layout(), panel = find(root, "panel"), body = find(root, "panel-body");
    const id = body?.children?.find((c) => c.content?.mod === MOD && !c.content?.props?.button)?.id ?? MOD;
    // panel-body is a stack (one panel at a time) or a column (panels stacked, each toggled).
    const stack = body?.type === "stack", ids = stack ? [body?.active] : (body?.children ?? []).filter((c) => !c.hidden).map((c) => c.id);
    const on = Boolean(panel) && !panel.hidden && ids.includes(id);
    return h_flex().size_full().pr(10).items_center().justify_end().bg(t.chrome).border_b(1).border_color(t.border)
      .child(h_flex().id("panel-ghchecker").h(26).px(8).gap(5).flex_none().items_center().rounded(6).cursor_pointer()
        .text_size(12).bg(on ? t.selected : t.chrome).text_color(on ? t.foreground : t.muted)
        .hover((s) => s.bg(t.hover)).on_mouse_down("left", (_e, cx) => cx.stop_propagation())
        .on_click(() => {
          if (stack) {
            if (on) run("layout.hide", { id: "panel" });
            else { run("layout.select", { stack: "panel-body", child: id }); run("layout.show", { id: "panel" }); }
            return;
          }
          const now = panel?.hidden ? [] : ids, want = on ? now.filter((x) => x !== id) : [...now, id];
          if (!want.length) { run("layout.hide", { id: "panel" }); return; }
          for (const child of body.children) run(want.includes(child.id) ? "layout.show" : "layout.hide", { id: child.id });
          run("layout.show", { id: "panel" });
        })
        .child(glyph("github", 14, on ? t.foreground : t.muted)).child("GitHub"));
  }

  // ---- the sort and workflow menus (popups of this mod) ----
  renderMenu(t) {
    const m = this.menu;
    return v_flex().id("menu").size_full().p(6).gap(1).bg(t.popover).text_color(t.foreground).text_size(12)
      .children(m.items.map(([value, label]) => h_flex().id(`menu-${value || "all"}`).h(28).flex_none().px(8).gap(8).items_center().rounded(6).cursor_pointer()
        .hover((s) => s.bg(t.hover))
        .on_click(() => { setShared("ghchecker.pick", { kind: m.kind, tab: m.tab, value, repo: m.repo, at: Date.now() }); closeOverlay(m.overlay); })
        .child(div().w(14).flex_none().child(value === m.value ? glyph("check", 13, t.foreground) : div()))
        .child(div().flex_1().truncate().child(label))));
  }

  // ---- render ----
  render(cx) {
    const t = theme();
    if (this.viewer) return this.viewer.render(cx);
    if (this.runView) return this.runView.render(cx);
    if (this.menu) return this.renderMenu(t);
    if (this.switcher) return this.switcher.render(cx);
    if (this.dialog) return this.dialog.render(cx);
    if (this.button) return this.toolbar(t);
    this.here = null; this.drawnAt = Date.now();
    if (hidden()) { this.away = true; return this.shell(t); }
    const c = tones(t), a = this.account;
    this.byRepo = remembered("filtersByRepo", {}); // other copies of the panel may have changed it
    const pick = shared("ghchecker.pick");
    if (pick?.at && pick.at !== this.pickedAt) {
      this.pickedAt = pick.at;
      const p = pickPatch(pick); // for the repository the menu was opened for, not the one shown now
      if (p) this.setFilter(p.tab, p.patch, cx, p.repo);
    }
    if (!a) return this.shell(t).child(this.header(t, c, undefined)).child(blankslate(t, { icon: "spin", title: "Connecting to GitHub…", body: "Reading your gh session." }));
    if (a.state === "missing") return this.shell(t).child(this.header(t, c, undefined)).child(blankslate(t, { icon: "github", title: "GitHub CLI not found", body: "This panel talks to GitHub through gh. Install it and sign in.",
      actions: [button("install", "Install gh", t, () => openUrl("https://cli.github.com"), { icon: "external" })] }));
    if (a.state !== "ready") return this.shell(t).child(this.header(t, c, undefined)).child(blankslate(t, { icon: "key", title: a.state === "logged_out" ? "Sign in to GitHub" : "GitHub is unreachable",
      body: a.state === "logged_out" ? "Run this in a terminal, then check again." : a.detail, code: a.state === "logged_out" ? "gh auth login" : null,
      actions: [button("recheck", "Check again", t, (_e, cx) => { this.account = null; cx.spawn(async (cx) => { this.account = await account(); cx.notify(); }); cx.notify(); }, { icon: "refresh" })] }));

    this.ctx = locationKey(this.where());
    const repo = this.repo(cx);
    if (repo !== this.shown && repo !== undefined) {
      this.shown = repo;
      if (repo) {
        remember(repo);
        const e = this.store.entry(repo);
        cx.spawn(async (cx) => { await this.store.read(repo); cx.notify(); if (Date.now() - e.at > FRESH) this.sync(cx); else this.syncStates(cx); });
      }
    }
    const config = shared("ghchecker.config");
    if (config?.at && config.at !== this.configAt) { this.configAt = config.at; this.readSettings(cx); }
    const changed = shared("ghchecker.changed");
    if (changed?.at && changed.at !== this.changedAt) { this.changedAt = changed.at; if (changed.repo === this.shown) this.sync(cx); }
    if (this.away) { this.away = false; if (this.shown && Date.now() - this.store.entry(this.shown).at > FRESH) this.sync(cx); }

    if (repo === undefined && !this.shown) return this.shell(t).child(this.header(t, c, undefined)).child(blankslate(t, { icon: "spin", title: "Looking for a repository…" }));
    if (!this.shown) return this.shell(t).child(this.header(t, c, null)).child(blankslate(t, { title: "No repository in this folder",
      body: "This tab's terminal is in a folder without a GitHub remote. Switch to a tab inside a repository, or pick one.",
      actions: [button("choose-repo", "Choose a repository", t, (_e, cx) => this.openSwitcher(cx), { icon: "repo" })] }));
    return this.shell(t)
      .child(this.header(t, c, this.shown))
      .child(this.tabs(t, c))
      .child(this.filterBar(t, c))
      .child(this.list(t, c))
      .child(this.statusBar(t));
  }
}
