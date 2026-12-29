// Everything here is an extra: the pages work without it.
(() => {
  const body = document.body, $ = (s, root = document) => root.querySelector(s), $$ = (s, root = document) => [...root.querySelectorAll(s)];

  // A private link mustn't stay in the address bar, or reach the analytics script, which runs after this.
  if (body.hasAttribute("data-hide-query")) history.replaceState(null, "", location.pathname);
  if (body.hasAttribute("data-analytics")) window.qwa = window.qwa || function () { (window.qwa.q = window.qwa.q || []).push(arguments); };
  const track = (name, props) => window.qwa && window.qwa(name, props && { props });
  if (body.dataset.event) track(body.dataset.event, JSON.parse(body.dataset.eventDetails || "null"));

  const said = $("#said");
  const say = (text) => { said.textContent = ""; requestAnimationFrame(() => { said.textContent = text; }); };

  document.addEventListener("click", async (e) => {
    const button = e.target.closest("[data-copy]");
    if (!button) return;
    const name = button.getAttribute("aria-label").replace(/^Copy /, "");
    try {
      await navigator.clipboard.writeText(button.dataset.copy);
    } catch {
      return say(`The browser didn't allow copying ${name}`);
    }
    track("Copy", { type: button.dataset.kind });
    say(`Copied ${name}`);
    clearTimeout(button.timer);
    button.classList.add("done");
    button.timer = setTimeout(() => button.classList.remove("done"), 1600);
  });

  // Buttons that ask first.
  document.addEventListener("submit", (e) => {
    const ask = e.submitter && e.submitter.dataset.ask;
    if (ask && !confirm(ask)) e.preventDefault();
  });

  // ---- The release list ----
  const find = $("#q"), list = $("#list");
  if (find && list) {
    let rows = $$("tbody tr", list), announce;
    const tbody = $("tbody", list), none = $("#none"), query = () => find.value.trim().toLowerCase().replace(/\s+/g, " ");
    // The chosen order. A search puts the best match first instead, until a heading is clicked.
    const chosen = $("[aria-sort]", list);
    let sortedByHand = !!chosen && !!query(), key = chosen ? $("a", chosen).dataset.sort : "released", down = chosen ? chosen.getAttribute("aria-sort") === "descending" : true;
    const sort = () => {
      const value = (r) => (key === "size" ? Number(r.dataset.size) : r.dataset[key]);
      rows.sort((a, b) => { const x = value(a), y = value(b); return (down ? -1 : 1) * (typeof x === "number" ? x - y : x.localeCompare(y)); });
    };
    sort();
    // The same rules as rank() in releases.ts: a name beats an identifier, which beats a description.
    const one = ({ name, ids, more }, w) => (name === w || ids.split(" ").includes(w) ? 0 : name.startsWith(w) ? 1 : ` ${name}`.includes(` ${w}`) ? 2 : name.includes(w) ? 3 : ids.includes(w) ? 4 : more.includes(w) ? 5 : 9);
    const rank = (row, q) => { const whole = one(row.dataset, q); return whole < 9 ? whole : Math.max(...q.split(" ").map((w) => one(row.dataset, w))); };
    // A search is recorded once it's finished: after a pause, or when it's used to open an app. Not if it could be an
    // email address, typed in the wrong box.
    let recording, recorded = "";
    const record = () => {
      clearTimeout(recording);
      const q = query();
      if (q.length < 2 || q === recorded || q.includes("@")) return;
      recorded = q;
      track("Search", { query: q.slice(0, 60), results: String(rows.filter((r) => !r.hidden).length) });
    };
    const filter = () => {
      const q = query(), ranks = new Map(rows.map((r) => [r, q ? rank(r, q) : 0]));
      const count = rows.filter((r) => { r.hidden = ranks.get(r) > 5; return !r.hidden; }).length;
      tbody.append(...(sortedByHand ? rows : [...rows].sort((a, b) => ranks.get(a) - ranks.get(b))));
      $$("th", list).forEach((x) => x.removeAttribute("aria-sort"));
      if (!q || sortedByHand) $(`[data-sort=${key}]`, list).closest("th").setAttribute("aria-sort", down ? "descending" : "ascending");
      list.hidden = !count;
      none.hidden = !!count;
      clearTimeout(announce);
      if (q) announce = setTimeout(() => say(count === 1 ? "1 app" : `${count} apps`), 500);
    };
    find.addEventListener("input", () => { sortedByHand = false; filter(); clearTimeout(recording); recording = setTimeout(record, 1500); });
    find.form.addEventListener("submit", (e) => {
      e.preventDefault();
      const first = $("tbody tr:not([hidden]) .app", list);
      if (find.value.trim() && first) first.click();
    });
    find.addEventListener("keydown", (e) => { if (e.key === "Escape" && find.value) { e.preventDefault(); find.value = ""; find.dispatchEvent(new Event("input")); } });
    if (find.value !== find.defaultValue) { filter(); recorded = query(); } // the browser put an earlier search back
    else record(); // a search from another page
    document.addEventListener("keydown", (e) => {
      if (e.key !== "/" || e.metaKey || e.ctrlKey || e.altKey || /^(INPUT|TEXTAREA|SELECT)$/.test(document.activeElement.tagName)) return;
      e.preventDefault();
      find.focus();
      find.select();
    });
    list.addEventListener("click", (e) => {
      const app = e.target.closest(".app");
      if (app) record();
      if (app) track("App Selected", { app: app.textContent });
      const link = e.target.closest("[data-sort]");
      if (!link || e.metaKey || e.ctrlKey || e.shiftKey) return;
      e.preventDefault();
      const now = link.closest("th").getAttribute("aria-sort");
      key = link.dataset.sort;
      down = now ? now === "ascending" : key !== "name";
      sort();
      sortedByHand = true;
      filter();
      say(`Sorted by ${link.textContent.toLowerCase()}, ${down ? "descending" : "ascending"}`);
    });
  }

  // ---- Email alerts ----
  const every = $("input[name=scope][value=all]"), some = $("input[name=scope][value=some]");
  if (every && some) {
    const boxes = $$(".apps input");
    boxes.forEach((b) => b.addEventListener("change", () => { if (b.checked) some.checked = true; }));
    every.addEventListener("change", () => boxes.forEach((b) => { b.checked = false; }));
  }
  $$(".scroll table").forEach((t) => {
    const heads = $$("thead th", t).map((h) => h.textContent);
    $$("tbody tr", t).forEach((r) => [...r.cells].forEach((c, n) => { if (n && heads[n] && heads[n] !== "Actions" && c.textContent) c.dataset.label = heads[n]; }));
    t.classList.add("labelled");
  });
})();
