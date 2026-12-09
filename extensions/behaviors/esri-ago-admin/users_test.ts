import {
  assertEquals,
  assertRejects,
  assertStringIncludes,
} from "jsr:@std/assert@1.0.14";
import { behavior } from "./users.ts";

interface WrittenResource {
  specName: string;
  name: string;
  data: Record<string, unknown>;
}

function createTestContext(
  overrides: Partial<{
    portalUrl: string;
    clientId: string;
    clientSecret: string;
    portalId: string;
    tokenUrl: string;
  }> = {},
) {
  const written: WrittenResource[] = [];
  const logs: Array<{ msg: string; props?: Record<string, unknown> }> = [];
  const globalArgs = behavior.globalArguments.parse({
    portalUrl: overrides.portalUrl ?? "https://example.maps.arcgis.com",
    clientId: overrides.clientId ?? "test-client-id",
    clientSecret: overrides.clientSecret ?? "test-client-secret",
    ...(overrides.portalId ? { portalId: overrides.portalId } : {}),
    ...(overrides.tokenUrl ? { tokenUrl: overrides.tokenUrl } : {}),
  });

  const context = {
    globalArgs,
    logger: {
      info: (msg: string, props?: Record<string, unknown>) => {
        logs.push({ msg, props });
      },
    },
    writeResource: (
      specName: string,
      name: string,
      data: Record<string, unknown>,
    ) => {
      written.push({ specName, name, data });
      return Promise.resolve({ name });
    },
  };

  return { context, written, logs };
}

async function withMockedFetch(
  handler: (input: string | URL | Request, init?: RequestInit) => Response,
  fn: () => Promise<void>,
): Promise<void> {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (input: string | URL | Request, init?: RequestInit) =>
    Promise.resolve(handler(input, init));
  try {
    await fn();
  } finally {
    globalThis.fetch = originalFetch;
  }
}

function readFormBody(init?: RequestInit): URLSearchParams {
  if (init?.body instanceof URLSearchParams) {
    return init.body;
  }
  return new URLSearchParams(String(init?.body ?? ""));
}

function makeSampleUser(overrides: Record<string, unknown> = {}) {
  return {
    id: "user-001",
    username: "jdoe_example",
    fullName: "Jane Doe",
    firstName: "Jane",
    lastName: "Doe",
    email: "jdoe@example.org",
    emailStatus: "verified",
    idpUsername: "jdoe@example.org",
    provider: "enterprise",
    role: "org_user",
    roleId: null,
    level: "2",
    userType: "arcgisonly",
    userLicenseTypeId: "creatorUT",
    access: "org",
    disabled: false,
    mfaEnabled: false,
    lastLogin: Date.parse("2024-06-01T12:00:00.000Z"),
    created: Date.parse("2022-01-15T00:00:00.000Z"),
    modified: Date.parse("2025-01-10T00:00:00.000Z"),
    assignedCredits: 500,
    availableCredits: 450,
    storageUsage: 1024,
    storageQuota: 2147483648,
    categories: ["/Categories/Research"],
    tags: ["gis"],
    ...overrides,
  };
}

Deno.test("globalArguments rejects non-HTTPS portalUrl", () => {
  const result = behavior.globalArguments.safeParse({
    portalUrl: "http://example.maps.arcgis.com",
    clientId: "test-id",
    clientSecret: "test-secret",
  });
  assertEquals(result.success, false);
});

Deno.test("globalArguments rejects non-HTTPS tokenUrl", () => {
  const result = behavior.globalArguments.safeParse({
    portalUrl: "https://example.maps.arcgis.com",
    clientId: "test-id",
    clientSecret: "test-secret",
    tokenUrl: "http://www.arcgis.com/sharing/rest/oauth2/token",
  });
  assertEquals(result.success, false);
});

Deno.test("list_users rejects inactiveDays and lastLoginBefore together", () => {
  const result = behavior.methods.list_users.arguments.safeParse({
    inactiveDays: 180,
    lastLoginBefore: "2026-01-01",
  });
  assertEquals(result.success, false);
});

Deno.test(
  "list_users resolves portalId, paginates, and filters inactive users",
  async () => {
    const { context, written, logs } = createTestContext();
    const calls: Array<{ url: string; params: URLSearchParams }> = [];
    const recentMs = Date.now() - 5 * 86_400_000;
    const staleMs = Date.now() - 400 * 86_400_000;

    await withMockedFetch(
      (input, init) => {
        const url = String(input);
        const params = readFormBody(init);
        calls.push({ url, params });

        if (url.endsWith("/oauth2/token")) {
          return new Response(
            JSON.stringify({
              access_token: "mock-app-token",
              expires_in: 7200,
            }),
            { status: 200 },
          );
        }

        if (url.endsWith("/portals/self")) {
          return new Response(
            JSON.stringify({
              id: "EXAMPLEORGID0001",
              name: "Example University",
            }),
            { status: 200 },
          );
        }

        if (url.endsWith("/portals/EXAMPLEORGID0001/users")) {
          const start = Number(params.get("start") ?? "1");
          if (start === 1) {
            return new Response(
              JSON.stringify({
                total: 4,
                start: 1,
                num: 2,
                nextStart: 3,
                users: [
                  makeSampleUser({
                    id: "u1",
                    username: "stale_active",
                    lastLogin: staleMs,
                    disabled: false,
                  }),
                  makeSampleUser({
                    id: "u2",
                    username: "stale_disabled",
                    lastLogin: staleMs,
                    disabled: true,
                  }),
                ],
              }),
              { status: 200 },
            );
          }
          return new Response(
            JSON.stringify({
              total: 4,
              start: 3,
              num: 2,
              nextStart: -1,
              users: [
                makeSampleUser({
                  id: "u3",
                  username: "never_logged_in",
                  lastLogin: -1,
                  disabled: false,
                }),
                makeSampleUser({
                  id: "u4",
                  username: "recent_active",
                  lastLogin: recentMs,
                  disabled: false,
                }),
              ],
            }),
            { status: 200 },
          );
        }

        return new Response("Not found", { status: 404 });
      },
      async () => {
        const args = behavior.methods.list_users.arguments.parse({
          pageSize: 2,
          inactiveDays: 180,
          includeDisabled: false,
          includeNeverLoggedIn: true,
        });
        const res = await behavior.methods.list_users.execute(args, context);
        assertEquals(res.dataHandles.length, 1);
      },
    );

    assertEquals(calls.length, 4);
    assertEquals(calls[0].params.get("grant_type"), "client_credentials");
    assertEquals(calls[0].params.get("client_id"), "test-client-id");
    assertEquals(calls[0].params.get("client_secret"), "test-client-secret");
    assertEquals(calls[1].params.get("token"), "mock-app-token");
    assertEquals(calls[2].params.get("start"), "1");
    assertEquals(calls[3].params.get("start"), "3");

    // Verify no secret or token leaked into log output.
    const serializedLogs = JSON.stringify(logs);
    assertEquals(serializedLogs.includes("test-client-secret"), false);
    assertEquals(serializedLogs.includes("mock-app-token"), false);

    assertEquals(written.length, 1);
    assertEquals(written[0].specName, "user_list");
    assertEquals(written[0].name, "users-inactive-180d-active-only");

    const payload = behavior.resources.user_list.schema.parse(written[0].data);
    assertEquals(payload.portalId, "EXAMPLEORGID0001");
    assertEquals(payload.portalName, "Example University");
    assertEquals(payload.pagesFetched, 2);
    assertEquals(payload.totalInPortal, 4);
    assertEquals(payload.fetchedCount, 4);
    assertEquals(payload.count, 2);
    assertEquals(payload.truncated, false);
    assertEquals(
      payload.users.map((u) => u.username),
      ["stale_active", "never_logged_in"],
    );
    assertEquals(payload.users[0].neverLoggedIn, false);
    assertEquals(payload.users[1].neverLoggedIn, true);
    assertEquals(payload.users[1].lastLogin, null);
    assertEquals(payload.users[1].lastLoginIso, null);
    assertEquals(payload.users[1].daysSinceLastLogin, null);
  },
);

Deno.test(
  "list_users sets truncated=true when fetchAll is false and more pages exist",
  async () => {
    const { context, written } = createTestContext({
      portalId: "EXAMPLEORGID0001",
    });

    await withMockedFetch(
      (input) => {
        const url = String(input);
        if (url.endsWith("/oauth2/token")) {
          return new Response(
            JSON.stringify({ access_token: "mock-token", expires_in: 3600 }),
            { status: 200 },
          );
        }
        return new Response(
          JSON.stringify({
            total: 250,
            start: 1,
            num: 1,
            nextStart: 2,
            users: [makeSampleUser()],
          }),
          { status: 200 },
        );
      },
      async () => {
        const args = behavior.methods.list_users.arguments.parse({
          pageSize: 1,
          fetchAll: false,
          instanceName: "custom-sample",
        });
        await behavior.methods.list_users.execute(args, context);
      },
    );

    assertEquals(written.length, 1);
    assertEquals(written[0].name, "custom-sample");
    const payload = behavior.resources.user_list.schema.parse(written[0].data);
    assertEquals(payload.truncated, true);
    assertEquals(payload.pagesFetched, 1);
    assertEquals(payload.totalInPortal, 250);
    assertEquals(payload.count, 1);
  },
);

Deno.test(
  "list_users filters by lastLoginBefore and can exclude never-logged-in users",
  async () => {
    const { context, written } = createTestContext({
      portalId: "EXAMPLEORGID0001",
    });

    await withMockedFetch(
      (input) => {
        const url = String(input);
        if (url.endsWith("/oauth2/token")) {
          return new Response(
            JSON.stringify({ access_token: "mock-token", expires_in: 3600 }),
            { status: 200 },
          );
        }
        return new Response(
          JSON.stringify({
            total: 3,
            start: 1,
            num: 100,
            nextStart: -1,
            users: [
              makeSampleUser({
                username: "before_cutoff",
                lastLogin: Date.parse("2025-12-31T23:59:59.000Z"),
              }),
              makeSampleUser({
                username: "after_cutoff",
                lastLogin: Date.parse("2026-02-01T00:00:00.000Z"),
              }),
              makeSampleUser({
                username: "never_signed_in",
                lastLogin: -1,
              }),
            ],
          }),
          { status: 200 },
        );
      },
      async () => {
        const args = behavior.methods.list_users.arguments.parse({
          lastLoginBefore: "2026-01-01",
          includeNeverLoggedIn: false,
        });
        await behavior.methods.list_users.execute(args, context);
      },
    );

    const payload = behavior.resources.user_list.schema.parse(written[0].data);
    assertEquals(payload.count, 1);
    assertEquals(payload.users[0].username, "before_cutoff");
    assertEquals(payload.cutoffIso, "2026-01-01T00:00:00.000Z");
  },
);

Deno.test(
  "list_users surfaces in-body ArcGIS 403 error cleanly without writing",
  async () => {
    const { context, written } = createTestContext({
      portalId: "EXAMPLEORGID0001",
    });

    await withMockedFetch(
      (input) => {
        const url = String(input);
        if (url.endsWith("/oauth2/token")) {
          return new Response(
            JSON.stringify({ access_token: "mock-token", expires_in: 3600 }),
            { status: 200 },
          );
        }
        return new Response(
          JSON.stringify({
            error: {
              code: 403,
              message: "You do not have permissions to access this resource.",
              details: [],
            },
          }),
          { status: 200 },
        );
      },
      async () => {
        const args = behavior.methods.list_users.arguments.parse({});
        const err = await assertRejects(
          () => behavior.methods.list_users.execute(args, context),
          Error,
        );
        assertStringIncludes(err.message, "unauthorized (ArcGIS code 403)");
        assertStringIncludes(err.message, "portal:admin:viewUsers");
      },
    );

    assertEquals(written.length, 0);
  },
);

Deno.test("list_users surfaces OAuth 401 failure without writing", async () => {
  const { context, written } = createTestContext();

  await withMockedFetch(
    () => new Response("Invalid client_credentials", { status: 401 }),
    async () => {
      const args = behavior.methods.list_users.arguments.parse({});
      await assertRejects(
        () => behavior.methods.list_users.execute(args, context),
        Error,
        "unauthorized (HTTP 401)",
      );
    },
  );

  assertEquals(written.length, 0);
});

Deno.test(
  "list_users trims padded OAuth credentials and rejects invalid calendar dates",
  async () => {
    const { context, written } = createTestContext({
      clientId: "  test-client-id  ",
      clientSecret: "test-client-secret \n",
      portalId: "EXAMPLEORGID0001",
    });
    let capturedId = "";
    let capturedSecret = "";
    let fetchCalls = 0;

    await withMockedFetch(
      (input, init) => {
        fetchCalls += 1;
        const url = String(input);
        const params = readFormBody(init);
        if (url.endsWith("/oauth2/token")) {
          capturedId = params.get("client_id") ?? "";
          capturedSecret = params.get("client_secret") ?? "";
          return new Response(
            JSON.stringify({ access_token: "mock-token", expires_in: 3600 }),
            { status: 200 },
          );
        }
        return new Response(
          JSON.stringify({
            total: 0,
            start: 1,
            num: 100,
            nextStart: -1,
            users: [],
          }),
          { status: 200 },
        );
      },
      async () => {
        const invalidDateArgs = behavior.methods.list_users.arguments.parse({
          lastLoginBefore: "2026-02-30",
        });
        await assertRejects(
          () => behavior.methods.list_users.execute(invalidDateArgs, context),
          Error,
          "Invalid lastLoginBefore calendar date",
        );
        assertEquals(fetchCalls, 0);

        const validArgs = behavior.methods.list_users.arguments.parse({});
        await behavior.methods.list_users.execute(validArgs, context);
      },
    );

    assertEquals(capturedId, "test-client-id");
    assertEquals(capturedSecret, "test-client-secret");
    assertEquals(written.length, 1);
  },
);
