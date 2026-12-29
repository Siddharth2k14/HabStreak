import type { ConfirmChannel, ConsumeMessage, Message } from "amqplib";
import {
  EMAIL_VERIFICATION_QUEUE,
  DEAD_LETTER_EXCHANGE,
  EMAIL_VERIFICATION_DEAD_ROUTING_KEY
} from "../messaging/rabbitmq.topology.ts";
import {
  AUTH_VERIFICATION_EMAIL_REQUESTED,
  type OutboxEventMessage
} from "../messaging/event.ts";
import prisma from "../config/prisma.ts";
import { sendVerificationEmail } from "../services/email.service.ts";
import { connectRabbitMQConsumer } from "../messaging/rabbitmq.consumer.ts";
import { hashVerificationToken } from "../utils/token.utils.ts";

const MAX_RETRIES = 3;
const SHUTDOWN_TIMEOUT_MS = 15_000;

// interface VerificationEmailPayload {
//   email: string;
//   name: string;
//   token: string;
// }

// interface VerificationEmailEvent {
//   eventId: string;
//   eventType: "AUTH_VERIFICATION_EMAIL_REQUESTED";
//   payload: VerificationEmailPayload;
// }


const getMainQueueRejectedCount = (
  headers: Record<string, unknown> | undefined,
): number => {
  const deathHistory = headers?.["x-death"];

  if (!Array.isArray(deathHistory)) {
    return 0;
  }

  const mainQueueDeath = deathHistory.find(
    (entry: { queue?: string; reason?: string }) =>
      entry.queue === EMAIL_VERIFICATION_QUEUE &&
      entry.reason === "rejected",
  );

  return Number(mainQueueDeath?.count ?? 0);
};

const isValidEvent = (
  value: unknown,
): value is OutboxEventMessage => {
  if (typeof value !== "object" || value === null) {
    return false;
  }

  const event = value as Partial<OutboxEventMessage>;
  const payload = event.payload;

  return (
    typeof event.eventId === "string" &&
    event.eventId.trim().length > 0 &&
    event.eventType === AUTH_VERIFICATION_EMAIL_REQUESTED &&
    typeof payload === "object" &&
    payload !== null &&
    typeof payload?.email === "string" &&
    payload.email.includes("@") &&
    typeof payload?.name === "string" &&
    payload.name.trim().length > 0 &&
    typeof payload?.token === "string" &&
    payload.token.trim().length > 0
  );
};

const publishToDeadLetterQueue = async (
  channel: ConfirmChannel,
  message: ConsumeMessage,
  failureReason: string,
): Promise<void> => {
  const messageId = message.properties.messageId ?? `dlq-${Date.now()}`;

  await new Promise<void>((resolve, reject) => {
    let wasReturned = false;

    const onReturn = (returned: Message) => {
      if (returned.properties.messageId === messageId) {
        wasReturned = true;
      }
    };

    channel.on("return", onReturn);

    channel.publish(DEAD_LETTER_EXCHANGE, EMAIL_VERIFICATION_DEAD_ROUTING_KEY, message.content, {
      persistent: true,
      mandatory: true,
      contentType: message.properties.contentType ?? "application/json",
      messageId,
      type: message.properties.type,
      headers: {
        ...message.properties.headers,
        "x-habstreak-failure": failureReason,
        "x-habstreak-failed-at": new Date().toISOString(),
      },
    }, (publishError) => {
      channel.off("return", onReturn);

      if (publishError) {
        reject(publishError);
        return;
      }

      if (wasReturned) {
        reject(
          new Error(`DLQ message ${messageId} was returned unroutable by broker`),
        );
        return;
      }

      resolve();
    });
  });
};

const startEmailWorker = async (): Promise<void> => {
  const { channel, close } = await connectRabbitMQConsumer({ prefetch: 5 });

  let isShuttingDown = false;
  let inFlightCount = 0;
  let activeConsumerTag: string | null = null;
  let drainResolvers: Array<() => void> = [];

  const notifyIfDrained = () => {
    if (inFlightCount === 0 && drainResolvers.length > 0) {
      const resolvers = drainResolvers;
      drainResolvers = [];
      for (const resolve of resolvers) {
        resolve();
      }
    }
  };

  const handleMessage = async (message: ConsumeMessage | null): Promise<void> => {
    if (!message) return;

    inFlightCount++;
    const eventId = message.properties.messageId ?? "unknown";

    try {
      // 1. Parse and validate -> schema
      // Permanently invalid msg skip retries and go straight to DLQ.
      let parsed: unknown;
      try {
        parsed = JSON.parse(message.content.toString("utf-8"));
      } catch (error) {
        console.error(`[Email worker] Malformed JSON for message ${eventId}; moving directly to DLQ.`);

        await publishToDeadLetterQueue(channel, message, "MALFORMED_JSON");
        channel.ack(message);
        return;
      }

      if (!isValidEvent(parsed)) {
        console.error(
          `[Email Worker] Invalid event structure for message ${eventId}; moving directly to DLQ.`,
        );
        await publishToDeadLetterQueue(
          channel,
          message,
          "INVALID_VERIFICATION_EMAIL_EVENT",
        );
        channel.ack(message);
        return;
      }

      const resolvedEventId = parsed.eventId || eventId;

      // 2. Check the user and send the email. Any failure here (database or
      // SMTP) goes through the same retry counting below.
      try {
        const user = await prisma.user.findUnique({
          where: { email: parsed.payload.email },
          select: {
            isVerified: true,
            verificationToken: true,
            verificationExpires: true,
          },
        });

        if (!user) {
          console.warn(`[Email Worker] Skipping event ${resolvedEventId}: user record not found.`);
          channel.ack(message);
          return;
        }

        if (user.isVerified) {
          console.log(`[Email Worker] Skipping event ${resolvedEventId}: user already verified.`);
          channel.ack(message);
          return;
        }

        // Skip events whose token was replaced by a newer one (e.g. a resend)
        if (user.verificationToken !== hashVerificationToken(parsed.payload.token)) {
          console.log(`[Email Worker] Skipping event ${resolvedEventId}: token superseded.`);
          channel.ack(message);
          return;
        }

        if (!user.verificationExpires || user.verificationExpires < new Date()) {
          console.log(`[Email Worker] Skipping event ${resolvedEventId}: token expired.`);
          channel.ack(message);
          return;
        }

        await sendVerificationEmail({
          email: parsed.payload.email,
          name: parsed.payload.name,
          token: parsed.payload.token,
        });

        channel.ack(message);
        console.log(`[Email Worker] Email sent for event: ${resolvedEventId}`);
      } catch (deliveryError) {
        const errorMessage =
          deliveryError instanceof Error
            ? deliveryError.message
            : "Unknown email processing error";

        const rejectedCount = getMainQueueRejectedCount(
          message.properties.headers,
        );

        console.error(
          `[Email Worker] Email processing failed for ${resolvedEventId} (attempt ${rejectedCount + 1}/${MAX_RETRIES + 1}):`,
          errorMessage,
        );

        if (rejectedCount >= MAX_RETRIES) {
          await publishToDeadLetterQueue(
            channel,
            message,
            `MAX_RETRIES_EXCEEDED: ${errorMessage}`,
          );
          channel.ack(message);
          console.error(
            `[Email Worker] Event ${resolvedEventId} moved to DLQ after ${MAX_RETRIES} retries.`,
          );
          return;
        }

        // NACK without requeue: RabbitMQ dead-letters to habstreak.retry (5s TTL)
        channel.nack(message, false, false);
      }
    } catch (fatalError) {
      console.error(`[Email Worker] Critical failure handling ${eventId}; requeuing message:`,
        fatalError instanceof Error ? fatalError.message : fatalError
      );
      await new Promise((resolve) => setTimeout(resolve, 5000));
      channel.nack(message, false, true);
    } finally {
      inFlightCount--;
      notifyIfDrained();
    }
  };

  const { consumerTag } = await channel.consume(EMAIL_VERIFICATION_QUEUE, (message) => {
    void handleMessage(message);
  }, {
    noAck: false
  });

  activeConsumerTag = consumerTag;

  console.log(
    `[Email Worker] Connected and listening on "${EMAIL_VERIFICATION_QUEUE}" (prefetch=5).`,
  );

  const shutdown = async (signal: string) => {
    if (isShuttingDown) {
      return;
    }
    isShuttingDown = true;
    console.log(`[Email Worker] Received ${signal}. Stopping email worker...`);

    try {
      if (activeConsumerTag) {
        await channel.cancel(activeConsumerTag);
      }

      if (inFlightCount > 0) {
        console.log(`[Email Worker] Draining ${inFlightCount} in-flight message...`);
        await Promise.race([
          new Promise<void>((resolve) => {
            drainResolvers.push(resolve);
          }),
          new Promise<void>((resolve) => {
            setTimeout(resolve, SHUTDOWN_TIMEOUT_MS)
          }),
        ]);
      }

      await close();
      await prisma.$disconnect();
      console.log("[Email Worker] Shutdown complete");
      process.exit(0);
    } catch (shutdownError) {
      console.error("[Email Worker] Error during shutdown:", shutdownError);
      process.exit(1);
    }
  };

  process.once("SIGINT", () => void shutdown("SIGINT"));
  process.once("SIGTERM", () => void shutdown("SIGTERM"));
};

startEmailWorker().catch((error) => {
  console.error("Email worker failed to start:", error);
  process.exitCode = 1;
});