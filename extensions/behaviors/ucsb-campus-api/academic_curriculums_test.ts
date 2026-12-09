import {
  assertEquals,
  assertRejects,
  assertStringIncludes,
} from "jsr:@std/assert@1.0.14";
import { behavior } from "./academic_curriculums.ts";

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

const SAMPLE_CLASS = {
  quarter: "20264",
  courseId: "CMPSC   16  ",
  title: "PROBLEM SOLVING I   ",
  contactHours: 30,
  description: "Fundamental building blocks for solving problems.",
  college: "ENGR",
  objLevelCode: "U",
  subjectArea: "CMPSC   ",
  unitsFixed: 4,
  unitsVariableHigh: null,
  unitsVariableLow: null,
  delayedSectioning: null,
  inProgressCourse: null,
  gradingOption: "L",
  instructionType: "LEC",
  instructionTypeSecondary: "LAB",
  onLineCourse: false,
  deptCode: "CMPSC",
  generalEducation: [{ geCode: "QNT ", geCollege: "ENGR" }],
  classSections: [
    {
      enrollCode: "07427",
      section: "0100",
      session: null,
      classClosed: null,
      courseCancelled: null,
      gradingOptionCode: null,
      enrolledTotal: 112,
      maxEnroll: 120,
      secondaryStatus: "R",
      departmentApprovalRequired: false,
      instructorApprovalRequired: false,
      restrictionLevel: null,
      restrictionMajor: "+CMPSC+CMPEN",
      restrictionMajorPass: "1",
      restrictionMinor: null,
      restrictionMinorPass: null,
      concurrentCourses: [],
      timeLocations: [
        {
          room: "1004",
          building: "HFH  ",
          roomCapacity: 150,
          days: "T R    ",
          beginTime: "11:00",
          endTime: "12:15",
        },
      ],
      instructors: [
        {
          instructor: "MIRZA D       ",
          functionCode: "Teaching and in charge",
        },
      ],
    },
  ],
};

const SAMPLE_SPACE = {
  courseId: "CMPSC   16  ",
  classSpaceAvailabilities: [
    {
      section: "0100",
      enrollCode: "07427",
      enrolledTotal: 112,
      maxEnroll: 120,
    },
  ],
};

const SAMPLE_FINALS = {
  hasFinals: true,
  comments: "",
  examDay: "Tuesday",
  examDate: "20261208",
  beginTime: "12:00",
  endTime: "15:00",
};

Deno.test("globalArguments rejects non-HTTPS baseUrl", () => {
  const result = behavior.globalArguments.safeParse({
    apiKey: "test-key",
    baseUrl: "http://api.ucsb.edu/academics/curriculums",
  });
  assertEquals(result.success, false);
});

Deno.test("search_classes requires minUnits and maxUnits together", () => {
  const onlyMin = behavior.methods.search_classes.arguments.safeParse({
    quarter: "20264",
    minUnits: 4,
  });
  assertEquals(onlyMin.success, false);

  const both = behavior.methods.search_classes.arguments.safeParse({
    quarter: "20264",
    minUnits: 2,
    maxUnits: 4,
  });
  assertEquals(both.success, true);
});

Deno.test("get_class sends headers and writes normalized class_detail", async () => {
  const { context, written, logs } = createTestContext();
  let capturedUrl = "";
  let capturedHeaders: Record<string, string> = {};

  await withMockedFetch(
    (input, init) => {
      capturedUrl = String(input);
      capturedHeaders = (init?.headers ?? {}) as Record<string, string>;
      return new Response(JSON.stringify(SAMPLE_CLASS), { status: 200 });
    },
    async () => {
      const args = behavior.methods.get_class.arguments.parse({
        quarter: "20264",
        enrollCode: "07427",
      });
      await behavior.methods.get_class.execute(args, context);
    },
  );

  assertEquals(
    capturedUrl,
    "https://api.ucsb.edu/academics/curriculums/v3/classes/20264/07427" +
      "?includeClassSections=true",
  );
  assertEquals(capturedHeaders["ucsb-api-key"], "test-secret-api-key");
  assertEquals(capturedHeaders["ucsb-api-version"], "3.0");
  assertEquals(written.length, 1);
  assertEquals(written[0].specName, "class_detail");
  assertEquals(written[0].name, "class-20264-07427");

  const parsed = behavior.resources.class_detail.schema.parse(written[0].data);
  assertEquals(parsed.courseId, "CMPSC   16");
  assertEquals(parsed.title, "PROBLEM SOLVING I");
  assertEquals(parsed.classSections[0].instructors[0].instructor, "MIRZA D");

  for (const entry of logs) {
    assertEquals(JSON.stringify(entry).includes("test-secret-api-key"), false);
  }
});

Deno.test("search_classes tracks truncation and paginates with fetchAll", async () => {
  const { context, written } = createTestContext();
  let calls = 0;

  await withMockedFetch(
    (input) => {
      calls += 1;
      const url = new URL(String(input));
      const pageNumber = Number(url.searchParams.get("pageNumber") ?? "1");
      return new Response(
        JSON.stringify({
          pageNumber,
          pageSize: 1,
          total: 3,
          classes: [{ ...SAMPLE_CLASS, courseId: `CMPSC ${pageNumber}` }],
        }),
        { status: 200 },
      );
    },
    async () => {
      // Single page fetch -> truncated = true
      await behavior.methods.search_classes.execute(
        behavior.methods.search_classes.arguments.parse({
          quarter: "20264",
          subjectCode: "CMPSC",
          pageSize: 1,
          fetchAll: false,
        }),
        context,
      );
      // Multi-page fetch capped at maxPages=2 -> truncated = true (2 of 3)
      await behavior.methods.search_classes.execute(
        behavior.methods.search_classes.arguments.parse({
          quarter: "20264",
          subjectCode: "CMPSC",
          pageSize: 1,
          fetchAll: true,
          maxPages: 2,
        }),
        context,
      );
      // Full fetch -> truncated = false (3 of 3)
      await behavior.methods.search_classes.execute(
        behavior.methods.search_classes.arguments.parse({
          quarter: "20264",
          subjectCode: "CMPSC",
          pageSize: 1,
          fetchAll: true,
          maxPages: 5,
        }),
        context,
      );
    },
  );

  assertEquals(calls, 6);
  const first = behavior.resources.class_search.schema.parse(written[0].data);
  assertEquals(first.count, 1);
  assertEquals(first.total, 3);
  assertEquals(first.truncated, true);
  assertEquals(written[0].name, "classes-20264-CMPSC");

  const capped = behavior.resources.class_search.schema.parse(written[1].data);
  assertEquals(capped.count, 2);
  assertEquals(capped.pagesFetched, 2);
  assertEquals(capped.truncated, true);

  const complete = behavior.resources.class_search.schema.parse(
    written[2].data,
  );
  assertEquals(complete.count, 3);
  assertEquals(complete.pagesFetched, 3);
  assertEquals(complete.truncated, false);
});

Deno.test("get_class_section, get_class_space_availability, and get_finals work", async () => {
  const { context, written } = createTestContext();

  await withMockedFetch(
    (input) => {
      const url = String(input);
      if (url.includes("/v3/classsection/")) {
        return new Response(JSON.stringify(SAMPLE_CLASS), { status: 200 });
      }
      if (url.includes("/v3/classspaceavailability/")) {
        return new Response(
          JSON.stringify({
            pageNumber: 1,
            pageSize: 100,
            total: 1,
            classSpaces: [SAMPLE_SPACE],
          }),
          { status: 200 },
        );
      }
      if (url.includes("/v3/finals")) {
        return new Response(JSON.stringify(SAMPLE_FINALS), { status: 200 });
      }
      return new Response("Not found", { status: 404 });
    },
    async () => {
      await behavior.methods.get_class_section.execute(
        behavior.methods.get_class_section.arguments.parse({
          quarter: "20264",
          enrollCode: "07427",
        }),
        context,
      );
      await behavior.methods.get_class_space_availability.execute(
        behavior.methods.get_class_space_availability.arguments.parse({
          quarter: "20264",
          enrollCode: "07427",
        }),
        context,
      );
      await behavior.methods.get_finals.execute(
        behavior.methods.get_finals.arguments.parse({
          quarter: "20264",
          enrollCode: "07427",
        }),
        context,
      );
    },
  );

  assertEquals(written.map((w) => w.name), [
    "class-section-20264-07427",
    "class-space-20264-07427",
    "finals-20264-07427",
  ]);

  const sec = behavior.resources.class_section_detail.schema.parse(
    written[0].data,
  );
  assertEquals(sec.enrollCodeFilter, "07427");

  const space = behavior.resources.class_space_availability.schema.parse(
    written[1].data,
  );
  assertEquals(space.count, 1);
  assertEquals(space.truncated, false);
  assertEquals(
    space.classSpaces[0].classSpaceAvailabilities[0].maxEnroll,
    120,
  );

  const finals = behavior.resources.final_exam.schema.parse(written[2].data);
  assertEquals(finals.hasFinals, true);
  assertEquals(finals.examDate, "20261208");
});

Deno.test("HTTP errors throw before writing and never expose apiKey", async () => {
  const { context, written } = createTestContext({
    apiKey: "super-secret-curriculums-key",
  });

  await withMockedFetch(
    () => new Response("Unauthorized", { status: 401 }),
    async () => {
      const err = await assertRejects(
        () =>
          behavior.methods.get_finals.execute(
            { quarter: "20264", enrollCode: "07427" },
            context,
          ),
        Error,
      );
      assertStringIncludes(err.message, "HTTP 401");
      assertEquals(err.message.includes("super-secret-curriculums-key"), false);
    },
  );

  assertEquals(written.length, 0);
});

Deno.test("search_classes continues paginating across short intermediate pages", async () => {
  const { context, written } = createTestContext();
  let calls = 0;

  await withMockedFetch(
    (input) => {
      calls += 1;
      const url = new URL(String(input));
      const pageNumber = Number(url.searchParams.get("pageNumber") ?? "1");
      // Simulate page 1 returning 1 item (fewer than pageSize=2) while total=3.
      const items = pageNumber === 1
        ? [{ ...SAMPLE_CLASS, courseId: "CMPSC 1" }]
        : [{ ...SAMPLE_CLASS, courseId: "CMPSC 2" }];
      return new Response(
        JSON.stringify({
          pageNumber,
          pageSize: 2,
          total: 3,
          classes: items,
        }),
        { status: 200 },
      );
    },
    async () => {
      await behavior.methods.search_classes.execute(
        behavior.methods.search_classes.arguments.parse({
          quarter: "20271",
          pageSize: 2,
          fetchAll: true,
          maxPages: 5,
        }),
        context,
      );
    },
  );

  assertEquals(calls, 2);
  const parsed = behavior.resources.class_search.schema.parse(written[0].data);
  assertEquals(parsed.count, 2);
  assertEquals(parsed.pagesFetched, 2);
  assertEquals(parsed.truncated, false);
});
