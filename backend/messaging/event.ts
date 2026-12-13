export const AUTH_VERIFICATION_EMAIL_REQUESTED =
  "AUTH_VERIFICATION_EMAIL_REQUESTED" as const;

export interface VerificationEmailRequestedPayload {
  email: string;
  name: string;
  token: string;
}

export interface OutboxEventMessage {
  eventId: string;
  eventType: typeof AUTH_VERIFICATION_EMAIL_REQUESTED;
  payload: VerificationEmailRequestedPayload;
}
