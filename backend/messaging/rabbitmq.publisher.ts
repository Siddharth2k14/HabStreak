import amqp from "amqplib";
import { assertRabbitMQTopology } from "./rabbitmq.topology.ts";

export const connectRabbitMQPublisher = async () => {
    const rabbitmqUrl = process.env.RABBITMQ_URL;
    if (!rabbitmqUrl) {
        throw new Error("RABBITMQ_URL is not configured");
    }

    const connection = await amqp.connect(rabbitmqUrl);

    connection.on("error", (error) => {
        console.error("RabbitMQ Publisher connection error:", error.message);
    });

    connection.on("close", () => {
        console.warn("[RabbitMQ Publisher] Connection closed");
    });

    const channel = await connection.createConfirmChannel();
    await assertRabbitMQTopology(channel);

    const close = async () => {
        try { 
            await channel.close();
        } finally {
            await connection.close();
        }
    };

    return { connection, channel, close };
}