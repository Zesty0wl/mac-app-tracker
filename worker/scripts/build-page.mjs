// Renders the release browser from its Jinja template, at build time. The Worker fills in the @@names@@ and the app list.
import { cpSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import nunjucks from "nunjucks";

const fail = (what) => { throw new Error(`No address for ${what}`); };
const here = join(dirname(fileURLToPath(import.meta.url)), "..");
const root = join(here, "..");
const base = "@@BASE@@";
const env = new nunjucks.Environment(new nunjucks.FileSystemLoader(join(root, "templates")), { autoescape: true });
env.addFilter("tojson", (v) => new nunjucks.runtime.SafeString(JSON.stringify(v).replace(/</g, "\\u003c")));
const name = "@@NAME@@";
let html = env.render("index.html", {
  site_name: name, brand_name: name, brand_url: `${base}/`, seo_page_title: name, seo_canonical_url: "@@URL@@/",
  seo_description: "Release history, download links and checksums for macOS apps used by IT admins.",
  nav_links: [{ label: "Notifications", href: `${base}/subscribe` }, { label: "Suggest an app", href: `${base}/suggest` }, { label: "JSON API", href: `${base}/api/latest`, target: "_blank" }],
  footer_links: [{ label: "JSON API", href: `${base}/api/latest`, target: "_blank" }],
  footer_tagline_html: "Release details come from publicly available vendor downloads.",
  footer_disclaimer_title: "About this tracker",
  footer_disclaimer_html: "<p>An independent, open-source tool. It isn't supported by any vendor, and the data comes without warranty.</p>",
  source_url: "@@SOURCE@@",
  app_version: JSON.parse(readFileSync(join(here, "package.json"), "utf8")).version,
  tracked_app_names: ["@@APPS@@"],
  request: { path: { startswith: () => false } },
  url_for: (endpoint, o) => (endpoint === "static" ? `${o._external ? "@@URL@@" : base}/static/${o.filename}` : `${base}/${{ subscribe_page: "subscribe", suggest_page: "suggest" }[endpoint] ?? fail(endpoint)}`),
});
const swap = (from, to) => {
  if (!html.match(from)) throw new Error(`The template has changed: ${from} not found`);
  html = html.replace(from, () => to);
};
swap(/<li>@@APPS@@<\/li>/, "<!--APP_LIST-->");
swap(/(?<=tracked-apps-disclosure__count">)1(?=<)/, "<!--APP_COUNT-->");
swap(/(?=<!-- Cal-Heatmap dependencies -->)/, "<!--ANALYTICS-->\n    ");
// A new release has no checksum until its download has been hashed.
html = html.replaceAll("version.checksum", "(version.checksum || 'Not ready yet')");
writeFileSync(join(here, "src/page.html"), html);
mkdirSync(join(here, "public"), { recursive: true });
cpSync(join(root, "static"), join(here, "public/static"), { recursive: true });
cpSync(join(here, "assets"), join(here, "public/static/css"), { recursive: true });
