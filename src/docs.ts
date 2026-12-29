import { Hono } from "hono";
import { html, raw } from "hono/html";
import { layout, type Markup } from "./layout";
import { site } from "./site";

const FIELDS: Array<[string, string]> = [
  ["name, type", "The app's name, and whether it's an application or a suite"], ["package_identifier", "What the installer or app calls itself, such as com.example.app"], ["version", "The version of the installer"], ["app_version, app_build", "What the installed app calls its version (CFBundleShortVersionString and CFBundleVersion). Some vendors number the installer differently. null for suites, or when the installer doesn't say"],
  ["detected", "When the tracker found it, in UTC"], ["download_url", "The vendor's address for the newest version. A few vendors only give each version its own address, and then it's the same as direct_url"], ["direct_url", "The address of this installer. It can stop working when a newer version comes out, and says [download removed] once the tracker finds that it has"],
  ["size_bytes, size_mb", "The download's size. size_mb counts 1,048,576 bytes to a megabyte"], ["sha256", "The download's checksum. null for a short time after a release is found, while it's worked out"],
  ["app_path, bundle_id", "Where the app is installed, and its bundle identifier"], ["num_files, install_kb", "How many files are installed and their size, when the installer says. Otherwise null"],
  ["installer_type", "pkg, dmg or zip"], ["minimum_os, architectures", "The oldest macOS it installs on, and the kinds of Mac (arm64, x86_64). null or empty when the installer doesn't say"], ["signed_by, team_id", "Who a package says signed it, and their Apple team. Read from its certificate, which the tracker doesn't verify"],
  ["last_modified, etag", "What the vendor's server said about the file"], ["components, component_count", "Other packages or apps in the same installer, with a name, identifier and version each, and how many. Left out when there are none"],
];
const PATHS: Array<[string, string]> = [
  ["/api/latest", "The newest release of every app"], ["/api/app/{id}/latest", "The newest release of one app"], ["/api/app/{id}/versions", "Every release of one app, newest first"],
  ["/api/apps", "The apps, with their identifiers"], ["/api/all-versions", "Every release of every app. Large, so prefer the others"], ["/api/stats", "How many apps and releases there are, and when the last check started"],
  ["/api/app/{id}/heatmap", "How many releases were found on each day"], ["/api/suggestions", "Suggested apps and their votes"], ["/status.json", "Whether the checks are working"], ["/feed.xml", "New releases as an Atom feed"], ["/app/{id}/feed.xml", "One app's releases as an Atom feed"],
];

export const docRoutes = new Hono<{ Bindings: Env }>().get("/api", async (c) => {
  const s = site(c.env), code = (text: string, what: string): Markup => html`<div class="code"><pre tabindex="0"><code>${text}</code></pre><button type="button" class="copy icon" data-copy="${text}" data-kind="command" aria-label="Copy ${what}" title="Copy">${raw('<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="9" y="9" width="12" height="12" rx="2"/><path d="M5 15H4a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1h10a1 1 0 0 1 1 1v1"/></svg>')}</button></div>`;
  const first = await c.env.DB.prepare("SELECT app_id, name FROM tracked_apps WHERE enabled = 1 AND EXISTS (SELECT 1 FROM versions WHERE package_identifier = identifier) ORDER BY app_id = 'edge' DESC, name COLLATE NOCASE LIMIT 1").first<{ app_id: string; name: string }>();
  const id = (first?.app_id ?? "example").toLowerCase(), name = first?.name ?? "an app";
  return c.html(await layout(s, {
    title: "Mac app version API", path: "/api", description: "Free JSON API and Atom feeds with the current version, download link and SHA-256 checksum of each tracked Mac app. No key needed.",
    body: html`<h1>API</h1><p class="lead">Everything on this site as JSON, for scripts and dashboards. It's free, needs no key, and can be called from a web page.</p>
<section class="card"><h2>Quick start</h2><p>Get the current version of ${name}, using only what comes with macOS:</p>${code(`curl -fsS "${s.url}/api/app/${id}/latest" | plutil -extract version raw -`, "the version command")}
<p>Download it, and check that it arrived intact:</p>${code(`json=$(curl -fsS "${s.url}/api/app/${id}/latest")
curl -fL -o installer "$(plutil -extract direct_url raw - <<< "$json")"
echo "$(plutil -extract sha256 raw - <<< "$json")  installer" | shasum -a 256 -c`, "the download commands")}
<p>See whether this Mac is up to date:</p>${code(`latest=$(curl -fsS "${s.url}/api/app/${id}/latest")
app=$(plutil -extract app_path raw - <<< "$latest")
newest=$(plutil -extract app_version raw - <<< "$latest")
installed=$(defaults read "$app/Contents/Info" CFBundleShortVersionString)
if [ -z "$installed" ] || [ -z "$newest" ]; then echo "Nothing to compare"
elif [ "$installed" = "$newest" ]; then echo "Up to date: $installed"
else echo "Installed $installed, newest $newest"; fi`, "the up to date check")}
<p class="muted">Compare <code>app_version</code> with an installed app, not <code>version</code>: some installers, such as Microsoft Office's, have a different number from the app inside. Suites have none, so ask for each of their apps by its own ID instead. The versions under <code>components</code> are installers' numbers too.</p>
<p>In PowerShell:</p>${code(`(Invoke-RestMethod "${s.url}/api/app/${id}/latest").version`, "the PowerShell command")}</section>
<section class="card"><h2>Addresses</h2><p>All of them answer GET requests, and start with <code>${s.url}</code>. For <code>{id}</code> use the last part of the app's address on this site, such as <code>${id}</code>, or its package identifier.</p>
<div class="scroll"><table><thead><tr><th scope="col">Address</th><th scope="col">What it gives</th></tr></thead><tbody>${PATHS.map(([path, what]) => html`<tr><td>${path.includes("{") ? html`<code>${path}</code>` : html`<a href="${s.base}${path}"><code>${path}</code></a>`}</td><td>${what}</td></tr>`)}</tbody></table></div></section>
<section class="card"><h2>What a release looks like</h2><div class="scroll"><table><thead><tr><th scope="col">Field</th><th scope="col">Meaning</th></tr></thead><tbody>${FIELDS.map(([field, what]) => html`<tr><td><code>${field}</code></td><td>${what}</td></tr>`)}</tbody></table></div>
<p class="muted"><code>/api/app/{id}/versions</code> and <code>/api/all-versions</code> are older and name some of these differently: <code>first_detected</code> for <code>detected</code>, <code>actual_url</code> for <code>direct_url</code> and <code>checksum</code> for <code>sha256</code>.</p></section>
<section class="card"><h2>Good to know</h2><ul><li>Apps are checked once an hour, so there's no need to ask more often than that.</li><li>Times are in UTC, and don't say so in the text.</li><li>A few vendors don't publish an installer address. Those have — in place of the links and checksum.</li><li>An unknown app gives a 404 from <code>/latest</code>, and an empty list from <code>/versions</code> and <code>/heatmap</code>.</li></ul></section>`,
  }));
});
