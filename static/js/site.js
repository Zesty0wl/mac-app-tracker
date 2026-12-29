// Everything here is an extra: the pages work without it.
(() => {
  const body = document.body, $ = (s, root = document) => root.querySelector(s), $$ = (s, root = document) => [...root.querySelectorAll(s)];

  // A private link mustn't stay in the address bar, or reach the analytics script, which runs after this.
  if (body.hasAttribute("data-hide-query")) history.replaceState(null, "", location.pathname);
  if (body.hasAttribute("data-analytics")) window.qwa = window.qwa || function () { (window.qwa.q = window.qwa.q || []).push(arguments); };
  const track = (name, props) => window.qwa && window.qwa(name, props && { props });
  if (body.dataset.event) track(body.dataset.event);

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
    const rows = $$("tbody tr", list), tbody = $("tbody", list), none = $("#none"), form = find.form;
    const texts = rows.map((r) => r.dataset.find);
    const filtered = new URLSearchParams(location.search).has("q");
    // A search made without the script only sent the matching rows.
    if (!filtered) {
      let announce;
      const filter = () => {
        const words = find.value.trim().toLowerCase().split(/\s+/).filter(Boolean);
        let count = 0;
        rows.forEach((row, i) => { const hit = words.every((w) => texts[i].includes(w)); row.hidden = !hit; count += hit; });
        list.hidden = !count;
        none.hidden = !!count;
        clearTimeout(announce);
        if (words.length) announce = setTimeout(() => say(count === 1 ? "1 app" : `${count} apps`), 500);
      };
      find.addEventListener("input", filter);
      form.addEventListener("submit", (e) => {
        e.preventDefault();
        const first = rows.find((r) => !r.hidden && r.isConnected);
        if (find.value.trim() && first) $$("tbody tr:not([hidden]) .app", list)[0].click();
      });
      find.addEventListener("keydown", (e) => { if (e.key === "Escape" && find.value) { e.preventDefault(); find.value = ""; filter(); } });
      if (find.value) filter(); // the browser put an earlier search back
    }
    document.addEventListener("keydown", (e) => {
      if (e.key !== "/" || e.metaKey || e.ctrlKey || e.altKey || /^(INPUT|TEXTAREA|SELECT)$/.test(document.activeElement.tagName)) return;
      e.preventDefault();
      find.focus();
      find.select();
    });
    list.addEventListener("click", (e) => {
      const app = e.target.closest(".app");
      if (app) track("App Selected", { app: app.textContent });
      const link = e.target.closest("[data-sort]");
      if (!link || e.metaKey || e.ctrlKey || e.shiftKey) return;
      e.preventDefault();
      const th = link.closest("th"), key = link.dataset.sort, now = th.getAttribute("aria-sort");
      const down = now ? now === "ascending" : key !== "name";
      const value = (r) => (key === "size" ? Number(r.dataset.size) : r.dataset[key]);
      $$("th", list).forEach((x) => x.removeAttribute("aria-sort"));
      th.setAttribute("aria-sort", down ? "descending" : "ascending");
      rows.sort((a, b) => { const x = value(a), y = value(b); return (down ? -1 : 1) * (typeof x === "number" ? x - y : x.localeCompare(y)); });
      tbody.append(...rows);
      say(`Sorted by ${link.textContent.toLowerCase()}, ${down ? "descending" : "ascending"}`);
    });
  }

  // ---- Email alerts ----
  const all = $("#all");
  if (all) {
    const boxes = $$(".apps input"), sync = () => boxes.forEach((b) => { b.disabled = all.checked; });
    all.addEventListener("change", sync);
    sync();
    const form = $("#subscribe");
    if (form) form.addEventListener("submit", () => track("Subscribe", { apps: all.checked ? boxes.length : boxes.filter((b) => b.checked).length }));
  }
})();
