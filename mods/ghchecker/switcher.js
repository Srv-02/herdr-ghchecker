// The repository switcher: a popup of the panel ({ switcher }), as GitHub's repository picker.
// A search field, "Follow focused tab", the recent repositories and the person's own (gh api user/repos).
// The pick goes to shared "ghchecker.pinned": a slug pins the panel to it, null follows the focused tab again.
import { div } from "gpui-kit";
import { v_flex, h_flex, InputState, Input } from "gpui-base";
import { theme, closeOverlay, shared, setShared } from "herdr";
import { gh } from "./gh.js";
import { glyph } from "./ui.js";

const SLUG = /^[\w.-]+\/[\w.-]+$/;
const STALE = 10 * 60 * 1000; // the list of the person's repositories is asked again after this

// The recent repositories, newest first, at most 8; `slug` goes in front.
export function remember(slug) {
  if (!SLUG.test(slug ?? "")) return;
  const now = shared("ghchecker.recent") ?? [];
  if (now[0] === slug) return;
  setShared("ghchecker.recent", [slug, ...now.filter((s) => s !== slug)].slice(0, 8));
}

export class Switcher {
  constructor(p, overlay, cx) {
    this.p = p; this.overlay = overlay;
    this.input = InputState.new({ placeholder: "Find a repository…" });
    this.input.on("change", (_e, cx) => cx.notify());
    this.input.on("submit", () => { const first = this.entries().find((e) => e.pick !== undefined); if (first) this.pick(first.pick); });
    this.input.focus();
    const cached = shared("ghchecker.mine");
    if (!cached || Date.now() - cached.at > STALE) {
      this.loading = !cached;
      cx.spawn(async (cx) => {
        try {
          const out = await gh(["api", "user/repos?per_page=100&sort=pushed&affiliation=owner,collaborator,organization_member", "--jq", ".[].full_name"]);
          setShared("ghchecker.mine", { at: Date.now(), list: out.split("\n").map((s) => s.trim()).filter((s) => SLUG.test(s)) });
        } catch (e) { this.error = String(e?.message ?? e); }
        this.loading = false; cx.notify();
      });
    }
  }

  pick(slug) {
    setShared("ghchecker.pinned", slug && SLUG.test(slug) ? slug : null);
    closeOverlay(this.overlay);
  }

  // Rows: { section } headings and { pick, label, hint } entries; `pick` null = follow the tab.
  entries() {
    const q = this.input.value().trim().toLowerCase(), hit = (s) => !q || s.toLowerCase().includes(q);
    const recent = (shared("ghchecker.recent") ?? []).filter(hit);
    const mine = (shared("ghchecker.mine")?.list ?? []).filter((s) => hit(s) && !recent.includes(s));
    const out = [];
    if (!q) out.push({ pick: null, label: "Follow focused tab", hint: this.p.here ?? "no repository here", icon: "link" });
    if (recent.length) out.push({ section: "Recent" }, ...recent.map((s) => ({ pick: s, label: s, icon: "repo" })));
    if (mine.length) out.push({ section: "Your repositories" }, ...mine.map((s) => ({ pick: s, label: s, icon: "repo" })));
    const typed = this.input.value().trim();
    if (SLUG.test(typed) && !out.some((e) => e.pick?.toLowerCase() === typed.toLowerCase())) out.push({ section: "Other" }, { pick: typed, label: `Open ${typed}`, icon: "external" });
    return out;
  }

  render(_cx) {
    const t = theme(), pinned = this.p.pinned ?? null, rows = this.entries();
    const note = this.loading ? "Loading your repositories…" : this.error ? `Couldn't list repositories: ${this.error}` : rows.length ? null : "No repository matches. Type owner/name to open any.";
    return v_flex().id("switcher").size_full().bg(t.popover).text_color(t.foreground).text_size(12)
      .on_key_down((e, cx) => { if (e.keystroke === "escape") { closeOverlay(this.overlay); cx.stop_propagation(); } })
      .child(div().flex_none().px(10).pt(10).pb(6).text_size(12).font_semibold().child("Switch repository"))
      .child(div().px(10).pb(8).flex_none().border_b(1).border_color(t.border)
        .child(div().id("switcher-find").h(26).px(8).flex().items_center().rounded(6).border_1().border_color(t.border).cursor_text()
          .child(Input.new(this.input).flex_1().min_w(0).h_full().text_size(12).text_color(t.foreground))))
      .child(v_flex().id("switcher-list").flex_1().min_h(0).overflow_y_scroll().p(6).gap(1)
        .children(rows.map((e, i) => e.section
          ? div().flex_none().px(8).pt(i ? 8 : 2).pb(3).text_size(11).text_color(t.muted).child(e.section)
          : h_flex().id(`sw-${e.pick ?? "follow"}`).h(28).flex_none().px(8).gap(8).items_center().rounded(6).cursor_pointer()
            .hover((s) => s.bg(t.hover))
            .on_click(() => this.pick(e.pick))
            .child(div().w(14).flex_none().child(e.pick === pinned ? glyph("check", 13, t.foreground) : div()))
            .child(glyph(e.icon, 13, t.muted))
            .child(div().flex_1().min_w(0).truncate().child(e.label))
            .when(Boolean(e.hint), (x) => x.child(div().flex_none().max_w(150).truncate().text_color(t.dim).child(e.hint)))))
        .when(Boolean(note), (x) => x.child(div().px(8).py(6).text_color(t.dim).child(note))));
  }
}
