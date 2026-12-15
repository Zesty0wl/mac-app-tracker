import pkg from "../package.json";

export interface Site {
  name: string;
  /** Public address without a trailing slash, for links in emails. */
  url: string;
  /** The path part of url: "" when the tracker has a domain to itself. */
  base: string;
  contact: string;
  source: string;
  analytics: { id: string; script: string } | null;
  version: string;
}

export function site(env: Env): Site {
  const url = env.SITE_URL.replace(/\/+$/, "");
  return {
    name: env.SITE_NAME, url, base: new URL(url).pathname.replace(/\/$/, ""), contact: env.CONTACT_EMAIL, source: env.SOURCE_URL,
    analytics: env.QWA_SITE && env.QWA_SCRIPT_URL ? { id: env.QWA_SITE, script: env.QWA_SCRIPT_URL } : null,
    version: pkg.version,
  };
}

export const esc = (v: unknown): string => String(v ?? "").replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
