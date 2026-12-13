import type { Channel } from "amqplib";

export const EVENTS_EXCHANGE = "habstreak.events";
export const RETRY_EXCHANGE = "habstreak.retry";
export const DEAD_LETTER_EXCHANGE = "habstreak.dead-letter";

export const EMAIL_VERIFICATION_QUEUE = "email.verification";
export const EMAIL_VERIFICATION_RETRY_QUEUE = "email.verification.retry";
export const EMAIL_VERIFICATION_DLQ = "email.verification.dlq";

export const EMAIL_VERIFICATION_ROUTING_KEY =
  "auth.email.verification.requested";
export const EMAIL_VERIFICATION_RETRY_ROUTING_KEY =
  "auth.email.verification.retry";
export const EMAIL_VERIFICATION_DEAD_ROUTING_KEY =
  "email.verification.dead";

export const RETRY_DELAY_MS = 5000;

export const assertRabbitMQTopology = async (
  channel: Channel,
): Promise<void> => {
  // Direct exchanges
  await channel.assertExchange(EVENTS_EXCHANGE, "direct", {
    durable: true,
  });
  await channel.assertExchange(RETRY_EXCHANGE, "direct", {
    durable: true,
  });
  await channel.assertExchange(DEAD_LETTER_EXCHANGE, "direct", {
    durable: true,
  });

  // Main queue -> dead-letters to retry exchange on NACK/reject
  await channel.assertQueue(EMAIL_VERIFICATION_QUEUE, {
    durable: true,
    arguments: {
      "x-dead-letter-exchange": RETRY_EXCHANGE,
      "x-dead-letter-routing-key": EMAIL_VERIFICATION_RETRY_ROUTING_KEY,
    },
  });

  // Retry queue -> holds message for TTL, then dead-letters back to main exchange
  await channel.assertQueue(EMAIL_VERIFICATION_RETRY_QUEUE, {
    durable: true,
    arguments: {
      "x-message-ttl": RETRY_DELAY_MS,
      "x-dead-letter-exchange": EVENTS_EXCHANGE,
      "x-dead-letter-routing-key": EMAIL_VERIFICATION_ROUTING_KEY,
    },
  });

  // Dead-letter queue for messages exceeding max retries or malformed payloads
  await channel.assertQueue(EMAIL_VERIFICATION_DLQ, {
    durable: true,
  });

  // Bindings
  await channel.bindQueue(
    EMAIL_VERIFICATION_QUEUE,
    EVENTS_EXCHANGE,
    EMAIL_VERIFICATION_ROUTING_KEY,
  );
  await channel.bindQueue(
    EMAIL_VERIFICATION_RETRY_QUEUE,
    RETRY_EXCHANGE,
    EMAIL_VERIFICATION_RETRY_ROUTING_KEY,
  );
  await channel.bindQueue(
    EMAIL_VERIFICATION_DLQ,
    DEAD_LETTER_EXCHANGE,
    EMAIL_VERIFICATION_DEAD_ROUTING_KEY,
  );
};