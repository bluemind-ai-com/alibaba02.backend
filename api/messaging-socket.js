import { createHash, randomBytes } from "node:crypto";
import { WebSocketServer } from "ws";

const hash = value => createHash("sha256").update(value).digest("hex");

export function createMessagingSocketHub(pool, origins) {
  const tickets = new Map();
  const sockets = new Set();
  const wss = new WebSocketServer({ noServer: true, maxPayload: 1024 });
  const issueTicket = (actor, tokenHash) => {
    const ticket = randomBytes(32).toString("hex");
    tickets.set(hash(ticket), { accountId: actor.id, tokenHash, expiresAt: Date.now() + 30_000 });
    return ticket;
  };
  const publish = (event, recipientIds) => {
    if (!recipientIds?.length) return;
    const permitted = new Set(recipientIds);
    for (const ws of sockets) if (ws.readyState === ws.OPEN && permitted.has(ws.accountId)) ws.send(JSON.stringify(event));
  };
  const attach = server => {
    server.on("upgrade", async (req, socket, head) => {
      try {
        if (new URL(req.url, "http://localhost").pathname !== "/api/v1/messages/socket") { socket.destroy(); return; }
        if (!origins.includes(req.headers.origin)) { socket.destroy(); return; }
        const protocol = req.headers["sec-websocket-protocol"]?.split(",").map(x => x.trim()).find(x => /^alibaba-msg-[a-f0-9]{64}$/.test(x));
        if (!protocol) { socket.destroy(); return; }
        const key = hash(protocol.slice("alibaba-msg-".length));
        const ticket = tickets.get(key);
        tickets.delete(key);
        if (!ticket || ticket.expiresAt < Date.now()) { socket.destroy(); return; }
        const account = (await pool.query(`SELECT a.id FROM operational_accounts a JOIN operational_sessions s ON s.account_id=a.id
          WHERE a.id=$1 AND a.active=true AND s.token_hash=$2 AND s.expires_at>now()`, [ticket.accountId, ticket.tokenHash])).rows[0];
        if (!account) { socket.destroy(); return; }
        wss.handleUpgrade(req, socket, head, ws => {
          ws.accountId = account.id;
          ws.tokenHash = ticket.tokenHash;
          ws.lastPong = Date.now();
          ws.on("pong", () => { ws.lastPong = Date.now(); });
          ws.on("close", () => sockets.delete(ws));
          sockets.add(ws);
          ws.send(JSON.stringify({ type: "connected" }));
        });
      } catch { socket.destroy(); }
    });
  };
  const interval = setInterval(async () => {
    for (const [key, ticket] of tickets) if (ticket.expiresAt < Date.now()) tickets.delete(key);
    for (const ws of sockets) {
      if (Date.now() - ws.lastPong > 90_000) { ws.terminate(); continue; }
      try {
        const active = (await pool.query(`SELECT 1 FROM operational_accounts a JOIN operational_sessions s ON s.account_id=a.id
          WHERE a.id=$1 AND a.active=true AND s.token_hash=$2 AND s.expires_at>now()`, [ws.accountId, ws.tokenHash])).rowCount;
        if (!active) ws.terminate(); else ws.ping();
      } catch { ws.terminate(); }
    }
  }, 30_000);
  interval.unref();
  return { attach, issueTicket, publish, close: () => { clearInterval(interval); wss.close(); for (const ws of sockets) ws.terminate(); } };
}
