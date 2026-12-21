// TEST-ONLY local forwarding proxy for the headless-Chrome smoke test.
// Chrome's --proxy-server flag does not accept embedded credentials, and
// headless Chrome cannot answer a proxy 407 prompt — so this tiny proxy
// on 127.0.0.1:3129 adds the egress proxy's Proxy-Authorization header
// (taken from the $https_proxy env var, which rotates per shell) and
// forwards CONNECT + plain-HTTP requests to the real egress proxy.
// Run in the SAME shell as the Chrome launch + smoke test so the
// credentials stay in sync. Not used by the app itself.
import http from "node:http";
import net from "node:net";

const UPSTREAM = process.env.https_proxy ?? process.env.HTTPS_PROXY ?? "";
const m = UPSTREAM.match(/^https?:\/\/([^@]+)@([^:/]+):(\d+)/);
if (!m) {
  console.error("no https_proxy with credentials in env");
  process.exit(1);
}
const [, creds, host, port] = m;
const authHeader = "Basic " + Buffer.from(creds).toString("base64");

const server = http.createServer((req, res) => {
  // Plain HTTP is only Chrome's own background pings (component update
  // etc.) — the app only fetches https (CONNECT). Drop them instead of
  // forwarding: Node's http.request rejects a proxied request whose Host
  // header differs from the proxy authority, which used to crash this
  // process and take the whole test down with it.
  res.writeHead(404);
  res.end();
});

server.on("connect", (req, clientSocket) => {
  const [targetHost, targetPort] = req.url.split(":");
  const upstream = net.connect(Number(port), host, () => {
    upstream.write(
      `CONNECT ${targetHost}:${targetPort} HTTP/1.1\r\nHost: ${req.url}\r\nProxy-Authorization: ${authHeader}\r\n\r\n`,
    );
  });
  let head = Buffer.alloc(0);
  upstream.on("data", (chunk) => {
    head = Buffer.concat([head, chunk]);
    const end = head.indexOf("\r\n\r\n");
    if (end === -1) return;
    const status = head.subarray(0, end).toString();
    if (!/^HTTP\/1\.1 200/.test(status)) {
      clientSocket.end(`HTTP/1.1 502 Bad Gateway\r\n\r\n${status}`);
      upstream.destroy();
      return;
    }
    clientSocket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
    const rest = head.subarray(end + 4);
    if (rest.length) upstream.unshift(rest);
    upstream.removeAllListeners("data");
    upstream.pipe(clientSocket);
    clientSocket.pipe(upstream);
  });
  upstream.on("error", () => clientSocket.end("HTTP/1.1 502 Bad Gateway\r\n\r\n"));
  clientSocket.on("error", () => upstream.destroy());
});

server.listen(3129, "127.0.0.1", () => {
  console.log("test proxy listening on 127.0.0.1:3129 ->", host + ":" + port);
});
