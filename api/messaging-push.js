import { sendNotification, setVapidDetails } from "web-push";
import { createHash } from "node:crypto";

const endpointHash = endpoint => createHash("sha256").update(endpoint).digest("hex");
const permittedHost = host => host === "fcm.googleapis.com" || host === "web.push.apple.com"
  || host === "updates.push.services.mozilla.com" || host.endsWith(".notify.windows.com");
export const safePushEndpoint = endpoint => {
  try { const url = new URL(endpoint); return url.protocol === "https:" && !url.username && !url.password && !url.port && permittedHost(url.hostname); }
  catch { return false; }
};

export function createMessagingPush(pool, { publicKey, privateKey, subject }) {
  if (!publicKey || !privateKey || !subject) return { publicKey: null, send: async () => {} };
  setVapidDetails(subject, publicKey, privateKey);
  const send = async (accountId, conversationId) => {
    const subscriptions = (await pool.query("SELECT endpoint_hash,subscription FROM customer_message_push_subscriptions WHERE account_id=$1", [accountId])).rows;
    for (const row of subscriptions) {
      try {
        await sendNotification(row.subscription, JSON.stringify({ title: "Nytt meddelande", url: `/messages/${conversationId}` }), { TTL: 3600 });
      } catch (error) {
        if ([404, 410].includes(error.statusCode)) await pool.query("DELETE FROM customer_message_push_subscriptions WHERE account_id=$1 AND endpoint_hash=$2", [accountId, row.endpoint_hash]);
      }
    }
  };
  return { publicKey, send, endpointHash };
}
