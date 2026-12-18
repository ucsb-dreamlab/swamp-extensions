import {
  assertEquals,
  assertRejects,
  assertStringIncludes,
  assertThrows,
} from "jsr:@std/assert@1.0.13";
import {
  buildDeprecationEmailContent,
  buildTemplateMetaPatch,
  computeFirstFridayAfter,
  escapeHtml,
  evaluateTemplateAvailability,
  extractUniqueEmails,
  filterWorkspaces,
  formatOrdinalDay,
  getNextQuarter,
  hoursToMs,
  matchesQuarterTemplate,
  parseCoderTimestamp,
  parseDeclaredTfVariables,
  parseQuarter,
  readDeclaredTfVariables,
  resolveUsedSinceCutoff,
  type TemplateItem,
  validateTemplateDirectory,
} from "./coder.ts";

Deno.test("parseCoderTimestamp handles valid, empty, and zero timestamps", () => {
  assertEquals(
    parseCoderTimestamp("2026-12-15T22:26:42.781037Z"),
    "2026-12-15T22:26:42.781037Z",
  );
  assertEquals(
    parseCoderTimestamp("  2026-12-10T00:00:00Z  "),
    "2026-12-10T00:00:00Z",
  );
  assertEquals(parseCoderTimestamp("0001-01-01T00:00:00Z"), undefined);
  assertEquals(parseCoderTimestamp("1970-01-01T00:00:00Z"), undefined);
  assertEquals(parseCoderTimestamp(""), undefined);
  assertEquals(parseCoderTimestamp("not-a-date"), undefined);
  assertEquals(parseCoderTimestamp(null), undefined);
  assertEquals(parseCoderTimestamp(undefined), undefined);
});

Deno.test("resolveUsedSinceCutoff computes window or parses ISO date", () => {
  const now = new Date("2026-12-16T18:00:00.000Z");

  assertEquals(resolveUsedSinceCutoff({}, now), undefined);

  const sevenDays = resolveUsedSinceCutoff({ usedWithinDays: 7 }, now);
  assertEquals(sevenDays?.toISOString(), "2026-12-09T18:00:00.000Z");

  const explicit = resolveUsedSinceCutoff(
    { usedSince: "2026-12-10T00:00:00Z" },
    now,
  );
  assertEquals(explicit?.toISOString(), "2026-12-10T00:00:00.000Z");

  assertThrows(
    () =>
      resolveUsedSinceCutoff(
        { usedWithinDays: 7, usedSince: "2026-12-10T00:00:00Z" },
        now,
      ),
    Error,
    "not both",
  );

  assertThrows(
    () => resolveUsedSinceCutoff({ usedWithinDays: 0 }, now),
    Error,
    "positive number",
  );

  assertThrows(
    () => resolveUsedSinceCutoff({ usedSince: "invalid-date" }, now),
    Error,
    "Invalid 'usedSince'",
  );
});

Deno.test("filterWorkspaces filters by template and lastUsedAt cutoff", () => {
  const workspaces = [
    {
      id: "1",
      name: "recent-fall",
      owner: "alice",
      ownerName: "Alice",
      ownerEmail: "alice@ucsb.edu",
      templateName: "2026-fall",
      status: "stopped",
      lastUsedAt: "2026-12-15T12:00:00Z",
    },
    {
      id: "2",
      name: "recent-winter",
      owner: "bob",
      ownerName: "Bob",
      ownerEmail: "bob@ucsb.edu",
      templateName: "2027-winter-ai",
      status: "running",
      lastUsedAt: "2026-12-10T00:00:00Z",
    },
    {
      id: "3",
      name: "old-fall",
      owner: "carol",
      ownerName: "Carol",
      ownerEmail: "carol@ucsb.edu",
      templateName: "2026-fall",
      status: "stopped",
      lastUsedAt: "2026-12-08T23:59:59Z",
    },
    {
      id: "4",
      name: "never-used",
      owner: "dave",
      ownerName: "Dave",
      ownerEmail: "dave@ucsb.edu",
      templateName: "2026-fall",
      status: "stopped",
    },
  ];

  const cutoff = new Date("2026-12-09T18:00:00Z");

  assertEquals(
    filterWorkspaces(workspaces, { usedSince: cutoff }).map((w) => w.id),
    ["1", "2"],
  );
  assertEquals(
    filterWorkspaces(workspaces, {
      template: "2026-fall",
      usedSince: cutoff,
    }).map((w) => w.id),
    ["1"],
  );
  assertEquals(
    filterWorkspaces(workspaces, { template: "2026-fall" }).map((w) => w.id),
    ["1", "3", "4"],
  );
});

Deno.test("extractUniqueEmails deduplicates case-insensitively and sorts", () => {
  const emails = extractUniqueEmails([
    {
      id: "1",
      name: "ws1",
      owner: "u1",
      ownerName: "U1",
      ownerEmail: "Jon@ucsb.edu",
      templateName: "2026-fall",
      status: "stopped",
    },
    {
      id: "2",
      name: "ws2",
      owner: "u1",
      ownerName: "U1",
      ownerEmail: "jon@ucsb.edu",
      templateName: "2026-fall",
      status: "stopped",
    },
    {
      id: "3",
      name: "ws3",
      owner: "u2",
      ownerName: "U2",
      ownerEmail: "alice@ucsb.edu",
      templateName: "2026-fall",
      status: "stopped",
    },
    {
      id: "4",
      name: "ws4",
      owner: "u3",
      ownerName: "U3",
      ownerEmail: "   ",
      templateName: "2026-fall",
      status: "stopped",
    },
  ]);

  assertEquals(emails, ["alice@ucsb.edu", "Jon@ucsb.edu"]);
});

Deno.test("validateTemplateDirectory accepts directories with .tf files", async () => {
  const dir = await Deno.makeTempDir({ prefix: "coder-tpl-test-" });
  try {
    await Deno.writeTextFile(`${dir}/main.tf`, "# test\n");
    await validateTemplateDirectory(dir);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("validateTemplateDirectory rejects missing, non-dir, and empty dirs", async () => {
  await assertRejects(
    () => validateTemplateDirectory("/nonexistent/coder-template-dir-xyz"),
    Error,
    "does not exist",
  );

  const file = await Deno.makeTempFile({ prefix: "coder-tpl-file-" });
  try {
    await assertRejects(
      () => validateTemplateDirectory(file),
      Error,
      "not a directory",
    );
  } finally {
    await Deno.remove(file);
  }

  const emptyDir = await Deno.makeTempDir({ prefix: "coder-tpl-empty-" });
  try {
    await Deno.writeTextFile(`${emptyDir}/README.md`, "# no tf files\n");
    await assertRejects(
      () => validateTemplateDirectory(emptyDir),
      Error,
      "contains no .tf files",
    );
  } finally {
    await Deno.remove(emptyDir, { recursive: true });
  }
});

Deno.test("parseDeclaredTfVariables handles quoted, unquoted, and comments", () => {
  const hcl = `
# variable "commented_hash" {
// variable "commented_slash" {
/*
variable "commented_block" {
  default = "x"
}
*/
variable "namespace" {
  default = "dreamlab"
}

variable ssh_authorized_key {
  default = "ssh-ed25519 ..."
}

  variable "google_workspace_client_json" {
    type      = string
    sensitive = true
  }
`;
  const vars = parseDeclaredTfVariables(hcl);
  assertEquals(
    Array.from(vars).sort(),
    ["google_workspace_client_json", "namespace", "ssh_authorized_key"],
  );
});

Deno.test("readDeclaredTfVariables reads variable declarations from .tf files", async () => {
  const dir = await Deno.makeTempDir({ prefix: "coder-vars-test-" });
  try {
    await Deno.writeTextFile(
      `${dir}/variables.tf`,
      `
variable "namespace" {
  default = "dreamlab"
}

variable "ssh_authorized_key" {
  type = string
}
`,
    );
    await Deno.writeTextFile(
      `${dir}/extra.tf`,
      `
variable "google_workspace_client_json" {
  type      = string
  sensitive = true
}
`,
    );
    await Deno.writeTextFile(
      `${dir}/README.md`,
      `variable "ignored_markdown" {}`,
    );

    const vars = await readDeclaredTfVariables(dir);
    assertEquals(vars.has("namespace"), true);
    assertEquals(vars.has("ssh_authorized_key"), true);
    assertEquals(vars.has("google_workspace_client_json"), true);
    assertEquals(vars.has("ignored_markdown"), false);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("hoursToMs converts non-negative hours and rejects invalid inputs", () => {
  assertEquals(hoursToMs(0, "defaultTtlHours"), 0);
  assertEquals(hoursToMs(4, "defaultTtlHours"), 14_400_000);
  assertEquals(hoursToMs(0.5, "activityBumpHours"), 1_800_000);

  assertThrows(
    () => hoursToMs(-1, "defaultTtlHours"),
    Error,
    "non-negative",
  );
  assertThrows(
    () => hoursToMs(Number.NaN, "defaultTtlHours"),
    Error,
    "non-negative",
  );
});

Deno.test("buildTemplateMetaPatch maps provided fields and rejects empty patch", () => {
  assertEquals(
    buildTemplateMetaPatch({ defaultTtlHours: 4, activityBumpHours: 4 }),
    {
      default_ttl_ms: 14_400_000,
      activity_bump_ms: 14_400_000,
    },
  );
  assertEquals(
    buildTemplateMetaPatch({
      displayName: "Winter 2027",
      description: "Default workspace",
      defaultTtlHours: 0,
    }),
    {
      display_name: "Winter 2027",
      description: "Default workspace",
      default_ttl_ms: 0,
    },
  );
  assertThrows(
    () => buildTemplateMetaPatch({}),
    Error,
    "at least one setting",
  );
});

Deno.test("parseQuarter parses valid slugs and rejects invalid formats", () => {
  assertEquals(parseQuarter("2026-fall"), {
    quarter: "2026-fall",
    year: 2026,
    season: "fall",
    label: "Fall 2026",
    ucsbQuarterCode: "20264",
  });
  assertEquals(parseQuarter("  2027-Winter "), {
    quarter: "2027-winter",
    year: 2027,
    season: "winter",
    label: "Winter 2027",
    ucsbQuarterCode: "20271",
  });
  assertEquals(parseQuarter("2026-spring").ucsbQuarterCode, "20262");
  assertEquals(parseQuarter("2026-summer").ucsbQuarterCode, "20263");

  assertThrows(() => parseQuarter("fall-2026"), Error, "Invalid quarter");
  assertThrows(() => parseQuarter("2026-autumn"), Error, "Invalid quarter");
  assertThrows(() => parseQuarter("2026-fall-ai"), Error, "Invalid quarter");
  assertThrows(() => parseQuarter(""), Error, "Invalid quarter");
});

Deno.test("getNextQuarter cycles through academic quarters and years", () => {
  assertEquals(getNextQuarter("2026-winter").quarter, "2026-spring");
  assertEquals(getNextQuarter("2026-spring").quarter, "2026-summer");
  assertEquals(getNextQuarter("2026-summer").quarter, "2026-fall");
  assertEquals(getNextQuarter("2026-fall"), {
    quarter: "2027-winter",
    year: 2027,
    season: "winter",
    label: "Winter 2027",
    ucsbQuarterCode: "20271",
  });
});

Deno.test("formatOrdinalDay handles standard and teen ordinals", () => {
  assertEquals(formatOrdinalDay(1), "1st");
  assertEquals(formatOrdinalDay(2), "2nd");
  assertEquals(formatOrdinalDay(3), "3rd");
  assertEquals(formatOrdinalDay(4), "4th");
  assertEquals(formatOrdinalDay(11), "11th");
  assertEquals(formatOrdinalDay(12), "12th");
  assertEquals(formatOrdinalDay(13), "13th");
  assertEquals(formatOrdinalDay(21), "21st");
  assertEquals(formatOrdinalDay(22), "22nd");
  assertEquals(formatOrdinalDay(23), "23rd");
  assertEquals(formatOrdinalDay(31), "31st");
});

Deno.test("computeFirstFridayAfter finds first Friday strictly after date", () => {
  // Winter 2027 starts Monday Jan 4 -> Friday Jan 8.
  assertEquals(computeFirstFridayAfter("2027-01-04T00:00:00"), {
    formatted: "Friday, January 8th",
    isoDate: "2027-01-08",
  });
  // Fall 2026 starts Sunday Sep 20 -> Friday Sep 25.
  assertEquals(computeFirstFridayAfter("2026-09-20T00:00:00"), {
    formatted: "Friday, September 25th",
    isoDate: "2026-09-25",
  });
  // Spring 2026 starts Monday Mar 30 -> rolls across month to Friday Apr 3.
  assertEquals(computeFirstFridayAfter("2026-03-30T00:00:00"), {
    formatted: "Friday, April 3rd",
    isoDate: "2026-04-03",
  });
  // Friday itself must advance 7 days to the following Friday.
  assertEquals(computeFirstFridayAfter("2027-01-01"), {
    formatted: "Friday, January 8th",
    isoDate: "2027-01-08",
  });
  // Saturday advances 6 days to next Friday (rolling year boundary).
  assertEquals(computeFirstFridayAfter("2026-12-26"), {
    formatted: "Friday, January 1st",
    isoDate: "2027-01-01",
  });
  // Thursday advances 1 day to Friday.
  assertEquals(computeFirstFridayAfter("2026-12-31"), {
    formatted: "Friday, January 1st",
    isoDate: "2027-01-01",
  });

  assertThrows(
    () => computeFirstFridayAfter("not-a-date"),
    Error,
    "Invalid calendar date",
  );
  assertThrows(
    () => computeFirstFridayAfter("2026-02-30"),
    Error,
    "Invalid calendar date",
  );
});

Deno.test("matchesQuarterTemplate matches base and hyphenated variants", () => {
  assertEquals(matchesQuarterTemplate("2026-fall", "2026-fall"), true);
  assertEquals(matchesQuarterTemplate("2026-fall-ai", "2026-fall"), true);
  assertEquals(matchesQuarterTemplate("2027-winter", "2027-winter"), true);
  assertEquals(matchesQuarterTemplate("2027-winter-ai", "2027-winter"), true);
  assertEquals(matchesQuarterTemplate("2027-winter-gpu", "2027-winter"), true);
  assertEquals(matchesQuarterTemplate("2027-winter2", "2027-winter"), false);
  assertEquals(matchesQuarterTemplate("2026-fall", "2027-winter"), false);
});

Deno.test("filterWorkspaces filters by quarter prefix and rejects ambiguity", () => {
  const workspaces = [
    {
      id: "1",
      name: "fall-ws",
      owner: "alice",
      ownerName: "Alice",
      ownerEmail: "alice@ucsb.edu",
      templateName: "2026-fall",
      status: "stopped",
    },
    {
      id: "2",
      name: "winter-base",
      owner: "bob",
      ownerName: "Bob",
      ownerEmail: "bob@ucsb.edu",
      templateName: "2027-winter",
      status: "running",
    },
    {
      id: "3",
      name: "winter-ai",
      owner: "carol",
      ownerName: "Carol",
      ownerEmail: "carol@ucsb.edu",
      templateName: "2027-winter-ai",
      status: "running",
    },
  ];

  assertEquals(
    filterWorkspaces(workspaces, { quarter: "2027-winter" }).map((w) => w.id),
    ["2", "3"],
  );
  assertEquals(
    filterWorkspaces(workspaces, { quarter: "2026-fall" }).map((w) => w.id),
    ["1"],
  );
  assertThrows(
    () =>
      filterWorkspaces(workspaces, {
        template: "2027-winter",
        quarter: "2027-winter",
      }),
    Error,
    "not both",
  );
});

Deno.test("evaluateTemplateAvailability validates existence and active version", () => {
  const baseTemplate: TemplateItem = {
    id: "b0eee8a4-d831-4da1-9d1e-911b507947f0",
    name: "2027-winter",
    displayName: "Coder Workspace (Winter 2027)",
    description: "",
    defaultTtlMs: 14_400_000,
    activityBumpMs: 3_600_000,
    activeVersionId: "6fe771ca-1ff5-4dc6-b557-25ca23311d75",
    activeVersionName: "",
  };
  const endpoint = "https://coder.dreamlab.ucsb.edu";

  const ok = evaluateTemplateAvailability(
    [baseTemplate],
    "2027-winter",
    endpoint,
  );
  assertEquals(ok.available, true);
  assertEquals(ok.reasons, []);

  const missing = evaluateTemplateAvailability([], "2027-winter", endpoint);
  assertEquals(missing.available, false);
  assertStringIncludes(missing.reasons[0], "does not exist");

  const noActive = evaluateTemplateAvailability(
    [{ ...baseTemplate, activeVersionId: "" }],
    "2027-winter",
    endpoint,
  );
  assertEquals(noActive.available, false);
  assertStringIncludes(noActive.reasons[0], "no active version");

  const zeroActive = evaluateTemplateAvailability(
    [{
      ...baseTemplate,
      activeVersionId: "00000000-0000-0000-0000-000000000000",
    }],
    "2027-winter",
    endpoint,
  );
  assertEquals(zeroActive.available, false);
  assertStringIncludes(zeroActive.reasons[0], "no active version");
});

Deno.test("buildDeprecationEmailContent renders initial and final notices", () => {
  const initial = buildDeprecationEmailContent({
    endpoint: "https://coder.dreamlab.ucsb.edu/",
    quarter: parseQuarter("2026-fall"),
    nextQuarter: parseQuarter("2027-winter"),
    noticeType: "initial",
    deletionDate: "Friday, January 8th",
    signOff: "DREAM Lab",
    policiesUrl: "https://dreamlab.ucsb.edu/coder.html#policies",
    fileTransferGuideUrl: "https://dreamlab.ucsb.edu/guides/file-transfer.html",
  });

  assertEquals(
    initial.subject,
    "Coder Workspaces: Fall 2026 Workspace Lifecycle",
  );
  assertStringIncludes(initial.plaintextBody, "Hello Coder Workspace User:");
  assertStringIncludes(initial.plaintextBody, "Fall 2026 quarter");
  assertStringIncludes(initial.plaintextBody, "deleted on Friday, January 8th");
  assertStringIncludes(
    initial.plaintextBody,
    "https://dreamlab.ucsb.edu/guides/file-transfer.html",
  );
  assertStringIncludes(
    initial.plaintextBody,
    "https://coder.dreamlab.ucsb.edu/templates/2027-winter/workspace",
  );
  assertStringIncludes(initial.plaintextBody, "Best,\nDREAM Lab");
  assertStringIncludes(
    initial.htmlBody,
    "<strong>All workspaces created during the Fall 2026 quarter will be " +
      "deleted on Friday, January 8th.</strong>",
  );

  const final = buildDeprecationEmailContent({
    endpoint: "https://coder.dreamlab.ucsb.edu",
    quarter: parseQuarter("2026-fall"),
    nextQuarter: parseQuarter("2027-winter"),
    noticeType: "final",
    deletionDate: "Friday, January 8th",
    signOff: "DREAM Lab <Admin>",
    policiesUrl: "https://dreamlab.ucsb.edu/coder.html#policies",
    fileTransferGuideUrl: "https://dreamlab.ucsb.edu/guides/file-transfer.html",
  });

  assertEquals(
    final.subject,
    "Final Reminder: Fall 2026 Coder Workspace Lifecycle",
  );
  assertStringIncludes(final.plaintextBody, "This is your final reminder:");
  assertStringIncludes(
    final.htmlBody,
    "<strong>deleted on Friday, January 8th</strong>",
  );
  assertStringIncludes(final.htmlBody, "DREAM Lab &lt;Admin&gt;");
  assertEquals(
    escapeHtml(`a&b<c>"d"'e'`),
    "a&amp;b&lt;c&gt;&quot;d&quot;&#39;e&#39;",
  );
});
