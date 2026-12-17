// Optional secrets and bindings: wrangler only generates types for the ones in wrangler.example.jsonc.
interface Env {
  EMAIL?: SendEmail;
  GITHUB_TOKEN?: string;
  M365_TENANT_ID?: string;
  M365_CLIENT_ID?: string;
  M365_CLIENT_SECRET?: string;
  RESEND_API_KEY?: string;
}
