import { ProxyAgent } from "undici";
import { UnifiedChatRequest } from "../types/llm";

/**
 * Resolve NO_PROXY value from config object or environment variables.
 * Config keys take precedence over environment variables.
 */
function getNoProxyValue(config: any): string | undefined {
  const value =
    config?.noProxy ??
    config?.NO_PROXY ??
    config?.no_proxy ??
    process.env.NO_PROXY ??
    process.env.no_proxy;

  if (!value) return undefined;
  if (Array.isArray(value)) return value.join(",");
  return typeof value === "string" ? value : String(value);
}

/**
 * Check whether a given URL should bypass proxy based on NO_PROXY rules.
 *
 * Supported NO_PROXY patterns:
 *   - "*"           → bypass all
 *   - ".example.com" → matches "example.com" and all subdomains
 *   - "example.com"  → exact hostname match
 *   - "host:port"    → matches only when both hostname and port match
 */
function shouldBypassProxy(url: URL | string, noProxyValue?: string): boolean {
  if (!noProxyValue?.trim()) return false;

  let parsed: URL;
  try {
    parsed = typeof url === "string" ? new URL(url) : url;
  } catch {
    return false;
  }

  const hostname = parsed.hostname.toLowerCase();
  const port = parsed.port
    ? parseInt(parsed.port, 10)
    : parsed.protocol === "https:" ? 443
    : parsed.protocol === "http:" ? 80
    : undefined;

  const tokens = noProxyValue.split(/[,\s]+/).filter(Boolean);

  return tokens.some((raw) => {
    const token = raw.trim().toLowerCase();
    if (!token) return false;
    if (token === "*") return true;

    // Split optional ":port" suffix.
    // Guard: skip port parsing for IPv6 literals (contain multiple colons).
    let tokenHost = token;
    let tokenPort: number | undefined;
    const colonCount = (token.match(/:/g) || []).length;
    if (colonCount === 1) {
      const lastColon = token.lastIndexOf(":");
      const maybePart = token.slice(lastColon + 1);
      if (/^\d+$/.test(maybePart)) {
        tokenPort = parseInt(maybePart, 10);
        tokenHost = token.slice(0, lastColon);
      }
    }

    // Port mismatch → no bypass
    if (tokenPort != null && (port == null || tokenPort !== port)) return false;

    // ".domain" matches "domain" itself and any subdomain
    if (tokenHost.startsWith(".")) {
      const suffix = tokenHost.slice(1);
      return hostname === suffix || hostname.endsWith(tokenHost);
    }

    // Exact hostname match
    return hostname === tokenHost;
  });
}

export function sendUnifiedRequest(
  url: URL | string,
  request: UnifiedChatRequest,
  config: any,
  context: any,
  logger?: any
): Promise<Response> {
  const requestUrl = typeof url === "string" ? url : url.toString();
  const noProxyValue = getNoProxyValue(config);
  const bypassProxy = shouldBypassProxy(url, noProxyValue);
  const useProxy = Boolean(config.httpsProxy) && !bypassProxy;

  const headers = new Headers({
    "Content-Type": "application/json",
  });
  if (config.headers) {
    Object.entries(config.headers).forEach(([key, value]) => {
      if (value) {
        headers.set(key, value as string);
      }
    });
  }
  let combinedSignal: AbortSignal;
  const timeoutSignal = AbortSignal.timeout(config.TIMEOUT ?? 60 * 1000 * 60);

  if (config.signal) {
    const controller = new AbortController();
    const abortHandler = () => controller.abort();
    config.signal.addEventListener("abort", abortHandler);
    timeoutSignal.addEventListener("abort", abortHandler);
    combinedSignal = controller.signal;
  } else {
    combinedSignal = timeoutSignal;
  }

  const fetchOptions: RequestInit = {
    method: "POST",
    headers: headers,
    body: JSON.stringify(request),
    signal: combinedSignal,
  };

  if (useProxy) {
    (fetchOptions as any).dispatcher = new ProxyAgent({
      uri: new URL(config.httpsProxy).toString(),
      keepAliveTimeout: 10_000,
      keepAliveMaxTimeout: 10_000,
    });
  }
  logger?.debug(
    {
      reqId: context.req.id,
      request: fetchOptions,
      headers: Object.fromEntries(headers.entries()),
      requestUrl,
      useProxy: useProxy ? config.httpsProxy : undefined,
    },
    "final request"
  );
  return fetch(requestUrl, fetchOptions);
}
