// Copies the static files to where the Worker serves them, and stamps them so browsers can keep each version for good.
import { createHash } from "node:crypto";
import { cpSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const from = join(root, "static"), to = join(root, "public/static");
const files = readdirSync(from, { recursive: true, withFileTypes: true }).filter((f) => f.isFile() && !f.name.startsWith(".")).map((f) => join(f.parentPath, f.name)).sort();
const hash = createHash("sha256");
for (const f of files) hash.update(f.slice(from.length)).update(readFileSync(f));
rmSync(to, { recursive: true, force: true });
cpSync(from, to, { recursive: true });
writeFileSync(join(root, "src/assets.json"), `${JSON.stringify({ stamp: hash.digest("hex").slice(0, 10) })}\n`);
