import amqp from "amqplib";
import { assertRabbitMQTopology } from "./rabbitmq.topology.ts";

export interface RabbitMQConsumerOptions {
  prefetch?: number;
}

export const connectRabbitMQConsumer = async (
  options: RabbitMQConsumerOptions = {},
) => {
  const rabbitmqUrl = process.env.RABBITMQ_URL;
  if (!rabbitmqUrl) {
    throw new Error("RABBITMQ_URL is not configured");
  }

  const prefetch = options.prefetch ?? 5;
  const connection = await amqp.connect(rabbitmqUrl);

  connection.on("error", (err) => {
    console.error("[RabbitMQ Consumer] Connection error:", err.message);
  });

  connection.on("close", () => {
    console.warn("[RabbitMQ Consumer] Connection closed");
  });

  // ConfirmChannel allows reliable broker-confirmed publishing to the DLQ
  const channel = await connection.createConfirmChannel();
  await assertRabbitMQTopology(channel);
  await channel.prefetch(prefetch);

  const close = async () => {
    try {
      await channel.close();
    } finally {
      await connection.close();
    }
  };

  return { connection, channel, close };
};