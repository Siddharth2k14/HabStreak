import prisma from "../config/prisma.ts";
import { connectRabbitMQPublisher } from "./rabbitmq.publisher.ts";
import {
  EVENTS_EXCHANGE,
  EMAIL_VERIFICATION_ROUTING_KEY,
} from "./rabbitmq.topology.ts";
import {
  AUTH_VERIFICATION_EMAIL_REQUESTED,
  type OutboxEventMessage,
  type VerificationEmailRequestedPayload,
} from "./event.ts";

interface ClaimedOutboxEvent {
  id: string;
  eventType: string;
  payload: VerificationEmailRequestedPayload;
  attempts: number;
}

const BATCH_SIZE = 20;
const MAX_PUBLISH_ATTEMPTS = 5;
const STALE_LOCK_MINUTES = 5;

const releaseClaimedEvents = async (
  ids: string[],
  reason: string,
): Promise<void> => {
  await prisma.$executeRaw`
    UPDATE "outbox_events"
    SET
      status = 'PENDING',
      "lockedAt" = NULL,
      attempts = GREATEST(attempts - 1, 0),
      "availableAt" = NOW() + INTERVAL '30 seconds',
      "lastError" = ${reason.slice(0, 1000)},
      "updatedAt" = NOW()
    WHERE id = ANY(${ids}::text[])
      AND status = 'PROCESSING';
  `;
};

const recoverStaleProcessingEvents = async (): Promise<number> => {
  const result = await prisma.$executeRaw`
    UPDATE "outbox_events"
    SET
      status = 'PENDING',
      "lockedAt" = NULL,
      "lastError" = 'Recovered stale PROCESSING lock',
      "updatedAt" = NOW()
    WHERE status = 'PROCESSING'
      AND "lockedAt" < NOW() - (${STALE_LOCK_MINUTES} * INTERVAL '1 minute');
  `;
  return Number(result);
};

const claimPendingEvents = async (): Promise<ClaimedOutboxEvent[]> => {
  return prisma.$transaction(async (tx) => {
    return tx.$queryRaw<ClaimedOutboxEvent[]>`
      WITH candidates AS (
        SELECT id
        FROM "outbox_events"
        WHERE status = 'PENDING'
          AND "availableAt" <= NOW()
        ORDER BY "createdAt" ASC
        FOR UPDATE SKIP LOCKED
        LIMIT ${BATCH_SIZE}
      )
      UPDATE "outbox_events" AS event
      SET
        status = 'PROCESSING',
        "lockedAt" = NOW(),
        attempts = event.attempts + 1,
        "updatedAt" = NOW()
      FROM candidates
      WHERE event.id = candidates.id
      RETURNING
        event.id,
        event."eventType",
        event.payload,
        event.attempts;
    `;
  });
};

export const publishOutboxBatch = async (): Promise<number> => {
  const recovered = await recoverStaleProcessingEvents();
  if (recovered > 0) {
    console.warn(`[Outbox] Recovered ${recovered} stale PROCESSING event(s).`);
  }

  const events = await claimPendingEvents();

  if (events.length === 0) {
    console.log("[Outbox] No pending outbox events.");
    return 0;
  }

  let rabbit: Awaited<ReturnType<typeof connectRabbitMQPublisher>>;
  try {
    rabbit = await connectRabbitMQPublisher();
  } catch (error) {
    await releaseClaimedEvents(
      events.map((event) => event.id),
      error instanceof Error ? error.message : "RabbitMQ connection failed",
    );
    throw error; // the poller backs off and retries
  }

  const { channel, close } = rabbit;
  const returnedMessageIds = new Set<string>();

  channel.on("return", (message) => {
    const messageId = message.properties.messageId;
    if (messageId) {
      returnedMessageIds.add(messageId);
    }
  });

  try {
    for (const event of events) {
      try {
        if (event.eventType !== AUTH_VERIFICATION_EMAIL_REQUESTED) {
          await prisma.$executeRaw`
            UPDATE "outbox_events"
            SET
              status = 'FAILED',
              "lockedAt" = NULL,
              "lastError" = ${`Unsupported event type: ${event.eventType}`},
              "updatedAt" = NOW()
            WHERE id = ${event.id};
          `;
          continue;
        }

        const outboundMessage: OutboxEventMessage = {
          eventId: event.id,
          eventType: AUTH_VERIFICATION_EMAIL_REQUESTED,
          payload: event.payload,
        };

        await new Promise<void>((resolve, reject) => {
          channel.publish(
            EVENTS_EXCHANGE,
            EMAIL_VERIFICATION_ROUTING_KEY,
            Buffer.from(JSON.stringify(outboundMessage)),
            {
              persistent: true,
              mandatory: true,
              contentType: "application/json",
              messageId: event.id,
              type: event.eventType,
            },
            (error) => {
              if (error) {
                reject(error);
                return;
              }
              resolve();
            },
          );
        });

        await new Promise((resolve) => setTimeout(resolve, 0));

        if (returnedMessageIds.has(event.id)) {
          throw new Error(`Message ${event.id} was returned as unroutable.`);
        }

        await prisma.$executeRaw`
          UPDATE "outbox_events"
          SET
            status = 'PUBLISHED',
            "publishedAt" = NOW(),
            "lockedAt" = NULL,
            "lastError" = NULL,
            payload = '{}'::jsonb,
            "updatedAt" = NOW()
          WHERE id = ${event.id};
        `;

        console.log(`[Outbox] Published outbox event: ${event.id}`);
      } catch (error) {
        const message =
          error instanceof Error ? error.message : "Unknown publication error";
        const isExhausted = event.attempts >= MAX_PUBLISH_ATTEMPTS;
        const backoffSeconds = Math.min(30 * event.attempts, 300);

        if (isExhausted) {
          await prisma.$executeRaw`
            UPDATE "outbox_events"
            SET
              status = 'FAILED',
              "lockedAt" = NULL,
              "lastError" = ${message.slice(0, 1000)},
              "updatedAt" = NOW()
            WHERE id = ${event.id};
          `;
        } else {
          await prisma.$executeRaw`
            UPDATE "outbox_events"
            SET
              status = 'PENDING',
              "lockedAt" = NULL,
              "availableAt" = NOW() + (${backoffSeconds} * INTERVAL '1 second'),
              "lastError" = ${message.slice(0, 1000)},
              "updatedAt" = NOW()
            WHERE id = ${event.id};
          `;
        }

        console.error(
          `[Outbox] Failed to publish event ${event.id} (attempt ${event.attempts}/${MAX_PUBLISH_ATTEMPTS}):`,
          message,
        );
      }
    }
  } finally {
    await close();
  }

  return events.length;
};