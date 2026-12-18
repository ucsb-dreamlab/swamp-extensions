import {
  assertEquals,
  assertRejects,
  assertStringIncludes,
} from "jsr:@std/assert@1.0.13";
import { behavior } from "./cluster.ts";

const SAMPLE_KUBECONFIG = `
apiVersion: v1
kind: Config
clusters:
  - name: local
    cluster:
      server: https://rancher.example.test/k8s/clusters/c-default
  - name: direct-cluster
    cluster:
      server: https://rancher.example.test/k8s/clusters/c-direct
users:
  - name: admin
    user:
      token: kubeconfig-test-token
`;

function makeMockContext(
  overrides: { kubeconfig?: string; cluster?: string; namespace?: string } = {},
) {
  const resources: Array<{
    specName: string;
    name: string;
    data: Record<string, unknown>;
  }> = [];
  const files: Array<{ specName: string; name: string; text: string }> = [];
  const logs: string[] = [];

  const context = {
    globalArgs: {
      kubeconfig: overrides.kubeconfig ?? SAMPLE_KUBECONFIG,
      cluster: overrides.cluster,
      namespace: overrides.namespace,
    },
    logger: {
      info: (msg: string) => logs.push(`INFO: ${msg}`),
      warn: (msg: string) => logs.push(`WARN: ${msg}`),
    },
    writeResource: (
      specName: string,
      name: string,
      data: Record<string, unknown>,
    ) => {
      resources.push({ specName, name, data });
      return Promise.resolve({ name: `${specName}/${name}` });
    },
    createFileWriter: (specName: string, name: string) => ({
      writeText: (text: string) => {
        files.push({ specName, name, text });
        return Promise.resolve({ name: `${specName}/${name}` });
      },
    }),
  };

  return { context, resources, files, logs };
}

async function withMockFetch(
  handler: (input: string, init?: RequestInit) => Response | Promise<Response>,
  fn: () => Promise<void>,
) {
  const orig = globalThis.fetch;
  globalThis.fetch = (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === "string"
      ? input
      : input instanceof URL
      ? input.toString()
      : input.url;
    return Promise.resolve(handler(url, init));
  };
  try {
    await fn();
  } finally {
    globalThis.fetch = orig;
  }
}

Deno.test("listClusters writes cluster resources on success", async () => {
  const { context, resources } = makeMockContext();
  await withMockFetch((url, init) => {
    assertEquals(url, "https://rancher.example.test/v3/clusters");
    const headers = new Headers(init?.headers);
    assertEquals(headers.get("authorization"), "Bearer kubeconfig-test-token");
    return new Response(
      JSON.stringify({
        data: [
          {
            id: "c-harv1",
            name: "outerrim",
            state: "active",
            provider: "harvester",
          },
        ],
      }),
      { status: 200, headers: { "content-type": "application/json" } },
    );
  }, async () => {
    const result = await behavior.methods.listClusters.execute({}, context);
    assertEquals(result.dataHandles.length, 1);
    assertEquals(resources.length, 1);
    assertEquals(resources[0].specName, "cluster");
    assertEquals(resources[0].name, "outerrim");
    assertEquals(
      resources[0].data.server,
      "https://rancher.example.test/k8s/clusters/c-harv1",
    );
  });
});

Deno.test("listClusters fails clearly on invalid kubeconfig and HTTP error", async () => {
  const { context: badCtx } = makeMockContext({ kubeconfig: "clusters: []" });
  await assertRejects(
    () => behavior.methods.listClusters.execute({}, badCtx),
    Error,
    "missing cluster.server or user.token",
  );

  const { context } = makeMockContext();
  await withMockFetch(
    () => new Response("Unauthorized", { status: 401, statusText: "Unauthorized" }),
    async () => {
      await assertRejects(
        () => behavior.methods.listClusters.execute({}, context),
        Error,
        "Failed to list clusters: 401",
      );
    },
  );
});

Deno.test("listVms resolves Rancher cluster by display name and lists VMs", async () => {
  const { context, resources } = makeMockContext({ namespace: "dreamlab" });
  const seenUrls: string[] = [];

  await withMockFetch((url) => {
    seenUrls.push(url);
    if (url.endsWith("/v3/clusters")) {
      return new Response(
        JSON.stringify({
          data: [{ id: "c-m-123", name: "hydra", state: "active" }],
        }),
        { status: 200 },
      );
    }
    return new Response(
      JSON.stringify({
        items: [
          {
            metadata: { uid: "u-1", name: "coder-base", namespace: "dreamlab" },
            status: { printableStatus: "Running" },
          },
        ],
      }),
      { status: 200 },
    );
  }, async () => {
    const res = await behavior.methods.listVms.execute(
      { cluster: "hydra" },
      context,
    );
    assertEquals(res.dataHandles.length, 1);
    assertEquals(resources[0].name, "dreamlab-coder-base");
    assertEquals(seenUrls, [
      "https://rancher.example.test/v3/clusters",
      "https://rancher.example.test/k8s/clusters/c-m-123/apis/kubevirt.io/v1/namespaces/dreamlab/virtualmachines",
    ]);
  });
});

Deno.test("listVms errors when requested Rancher cluster is unknown", async () => {
  const { context } = makeMockContext();
  await withMockFetch(
    () =>
      new Response(
        JSON.stringify({ data: [{ id: "c-1", name: "outerrim" }] }),
        { status: 200 },
      ),
    async () => {
      await assertRejects(
        () => behavior.methods.listVms.execute({ cluster: "missing" }, context),
        Error,
        "Cluster 'missing' not found",
      );
    },
  );
});

Deno.test("listImages sorts images chronologically and writes images file", async () => {
  const { context, files } = makeMockContext({
    cluster: "direct-cluster",
    namespace: "dreamlab",
  });

  await withMockFetch((url) => {
    assertStringIncludes(
      url,
      "/k8s/clusters/c-direct/apis/harvesterhci.io/v1beta1/namespaces/dreamlab/virtualmachineimages",
    );
    return new Response(
      JSON.stringify({
        items: [
          {
            metadata: {
              name: "img-new",
              namespace: "dreamlab",
              creationTimestamp: "2026-12-10T00:00:00Z",
            },
            spec: { displayName: "newer", sourceType: "upload" },
            status: { size: 1024, virtualSize: 2048, progress: 100 },
          },
          {
            metadata: {
              name: "img-old",
              namespace: "dreamlab",
              creationTimestamp: "2026-01-01T00:00:00Z",
            },
            spec: { displayName: "older", sourceType: "export-from-volume" },
            status: { size: 2048, virtualSize: 2048, progress: 100 },
          },
        ],
      }),
      { status: 200 },
    );
  }, async () => {
    await behavior.methods.listImages.execute({}, context);
    assertEquals(files.length, 1);
    const parsed = JSON.parse(files[0].text) as Array<{ displayName: string }>;
    assertEquals(parsed.length, 2);
    assertEquals(parsed[0].displayName, "older");
    assertEquals(parsed[1].displayName, "newer");
  });
});

Deno.test("downloadImage requires name or displayName", async () => {
  const { context } = makeMockContext();
  await assertRejects(
    () =>
      behavior.methods.downloadImage.execute(
        { outputPath: "/tmp/out.raw", decompress: true },
        context,
      ),
    Error,
    "Pass either name or displayName",
  );
});

Deno.test("uploadImage rejects non-512-byte-aligned files", async () => {
  const { context } = makeMockContext({ namespace: "dreamlab" });
  const tmpFile = await Deno.makeTempFile({ suffix: ".qcow2" });
  try {
    await Deno.writeFile(tmpFile, new Uint8Array(100));
    await assertRejects(
      () =>
        behavior.methods.uploadImage.execute(
          {
            displayName: "test-img",
            filePath: tmpFile,
            timeoutSeconds: 60,
          },
          context,
        ),
      Error,
      "not a multiple of 512",
    );
  } finally {
    await Deno.remove(tmpFile);
  }
});

Deno.test("uploadImage refuses to clobber an existing image", async () => {
  const { context } = makeMockContext({ namespace: "dreamlab" });
  const tmpFile = await Deno.makeTempFile({ suffix: ".qcow2" });
  try {
    await Deno.writeFile(tmpFile, new Uint8Array(512));
    await withMockFetch(
      () =>
        new Response(
          JSON.stringify({
            items: [
              {
                metadata: { name: "image-abc" },
                spec: { displayName: "test-img" },
              },
            ],
          }),
          { status: 200 },
        ),
      async () => {
        await assertRejects(
          () =>
            behavior.methods.uploadImage.execute(
              {
                displayName: "test-img",
                filePath: tmpFile,
                timeoutSeconds: 60,
              },
              context,
            ),
          Error,
          "already exists",
        );
      },
    );
  } finally {
    await Deno.remove(tmpFile);
  }
});
