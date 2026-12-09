import {
  assertEquals,
  assertRejects,
  assertStringIncludes,
} from "jsr:@std/assert@1.0.14";
import { behavior } from "./events.ts";

interface WrittenResource {
  specName: string;
  name: string;
  data: Record<string, unknown>;
}

function createTestContext(
  overrides: Partial<{ apiKey: string; baseUrl: string }> = {},
) {
  const written: WrittenResource[] = [];
  const logs: Array<{ msg: string; props?: Record<string, unknown> }> = [];
  const globalArgs = behavior.globalArguments.parse({
    apiKey: overrides.apiKey ?? "test-secret-api-key",
    ...(overrides.baseUrl ? { baseUrl: overrides.baseUrl } : {}),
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

function makeSampleEvent(id: number, title: string) {
  return {
    event: {
      id,
      title: `  ${title}  `,
      url: "https://example.ucsb.edu/event",
      localist_url: `https://campuscalendar.ucsb.edu/event/${id}`,
      localist_ics_url: `https://campuscalendar.ucsb.edu/event/${id}.ics`,
      first_date: "2027-01-12",
      last_date: "2027-01-12",
      location: "Campbell Hall",
      location_name: "Campbell Hall",
      room_number: "1100",
      address: "Santa Barbara, CA",
      status: "live",
      experience: "inperson",
      free: true,
      featured: false,
      sponsored: false,
      recurring: false,
      private: false,
      verified: true,
      has_register: false,
      ticket_url: null,
      ticket_cost: null,
      description_text: "Sample campus event",
      keywords: ["science"],
      tags: ["lecture"],
      groups: [{ id: 10, name: "DreamLab" }],
      departments: [{ id: 20, name: "Computer Science" }],
      event_instances: [
        {
          event_instance: {
            id: id * 10,
            event_id: id,
            start: "2027-01-12T14:00:00-08:00",
            end: "2027-01-12T15:30:00-08:00",
            all_day: false,
            num_attending: 12,
            ranking: 0.5,
          },
        },
      ],
      created_at: "2026-12-01T10:00:00Z",
      updated_at: "2026-12-02T10:00:00Z",
    },
  };
}

Deno.test("globalArguments rejects non-HTTPS baseUrl", () => {
  const result = behavior.globalArguments.safeParse({
    apiKey: "test-key",
    baseUrl: "http://api.ucsb.edu/academics/events/v1",
  });
  assertEquals(result.success, false);
});

Deno.test("list_events rejects end and days together", () => {
  const result = behavior.methods.list_events.arguments.safeParse({
    start: "2027-01-04",
    end: "2027-03-20",
    days: 75,
  });
  assertEquals(result.success, false);
});

Deno.test("list_events paginates with fetchAll and normalizes events", async () => {
  const { context, written } = createTestContext();
  const capturedUrls: string[] = [];
  let capturedHeaders: Record<string, string> = {};

  await withMockedFetch(
    (input, init) => {
      const urlStr = String(input);
      capturedUrls.push(urlStr);
      capturedHeaders = (init?.headers ?? {}) as Record<string, string>;
      const parsed = new URL(urlStr);
      const page = Number(parsed.searchParams.get("page") ?? "1");
      if (page === 1) {
        return new Response(
          JSON.stringify({
            events: [makeSampleEvent(101, "Winter Welcome")],
            page: { current: 1, size: 1, total: 2 },
            date: { first: "2027-01-04", last: "2027-03-19" },
          }),
          { status: 200 },
        );
      }
      return new Response(
        JSON.stringify({
          events: [makeSampleEvent(102, "Winter Symposium")],
          page: { current: 2, size: 1, total: 2 },
          date: { first: "2027-01-04", last: "2027-03-19" },
        }),
        { status: 200 },
      );
    },
    async () => {
      const args = behavior.methods.list_events.arguments.parse({
        start: "2027-01-04",
        end: "2027-03-20",
        pp: 1,
        fetchAll: true,
      });
      const res = await behavior.methods.list_events.execute(args, context);
      assertEquals(res.dataHandles.length, 1);
    },
  );

  assertEquals(capturedUrls.length, 2);
  assertEquals(capturedHeaders["ucsb-api-key"], "test-secret-api-key");
  assertStringIncludes(capturedUrls[0], "start=2027-01-04");
  assertStringIncludes(capturedUrls[0], "end=2027-03-20");
  assertStringIncludes(capturedUrls[0], "page=1");
  assertStringIncludes(capturedUrls[1], "page=2");

  assertEquals(written.length, 1);
  assertEquals(written[0].specName, "event_list");
  assertEquals(written[0].name, "events-2027-01-04-to-2027-03-20");

  const payload = behavior.resources.event_list.schema.parse(written[0].data);
  assertEquals(payload.count, 2);
  assertEquals(payload.pagesFetched, 2);
  assertEquals(payload.totalPages, 2);
  assertEquals(payload.truncated, false);
  assertEquals(payload.events[0].title, "Winter Welcome");
  assertEquals(payload.events[1].title, "Winter Symposium");
  assertEquals(
    payload.events[0].eventInstances[0].start,
    "2027-01-12T14:00:00-08:00",
  );
});

Deno.test("list_events surfaces 401 unauthorized cleanly", async () => {
  const { context } = createTestContext();

  await withMockedFetch(
    () => new Response("Invalid API key", { status: 401 }),
    async () => {
      const args = behavior.methods.list_events.arguments.parse({
        start: "2027-01-04",
      });
      await assertRejects(
        () => behavior.methods.list_events.execute(args, context),
        Error,
        "unauthorized (HTTP 401)",
      );
    },
  );
});
