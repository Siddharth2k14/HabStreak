import { beforeEach, describe, expect, it, vi } from "vitest";

const {
  findUnique,
  findFirst,
  userCreate,
  userUpdate,
  outboxEventCreate,
  bcryptHash,
  sessionCreate,
  refreshTokenCreate,
  transaction,
  accessToken,
  refreshToken,
} = vi.hoisted(() => ({
  findUnique: vi.fn(),
  findFirst: vi.fn(),
  userCreate: vi.fn(),
  userUpdate: vi.fn(),
  outboxEventCreate: vi.fn(),
  bcryptHash: vi.fn(),
  sessionCreate: vi.fn(),
  refreshTokenCreate: vi.fn(),
  transaction: vi.fn(),
  accessToken: vi.fn(() => "access-token"),
  refreshToken: vi.fn(() => "refresh-token"),
}));

vi.mock("../config/prisma.ts", () => ({
  default: {
    user: { findUnique, findFirst, create: userCreate, update: userUpdate },
    outboxEvent: { create: outboxEventCreate },
    session: { create: sessionCreate, findFirst: vi.fn(), deleteMany: vi.fn() },
    refreshToken: { create: refreshTokenCreate, findUnique: vi.fn(), delete: vi.fn(), deleteMany: vi.fn() },
    blacklistedToken: { findUnique: vi.fn() },
    $transaction: transaction,
  },
}));
vi.mock("bcrypt", () => ({ default: { hash: bcryptHash, compare: vi.fn() } }));
vi.mock("../utils/jwt.ts", () => ({
  generateAccessToken: accessToken,
  generateRefreshToken: refreshToken,
  verifyRefreshToken: vi.fn(),
}));
vi.mock("../utils/token.utils.ts", () => ({
  generateVerificationToken: vi.fn(() => "verification-token"),
  hashVerificationToken: vi.fn(() => "hashed-token"),
}));
vi.mock("../utils/authCookie.ts", () => ({
  clearRefreshTokenCookie: vi.fn(),
  setRefreshTokenCookie: vi.fn(),
}));

import {
  getCurrentUser,
  loginUser,
  registerUser,
  resendVerificationEmail,
  verifyEmail,
} from "./auth.controller.ts";

describe("auth controllers", () => {
  beforeEach(() => vi.clearAllMocks());

  it("returns the authenticated user's public account information", async () => {
    const response = { status: vi.fn(), json: vi.fn() };
    response.status.mockReturnValue(response);

    await getCurrentUser(
      { user: { id: "user-1", username: "Taylor", email: "taylor@example.test" } } as never,
      response as never,
      vi.fn(),
    );

    expect(response.status).toHaveBeenCalledWith(200);
    expect(response.json).toHaveBeenCalledWith({
      success: true,
      user: { id: "user-1", username: "Taylor", email: "taylor@example.test" },
    });
  });

  it("forwards an unauthorized error when login cannot find the account", async () => {
    findUnique.mockResolvedValue(null);
    const next = vi.fn();

    await loginUser({ body: { email: "missing@example.test", password: "password123" } } as never, {} as never, next);

    expect(next).toHaveBeenCalledWith(expect.objectContaining({
      statusCode: 401,
      message: "User not found.",
    }));
  });

  it("creates the account and outbox verification event transactionally", async () => {
    const user = {
      id: "user-1",
      username: "Taylor",
      email: "taylor@example.test",
      createdAt: new Date(),
      updatedAt: new Date(),
    };
    bcryptHash.mockResolvedValue("hashed-password");
    userCreate.mockResolvedValue(user);
    outboxEventCreate.mockResolvedValue({ id: "evt-1" });
    transaction.mockImplementation(
      async (
        operation: (tx: {
          user: { create: typeof userCreate };
          outboxEvent: { create: typeof outboxEventCreate };
        }) => Promise<unknown>,
      ) => operation({ user: { create: userCreate }, outboxEvent: { create: outboxEventCreate } }),
    );
    const response = { status: vi.fn(), json: vi.fn() };
    response.status.mockReturnValue(response);

    await registerUser({
      body: {
        username: user.username,
        email: user.email,
        password: "password123",
        confirmPassword: "password123",
      },
    } as never, response as never, vi.fn());

    expect(transaction).toHaveBeenCalledOnce();
    expect(userCreate).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({
        verificationToken: "hashed-token",
      }),
    }));
    expect(outboxEventCreate).toHaveBeenCalledWith({
      data: {
        eventType: "AUTH_VERIFICATION_EMAIL_REQUESTED",
        payload: {
          email: user.email,
          name: user.username,
          token: "verification-token",
        },
      },
    });
    expect(response.status).toHaveBeenCalledWith(201);
  });

  it("resends verification email via a transactional outbox event", async () => {
    const user = {
      id: "user-1",
      username: "Taylor",
      email: "taylor@example.test",
      isVerified: false,
      isActive: true,
    };
    findUnique.mockResolvedValue(user);
    userUpdate.mockResolvedValue(user);
    outboxEventCreate.mockResolvedValue({ id: "evt-2" });
    transaction.mockImplementation(
      async (
        operation: (tx: {
          user: { update: typeof userUpdate };
          outboxEvent: { create: typeof outboxEventCreate };
        }) => Promise<unknown>,
      ) => operation({ user: { update: userUpdate }, outboxEvent: { create: outboxEventCreate } }),
    );
    const response = { status: vi.fn(), json: vi.fn() };
    response.status.mockReturnValue(response);

    await resendVerificationEmail({
      body: { email: user.email },
    } as never, response as never, vi.fn());

    expect(transaction).toHaveBeenCalledOnce();
    expect(userUpdate).toHaveBeenCalledWith(expect.objectContaining({
      where: { id: user.id },
      data: expect.objectContaining({
        verificationToken: "hashed-token",
      }),
    }));
    expect(outboxEventCreate).toHaveBeenCalledWith({
      data: {
        eventType: "AUTH_VERIFICATION_EMAIL_REQUESTED",
        payload: {
          email: user.email,
          name: user.username,
          token: "verification-token",
        },
      },
    });
    expect(response.status).toHaveBeenCalledWith(200);
  });

  it("verifies email strictly using the hashed verification token", async () => {
    findFirst.mockResolvedValue({
      id: "user-1",
      isVerified: false,
      verificationExpires: new Date(Date.now() + 60_000),
    });
    userUpdate.mockResolvedValue({ id: "user-1", isVerified: true });
    const response = { redirect: vi.fn() };

    await verifyEmail(
      { params: { token: "raw-token" } } as never,
      response as never,
      vi.fn(),
    );

    expect(findFirst).toHaveBeenCalledWith({
      where: { verificationToken: "hashed-token" },
    });
    expect(userUpdate).toHaveBeenCalledWith({
      where: { id: "user-1" },
      data: {
        isVerified: true,
        verificationToken: null,
        verificationExpires: null,
      },
    });
    expect(response.redirect).toHaveBeenCalledOnce();
  });
});
