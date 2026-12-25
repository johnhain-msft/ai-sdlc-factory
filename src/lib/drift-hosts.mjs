// The host set of a drift agent, shared by the renderer and the snapshot that checks redirects.

/** The endpoint field is overridden only when the project sets it; another project OTLP field keeps the fleet's endpoint. */
export function effectiveOtlpEndpoint(fleet, project) {
  return project && Object.hasOwn(project, "endpoint") ? project.endpoint : fleet?.endpoint;
}

/** The lowercase hostname of a static OTLP endpoint, or null when there is none to name. */
export function otlpHost(endpoint) {
  if (typeof endpoint !== "string") return null;
  try {
    return new URL(endpoint).hostname.toLowerCase() || null;
  } catch {
    return null;
  }
}

/** The literal hosts on network.allowed and in Copilot's --allow-url arguments (no MCP or other implicit hosts). */
export function driftNetworkHosts(sources, endpoint) {
  const hosts = (sources.watchUrls ?? []).map((entry) => new URL(entry.url).hostname.toLowerCase());
  hosts.push(...(sources.citedPages?.hosts ?? []).map((host) => String(host).toLowerCase()));
  const collector = otlpHost(endpoint);
  if (collector !== null) hosts.push(collector);
  return [...new Set(hosts)].sort();
}
