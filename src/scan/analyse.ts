import { readDmg } from "./dmg";
import { plistStrings } from "./plist";
import { UnsupportedError, type Source } from "./source";
import { readPackage, type Bundle, type PackageInfo } from "./xar";
import { readZip, type AppBundle } from "./zip";

export interface Component {
  packageIdentifier: string;
  version: string;
  appPath: string | null;
  bundleId: string | null;
  installLocation: string;
  numFiles: number | null;
  installKb: number | null;
}
export interface Analysis {
  version: string;
  packageIdentifier: string;
  appPath: string | null;
  bundleId: string | null;
  numFiles: number | null;
  installKb: number | null;
  components: Component[];
}
export interface AppSpec { identifier: string; type: string }

const fullPath = (location: string, path: string): string => `${location.replace(/\/$/, "")}/${path.replace(/^[./]+/, "")}`;

/** The app a package installs: the expected bundle, or a .app at the top of its payload. */
function mainBundle(p: PackageInfo, app: AppSpec): Bundle | undefined {
  const topLevel = (b: Bundle) => b.path.endsWith(".app") && !b.path.replace(/^[./]+/, "").includes("/");
  return app.type === "suite" ? p.bundles.find(topLevel) : p.bundles.find((b) => b.id === app.identifier || topLevel(b));
}

function component(p: PackageInfo, app: AppSpec): Component {
  const b = mainBundle(p, app);
  return {
    packageIdentifier: p.identifier,
    version: p.version,
    appPath: b ? fullPath(p.installLocation, b.path) : null,
    bundleId: b?.id || null,
    installLocation: p.installLocation,
    numFiles: p.numFiles,
    installKb: p.installKb,
  };
}

export function describePackage(infos: PackageInfo[], app: AppSpec, fileName: string): Analysis {
  if (app.type === "suite") {
    // A suite has no version of its own inside the package, only its components do. The file name carries it.
    const version = fileName.match(/_(\d+\.\d+\.\d+)_/)?.[1];
    if (!version) throw new UnsupportedError(`No suite version in the file name "${fileName}"`);
    return { version, packageIdentifier: app.identifier, appPath: null, bundleId: null, numFiles: null, installKb: null, components: infos.map((p) => component(p, app)) };
  }
  const main = infos.find((p) => mainBundle(p, app)?.id === app.identifier) ?? infos.find((p) => p.identifier === app.identifier);
  if (!main) throw new UnsupportedError(`The package doesn't contain ${app.identifier} (found ${infos.map((p) => p.identifier).join(", ").slice(0, 300)})`);
  const c = component(main, app);
  return {
    version: main.version,
    packageIdentifier: app.identifier,
    appPath: c.appPath,
    bundleId: c.bundleId,
    numFiles: c.numFiles,
    installKb: c.installKb,
    components: infos.filter((p) => p.identifier !== main.identifier).map((p) => component(p, app)),
  };
}

function describeApp(found: AppBundle, app: AppSpec): Analysis {
  const info = plistStrings(found.plist);
  const id = info.CFBundleIdentifier, version = info.CFBundleShortVersionString;
  if (!id || !version) throw new UnsupportedError(`${found.name} has no identifier or version`);
  if (id !== app.identifier) throw new UnsupportedError(`Expected ${app.identifier}, found ${id}`);
  return { version, packageIdentifier: id, appPath: `/Applications/${found.name}`, bundleId: id, numFiles: null, installKb: null, components: [] };
}

export async function analyse(src: Source, app: AppSpec, fileName: string): Promise<Analysis> {
  const magic = (await src.read(0, 4)).toString("latin1");
  if (magic === "xar!") return describePackage(await readPackage(src), app, fileName);
  if (magic.startsWith("PK")) return describeApp(await readZip(src), app);
  return describeApp(await readDmg(src), app);
}
