// Optional secrets: wrangler only generates types for the required ones.
interface Env {
  GITHUB_TOKEN?: string;
  M365_TENANT_ID?: string;
  M365_CLIENT_ID?: string;
  M365_CLIENT_SECRET?: string;
  RESEND_API_KEY?: string;
}
