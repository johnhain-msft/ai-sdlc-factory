// Validation of a static OTLP endpoint URL shared between the reconciler (src/reconcile.mjs)
// and bootstrap variable provisioning (bin/lib/actions-variables.mjs): an endpoint needs an
// exact hostname that the network allowlist can name and must never embed credentials.

/** Why a static OTLP endpoint cannot be used, or null when valid. Never quotes the endpoint so credentials cannot leak into errors. */
export function otlpEndpointProblem(endpoint) {
  let parsed;
  try {
    parsed = new URL(endpoint);
  } catch {
    return "is not an absolute URL";
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return "is not an http or https URL";
  if (parsed.username !== "" || parsed.password !== "") return "embeds credentials: a credential is never written to the manifest (name the secret that holds it in headerSecrets)";
  const authority = endpoint.slice(endpoint.indexOf("//") + 2).split(/[/?#]/)[0];
  if (parsed.hostname === "" || /[*]/.test(authority) || /%2a/i.test(authority)) return "needs an exact hostname without a wildcard";
  if (/^\d{1,3}(?:\.\d{1,3}){3}$/.test(parsed.hostname) || parsed.hostname.startsWith("[")) return "uses an IP literal, which the network allowlist cannot name: give a hostname";
  return null;
}
