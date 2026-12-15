// Microsoft Graph, signed in as an app registration. Sending needs Mail.Send; mailbox maintenance needs Mail.ReadWrite.

const ROOT = "https://graph.microsoft.com/v1.0";

export class GraphError extends Error {
  constructor(readonly status: number, message: string, readonly retryAfter: number | null) { super(message); }
}
export type Graph = (path: string, init?: RequestInit) => Promise<Response>;

export async function connect(env: Env): Promise<Graph> {
  const { M365_TENANT_ID: tenant, M365_CLIENT_ID: id, M365_CLIENT_SECRET: secret } = env;
  if (!tenant || !id || !secret) throw new Error("Microsoft 365 isn't set up: M365_TENANT_ID, M365_CLIENT_ID and M365_CLIENT_SECRET are needed");
  const signIn = await fetch(`https://login.microsoftonline.com/${encodeURIComponent(tenant)}/oauth2/v2.0/token`, {
    method: "POST",
    body: new URLSearchParams({ grant_type: "client_credentials", client_id: id, client_secret: secret, scope: "https://graph.microsoft.com/.default" }),
  });
  const answer = await signIn.json<{ access_token?: string; error?: string }>();
  // Only the error's name: descriptions include ids that don't belong in a log.
  if (!answer.access_token) throw new Error(`Microsoft sign-in failed: ${answer.error ?? signIn.status}`);
  const mailbox = `${ROOT}/users/${encodeURIComponent(env.MAIL_FROM)}`;
  return async (path, init) => {
    // Paging links come back as full addresses. The sign-in only ever goes to Microsoft's.
    if (path.startsWith("http") && !path.startsWith(`${ROOT}/`)) throw new Error("Unexpected paging address");
    const headers = new Headers(init?.headers);
    headers.set("Authorization", `Bearer ${answer.access_token}`);
    const res = await fetch(path.startsWith("http") ? path : mailbox + path, { ...init, headers });
    if (res.ok) return res;
    const problem = await res.json<{ error?: { code?: string; message?: string } }>().catch(() => null);
    const wait = Number(res.headers.get("retry-after"));
    throw new GraphError(res.status, `Microsoft Graph ${res.status}: ${problem?.error?.code ?? ""} ${problem?.error?.message ?? ""}`.trim(), wait > 0 ? wait : null);
  };
}
