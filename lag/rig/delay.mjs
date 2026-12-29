// A TCP proxy that adds propagation delay only: half a round trip each way,
// plus one round trip when a connection opens (the TCP handshake).
import net from "node:net";
export function delayProxy({ port, target, targetHost = "127.0.0.1", rtt }) {
  const state = { rtt, connections: 0, host: "0.0.0.0" };
  const pipe = (from, to, extra) => {
    let due = 0;
    const later = (fn) => { const now = performance.now(); due = Math.max(due, now + state.rtt / 2 + extra()); setTimeout(fn, due - now); };
    from.on("data", (chunk) => later(() => { if (!to.destroyed) to.write(chunk); }));
    from.on("end", () => later(() => to.end()));
    from.on("error", () => to.destroy());
    from.on("close", () => later(() => to.destroy()));
  };
  const sockets = new Set();
  const server = net.createServer((client) => {
    state.connections += 1;
    const opened = performance.now(), handshake = state.rtt;
    const upstream = net.connect(target, targetHost);
    for (const s of [client, upstream]) { s.setNoDelay(true); sockets.add(s); s.on("close", () => sockets.delete(s)); }
    pipe(client, upstream, () => Math.max(0, opened + handshake - performance.now()));
    pipe(upstream, client, () => 0);
  });
  return new Promise((resolve) => server.listen(port, "0.0.0.0", () => resolve(Object.assign(state, {
    port: server.address().port, dropAll() { for (const s of sockets) s.destroy(); }, close() { for (const s of sockets) s.destroy(); server.close(); },
  }))));
}
