/**
 * Checks the rate limits of running Workers by sending more requests than they allow.
 *
 *   npm run check-limits -- https://<your MCP server>/mcp
 *
 * Everything for one check goes through one HTTP/2 connection, because some internet providers
 * spread separate connections over several public addresses, and limits are kept per address.
 * It only sends wrong access codes and requests without a token. Wait a minute between runs.
 */
import http2 from "node:http2";

const mcpUrl = new URL(process.argv[2]);
const metadataUrl = new URL("/.well-known/oauth-protected-resource/mcp", mcpUrl);
const authOrigin = (await (await fetch(metadataUrl)).json()).authorization_servers[0];

function send(session, method, path, body) {
  return new Promise((resolve, reject) => {
    const stream = session.request({
      ":method": method,
      ":path": path,
      origin: authOrigin,
      ...(body ? { "content-type": "application/x-www-form-urlencoded" } : {}),
    });
    let status;
    let text = "";
    stream.setEncoding("utf8");
    stream.on("response", (headers) => (status = headers[":status"]));
    stream.on("data", (data) => (text += data));
    stream.on("end", () => resolve({ status, text }));
    stream.on("error", reject);
    stream.end(body);
  });
}

async function check(origin, method, path, { total, atOnce, body }) {
  const session = http2.connect(origin);
  const address = async () => /^ip=(.*)$/m.exec((await send(session, "GET", "/cdn-cgi/trace")).text)?.[1];
  const before = await address();
  const counts = {};
  let sent = 0;
  let firstRefused = null;
  const started = Date.now();
  await Promise.all(
    Array.from({ length: atOnce }, async () => {
      while (sent < total && Date.now() - started < 30_000) {
        sent += 1;
        const number = sent;
        const { status } = await send(session, method, path, body);
        counts[status] = (counts[status] ?? 0) + 1;
        if (status === 429) firstRefused ??= number;
      }
    }),
  );
  const sameAddress = before !== undefined && before === (await address());
  const seconds = ((Date.now() - started) / 1000).toFixed(1);
  session.close();
  console.log(
    `${method} ${path}: ${JSON.stringify(counts)} in ${seconds} s, ` +
      `first 429 at request ${firstRefused ?? "none"}, one address: ${sameAddress ? "yes" : "NOT CONFIRMED"}`,
  );
  if (firstRefused === null) process.exitCode = 1;
}

await check(authOrigin, "POST", "/signin/access", { total: 30, atOnce: 5, body: "code=not-the-access-code" });
await check(mcpUrl.origin, "POST", mcpUrl.pathname, { total: 1500, atOnce: 30 });
await check(authOrigin, "GET", "/signin", { total: 1500, atOnce: 30 });
