import {
  assertEquals,
  assertRejects,
  assertStringIncludes,
} from "jsr:@std/assert@1.0.14";
import { behavior } from "./academic_calendar.ts";

interface WrittenResource {
  specName: string;
  name: string;
  data: Record<string, unknown>;
}

function createTestContext(
  overrides: Partial<{
    apiKey: string;
    baseUrl: string;
    apiVersion: string;
  }> = {},
) {
  const written: WrittenResource[] = [];
  const logs: Array<{ msg: string; props?: Record<string, unknown> }> = [];
  const globalArgs = behavior.globalArguments.parse({
    apiKey: overrides.apiKey ?? "test-secret-api-key",
    ...(overrides.baseUrl ? { baseUrl: overrides.baseUrl } : {}),
    ...(overrides.apiVersion ? { apiVersion: overrides.apiVersion } : {}),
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

const SAMPLE_QUARTER = {
  quarter: "20264",
  qyy: "F26",
  name: "FALL 2026",
  category: "FALL",
  academicYear: "2026-2027",
  firstDayOfClasses: "2026-09-24T00:00:00",
  lastDayOfClasses: "2026-12-04T00:00:00",
  firstDayOfFinals: "2026-12-05T00:00:00",
  lastDayOfFinals: "2026-12-11T00:00:00",
  firstDayOfQuarter: "2026-09-20T00:00:00",
  lastDayOfSchedule: "2027-01-03T00:00:00",
  pass1Begin: "2026-05-11T09:00:00",
  pass2Begin: "2026-05-18T09:00:00",
  pass3Begin: "2026-09-08T09:00:00",
  feeDeadline: "2026-09-15T00:00:00",
  lastDayToAddUnderGrad: "2026-10-14T00:00:00",
  lastDayToAddGrad: "2026-12-04T00:00:00",
  lastDayThirdWeek: "2026-10-15T00:00:00",
};

const SAMPLE_SESSION = {
  quarter: "20263",
  sessionNumber: "00000A  ",
  firstDayOfClasses: "2026-06-22T00:00:00",
  firstDayOfFinals: "2026-08-01T00:00:00",
  lastDayOfClasses: "2026-07-31T00:00:00",
  lastDayOfFinals: "2026-08-01T00:00:00",
  lastDayToAddGrad: "2026-07-02T00:00:00",
  lastDayToAddUnderGrad: "2026-07-02T00:00:00",
  lastDayToCancel: "2026-06-28T00:00:00",
  lastDayToDropGrad: "2026-08-01T00:00:00",
  lastDayToDropUnderGrad: "2026-07-08T00:00:00",
};

Deno.test("globalArguments rejects non-HTTPS baseUrl", () => {
  const result = behavior.globalArguments.safeParse({
    apiKey: "test-key",
    baseUrl: "http://api.ucsb.edu/academics",
  });
  assertEquals(result.success, false);
});

Deno.test("get_current_quarter sends headers and writes valid resource", async () => {
  const { context, written, logs } = createTestContext();
  let capturedUrl = "";
  let capturedHeaders: Record<string, string> = {};

  await withMockedFetch(
    (input, init) => {
      capturedUrl = String(input);
      capturedHeaders = (init?.headers ?? {}) as Record<string, string>;
      return new Response(JSON.stringify(SAMPLE_QUARTER), { status: 200 });
    },
    async () => {
      const args = behavior.methods.get_current_quarter.arguments.parse({});
      const res = await behavior.methods.get_current_quarter.execute(
        args,
        context,
      );
      assertEquals(res.dataHandles.length, 1);
    },
  );

  assertEquals(
    capturedUrl,
    "https://api.ucsb.edu/academics/quartercalendar/v1/quarters/current" +
      "?type=firstdayofquarter",
  );
  assertEquals(capturedHeaders["ucsb-api-key"], "test-secret-api-key");
  assertEquals(capturedHeaders["ucsb-api-version"], "1.0");
  assertEquals(written.length, 1);
  assertEquals(written[0].specName, "current_quarter");
  assertEquals(written[0].name, "current-quarter");

  const parsed = behavior.resources.current_quarter.schema.parse(
    written[0].data,
  );
  assertEquals(parsed.quarter, "20264");
  assertEquals(parsed.name, "FALL 2026");
  assertEquals(parsed.searchType, "firstdayofquarter");

  // Confirm apiKey never appears in logs.
  for (const entry of logs) {
    assertEquals(JSON.stringify(entry).includes("test-secret-api-key"), false);
  }
});

Deno.test("list_quarters filters by quarter and date with distinct names", async () => {
  const { context, written } = createTestContext();
  const capturedUrls: string[] = [];

  await withMockedFetch(
    (input) => {
      capturedUrls.push(String(input));
      return new Response(JSON.stringify([SAMPLE_QUARTER]), { status: 200 });
    },
    async () => {
      await behavior.methods.list_quarters.execute(
        behavior.methods.list_quarters.arguments.parse({ quarter: "20264" }),
        context,
      );
      await behavior.methods.list_quarters.execute(
        behavior.methods.list_quarters.arguments.parse({
          date: "20261001",
          type: "lastdayoffinals",
        }),
        context,
      );
      await behavior.methods.list_quarters.execute(
        behavior.methods.list_quarters.arguments.parse({}),
        context,
      );
    },
  );

  assertEquals(
    capturedUrls[0],
    "https://api.ucsb.edu/academics/quartercalendar/v1/quarters?quarter=20264",
  );
  assertEquals(
    capturedUrls[1],
    "https://api.ucsb.edu/academics/quartercalendar/v1/quarters" +
      "?date=20261001&type=lastdayoffinals",
  );
  assertEquals(
    capturedUrls[2],
    "https://api.ucsb.edu/academics/quartercalendar/v1/quarters",
  );
  assertEquals(written.map((w) => w.name), [
    "quarters-20264",
    "quarters-date-20261001",
    "quarters",
  ]);
  for (const w of written) {
    const parsed = behavior.resources.quarter_list.schema.parse(w.data);
    assertEquals(parsed.count, 1);
  }
});

Deno.test("get_current_session handles empty array and single object", async () => {
  const { context, written } = createTestContext();

  await withMockedFetch(
    () => new Response(JSON.stringify([]), { status: 200 }),
    async () => {
      await behavior.methods.get_current_session.execute({}, context);
    },
  );

  await withMockedFetch(
    () => new Response(JSON.stringify(SAMPLE_SESSION), { status: 200 }),
    async () => {
      await behavior.methods.get_current_session.execute({}, context);
    },
  );

  assertEquals(written.length, 2);
  const empty = behavior.resources.current_session.schema.parse(
    written[0].data,
  );
  assertEquals(empty.active, false);
  assertEquals(empty.count, 0);
  assertEquals(empty.sessions, []);

  const active = behavior.resources.current_session.schema.parse(
    written[1].data,
  );
  assertEquals(active.active, true);
  assertEquals(active.count, 1);
  assertEquals(active.sessions[0].sessionNumber, "00000A");
});

Deno.test("list_sessions filters by quarter and trims sessionNumber", async () => {
  const { context, written } = createTestContext();

  await withMockedFetch(
    () => new Response(JSON.stringify([SAMPLE_SESSION]), { status: 200 }),
    async () => {
      await behavior.methods.list_sessions.execute(
        behavior.methods.list_sessions.arguments.parse({ quarter: "20263" }),
        context,
      );
    },
  );

  assertEquals(written.length, 1);
  assertEquals(written[0].specName, "session_list");
  assertEquals(written[0].name, "sessions-20263");
  const parsed = behavior.resources.session_list.schema.parse(written[0].data);
  assertEquals(parsed.count, 1);
  assertEquals(parsed.sessions[0].sessionNumber, "00000A");
});

Deno.test("HTTP errors throw before writing and never expose apiKey", async () => {
  const { context, written } = createTestContext({
    apiKey: "super-secret-ucsb-key",
  });

  await withMockedFetch(
    () => new Response("Invalid ApiKey", { status: 401 }),
    async () => {
      const err = await assertRejects(
        () =>
          behavior.methods.get_current_quarter.execute(
            { type: "firstdayofquarter" },
            context,
          ),
        Error,
      );
      assertStringIncludes(err.message, "HTTP 401");
      assertEquals(err.message.includes("super-secret-ucsb-key"), false);
    },
  );

  await withMockedFetch(
    () =>
      new Response("Too Many Requests", {
        status: 429,
        headers: { "Retry-After": "30" },
      }),
    async () => {
      const err = await assertRejects(
        () => behavior.methods.list_quarters.execute({}, context),
        Error,
      );
      assertStringIncludes(err.message, "HTTP 429");
      assertStringIncludes(err.message, "Retry-After: 30");
    },
  );

  assertEquals(written.length, 0);
});
