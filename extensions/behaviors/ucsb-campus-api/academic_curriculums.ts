/**
 * Queries the UCSB Academic Curriculums API v3 for classes, sections, seat
 * availability, and final exam schedules using a vault-backed `ucsb-api-key`
 * header.
 *
 * @module
 */

import { z } from "npm:zod@4";
import {
  type BehaviorContext,
  isRecord,
  normalizeBaseUrl,
  ucsbApiGet,
} from "./ucsb_client.ts";

const DEFAULT_BASE_URL = "https://api.ucsb.edu/academics/curriculums";
const DEFAULT_API_VERSION = "3.0";
const MAX_PAGE_SIZE = 500;
const QUARTER_CODE_REGEX = /^\d{5}$/;
const ENROLL_CODE_REGEX = /^[A-Za-z0-9]{5}$/;

const GlobalArgsSchema = z.object({
  apiKey: z.string().min(1).meta({ sensitive: true }).describe(
    "UCSB API key sent in the ucsb-api-key header " +
      "(wire from a vault with ${{ vault.get(default, UCSB_API_KEY) }}).",
  ),
  baseUrl: z.string().url().refine(
    (value) => value.startsWith("https://"),
    { message: "baseUrl must use https:// to protect the ucsb-api-key header" },
  ).default(DEFAULT_BASE_URL).describe(
    "Base URL for the UCSB Academic Curriculums API " +
      "(defaults to https://api.ucsb.edu/academics/curriculums).",
  ),
  apiVersion: z.string().min(1).default(DEFAULT_API_VERSION).describe(
    "Requested API version sent in the ucsb-api-version header.",
  ),
});

type GlobalArgs = z.infer<typeof GlobalArgsSchema>;

const GeneralEducationSchema = z.object({
  geCode: z.string().nullable(),
  geCollege: z.string().nullable(),
});

const ClassTimeLocationSchema = z.object({
  room: z.string().nullable(),
  building: z.string().nullable(),
  roomCapacity: z.number().int().nullable(),
  days: z.string().nullable(),
  beginTime: z.string().nullable(),
  endTime: z.string().nullable(),
});

const ClassInstructorSchema = z.object({
  instructor: z.string().nullable(),
  functionCode: z.string().nullable(),
});

const ClassSectionSchema = z.object({
  enrollCode: z.string().nullable(),
  section: z.string().nullable(),
  session: z.string().nullable(),
  classClosed: z.string().nullable(),
  courseCancelled: z.string().nullable(),
  gradingOptionCode: z.string().nullable(),
  enrolledTotal: z.number().int().nullable(),
  maxEnroll: z.number().int().nullable(),
  secondaryStatus: z.string().nullable(),
  departmentApprovalRequired: z.boolean().nullable(),
  instructorApprovalRequired: z.boolean().nullable(),
  restrictionLevel: z.string().nullable(),
  restrictionMajor: z.string().nullable(),
  restrictionMajorPass: z.string().nullable(),
  restrictionMinor: z.string().nullable(),
  restrictionMinorPass: z.string().nullable(),
  concurrentCourses: z.array(z.string()),
  timeLocations: z.array(ClassTimeLocationSchema),
  instructors: z.array(ClassInstructorSchema),
});

const ClassSchema = z.object({
  quarter: z.string(),
  courseId: z.string(),
  title: z.string().nullable(),
  contactHours: z.number().nullable(),
  description: z.string().nullable(),
  college: z.string().nullable(),
  objLevelCode: z.string().nullable(),
  subjectArea: z.string().nullable(),
  unitsFixed: z.number().nullable(),
  unitsVariableHigh: z.number().nullable(),
  unitsVariableLow: z.number().nullable(),
  delayedSectioning: z.string().nullable(),
  inProgressCourse: z.string().nullable(),
  gradingOption: z.string().nullable(),
  instructionType: z.string().nullable(),
  instructionTypeSecondary: z.string().nullable(),
  onLineCourse: z.boolean().nullable(),
  deptCode: z.string().nullable(),
  generalEducation: z.array(GeneralEducationSchema),
  classSections: z.array(ClassSectionSchema),
});

type ClassRecord = z.infer<typeof ClassSchema>;

const ClassDetailResourceSchema = ClassSchema.extend({
  enrollCodeFilter: z.string(),
  includeClassSections: z.boolean(),
  fetchedAt: z.string(),
});

const ClassSectionDetailResourceSchema = ClassSchema.extend({
  enrollCodeFilter: z.string(),
  fetchedAt: z.string(),
});

const ClassSearchResourceSchema = z.object({
  quarter: z.string(),
  pageNumber: z.number().int(),
  pageSize: z.number().int(),
  pagesFetched: z.number().int(),
  total: z.number().int(),
  count: z.number().int(),
  truncated: z.boolean(),
  classes: z.array(ClassSchema),
  fetchedAt: z.string(),
});

const ClassSpaceAvailabilityItemSchema = z.object({
  section: z.string().nullable(),
  enrollCode: z.string().nullable(),
  enrolledTotal: z.number().int().nullable(),
  maxEnroll: z.number().int().nullable(),
});

const ClassSpaceSchema = z.object({
  courseId: z.string(),
  classSpaceAvailabilities: z.array(ClassSpaceAvailabilityItemSchema),
});

type ClassSpaceRecord = z.infer<typeof ClassSpaceSchema>;

const ClassSpaceAvailabilityResourceSchema = z.object({
  quarter: z.string(),
  enrollCodeFilter: z.string().nullable(),
  pageNumber: z.number().int(),
  pageSize: z.number().int(),
  pagesFetched: z.number().int(),
  total: z.number().int(),
  count: z.number().int(),
  truncated: z.boolean(),
  classSpaces: z.array(ClassSpaceSchema),
  fetchedAt: z.string(),
});

const FinalExamResourceSchema = z.object({
  quarter: z.string(),
  enrollCode: z.string(),
  hasFinals: z.boolean(),
  comments: z.string().nullable(),
  examDay: z.string().nullable(),
  examDate: z.string().nullable(),
  beginTime: z.string().nullable(),
  endTime: z.string().nullable(),
  fetchedAt: z.string(),
});

const SearchClassesArgsSchema = z.object({
  quarter: z.string().regex(
    QUARTER_CODE_REGEX,
    "quarter must be a 5-digit YYYYQ code (e.g. 20264)",
  ).describe("Quarter in YYYYQ format (e.g. 20264 for Fall 2026)."),
  courseId: z.string().optional().describe(
    "13-character UCSB course ID (e.g. 'CMPSC   16  ').",
  ),
  enrollCode: z.string().regex(
    ENROLL_CODE_REGEX,
    "enrollCode must be 5 alphanumeric characters",
  ).optional().describe("5-character enrollment code."),
  session: z.string().optional().describe(
    "Summer quarter session identifier.",
  ),
  subjectCode: z.string().optional().describe(
    "Subject code matching the first 8 characters of courseId (e.g. CMPSC).",
  ),
  deptCode: z.string().optional().describe(
    "Department code filter (e.g. CMPSC).",
  ),
  objLevelCode: z.enum(["G", "U", "L", "S"]).optional().describe(
    "Objective level: G (Graduate), U (Undergraduate), L (Lower div), " +
      "S (Upper div).",
  ),
  title: z.string().optional().describe("Course title search keywords."),
  areas: z.string().optional().describe("General education area filter."),
  openSections: z.boolean().optional().describe(
    "Only return courses with open sections.",
  ),
  nonRestriction: z.boolean().optional().describe(
    "Only return courses without restrictions.",
  ),
  nonPreReq: z.boolean().optional().describe(
    "Only return courses without prerequisites.",
  ),
  minUnits: z.number().nonnegative().optional().describe(
    "Minimum units (must be supplied together with maxUnits).",
  ),
  maxUnits: z.number().nonnegative().optional().describe(
    "Maximum units (must be supplied together with minUnits).",
  ),
  minStartTime: z.number().int().min(0).max(2359).optional().describe(
    "Minimum start time in 24-hour NNN/NNNN format (e.g. 900 for 9:00 AM).",
  ),
  maxStartTime: z.number().int().min(0).max(2359).optional().describe(
    "Maximum start time in 24-hour NNN/NNNN format (e.g. 1430 for 2:30 PM).",
  ),
  days: z.string().optional().describe(
    "Days of instruction code (e.g. 'M W').",
  ),
  instructor: z.string().optional().describe("Instructor name filter."),
  pageNumber: z.number().int().min(1).default(1).describe(
    "Starting page number (1-indexed).",
  ),
  pageSize: z.number().int().min(1).max(MAX_PAGE_SIZE).default(100).describe(
    "Courses per page (1-500, default 100).",
  ),
  includeClassSections: z.boolean().default(true).describe(
    "Include class sections in each returned course (default true).",
  ),
  fetchAll: z.boolean().default(false).describe(
    "Automatically paginate starting at pageNumber up to maxPages.",
  ),
  maxPages: z.number().int().min(1).max(100).default(20).describe(
    "Maximum pages to fetch when fetchAll is true (default 20).",
  ),
}).refine(
  (args) =>
    (args.minUnits === undefined && args.maxUnits === undefined) ||
    (args.minUnits !== undefined && args.maxUnits !== undefined),
  { message: "minUnits and maxUnits must both be provided together" },
);

type SearchClassesArgs = z.infer<typeof SearchClassesArgsSchema>;

function asNullableString(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  if (typeof value === "string") return value;
  return String(value);
}

function asTrimmedNullableString(value: unknown): string | null {
  const str = asNullableString(value);
  return str === null ? null : str.trim();
}

function asNullableNumber(value: unknown): number | null {
  if (value === null || value === undefined) return null;
  if (typeof value === "number" && Number.isFinite(value)) return value;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function asNullableInt(value: unknown): number | null {
  const num = asNullableNumber(value);
  return num === null ? null : Math.trunc(num);
}

function asNullableBoolean(value: unknown): boolean | null {
  if (value === null || value === undefined) return null;
  if (typeof value === "boolean") return value;
  if (value === "true") return true;
  if (value === "false") return false;
  return null;
}

function sanitizeSegment(value: string): string {
  return value.trim().replace(/[^A-Za-z0-9_-]+/g, "-").replace(/^-+|-+$/g, "");
}

function normalizeGeneralEducation(raw: unknown) {
  if (!isRecord(raw)) {
    throw new Error(
      "UCSB Curriculums API returned a non-object generalEducation entry.",
    );
  }
  return {
    geCode: asTrimmedNullableString(raw.geCode),
    geCollege: asTrimmedNullableString(raw.geCollege),
  };
}

function normalizeTimeLocation(raw: unknown) {
  if (!isRecord(raw)) {
    throw new Error(
      "UCSB Curriculums API returned a non-object timeLocation entry.",
    );
  }
  return {
    room: asTrimmedNullableString(raw.room),
    building: asTrimmedNullableString(raw.building),
    roomCapacity: asNullableInt(raw.roomCapacity),
    days: asTrimmedNullableString(raw.days),
    beginTime: asTrimmedNullableString(raw.beginTime),
    endTime: asTrimmedNullableString(raw.endTime),
  };
}

function normalizeInstructor(raw: unknown) {
  if (!isRecord(raw)) {
    throw new Error(
      "UCSB Curriculums API returned a non-object instructor entry.",
    );
  }
  return {
    instructor: asTrimmedNullableString(raw.instructor),
    functionCode: asTrimmedNullableString(raw.functionCode),
  };
}

function normalizeClassSection(raw: unknown) {
  if (!isRecord(raw)) {
    throw new Error(
      "UCSB Curriculums API returned a non-object classSection entry.",
    );
  }
  const concurrentCourses = Array.isArray(raw.concurrentCourses)
    ? raw.concurrentCourses.map((c) => String(c).trim())
    : [];
  const timeLocations = Array.isArray(raw.timeLocations)
    ? raw.timeLocations.map(normalizeTimeLocation)
    : [];
  const instructors = Array.isArray(raw.instructors)
    ? raw.instructors.map(normalizeInstructor)
    : [];

  return {
    enrollCode: asTrimmedNullableString(raw.enrollCode),
    section: asTrimmedNullableString(raw.section),
    session: asTrimmedNullableString(raw.session),
    classClosed: asTrimmedNullableString(raw.classClosed),
    courseCancelled: asTrimmedNullableString(raw.courseCancelled),
    gradingOptionCode: asTrimmedNullableString(raw.gradingOptionCode),
    enrolledTotal: asNullableInt(raw.enrolledTotal),
    maxEnroll: asNullableInt(raw.maxEnroll),
    secondaryStatus: asTrimmedNullableString(raw.secondaryStatus),
    departmentApprovalRequired: asNullableBoolean(
      raw.departmentApprovalRequired,
    ),
    instructorApprovalRequired: asNullableBoolean(
      raw.instructorApprovalRequired,
    ),
    restrictionLevel: asTrimmedNullableString(raw.restrictionLevel),
    restrictionMajor: asTrimmedNullableString(raw.restrictionMajor),
    restrictionMajorPass: asTrimmedNullableString(raw.restrictionMajorPass),
    restrictionMinor: asTrimmedNullableString(raw.restrictionMinor),
    restrictionMinorPass: asTrimmedNullableString(raw.restrictionMinorPass),
    concurrentCourses,
    timeLocations,
    instructors,
  };
}

function normalizeClass(raw: unknown): ClassRecord {
  if (!isRecord(raw)) {
    throw new Error("UCSB Curriculums API returned a non-object class entry.");
  }
  const quarter = asTrimmedNullableString(raw.quarter);
  const courseId = asTrimmedNullableString(raw.courseId);
  if (!quarter || !courseId) {
    throw new Error(
      "UCSB Curriculums API class entry is missing 'quarter' or 'courseId'.",
    );
  }
  const generalEducation = Array.isArray(raw.generalEducation)
    ? raw.generalEducation.map(normalizeGeneralEducation)
    : [];
  const classSections = Array.isArray(raw.classSections)
    ? raw.classSections.map(normalizeClassSection)
    : [];

  return {
    quarter,
    courseId,
    title: asTrimmedNullableString(raw.title),
    contactHours: asNullableNumber(raw.contactHours),
    description: asTrimmedNullableString(raw.description),
    college: asTrimmedNullableString(raw.college),
    objLevelCode: asTrimmedNullableString(raw.objLevelCode),
    subjectArea: asTrimmedNullableString(raw.subjectArea),
    unitsFixed: asNullableNumber(raw.unitsFixed),
    unitsVariableHigh: asNullableNumber(raw.unitsVariableHigh),
    unitsVariableLow: asNullableNumber(raw.unitsVariableLow),
    delayedSectioning: asTrimmedNullableString(raw.delayedSectioning),
    inProgressCourse: asTrimmedNullableString(raw.inProgressCourse),
    gradingOption: asTrimmedNullableString(raw.gradingOption),
    instructionType: asTrimmedNullableString(raw.instructionType),
    instructionTypeSecondary: asTrimmedNullableString(
      raw.instructionTypeSecondary,
    ),
    onLineCourse: asNullableBoolean(raw.onLineCourse),
    deptCode: asTrimmedNullableString(raw.deptCode),
    generalEducation,
    classSections,
  };
}

function normalizeClassSpace(raw: unknown): ClassSpaceRecord {
  if (!isRecord(raw)) {
    throw new Error(
      "UCSB Curriculums API returned a non-object classSpace entry.",
    );
  }
  const courseId = asTrimmedNullableString(raw.courseId);
  if (!courseId) {
    throw new Error(
      "UCSB Curriculums API classSpace entry is missing 'courseId'.",
    );
  }
  const rawAvail = Array.isArray(raw.classSpaceAvailabilities)
    ? raw.classSpaceAvailabilities
    : [];
  const classSpaceAvailabilities = rawAvail.map((entry) => {
    if (!isRecord(entry)) {
      throw new Error(
        "UCSB Curriculums API returned a non-object availability entry.",
      );
    }
    return {
      section: asTrimmedNullableString(entry.section),
      enrollCode: asTrimmedNullableString(entry.enrollCode),
      enrolledTotal: asNullableInt(entry.enrolledTotal),
      maxEnroll: asNullableInt(entry.maxEnroll),
    };
  });

  return {
    courseId,
    classSpaceAvailabilities,
  };
}

function ucsbCurriculumsGet(
  globalArgs: GlobalArgs,
  path: string,
  params?: Record<string, string | number | boolean | undefined>,
  signal?: AbortSignal,
): Promise<unknown> {
  const baseUrl = normalizeBaseUrl(globalArgs.baseUrl);
  const url = new URL(`${baseUrl}${path}`);
  if (params) {
    for (const [key, value] of Object.entries(params)) {
      if (value !== undefined && value !== "") {
        url.searchParams.set(key, String(value));
      }
    }
  }

  return ucsbApiGet({
    apiLabel: "UCSB Curriculums API",
    apiKey: globalArgs.apiKey,
    apiVersion: globalArgs.apiVersion,
    url: url.toString(),
    pathLabel: path,
    signal,
  });
}

/** Behavior definition for the UCSB Academic Curriculums API v3. */
export const behavior = {
  type: "@ucsb-dreamlab/academic-curriculums",
  version: "2026.12.09.1",
  globalArguments: GlobalArgsSchema,
  resources: {
    class_detail: {
      description: "Class details fetched by quarter and enrollCode",
      schema: ClassDetailResourceSchema,
      lifetime: "infinite",
      garbageCollection: 10,
    },
    class_search: {
      description: "Paginated UCSB class search results",
      schema: ClassSearchResourceSchema,
      lifetime: "infinite",
      garbageCollection: 10,
    },
    class_section_detail: {
      description: "Single class section details fetched by enrollCode",
      schema: ClassSectionDetailResourceSchema,
      lifetime: "infinite",
      garbageCollection: 10,
    },
    class_space_availability: {
      description: "Paginated seat availability for classes in a quarter",
      schema: ClassSpaceAvailabilityResourceSchema,
      lifetime: "infinite",
      garbageCollection: 10,
    },
    final_exam: {
      description: "Final exam schedule for a course by quarter and enrollCode",
      schema: FinalExamResourceSchema,
      lifetime: "infinite",
      garbageCollection: 10,
    },
  },
  methods: {
    get_class: {
      description: "Get class information by quarter and enrollCode",
      arguments: z.object({
        quarter: z.string().regex(
          QUARTER_CODE_REGEX,
          "quarter must be a 5-digit YYYYQ code (e.g. 20264)",
        ).describe("Quarter in YYYYQ format."),
        enrollCode: z.string().regex(
          ENROLL_CODE_REGEX,
          "enrollCode must be 5 alphanumeric characters",
        ).describe("5-character enrollment code."),
        includeClassSections: z.boolean().default(true).describe(
          "Include class sections (default true).",
        ),
      }),
      execute: async (
        args: {
          quarter: string;
          enrollCode: string;
          includeClassSections: boolean;
        },
        context: BehaviorContext<GlobalArgs>,
      ) => {
        context.logger?.info(
          "Fetching UCSB class {quarter}/{enrollCode}",
          { quarter: args.quarter, enrollCode: args.enrollCode },
        );

        const path = `/v3/classes/${encodeURIComponent(args.quarter)}/` +
          encodeURIComponent(args.enrollCode);
        const raw = await ucsbCurriculumsGet(
          context.globalArgs,
          path,
          { includeClassSections: args.includeClassSections },
          context.signal,
        );
        const classData = normalizeClass(raw);

        context.logger?.info(
          "Fetched UCSB class {courseId} ({title})",
          {
            courseId: classData.courseId,
            title: classData.title ?? "unknown",
          },
        );

        const handle = await context.writeResource(
          "class_detail",
          `class-${args.quarter}-${args.enrollCode}`,
          {
            ...classData,
            enrollCodeFilter: args.enrollCode,
            includeClassSections: args.includeClassSections,
            fetchedAt: new Date().toISOString(),
          },
        );
        return { dataHandles: [handle] };
      },
    },
    search_classes: {
      description:
        "Search UCSB classes for a quarter by subject, department, course, " +
        "instructor, schedule, and more",
      arguments: SearchClassesArgsSchema,
      execute: async (
        args: SearchClassesArgs,
        context: BehaviorContext<GlobalArgs>,
      ) => {
        context.logger?.info(
          "Searching UCSB classes for quarter={quarter} " +
            "(subject={subject}, dept={dept}, fetchAll={fetchAll})",
          {
            quarter: args.quarter,
            subject: args.subjectCode ?? "any",
            dept: args.deptCode ?? "any",
            fetchAll: args.fetchAll,
          },
        );

        const collected: ClassRecord[] = [];
        let total = 0;
        let pagesFetched = 0;
        let currentPage = args.pageNumber;
        const limitPages = args.fetchAll ? args.maxPages : 1;
        let reachedEnd = false;

        while (pagesFetched < limitPages) {
          const raw = await ucsbCurriculumsGet(
            context.globalArgs,
            "/v3/classes/search",
            {
              quarter: args.quarter,
              courseId: args.courseId,
              enrollCode: args.enrollCode,
              session: args.session,
              subjectCode: args.subjectCode,
              deptCode: args.deptCode,
              objLevelCode: args.objLevelCode,
              title: args.title,
              areas: args.areas,
              openSections: args.openSections,
              nonRestriction: args.nonRestriction,
              nonPreReq: args.nonPreReq,
              minUnits: args.minUnits,
              maxUnits: args.maxUnits,
              minStartTime: args.minStartTime,
              maxStartTime: args.maxStartTime,
              days: args.days,
              instructor: args.instructor,
              pageNumber: currentPage,
              pageSize: args.pageSize,
              includeClassSections: args.includeClassSections,
            },
            context.signal,
          );

          if (!isRecord(raw) || !Array.isArray(raw.classes)) {
            throw new Error(
              "UCSB Curriculums API /v3/classes/search returned an " +
                "unexpected response shape.",
            );
          }

          const pageClasses = raw.classes.map(normalizeClass);
          const reportedTotal = asNullableInt(raw.total);
          if (reportedTotal !== null) {
            total = reportedTotal;
          }
          collected.push(...pageClasses);
          pagesFetched += 1;

          // UCSB's API occasionally returns fewer than pageSize items on an
          // intermediate page while more pages remain, so rely on total when
          // it is reported.
          const pageOffsetEnd = currentPage * args.pageSize;
          if (
            pageClasses.length === 0 ||
            (total > 0
              ? pageOffsetEnd >= total
              : pageClasses.length < args.pageSize)
          ) {
            reachedEnd = true;
            break;
          }
          currentPage += 1;
        }

        const effectiveTotal = total > 0 ? total : collected.length;
        const itemsCovered = (args.pageNumber - 1) * args.pageSize +
          collected.length;
        const truncated = !reachedEnd && itemsCovered < effectiveTotal;

        context.logger?.info(
          "Found {count} of {total} UCSB classes across {pages} page(s) " +
            "(truncated={truncated})",
          {
            count: collected.length,
            total: effectiveTotal,
            pages: pagesFetched,
            truncated,
          },
        );

        const scopeParts = [
          args.subjectCode,
          args.deptCode,
          args.enrollCode,
          args.courseId,
        ]
          .filter((v): v is string => Boolean(v && v.trim()))
          .map(sanitizeSegment)
          .filter(Boolean);
        const instanceName = scopeParts.length > 0
          ? `classes-${args.quarter}-${scopeParts.join("-")}`
          : `classes-${args.quarter}`;

        const handle = await context.writeResource(
          "class_search",
          instanceName,
          {
            quarter: args.quarter,
            pageNumber: args.pageNumber,
            pageSize: args.pageSize,
            pagesFetched,
            total: effectiveTotal,
            count: collected.length,
            truncated,
            classes: collected,
            fetchedAt: new Date().toISOString(),
          },
        );
        return { dataHandles: [handle] };
      },
    },
    get_class_section: {
      description:
        "Get a specific class section by quarter and 5-character enrollCode",
      arguments: z.object({
        quarter: z.string().regex(
          QUARTER_CODE_REGEX,
          "quarter must be a 5-digit YYYYQ code (e.g. 20264)",
        ).describe("Quarter in YYYYQ format."),
        enrollCode: z.string().regex(
          ENROLL_CODE_REGEX,
          "enrollCode must be 5 alphanumeric characters",
        ).describe("5-character enrollment code."),
      }),
      execute: async (
        args: { quarter: string; enrollCode: string },
        context: BehaviorContext<GlobalArgs>,
      ) => {
        context.logger?.info(
          "Fetching UCSB class section {quarter}/{enrollCode}",
          { quarter: args.quarter, enrollCode: args.enrollCode },
        );

        const path = `/v3/classsection/${encodeURIComponent(args.quarter)}/` +
          encodeURIComponent(args.enrollCode);
        const raw = await ucsbCurriculumsGet(
          context.globalArgs,
          path,
          undefined,
          context.signal,
        );
        const classData = normalizeClass(raw);

        context.logger?.info(
          "Fetched UCSB class section for {courseId} ({sections} section(s))",
          {
            courseId: classData.courseId,
            sections: classData.classSections.length,
          },
        );

        const handle = await context.writeResource(
          "class_section_detail",
          `class-section-${args.quarter}-${args.enrollCode}`,
          {
            ...classData,
            enrollCodeFilter: args.enrollCode,
            fetchedAt: new Date().toISOString(),
          },
        );
        return { dataHandles: [handle] };
      },
    },
    get_class_space_availability: {
      description:
        "Get seat availability for a class or all classes in a quarter",
      arguments: z.object({
        quarter: z.string().regex(
          QUARTER_CODE_REGEX,
          "quarter must be a 5-digit YYYYQ code (e.g. 20264)",
        ).describe("Quarter in YYYYQ format."),
        enrollCode: z.string().regex(
          ENROLL_CODE_REGEX,
          "enrollCode must be 5 alphanumeric characters",
        ).optional().describe("Optional 5-character enrollment code filter."),
        pageNumber: z.number().int().min(1).default(1).describe(
          "Starting page number (1-indexed).",
        ),
        pageSize: z.number().int().min(1).max(MAX_PAGE_SIZE).default(100)
          .describe("Courses per page (1-500, default 100)."),
        fetchAll: z.boolean().default(false).describe(
          "Automatically paginate starting at pageNumber up to maxPages.",
        ),
        maxPages: z.number().int().min(1).max(100).default(20).describe(
          "Maximum pages to fetch when fetchAll is true (default 20).",
        ),
      }),
      execute: async (
        args: {
          quarter: string;
          enrollCode?: string;
          pageNumber: number;
          pageSize: number;
          fetchAll: boolean;
          maxPages: number;
        },
        context: BehaviorContext<GlobalArgs>,
      ) => {
        const enrollCodeFilter = args.enrollCode ?? null;
        context.logger?.info(
          "Fetching UCSB class space availability for quarter={quarter} " +
            "(enrollCode={enrollCode}, fetchAll={fetchAll})",
          {
            quarter: args.quarter,
            enrollCode: enrollCodeFilter ?? "all",
            fetchAll: args.fetchAll,
          },
        );

        const path = "/v3/classspaceavailability/" +
          encodeURIComponent(args.quarter);
        const collected: ClassSpaceRecord[] = [];
        let total = 0;
        let pagesFetched = 0;
        let currentPage = args.pageNumber;
        const limitPages = args.fetchAll ? args.maxPages : 1;
        let reachedEnd = false;

        while (pagesFetched < limitPages) {
          const raw = await ucsbCurriculumsGet(
            context.globalArgs,
            path,
            {
              enrollCode: args.enrollCode,
              pageNumber: currentPage,
              pageSize: args.pageSize,
            },
            context.signal,
          );

          if (!isRecord(raw) || !Array.isArray(raw.classSpaces)) {
            throw new Error(
              "UCSB Curriculums API /v3/classspaceavailability returned an " +
                "unexpected response shape.",
            );
          }

          const pageItems = raw.classSpaces.map(normalizeClassSpace);
          const reportedTotal = asNullableInt(raw.total);
          if (reportedTotal !== null) {
            total = reportedTotal;
          }
          collected.push(...pageItems);
          pagesFetched += 1;

          const pageOffsetEnd = currentPage * args.pageSize;
          if (
            pageItems.length === 0 ||
            (total > 0
              ? pageOffsetEnd >= total
              : pageItems.length < args.pageSize)
          ) {
            reachedEnd = true;
            break;
          }
          currentPage += 1;
        }

        const effectiveTotal = total > 0 ? total : collected.length;
        const itemsCovered = (args.pageNumber - 1) * args.pageSize +
          collected.length;
        const truncated = !reachedEnd && itemsCovered < effectiveTotal;

        context.logger?.info(
          "Fetched seat availability for {count} of {total} classes " +
            "across {pages} page(s) (truncated={truncated})",
          {
            count: collected.length,
            total: effectiveTotal,
            pages: pagesFetched,
            truncated,
          },
        );

        const instanceName = enrollCodeFilter
          ? `class-space-${args.quarter}-${enrollCodeFilter}`
          : `class-space-${args.quarter}`;

        const handle = await context.writeResource(
          "class_space_availability",
          instanceName,
          {
            quarter: args.quarter,
            enrollCodeFilter,
            pageNumber: args.pageNumber,
            pageSize: args.pageSize,
            pagesFetched,
            total: effectiveTotal,
            count: collected.length,
            truncated,
            classSpaces: collected,
            fetchedAt: new Date().toISOString(),
          },
        );
        return { dataHandles: [handle] };
      },
    },
    get_finals: {
      description:
        "Get final exam information for a course by quarter and enrollCode",
      arguments: z.object({
        quarter: z.string().regex(
          QUARTER_CODE_REGEX,
          "quarter must be a 5-digit YYYYQ code (e.g. 20264)",
        ).describe("Quarter in YYYYQ format."),
        enrollCode: z.string().regex(
          ENROLL_CODE_REGEX,
          "enrollCode must be 5 alphanumeric characters",
        ).describe("5-character enrollment code."),
      }),
      execute: async (
        args: { quarter: string; enrollCode: string },
        context: BehaviorContext<GlobalArgs>,
      ) => {
        context.logger?.info(
          "Fetching UCSB final exam info for {quarter}/{enrollCode}",
          { quarter: args.quarter, enrollCode: args.enrollCode },
        );

        const raw = await ucsbCurriculumsGet(
          context.globalArgs,
          "/v3/finals",
          {
            quarter: args.quarter,
            enrollCode: args.enrollCode,
          },
          context.signal,
        );
        if (!isRecord(raw)) {
          throw new Error(
            "UCSB Curriculums API /v3/finals returned a non-object payload.",
          );
        }

        const hasFinals = asNullableBoolean(raw.hasFinals) ?? false;
        const examDay = asTrimmedNullableString(raw.examDay);
        const examDate = asTrimmedNullableString(raw.examDate);

        context.logger?.info(
          "Fetched UCSB final exam for {quarter}/{enrollCode} " +
            "(hasFinals={hasFinals}, examDate={examDate})",
          {
            quarter: args.quarter,
            enrollCode: args.enrollCode,
            hasFinals,
            examDate: examDate ?? "none",
          },
        );

        const handle = await context.writeResource(
          "final_exam",
          `finals-${args.quarter}-${args.enrollCode}`,
          {
            quarter: args.quarter,
            enrollCode: args.enrollCode,
            hasFinals,
            comments: asTrimmedNullableString(raw.comments),
            examDay,
            examDate,
            beginTime: asTrimmedNullableString(raw.beginTime),
            endTime: asTrimmedNullableString(raw.endTime),
            fetchedAt: new Date().toISOString(),
          },
        );
        return { dataHandles: [handle] };
      },
    },
  },
};
