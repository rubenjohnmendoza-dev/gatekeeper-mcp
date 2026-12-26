/** Matches the period of every limit in wrangler.mcp.jsonc and wrangler.auth.jsonc. */
const PERIOD_SECONDS = 60;

/**
 * Who a request counts against. One IPv6 customer usually controls a whole /64 network, so its
 * addresses share a limit. Cloudflare sets this header and replaces any value a client sends.
 */
export function clientKey(request: Request): string {
  const ip = request.headers.get("CF-Connecting-IP") ?? "unknown";
  if (!ip.includes(":") || ip.includes(".")) return ip;
  const [head = "", tail] = ip.toLowerCase().split("::");
  const left = head === "" ? [] : head.split(":");
  const right = tail === undefined || tail === "" ? [] : tail.split(":");
  const zeros = tail === undefined ? [] : Array<string>(8 - left.length - right.length).fill("0");
  const network = [...left, ...zeros, ...right].slice(0, 4);
  return `${network.map((part) => part.replace(/^0+(?=.)/, "")).join(":")}::/64`;
}

/**
 * Counts the request, and returns a 429 if this client has used up its limit for the route.
 *
 * This protects against floods. The binding counts approximately, and separately in each
 * Cloudflare location, so it must not be the only thing that limits guessing.
 */
export async function refuseIfTooMany(
  limiter: RateLimit,
  request: Request,
  route: string,
): Promise<Response | null> {
  const { success } = await limiter.limit({ key: `${route}|${clientKey(request)}` });
  return success ? null : tooManyRequests(route, PERIOD_SECONDS);
}

export function tooManyRequests(route: string, retryAfterSeconds: number): Response {
  console.warn(JSON.stringify({ event: "rate_limited", route }));
  return Response.json(
    { error: "rate_limited", message: "Too many requests. Wait a minute and try again." },
    { status: 429, headers: { "Retry-After": String(retryAfterSeconds), "Cache-Control": "no-store" } },
  );
}
