import type { Bot, Platform, BotConnection, ConnectBot, Incoming } from "./types";
import type { ImStore } from "./store";
export type Connection = {
  bot: Bot;
  phase: "connecting" | "online" | "waiting";
  channel?: BotConnection;
  retryAt: number;
  deadline: number;
  message: string;
};

export function createBotConnections({
  connections,
  adapters,
  receive,
  store,
  now,
  stopped,
}: {
  connections: Map<Platform, Connection>;
  adapters: Record<Platform, ConnectBot>;
  receive: (bot: Bot, incoming: Incoming) => void;
  store: ImStore;
  now: () => number;
  stopped: () => boolean;
}) {
  const sending = new Set<string>();

  function connect(bot: Bot) {
    const connection: Connection = {
      bot,
      phase: "connecting",
      deadline: now() + 30_000,
      retryAt: 0,
      message: "",
    };
    connections.set(bot.platform, connection);
    void adapters[bot.platform](bot, (incoming) => {
      if (connections.get(bot.platform) === connection && connection.phase !== "waiting" && !stopped()) receive(bot, incoming);
    })
      .then((channel) => {
        if (connections.get(bot.platform) === connection && connection.phase === "connecting")
          connection.channel = channel;
        else channel.close();
      })
      .catch(() => wait(connection, "连接失败。请核对应用凭据、机器人权限和网络。"));
  }

  function wait(connection: Connection, message: string) {
    if (connections.get(connection.bot.platform) !== connection) return;
    connection.channel?.close();
    connection.channel = undefined;
    connection.phase = "waiting";
    connection.message = message;
    connection.retryAt = now() + 15_000;
  }

  async function deliver(connection: Connection, channel: BotConnection) {
    const generation = connection.bot.generation;
    if (sending.has(generation)) return;
    const delivery = store.nextDelivery(generation, now());
    if (!delivery) return;
    sending.add(generation);
    try {
      await channel.send(delivery, delivery.text, delivery.id, delivery.link ? JSON.parse(delivery.link) : undefined);
      if (!stopped()) store.delivered(delivery.id);
    } catch {
      if (!stopped()) store.retry(delivery, now());
      connection.message = "部分通知发送失败，正在重试。";
      return;
    } finally {
      sending.delete(generation);
    }
    connection.message = "";
  }

  return { connect, wait, deliver };
}
