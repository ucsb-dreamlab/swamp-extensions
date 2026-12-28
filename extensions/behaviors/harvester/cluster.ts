/**
 * Harvester (KubeVirt) cluster model.
 *
 * @module
 */
import { z } from "npm:zod@4.6.7";
import { parse } from "jsr:@std/yaml@1.3.0";

const GlobalArgsSchema = z.object({
  kubeconfig: z.string().meta({ sensitive: true }).optional().describe(
    "Kubeconfig content (source from a vault with vault.get(...)). " +
      "Give either kubeconfig, or rancherUrl with apiToken.",
  ),
  rancherUrl: z.string().url().optional().describe(
    "Rancher base URL (e.g. 'https://rancher.example.edu'). Used with " +
      "apiToken in place of kubeconfig.",
  ),
  apiToken: z.string().meta({ sensitive: true }).optional().describe(
    "Rancher API key as 'access-key:secret-key' (the key's bearer token; " +
      "source from a vault with vault.get(...)). Used with rancherUrl and " +
      "cluster in place of kubeconfig.",
  ),
  cluster: z.string().optional().describe(
    "Target Harvester cluster name or ID (e.g. 'outerrim' or 'hydra'). " +
      "Defaults to the cluster in kubeconfig; required with apiToken.",
  ),
  namespace: z.string().optional().describe(
    "Default Kubernetes namespace (e.g. 'dreamlab'). Overrides method defaults when set.",
  ),
});

type GlobalArgs = z.infer<typeof GlobalArgsSchema>;

interface BehaviorContext {
  globalArgs: GlobalArgs;
  logger: {
    info: (msg: string) => void;
    warn: (msg: string) => void;
  };
  writeResource: (
    specName: string,
    name: string,
    data: Record<string, unknown>,
  ) => Promise<{ name: string }>;
  createFileWriter: (
    specName: string,
    name: string,
    options?: { contentType?: string },
  ) => {
    writeText: (content: string) => Promise<{ name: string }>;
  };
}

interface KubeconfigClusterEntry {
  name?: string;
  cluster?: { server?: string };
}

interface KubeconfigDoc {
  clusters?: KubeconfigClusterEntry[];
  users?: Array<{ user?: { token?: string } }>;
}

interface RancherClusterItem {
  id: string;
  name?: string;
  spec?: { displayName?: string };
  state?: string;
  provider?: string;
  driver?: string;
}

interface K8sCondition {
  type?: string;
  status?: string;
  reason?: string;
  message?: string;
}

interface HarvesterImageItem {
  id?: string;
  metadata?: {
    uid?: string;
    name?: string;
    namespace?: string;
    creationTimestamp?: string;
  };
  spec?: {
    displayName?: string;
    sourceType?: string;
  };
  status?: {
    progress?: number;
    size?: number;
    virtualSize?: number;
    storageClassName?: string;
    conditions?: K8sCondition[];
  };
  links?: Record<string, string>;
  actions?: Record<string, string>;
}

interface K8sEventItem {
  lastTimestamp?: string;
  eventTime?: string;
  firstTimestamp?: string;
  metadata?: { creationTimestamp?: string };
  type?: string;
  reason?: string;
  involvedObject?: { kind?: string; name?: string };
  count?: number;
  source?: { component?: string };
  reportingComponent?: string;
  message?: string;
}

const ClusterSchema = z.object({
  id: z.string(),
  name: z.string(),
  server: z.string(),
  state: z.string().optional(),
  provider: z.string().optional(),
}).passthrough();

const VmSchema = z.object({
  id: z.string(),
  name: z.string(),
  namespace: z.string(),
  status: z.string().optional(),
  node: z.string().optional(),
}).passthrough();

const VmIpSchema = z.object({
  ipAddress: z.string(),
});

const ImageSchema = z.object({
  id: z.string(),
  name: z.string(),
  displayName: z.string(),
  namespace: z.string(),
  status: z.string().optional(),
  progress: z.number().optional(),
});

const NetworkSchema = z.object({
  id: z.string(),
  name: z.string(),
  namespace: z.string(),
  networkName: z.string(),
  vlan: z.number().optional(),
  type: z.string().optional(),
}).passthrough();

type Credentials = Pick<GlobalArgs, "kubeconfig" | "rancherUrl" | "apiToken">;

// Return the Kubernetes API server URL and bearer token for a cluster.
// With rancherUrl and apiToken, the cluster is looked up through Rancher's
// /v3/clusters API; without a cluster, only the Rancher origin is returned
// (enough for listClusters). Otherwise the kubeconfig is parsed: its first
// cluster is the default, and a targetCluster not named in it is looked up
// through /v3/clusters on the same origin with the kubeconfig's token.
async function resolveCluster(
  creds: Credentials,
  targetCluster?: string,
): Promise<{ server: string; token: string }> {
  if (creds.apiToken !== undefined || creds.rancherUrl !== undefined) {
    if (creds.kubeconfig !== undefined) {
      throw new Error(
        "Give either kubeconfig, or rancherUrl with apiToken, not both",
      );
    }
    if (!creds.apiToken || !creds.rancherUrl) {
      throw new Error("rancherUrl and apiToken must be given together");
    }
    if (!/^[^:\s]+:[^:\s]+$/.test(creds.apiToken)) {
      throw new Error(
        "apiToken must be a Rancher API key as 'access-key:secret-key'",
      );
    }
    const origin = new URL(creds.rancherUrl).origin;
    if (!targetCluster) {
      return { server: origin, token: creds.apiToken };
    }
    return await lookupRancherCluster(origin, creds.apiToken, targetCluster);
  }
  if (!creds.kubeconfig) {
    throw new Error("Give either kubeconfig, or rancherUrl with apiToken");
  }
  const kubeconfig = creds.kubeconfig;
  let kc: KubeconfigDoc;
  try {
    kc = parse(kubeconfig) as KubeconfigDoc;
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    throw new Error(`Failed to parse kubeconfig: ${msg}`);
  }
  const defaultCluster = kc.clusters?.[0]?.cluster;
  const user = kc.users?.[0]?.user;
  if (!defaultCluster?.server || !user?.token) {
    throw new Error("Invalid kubeconfig: missing cluster.server or user.token");
  }
  const token = user.token;

  if (!targetCluster) {
    return { server: defaultCluster.server, token };
  }

  // 1. Check if the named cluster exists directly in the kubeconfig
  const matchedEntry = (kc.clusters || []).find(
    (c: KubeconfigClusterEntry) =>
      c.name === targetCluster && Boolean(c.cluster?.server),
  );
  if (matchedEntry?.cluster?.server) {
    return { server: matchedEntry.cluster.server, token };
  }

  // 2. Otherwise, query Rancher's /v3/clusters API on the same origin
  const origin = new URL(defaultCluster.server).origin;
  return await lookupRancherCluster(origin, token, targetCluster);
}

// Find a cluster by name, display name or ID through Rancher's /v3/clusters
// API and return its Kubernetes API proxy URL.
async function lookupRancherCluster(
  origin: string,
  token: string,
  targetCluster: string,
): Promise<{ server: string; token: string }> {
  const res = await fetch(`${origin}/v3/clusters`, {
    headers: {
      "Authorization": `Bearer ${token}`,
      "Accept": "application/json",
    },
  });
  if (!res.ok) {
    throw new Error(
      `Failed to query Rancher clusters for '${targetCluster}': ${res.status} ${res.statusText} - ${await res
        .text()}`,
    );
  }
  const body = await res.json() as { data?: RancherClusterItem[] };
  const clusters: RancherClusterItem[] = body.data || [];
  const found = clusters.find(
    (c: RancherClusterItem) =>
      c.name === targetCluster ||
      c.spec?.displayName === targetCluster ||
      c.id === targetCluster,
  );
  if (!found) {
    const available = clusters
      .map((c: RancherClusterItem) =>
        `${c.name || c.spec?.displayName || c.id} (${c.id})`
      )
      .join(", ");
    throw new Error(
      `Cluster '${targetCluster}' not found. Available clusters: ${
        available || "none"
      }`,
    );
  }
  return {
    server: `${origin}/k8s/clusters/${found.id}`,
    token,
  };
}

/** Behavior definition for Harvester / KubeVirt cluster administration. */
export const behavior = {
  type: "@ucsb-dreamlab/harvester",
  version: "2026.12.28.1",
  globalArguments: GlobalArgsSchema,
  upgrades: [
    {
      toVersion: "2026.12.28.1",
      description:
        "Add optional rancherUrl and apiToken (Rancher API key) as an " +
        "alternative to kubeconfig, which becomes optional; existing " +
        "arguments are unchanged",
      upgradeAttributes: (old: Record<string, unknown>) => old,
    },
  ],
  resources: {
    "cluster": {
      description: "A Harvester cluster managed via Rancher",
      schema: ClusterSchema,
      lifetime: "infinite",
      garbageCollection: 10,
    },
    "vm": {
      description: "A VirtualMachine in the Harvester cluster",
      schema: VmSchema,
      lifetime: "infinite",
      garbageCollection: 10,
    },
    "ip": {
      description: "The IP address of a VirtualMachine",
      schema: VmIpSchema,
      lifetime: "infinite",
      garbageCollection: 10,
    },
    "image": {
      description: "A VirtualMachineImage in the Harvester cluster",
      schema: ImageSchema,
      lifetime: "infinite",
      garbageCollection: 10,
    },
    "network": {
      description: "A VM network (NetworkAttachmentDefinition) in Harvester",
      schema: NetworkSchema,
      lifetime: "infinite",
      garbageCollection: 10,
    },
  },
  files: {
    "manifest": {
      description: "Raw VM manifest JSON",
      contentType: "application/json",
      lifetime: "infinite",
      garbageCollection: 10,
    },
    "images": {
      description: "VirtualMachineImage inventory JSON",
      contentType: "application/json",
      lifetime: "infinite",
      garbageCollection: 10,
    },
    "events": {
      description: "Kubernetes events timeline JSON",
      contentType: "application/json",
      lifetime: "infinite",
      garbageCollection: 10,
    },
  },
  methods: {
    listClusters: {
      description:
        "List all Harvester/Rancher clusters accessible with the configured credentials",
      arguments: z.object({}),
      execute: async (
        _args: Record<string, never>,
        context: BehaviorContext,
      ) => {
        const { server, token } = await resolveCluster(
          context.globalArgs,
        );
        const origin = new URL(server).origin;
        const res = await fetch(`${origin}/v3/clusters`, {
          headers: {
            "Authorization": `Bearer ${token}`,
            "Accept": "application/json",
          },
        });
        if (!res.ok) {
          throw new Error(
            `Failed to list clusters: ${res.status} ${res.statusText} - ${await res
              .text()}`,
          );
        }
        const data = await res.json();
        const handles = [];
        for (const item of data.data || []) {
          const name = item.name || item.spec?.displayName || item.id;
          const clusterObj = {
            id: item.id,
            name,
            server: `${origin}/k8s/clusters/${item.id}`,
            state: item.state || "Unknown",
            provider: item.provider || item.driver || "",
          };
          const handle = await context.writeResource(
            "cluster",
            name,
            clusterObj,
          );
          handles.push(handle);
        }
        return { dataHandles: handles };
      },
    },
    listVms: {
      description: "List all VirtualMachines",
      arguments: z.object({
        namespace: z.string().optional().describe(
          "Namespace to list VMs in. Defaults to global namespace if set, otherwise lists across all namespaces (pass '*' to force all namespaces).",
        ),
        cluster: z.string().optional().describe(
          "Target Harvester cluster name or ID (overrides global cluster)",
        ),
      }),
      execute: async (
        args: { namespace?: string; cluster?: string },
        context: BehaviorContext,
      ) => {
        const { server, token } = await resolveCluster(
          context.globalArgs,
          args.cluster ?? context.globalArgs.cluster,
        );
        const namespace = args.namespace ?? context.globalArgs.namespace;
        const nsPath = namespace && namespace !== "*"
          ? `/namespaces/${namespace}`
          : "";
        const url = `${server}/apis/kubevirt.io/v1${nsPath}/virtualmachines`;

        const res = await fetch(url, {
          headers: {
            "Authorization": `Bearer ${token}`,
            "Accept": "application/json",
          },
        });

        if (!res.ok) {
          const body = await res.text();
          throw new Error(
            `Failed to list VMs: ${res.status} ${res.statusText} - ${body}`,
          );
        }

        const data = await res.json();
        const handles = [];

        for (const item of data.items || []) {
          const vm = {
            id: item.metadata.uid,
            name: item.metadata.name,
            namespace: item.metadata.namespace,
            status: item.status?.printableStatus || "Unknown",
            node: item.status?.nodeName || "",
          };
          const handle = await context.writeResource(
            "vm",
            `${vm.namespace}-${vm.name}`,
            vm,
          );
          handles.push(handle);
        }

        return { dataHandles: handles };
      },
    },
    listImages: {
      description:
        "List VirtualMachineImages with their display name, source type and " +
        "size (read-only diagnostic). The size is what matters for workspace " +
        "start time: a volume's attach time tracks the backing image's file " +
        "size, not the volume size, so a compressed qcow2 attaches far faster " +
        "than a raw export of the same content. Coder templates look images " +
        "up by displayName, not by the object name.",
      arguments: z.object({
        namespace: z.string().optional().describe(
          "Namespace to list images in. Defaults to global namespace if set, " +
            "otherwise lists across all namespaces (pass '*' to force all namespaces).",
        ),
        cluster: z.string().optional().describe(
          "Target Harvester cluster name or ID (overrides global cluster)",
        ),
      }),
      execute: async (
        args: { namespace?: string; cluster?: string },
        context: BehaviorContext,
      ) => {
        const { server, token } = await resolveCluster(
          context.globalArgs,
          args.cluster ?? context.globalArgs.cluster,
        );
        const namespace = args.namespace ?? context.globalArgs.namespace;
        const nsScope = namespace && namespace !== "*" ? namespace : undefined;
        const nsPath = nsScope ? `/namespaces/${nsScope}` : "";
        const url =
          `${server}/apis/harvesterhci.io/v1beta1${nsPath}/virtualmachineimages`;

        const res = await fetch(url, {
          headers: {
            "Authorization": `Bearer ${token}`,
            "Accept": "application/json",
          },
        });

        if (!res.ok) {
          const body = await res.text();
          throw new Error(
            `Failed to list images: ${res.status} ${res.statusText} - ${body}`,
          );
        }

        const data = await res.json() as { items?: HarvesterImageItem[] };
        const images = (data.items || []).map((item: HarvesterImageItem) => ({
          name: item.metadata?.name,
          displayName: item.spec?.displayName,
          namespace: item.metadata?.namespace,
          sourceType: item.spec?.sourceType,
          created: item.metadata?.creationTimestamp,
          progress: item.status?.progress ?? null,
          // size is the backing image file on disk; virtualSize is what the
          // guest sees. They are equal for a raw export-from-volume capture
          // and differ for a compressed qcow2.
          size: item.status?.size ?? null,
          virtualSize: item.status?.virtualSize ?? null,
          storageClassName: item.status?.storageClassName ?? "",
        })).sort((a, b) => String(a.created).localeCompare(String(b.created)));

        const writer = context.createFileWriter(
          "images",
          `${nsScope ?? "all"}-images`,
          { contentType: "application/json" },
        );
        const handle = await writer.writeText(JSON.stringify(images, null, 2));
        context.logger.info(`Found ${images.length} image(s).`);
        for (const i of images) {
          const mb = i.size ? Math.round(i.size / 1024 / 1024) : "?";
          context.logger.info(
            `  ${i.displayName}  [${i.name}]  ${i.sourceType}  ${mb}MB`,
          );
        }
        return { dataHandles: [handle] };
      },
    },
    listNetworks: {
      description:
        "List Multus NetworkAttachmentDefinitions (VM networks) in a namespace",
      arguments: z.object({
        namespace: z.string().optional().describe(
          "Namespace to list networks in (defaults to global namespace; pass '*' for all namespaces)",
        ),
        cluster: z.string().optional().describe(
          "Target Harvester cluster name or ID (overrides global cluster)",
        ),
      }),
      execute: async (
        args: { namespace?: string; cluster?: string },
        context: BehaviorContext,
      ) => {
        const { server, token } = await resolveCluster(
          context.globalArgs,
          args.cluster ?? context.globalArgs.cluster,
        );
        const namespace = args.namespace ?? context.globalArgs.namespace;
        const nsPath = namespace && namespace !== "*"
          ? `/namespaces/${namespace}`
          : "";
        const url =
          `${server}/apis/k8s.cni.cncf.io/v1${nsPath}/network-attachment-definitions`;

        const res = await fetch(url, {
          headers: {
            "Authorization": `Bearer ${token}`,
            "Accept": "application/json",
          },
        });
        if (!res.ok) {
          const body = await res.text();
          throw new Error(
            `Failed to list networks: ${res.status} ${res.statusText} - ${body}`,
          );
        }

        const data = await res.json();
        const handles = [];
        for (const item of data.items || []) {
          const ns = item.metadata?.namespace || "";
          const name = item.metadata?.name || "";
          let cfg: { vlan?: number; type?: string } = {};
          try {
            cfg = JSON.parse(item.spec?.config || "{}") as {
              vlan?: number;
              type?: string;
            };
          } catch {
            cfg = {};
          }
          const net = {
            id: item.metadata?.uid || "",
            name,
            namespace: ns,
            networkName: `${ns}/${name}`,
            vlan: typeof cfg.vlan === "number" ? cfg.vlan : undefined,
            type: cfg.type || "",
          };
          const handle = await context.writeResource(
            "network",
            `${ns}-${name}`,
            net,
          );
          handles.push(handle);
        }
        return { dataHandles: handles };
      },
    },

    getImageLinks: {
      description:
        "Report the Harvester API (Rancher Steve) representation of a " +
        "VirtualMachineImage, including its action links. The Kubernetes " +
        "API under /apis/harvesterhci.io/v1beta1 carries no download link " +
        "(the UI's Download button) and no upload link (what a " +
        "sourceType: upload image needs) -- those exist only on the Steve " +
        "object under /v1/harvester/..., reached with the same bearer " +
        "token the kubeconfig already holds. Read-only probe.",
      arguments: z.object({
        namespace: z.string().optional().describe(
          "Namespace of the image (defaults to global namespace or 'dreamlab')",
        ),
        name: z.string().optional().describe(
          "Kubernetes object name of the image (metadata.name, e.g. " +
            "image-hdp8k, NOT the display name). Omit to list the whole " +
            "collection in the namespace.",
        ),
        probeDownload: z.boolean().default(false).describe(
          "Also issue a small ranged GET against each download link to " +
            "confirm the bytes are actually fetchable with this token, " +
            "then abort the stream.",
        ),
        cluster: z.string().optional().describe(
          "Target Harvester cluster name or ID (overrides global cluster)",
        ),
      }),
      execute: async (
        args: {
          namespace?: string;
          name?: string;
          probeDownload: boolean;
          cluster?: string;
        },
        context: BehaviorContext,
      ) => {
        const { server, token } = await resolveCluster(
          context.globalArgs,
          args.cluster ?? context.globalArgs.cluster,
        );
        const namespace = args.namespace ?? context.globalArgs.namespace ??
          "dreamlab";
        const base =
          `${server}/v1/harvester/harvesterhci.io.virtualmachineimages`;
        const url = args.name
          ? `${base}/${namespace}/${args.name}`
          : `${base}/${namespace}`;
        context.logger.info(`GET ${url}`);
        const res = await fetch(url, {
          headers: {
            "Authorization": `Bearer ${token}`,
            "Accept": "application/json",
          },
        });
        const ctype = res.headers.get("content-type") || "";
        context.logger.info(
          `-> ${res.status} ${res.statusText} [${ctype}]`,
        );
        const text = await res.text();
        if (!res.ok) {
          context.logger.info(text.slice(0, 1000));
          throw new Error(
            `Steve API request failed: ${res.status} ${res.statusText}`,
          );
        }
        let body: { data?: HarvesterImageItem[] } & HarvesterImageItem;
        try {
          body = JSON.parse(text) as
            & { data?: HarvesterImageItem[] }
            & HarvesterImageItem;
        } catch {
          context.logger.info(text.slice(0, 1000));
          throw new Error(
            "Steve API returned non-JSON (not the Harvester API?)",
          );
        }
        const items: HarvesterImageItem[] = body.data ?? [body];
        const summary = items.map((it: HarvesterImageItem) => ({
          id: it.id,
          displayName: it.spec?.displayName,
          sourceType: it.spec?.sourceType,
          size: it.status?.size ?? null,
          virtualSize: it.status?.virtualSize ?? null,
          links: it.links ?? {},
          actions: it.actions ?? {},
        }));
        for (const it of summary) {
          context.logger.info(
            `${it.displayName} [${it.id}] ${it.sourceType} ` +
              `links=${Object.keys(it.links).join(",")} ` +
              `actions=${Object.keys(it.actions).join(",")}`,
          );
          if (it.links.download) {
            context.logger.info(`  download: ${it.links.download}`);
          }
          if (it.links.upload) {
            context.logger.info(`  upload: ${it.links.upload}`);
          }
          if (args.probeDownload && it.links.download) {
            try {
              const dl = await fetch(it.links.download, {
                headers: {
                  "Authorization": `Bearer ${token}`,
                  "Range": "bytes=0-1023",
                },
              });
              const hdrs = [
                "content-type",
                "content-length",
                "content-disposition",
                "accept-ranges",
                "content-range",
              ]
                .map((h) => `${h}=${dl.headers.get(h) ?? "-"}`)
                .join(" ");
              let first = 0;
              if (dl.body) {
                const reader = dl.body.getReader();
                const chunk = await reader.read();
                first = chunk.value?.length ?? 0;
                await reader.cancel();
              }
              context.logger.info(
                `  probe: ${dl.status} ${dl.statusText} ${hdrs} ` +
                  `firstChunk=${first}B`,
              );
            } catch (err: unknown) {
              const msg = err instanceof Error ? err.message : String(err);
              context.logger.warn(`  probe failed: ${msg}`);
            }
          }
        }
        const writer = context.createFileWriter(
          "images",
          `steve-${namespace}`,
          { contentType: "application/json" },
        );
        const handle = await writer.writeText(
          JSON.stringify(summary, null, 2),
        );
        return { dataHandles: [handle] };
      },
    },

    downloadImage: {
      description:
        "Stream a VirtualMachineImage's backing file out of Harvester to a " +
        "local path, using the download link on the Harvester API (Rancher " +
        "Steve) object. The payload is always gzipped, whatever the image's " +
        "sourceType -- Content-Disposition names it <image>.gz -- so " +
        "decompress defaults to true and gunzips while streaming. The " +
        "response carries no Content-Length and no Accept-Ranges, so there " +
        "is no resume: a transfer that dies restarts from zero. Needs free " +
        "disk for the full decompressed file (an export-from-volume " +
        "capture is dense, exactly the build disk size).",
      arguments: z.object({
        namespace: z.string().optional().describe(
          "Namespace of the image (defaults to global namespace or 'dreamlab')",
        ),
        displayName: z.string().optional().describe(
          "spec.displayName of the image, i.e. what a Coder template pins. " +
            "Resolved to the Kubernetes object name. Pass this or name.",
        ),
        name: z.string().optional().describe(
          "Kubernetes object name of the image (metadata.name, e.g. " +
            "image-hdp8k). Pass this or displayName.",
        ),
        outputPath: z.string().describe(
          "Local path to write. Parent directories are created.",
        ),
        decompress: z.boolean().default(true).describe(
          "Gunzip the stream while writing. False writes the raw .gz.",
        ),
        cluster: z.string().optional().describe(
          "Target Harvester cluster name or ID (overrides global cluster)",
        ),
      }),
      execute: async (
        args: {
          namespace?: string;
          displayName?: string;
          name?: string;
          outputPath: string;
          decompress: boolean;
          cluster?: string;
        },
        context: BehaviorContext,
      ) => {
        if (!args.name && !args.displayName) {
          throw new Error("Pass either name or displayName.");
        }
        const { server, token } = await resolveCluster(
          context.globalArgs,
          args.cluster ?? context.globalArgs.cluster,
        );
        const namespace = args.namespace ?? context.globalArgs.namespace ??
          "dreamlab";
        const headers = {
          "Authorization": `Bearer ${token}`,
          "Accept": "application/json",
        };
        const base =
          `${server}/v1/harvester/harvesterhci.io.virtualmachineimages`;

        // Resolve displayName -> object name. Templates pin the display
        // name; the download link is keyed on metadata.name, and
        // UI-created images get a random one (image-xxxxx).
        let objectName = args.name;
        let displayName = args.displayName;
        const listRes = await fetch(`${base}/${namespace}`, { headers });
        if (!listRes.ok) {
          throw new Error(
            `Failed to list images: ${listRes.status} ${listRes.statusText} ` +
              `- ${await listRes.text()}`,
          );
        }
        const listed: HarvesterImageItem[] =
          ((await listRes.json()) as { data?: HarvesterImageItem[] }).data ||
          [];
        const match = listed.find((i: HarvesterImageItem) =>
          objectName
            ? i.metadata?.name === objectName
            : i.spec?.displayName === displayName
        );
        if (!match) {
          const available = listed
            .map((i: HarvesterImageItem) =>
              `${i.spec?.displayName} [${i.metadata?.name}]`
            )
            .join(", ");
          throw new Error(
            `Image ${objectName || displayName} not found in ` +
              `${namespace}. Available: ${available || "none"}`,
          );
        }
        objectName = match.metadata?.name;
        displayName = match.spec?.displayName;
        const downloadUrl = match.links?.download;
        if (!downloadUrl) {
          throw new Error(
            `Image ${displayName} [${objectName}] exposes no download link.`,
          );
        }

        const dir = args.outputPath.replace(/\/[^/]*$/, "");
        if (dir && dir !== args.outputPath) {
          await Deno.mkdir(dir, { recursive: true });
        }

        context.logger.info(
          `Downloading ${displayName} [${objectName}] ` +
            `(sourceType=${match.spec?.sourceType}, ` +
            `size=${match.status?.size ?? "?"}, ` +
            `virtualSize=${match.status?.virtualSize ?? "?"})`,
        );
        const started = Date.now();
        const res = await fetch(downloadUrl, {
          headers: { "Authorization": `Bearer ${token}` },
        });
        if (!res.ok || !res.body) {
          throw new Error(
            `Download failed: ${res.status} ${res.statusText} - ` +
              `${await res.text()}`,
          );
        }
        context.logger.info(
          `-> ${res.status} ${res.statusText} ` +
            `[${res.headers.get("content-type") || "-"}] ` +
            `${res.headers.get("content-disposition") || ""}`,
        );

        // Count the bytes actually coming off the wire, before any
        // decompression, and log progress -- there is no Content-Length to
        // compute a percentage from.
        let wireBytes = 0;
        let nextMark = 256 * 1024 * 1024;
        const counter = new TransformStream({
          transform(chunk, controller) {
            wireBytes += chunk.byteLength;
            if (wireBytes >= nextMark) {
              const mb = Math.round(wireBytes / 1048576);
              const secs = (Date.now() - started) / 1000;
              context.logger.info(
                `  ${mb} MB in ${secs.toFixed(0)}s ` +
                  `(${(wireBytes / 1048576 / secs).toFixed(1)} MB/s)`,
              );
              nextMark += 256 * 1024 * 1024;
            }
            controller.enqueue(chunk);
          },
        });

        const file = await Deno.open(args.outputPath, {
          write: true,
          create: true,
          truncate: true,
        });
        let stream: ReadableStream<Uint8Array> = res.body.pipeThrough(counter);
        if (args.decompress) {
          // The cast is a lib.dom typing wart: DecompressionStream is
          // declared over BufferSource, not Uint8Array.
          stream = stream.pipeThrough(
            new DecompressionStream("gzip") as unknown as ReadableWritablePair<
              Uint8Array,
              Uint8Array
            >,
          );
        }
        try {
          await stream.pipeTo(file.writable);
        } catch (err: unknown) {
          const msg = err instanceof Error ? err.message : String(err);
          throw new Error(
            `Transfer failed after ${wireBytes} wire bytes ` +
              `(no resume available, restart from zero): ${msg}`,
          );
        }

        const stat = await Deno.stat(args.outputPath);
        const elapsed = (Date.now() - started) / 1000;

        // Identify what actually landed: qcow2 starts "QFI\xfb", a raw
        // export has no magic, and a gzip member starts 1f 8b.
        const head = new Uint8Array(4);
        const fh = await Deno.open(args.outputPath, { read: true });
        try {
          await fh.read(head);
        } finally {
          fh.close();
        }
        const magic = Array.from(head)
          .map((b) => b.toString(16).padStart(2, "0"))
          .join(" ");
        const format = magic.startsWith("51 46 49 fb")
          ? "qcow2"
          : magic.startsWith("1f 8b")
          ? "gzip"
          : "raw/unknown";

        context.logger.info(
          `Wrote ${args.outputPath}: ${stat.size} bytes (${format}), ` +
            `${wireBytes} bytes over the wire, ${elapsed.toFixed(0)}s`,
        );

        const writer = context.createFileWriter(
          "images",
          `download-${objectName}`,
          { contentType: "application/json" },
        );
        const handle = await writer.writeText(JSON.stringify(
          {
            displayName,
            objectName,
            namespace,
            sourceType: match.spec?.sourceType,
            outputPath: args.outputPath,
            wireBytes,
            fileBytes: stat.size,
            decompressed: args.decompress,
            format,
            magic,
            elapsedSeconds: Math.round(elapsed),
            statusSize: match.status?.size ?? null,
            statusVirtualSize: match.status?.virtualSize ?? null,
          },
          null,
          2,
        ));
        return { dataHandles: [handle] };
      },
    },

    uploadImage: {
      description:
        "Upload a local disk image file as a new VirtualMachineImage " +
        "(sourceType: upload). Two steps: create the image object, then " +
        "POST the file to the upload action on the Harvester API (Rancher " +
        "Steve) object. Harvester is a pass-through here -- it forwards our " +
        "headers and query string verbatim to Longhorn's " +
        "/v1/backingimages/<ds>?action=upload -- so the request has to " +
        "satisfy LONGHORN's contract: multipart/form-data with a single " +
        "part named 'chunk', and size=<file bytes> in the query. The file " +
        "size must be a multiple of 512 bytes (Longhorn uses O_DIRECT); " +
        "@ucsb-dreamlab/qemu-img convert pads for this. Refuses to touch " +
        "an existing displayName, unlike createImageFromVm.",
      arguments: z.object({
        namespace: z.string().optional().describe(
          "Namespace to create the image in (defaults to global namespace or 'dreamlab')",
        ),
        displayName: z.string().describe(
          "spec.displayName for the new image -- what a Coder template " +
            "pins. Must not already exist.",
        ),
        filePath: z.string().describe("Local file to upload"),
        imageName: z.string().optional().describe(
          "Kubernetes object name. Defaults to the displayName with any " +
            "dots replaced, since templates look images up by display " +
            "name and the object name is incidental.",
        ),
        timeoutSeconds: z.number().default(3600).describe(
          "How long to wait for the image to report Imported after the " +
            "bytes are in",
        ),
        cluster: z.string().optional().describe(
          "Target Harvester cluster name or ID (overrides global cluster)",
        ),
      }),
      execute: async (
        args: {
          namespace?: string;
          displayName: string;
          filePath: string;
          imageName?: string;
          timeoutSeconds: number;
          cluster?: string;
        },
        context: BehaviorContext,
      ) => {
        const { server, token } = await resolveCluster(
          context.globalArgs,
          args.cluster ?? context.globalArgs.cluster,
        );
        const namespace = args.namespace ?? context.globalArgs.namespace ??
          "dreamlab";
        const headers = {
          "Authorization": `Bearer ${token}`,
          "Accept": "application/json",
          "Content-Type": "application/json",
        };
        const imageName = args.imageName ||
          args.displayName.replace(/[^a-z0-9-]/gi, "-").toLowerCase();
        const imagesUrl = `${server}/apis/harvesterhci.io/v1beta1/namespaces/` +
          `${namespace}/virtualmachineimages`;

        const stat = await Deno.stat(args.filePath);
        if (!stat.isFile) {
          throw new Error(`${args.filePath} is not a file.`);
        }
        if (stat.size % 512 !== 0) {
          throw new Error(
            `${args.filePath} is ${stat.size} bytes, not a multiple of ` +
              `512. Longhorn opens backing images with O_DIRECT and will ` +
              `reject it. Pad it (qemu-img convert's padTo512) first.`,
          );
        }

        // Never clobber: an image a template pins must not be replaced out
        // from under it, and Harvester's webhook rejects the delete anyway
        // once a volume uses it.
        const listRes = await fetch(imagesUrl, { headers });
        if (!listRes.ok) {
          throw new Error(
            `Failed to list images: ${listRes.status} ` +
              `${await listRes.text()}`,
          );
        }
        const existing =
          (((await listRes.json()) as { items?: HarvesterImageItem[] }).items ||
            []).find((i: HarvesterImageItem) =>
              i.metadata?.name === imageName ||
              i.spec?.displayName === args.displayName
            );
        if (existing) {
          throw new Error(
            `Image '${existing.spec?.displayName}' ` +
              `[${existing.metadata?.name}] already exists in ` +
              `${namespace}. Pick a fresh displayName -- this method ` +
              `will not delete or overwrite an existing image.`,
          );
        }

        const createRes = await fetch(imagesUrl, {
          method: "POST",
          headers,
          body: JSON.stringify({
            apiVersion: "harvesterhci.io/v1beta1",
            kind: "VirtualMachineImage",
            metadata: { name: imageName, namespace },
            spec: {
              displayName: args.displayName,
              sourceType: "upload",
            },
          }),
        });
        if (!createRes.ok) {
          throw new Error(
            `Failed to create image: ${createRes.status} ` +
              `${await createRes.text()}`,
          );
        }
        context.logger.info(
          `Created ${namespace}/${imageName} ` +
            `(displayName '${args.displayName}', sourceType upload).`,
        );

        // Harvester's uploader resolves the image's Longhorn BackingImage
        // data source before it reads our body, and errors if it does not
        // exist yet. Wait for Initialized so a 2+ GB POST is not wasted on
        // a race with the controller.
        const imageUrl = `${imagesUrl}/${imageName}`;
        const initDeadline = Date.now() + 120000;
        let initialized = false;
        while (Date.now() < initDeadline) {
          const res = await fetch(imageUrl, { headers });
          if (res.ok) {
            const data = await res.json() as HarvesterImageItem;
            const conds: K8sCondition[] = data.status?.conditions || [];
            const summary = conds
              .map((c: K8sCondition) => `${c.type}=${c.status}`)
              .join(" ") || "(no conditions yet)";
            const init = conds.find((c: K8sCondition) =>
              c.type === "Initialized"
            );
            if (init?.status === "True") {
              context.logger.info(`Image initialized: ${summary}`);
              initialized = true;
              break;
            }
            if (init?.status === "False" && init?.reason) {
              throw new Error(
                `Image failed to initialize: ${init.reason} ` +
                  `${init.message || ""}`,
              );
            }
            context.logger.info(`Waiting for Initialized: ${summary}`);
          }
          await new Promise((r) => setTimeout(r, 3000));
        }
        if (!initialized) {
          context.logger.warn(
            "Image never reported Initialized=True; attempting the upload " +
              "anyway.",
          );
        }

        // Longhorn's upload server reads exactly one multipart part, named
        // "chunk" (it warns and ignores any other form name), and needs
        // size=<bytes> to size the temp file. fetch cannot set
        // Content-Length on a stream body, so this goes up chunked.
        const boundary = `----swamp${crypto.randomUUID().replace(/-/g, "")}`;
        const enc = new TextEncoder();
        const preamble = enc.encode(
          `--${boundary}\r\n` +
            `Content-Disposition: form-data; name="chunk"; ` +
            `filename="blob"\r\n` +
            `Content-Type: application/octet-stream\r\n\r\n`,
        );
        const epilogue = enc.encode(`\r\n--${boundary}--\r\n`);

        const file = await Deno.open(args.filePath, { read: true });
        const reader = file.readable.getReader();
        const started = Date.now();
        let sent = 0;
        let nextMark = 256 * 1024 * 1024;
        let phase = 0;
        const body = new ReadableStream({
          async pull(controller) {
            if (phase === 0) {
              controller.enqueue(preamble);
              phase = 1;
              return;
            }
            if (phase === 1) {
              const { done, value } = await reader.read();
              if (done) {
                controller.enqueue(epilogue);
                phase = 2;
                return;
              }
              sent += value.byteLength;
              if (sent >= nextMark) {
                const secs = (Date.now() - started) / 1000;
                context.logger.info(
                  `  sent ${Math.round(sent / 1048576)} / ` +
                    `${Math.round(stat.size / 1048576)} MB in ` +
                    `${secs.toFixed(0)}s ` +
                    `(${(sent / 1048576 / secs).toFixed(1)} MB/s)`,
                );
                nextMark += 256 * 1024 * 1024;
              }
              controller.enqueue(value);
              return;
            }
            controller.close();
          },
          cancel(reason) {
            reader.cancel(reason);
          },
        });

        const uploadUrl =
          `${server}/v1/harvester/harvesterhci.io.virtualmachineimages/` +
          `${namespace}/${imageName}?action=upload&size=${stat.size}`;
        context.logger.info(
          `POST ${uploadUrl} (${stat.size} bytes, multipart 'chunk')`,
        );
        let upRes: Response;
        try {
          upRes = await fetch(uploadUrl, {
            method: "POST",
            headers: {
              "Authorization": `Bearer ${token}`,
              "Content-Type": `multipart/form-data; boundary=${boundary}`,
            },
            body,
          });
        } catch (err) {
          await reader.cancel(err).catch(() => {});
          throw err;
        }
        const upBody = await upRes.text();
        const upElapsed = (Date.now() - started) / 1000;
        if (!upRes.ok) {
          throw new Error(
            `Upload failed after ${upElapsed.toFixed(0)}s: ${upRes.status} ` +
              `${upRes.statusText} - ${upBody.slice(0, 1000)}`,
          );
        }
        context.logger.info(
          `Uploaded ${sent} bytes in ${upElapsed.toFixed(0)}s ` +
            `(${upRes.status} ${upRes.statusText}).`,
        );

        // The POST returning is not the whole story: Longhorn still has to
        // finish importing the backing image before a template can use it.
        const deadline = Date.now() + args.timeoutSeconds * 1000;
        while (Date.now() < deadline) {
          const res = await fetch(imageUrl, { headers });
          if (res.ok) {
            const data = await res.json() as HarvesterImageItem;
            const conds: K8sCondition[] = data.status?.conditions || [];
            const imported = conds.find((c: K8sCondition) =>
              c.type === "Imported"
            );
            const progress = data.status?.progress;
            if (
              imported?.status === "False" &&
              imported?.reason === "ImportFailed"
            ) {
              throw new Error(
                `Import failed: ${imported.message || "unknown error"}`,
              );
            }
            if (imported?.status === "True" || progress === 100) {
              context.logger.info(
                `Image '${args.displayName}' imported: ` +
                  `size=${data.status?.size} ` +
                  `virtualSize=${data.status?.virtualSize} ` +
                  `storageClass=${data.status?.storageClassName || "-"}`,
              );
              const handle = await context.writeResource(
                "image",
                `${namespace}-${imageName}`,
                {
                  id: data.metadata?.uid || "",
                  name: imageName,
                  displayName: args.displayName,
                  namespace,
                  status: "Imported",
                  progress: 100,
                },
              );
              return { dataHandles: [handle] };
            }
            context.logger.info(`Importing... progress=${progress ?? 0}%`);
          }
          await new Promise((r) => setTimeout(r, 5000));
        }
        throw new Error(
          `Timed out after ${args.timeoutSeconds}s waiting for ` +
            `'${args.displayName}' to import. The bytes were accepted; ` +
            `check the image in Harvester before re-running.`,
        );
      },
    },

    getVm: {
      description: "Get the raw configuration manifest for a VirtualMachine",
      arguments: z.object({
        namespace: z.string().optional().describe(
          "Namespace of the VM (defaults to global namespace or 'default')",
        ),
        name: z.string(),
        cluster: z.string().optional().describe(
          "Target Harvester cluster name or ID (overrides global cluster)",
        ),
      }),
      execute: async (
        args: { namespace?: string; name: string; cluster?: string },
        context: BehaviorContext,
      ) => {
        const { server, token } = await resolveCluster(
          context.globalArgs,
          args.cluster ?? context.globalArgs.cluster,
        );
        const namespace = args.namespace ?? context.globalArgs.namespace ??
          "default";
        const url =
          `${server}/apis/kubevirt.io/v1/namespaces/${namespace}/virtualmachines/${args.name}`;

        const res = await fetch(url, {
          headers: {
            "Authorization": `Bearer ${token}`,
            "Accept": "application/json",
          },
        });

        if (!res.ok) {
          const body = await res.text();
          throw new Error(
            `Failed to get VM: ${res.status} ${res.statusText} - ${body}`,
          );
        }

        const data = await res.json();

        const writer = context.createFileWriter(
          "manifest",
          `${namespace}-${args.name}-manifest`,
          {
            contentType: "application/json",
          },
        );
        const handle = await writer.writeText(JSON.stringify(data, null, 2));

        return { dataHandles: [handle] };
      },
    },
    getEvents: {
      description:
        "List Kubernetes events in a namespace, newest last (read-only " +
        "diagnostic). Use nameContains to scope to one VM's objects " +
        "(VirtualMachine, VirtualMachineInstance, PVC, virt-launcher pod) " +
        "to see where provisioning time is going.",
      arguments: z.object({
        namespace: z.string().optional().describe(
          "Namespace to list events in (defaults to global namespace or 'default')",
        ),
        nameContains: z
          .string()
          .optional()
          .describe(
            "Substring match on involvedObject.name, e.g. a VM name. " +
              "Omit to return every event in the namespace.",
          ),
        limit: z
          .number()
          .default(200)
          .describe("Maximum number of events to return (newest kept)"),
        cluster: z
          .string()
          .optional()
          .describe(
            "Target Harvester cluster name or ID (overrides global cluster)",
          ),
      }),
      execute: async (
        args: {
          namespace?: string;
          nameContains?: string;
          limit: number;
          cluster?: string;
        },
        context: BehaviorContext,
      ) => {
        const { server, token } = await resolveCluster(
          context.globalArgs,
          args.cluster ?? context.globalArgs.cluster,
        );
        const namespace = args.namespace ?? context.globalArgs.namespace ??
          "default";
        const url =
          `${server}/api/v1/namespaces/${namespace}/events?limit=2000`;

        const res = await fetch(url, {
          headers: {
            "Authorization": `Bearer ${token}`,
            "Accept": "application/json",
          },
        });

        if (!res.ok) {
          const body = await res.text();
          throw new Error(
            `Failed to list events: ${res.status} ${res.statusText} - ${body}`,
          );
        }

        const data = await res.json() as { items?: K8sEventItem[] };
        const needle = args.nameContains;

        // Events carry their time in one of three fields depending on which
        // controller wrote them; fall back through all of them so the sort
        // and the rendered timeline stay in real order.
        const timeOf = (e: K8sEventItem) =>
          e.lastTimestamp ?? e.eventTime ?? e.firstTimestamp ??
            e.metadata?.creationTimestamp ?? "";

        const events = (data.items || [])
          .filter((e: K8sEventItem) =>
            !needle || (e.involvedObject?.name || "").includes(needle)
          )
          .map((e: K8sEventItem) => ({
            time: timeOf(e),
            type: e.type || "",
            reason: e.reason || "",
            object: `${e.involvedObject?.kind || "?"}/${
              e.involvedObject?.name || "?"
            }`,
            count: e.count ?? 1,
            source: e.source?.component || e.reportingComponent || "",
            message: e.message || "",
          }))
          .sort((a, b) => a.time.localeCompare(b.time));

        const kept = events.slice(-args.limit);

        const label = needle ? `${namespace}-${needle}` : namespace;
        const writer = context.createFileWriter(
          "events",
          `${label}-events`,
          { contentType: "application/json" },
        );
        const handle = await writer.writeText(JSON.stringify(kept, null, 2));

        return { dataHandles: [handle] };
      },
    },
    getPvc: {
      description:
        "Get the raw configuration manifest for a PersistentVolumeClaim (read-only diagnostic)",
      arguments: z.object({
        namespace: z.string().optional().describe(
          "Namespace of the PVC (defaults to global namespace or 'default')",
        ),
        name: z.string(),
        cluster: z.string().optional().describe(
          "Target Harvester cluster name or ID (overrides global cluster)",
        ),
      }),
      execute: async (
        args: { namespace?: string; name: string; cluster?: string },
        context: BehaviorContext,
      ) => {
        const { server, token } = await resolveCluster(
          context.globalArgs,
          args.cluster ?? context.globalArgs.cluster,
        );
        const namespace = args.namespace ?? context.globalArgs.namespace ??
          "default";
        const url =
          `${server}/api/v1/namespaces/${namespace}/persistentvolumeclaims/${args.name}`;

        const res = await fetch(url, {
          headers: {
            "Authorization": `Bearer ${token}`,
            "Accept": "application/json",
          },
        });

        if (!res.ok) {
          const body = await res.text();
          throw new Error(
            `Failed to get PVC: ${res.status} ${res.statusText} - ${body}`,
          );
        }

        const data = await res.json();

        const writer = context.createFileWriter(
          "manifest",
          `${namespace}-${args.name}-pvc-manifest`,
          {
            contentType: "application/json",
          },
        );
        const handle = await writer.writeText(JSON.stringify(data, null, 2));

        return { dataHandles: [handle] };
      },
    },
    getImage: {
      description:
        "Get the raw configuration manifest for a VirtualMachineImage (read-only diagnostic)",
      arguments: z.object({
        namespace: z.string().optional().describe(
          "Namespace of the image (defaults to global namespace or 'default')",
        ),
        name: z.string().describe(
          "Kubernetes object name of the image (metadata.name, not displayName)",
        ),
        cluster: z.string().optional().describe(
          "Target Harvester cluster name or ID (overrides global cluster)",
        ),
      }),
      execute: async (
        args: { namespace?: string; name: string; cluster?: string },
        context: BehaviorContext,
      ) => {
        const { server, token } = await resolveCluster(
          context.globalArgs,
          args.cluster ?? context.globalArgs.cluster,
        );
        const namespace = args.namespace ?? context.globalArgs.namespace ??
          "default";
        const url =
          `${server}/apis/harvesterhci.io/v1beta1/namespaces/${namespace}/virtualmachineimages/${args.name}`;

        const res = await fetch(url, {
          headers: {
            "Authorization": `Bearer ${token}`,
            "Accept": "application/json",
          },
        });

        if (!res.ok) {
          const body = await res.text();
          throw new Error(
            `Failed to get image: ${res.status} ${res.statusText} - ${body}`,
          );
        }

        const data = await res.json();

        const writer = context.createFileWriter(
          "manifest",
          `${namespace}-${args.name}-image-manifest`,
          {
            contentType: "application/json",
          },
        );
        const handle = await writer.writeText(JSON.stringify(data, null, 2));

        return { dataHandles: [handle] };
      },
    },
    getStorageClass: {
      description:
        "Check whether a StorageClass exists in the cluster (read-only diagnostic)",
      arguments: z.object({
        name: z.string().describe("StorageClass name, e.g. longhorn-<imageId>"),
        cluster: z.string().optional().describe(
          "Target Harvester cluster name or ID (overrides global cluster)",
        ),
      }),
      execute: async (
        args: { name: string; cluster?: string },
        context: BehaviorContext,
      ) => {
        const { server, token } = await resolveCluster(
          context.globalArgs,
          args.cluster ?? context.globalArgs.cluster,
        );
        const url =
          `${server}/apis/storage.k8s.io/v1/storageclasses/${args.name}`;

        const res = await fetch(url, {
          headers: {
            "Authorization": `Bearer ${token}`,
            "Accept": "application/json",
          },
        });

        const body = await res.text();
        const writer = context.createFileWriter(
          "manifest",
          `storageclass-${args.name}-manifest`,
          {
            contentType: "application/json",
          },
        );
        const handle = await writer.writeText(
          res.ok ? body : JSON.stringify(
            { found: false, status: res.status, body },
            null,
            2,
          ),
        );

        return { dataHandles: [handle] };
      },
    },
    provisionVm: {
      description:
        "Provision a new VirtualMachine abstracting away the complex manifest",
      arguments: z.object({
        name: z.string().describe("Name of the VM"),
        namespace: z.string().optional().describe(
          "Namespace to create the VM in (defaults to global namespace or 'default')",
        ),
        cpuCores: z.number().default(2).describe("Number of CPU cores"),
        memory: z.string().default("8Gi").describe("Amount of RAM (e.g. 8Gi)"),
        diskSize: z.string().default("10Gi").describe(
          "Size of the root disk (e.g. 10Gi)",
        ),
        imageDisplayName: z.string().describe(
          "Display name of the image (e.g. resolute-server-cloudimg-amd64.img)",
        ),
        imageNamespace: z.string().optional().describe(
          "Namespace containing the image (defaults to VM namespace)",
        ),
        networkName: z.string().describe(
          "Network to attach to (e.g. harvester-public/2176)",
        ),
        sshPublicKey: z.string().optional().describe(
          "SSH public key to inject into the VM via cloud-init",
        ),
        userData: z.string().optional().describe(
          "Additional cloud-config user data",
        ),
        cluster: z.string().optional().describe(
          "Target Harvester cluster name or ID (overrides global cluster)",
        ),
      }),
      execute: async (
        args: {
          name: string;
          namespace?: string;
          cpuCores: number;
          memory: string;
          diskSize: string;
          imageDisplayName: string;
          imageNamespace?: string;
          networkName: string;
          sshPublicKey?: string;
          userData?: string;
          cluster?: string;
        },
        context: BehaviorContext,
      ) => {
        const { server, token } = await resolveCluster(
          context.globalArgs,
          args.cluster ?? context.globalArgs.cluster,
        );
        const namespace = args.namespace ?? context.globalArgs.namespace ??
          "default";
        const imageNamespace = args.imageNamespace ?? namespace;
        const headers = {
          "Authorization": `Bearer ${token}`,
          "Accept": "application/json",
          "Content-Type": "application/json",
        };

        // 1. Resolve image ID
        const imagesUrl =
          `${server}/apis/harvesterhci.io/v1beta1/namespaces/${imageNamespace}/virtualmachineimages`;
        const imagesRes = await fetch(imagesUrl, { headers });
        if (!imagesRes.ok) {
          throw new Error(
            `Failed to list images: ${imagesRes.status} ${await imagesRes
              .text()}`,
          );
        }
        const imagesData = await imagesRes.json() as {
          items?: HarvesterImageItem[];
        };
        const image = imagesData.items?.find((i: HarvesterImageItem) =>
          i.spec?.displayName === args.imageDisplayName
        );
        if (!image || !image.metadata?.name) {
          throw new Error(
            `Image with display name '${args.imageDisplayName}' not found in namespace '${imageNamespace}'`,
          );
        }
        const imageId = image.metadata.name;
        const storageClassName = image.status?.storageClassName ||
          `longhorn-${imageId}`;

        // 2. Prepare Cloud-Init
        let cloudConfig = args.userData || "#cloud-config\n";
        if (args.sshPublicKey) {
          if (!cloudConfig.includes("ssh_authorized_keys:")) {
            cloudConfig += `\nssh_authorized_keys:\n  - ${args.sshPublicKey}\n`;
          }
        }
        if (!cloudConfig.startsWith("#cloud-config")) {
          cloudConfig = "#cloud-config\n" + cloudConfig;
        }
        const userDataBase64 = btoa(cloudConfig);

        // 3. Create Cloud-Init Secret
        const secretUrl = `${server}/api/v1/namespaces/${namespace}/secrets`;

        // Try deleting the old secret if it exists (for rerun scenarios)
        await fetch(`${secretUrl}/${args.name}`, { method: "DELETE", headers });

        const secretRes = await fetch(secretUrl, {
          method: "POST",
          headers,
          body: JSON.stringify({
            apiVersion: "v1",
            kind: "Secret",
            metadata: {
              name: args.name,
              namespace,
            },
            type: "Opaque",
            data: {
              userdata: userDataBase64,
            },
          }),
        });

        if (!secretRes.ok) {
          throw new Error(
            `Failed to create cloud-init secret: ${secretRes.status} ${await secretRes
              .text()}`,
          );
        }

        // 4. Build manifest
        const manifest = {
          apiVersion: "kubevirt.io/v1",
          kind: "VirtualMachine",
          metadata: {
            name: args.name,
            namespace,
            labels: {
              "harvesterhci.io/vmName": args.name,
            },
            annotations: {
              "harvesterhci.io/volumeClaimTemplates": JSON.stringify([{
                metadata: {
                  name: `${args.name}-rootdisk`,
                  annotations: {
                    "harvesterhci.io/imageId": `${imageNamespace}/${imageId}`,
                  },
                },
                spec: {
                  accessModes: ["ReadWriteMany"],
                  resources: { requests: { storage: args.diskSize } },
                  volumeMode: "Block",
                  storageClassName,
                },
              }]),
            },
          },
          spec: {
            runStrategy: "RerunOnFailure",
            template: {
              metadata: {
                labels: { "harvesterhci.io/vmName": args.name },
              },
              spec: {
                domain: {
                  cpu: { cores: args.cpuCores, sockets: 1, threads: 1 },
                  memory: { guest: args.memory },
                  devices: {
                    disks: [
                      {
                        name: "rootdisk",
                        bootOrder: 1,
                        disk: { bus: "virtio" },
                      },
                      { name: "cloudinitdisk", disk: { bus: "virtio" } },
                    ],
                    interfaces: [
                      { name: "default", model: "virtio", bridge: {} },
                    ],
                  },
                  resources: {
                    limits: { cpu: String(args.cpuCores), memory: args.memory },
                    requests: { cpu: "250m", memory: "1Gi" },
                  },
                },
                networks: [
                  {
                    name: "default",
                    multus: { networkName: args.networkName },
                  },
                ],
                volumes: [
                  {
                    name: "rootdisk",
                    persistentVolumeClaim: {
                      claimName: `${args.name}-rootdisk`,
                    },
                  },
                  {
                    name: "cloudinitdisk",
                    cloudInitNoCloud: { secretRef: { name: args.name } },
                  },
                ],
              },
            },
          },
        };

        // 5. Create VM
        const vmUrl =
          `${server}/apis/kubevirt.io/v1/namespaces/${namespace}/virtualmachines`;
        const createRes = await fetch(vmUrl, {
          method: "POST",
          headers,
          body: JSON.stringify(manifest),
        });

        if (!createRes.ok) {
          throw new Error(
            `Failed to provision VM: ${createRes.status} ${await createRes
              .text()}`,
          );
        }

        const item = await createRes.json();

        const vm = {
          id: item.metadata?.uid || "",
          name: item.metadata?.name || args.name,
          namespace: item.metadata?.namespace || namespace,
          status: item.status?.printableStatus || "Unknown",
          node: item.status?.nodeName || "",
        };
        const handle = await context.writeResource(
          "vm",
          `${vm.namespace}-${vm.name}`,
          vm,
        );

        return { dataHandles: [handle] };
      },
    },
    getVmIp: {
      description:
        "Get the IP address of a VirtualMachine (polls until available)",
      arguments: z.object({
        name: z.string().describe("Name of the VM"),
        namespace: z.string().optional().describe(
          "Namespace of the VM (defaults to global namespace or 'default')",
        ),
        timeoutSeconds: z.number().default(300).describe(
          "How long to wait for the IP address",
        ),
        outputName: z.string().optional().describe(
          "Resource name to store the IP under. Defaults to <namespace>-<name>-ip. Pass a stable value when the VM name varies per run but downstream consumers reference a fixed data name.",
        ),
        cluster: z.string().optional().describe(
          "Target Harvester cluster name or ID (overrides global cluster)",
        ),
      }),
      execute: async (
        args: {
          name: string;
          namespace?: string;
          timeoutSeconds: number;
          outputName?: string;
          cluster?: string;
        },
        context: BehaviorContext,
      ) => {
        const { server, token } = await resolveCluster(
          context.globalArgs,
          args.cluster ?? context.globalArgs.cluster,
        );
        const namespace = args.namespace ?? context.globalArgs.namespace ??
          "default";
        const url =
          `${server}/apis/kubevirt.io/v1/namespaces/${namespace}/virtualmachineinstances/${args.name}`;

        const headers = {
          "Authorization": `Bearer ${token}`,
          "Accept": "application/json",
        };

        const startTime = Date.now();
        const timeoutMs = args.timeoutSeconds * 1000;

        context.logger.info(
          `Polling for IP address of VM ${namespace}/${args.name}...`,
        );

        while (Date.now() - startTime < timeoutMs) {
          const res = await fetch(url, { headers });
          if (res.ok) {
            const data = await res.json();
            const ip = data.status?.interfaces?.[0]?.ipAddress;
            if (ip) {
              context.logger.info(`VM is up with IP: ${ip}`);
              const ipName = args.outputName || `${namespace}-${args.name}-ip`;
              const handle = await context.writeResource("ip", ipName, {
                ipAddress: ip,
              });
              return { dataHandles: [handle] };
            }
          } else if (res.status !== 404) {
            context.logger.warn(
              `Unexpected status from API: ${res.status} ${res.statusText}`,
            );
          }

          // Wait 5 seconds before polling again
          await new Promise((r) => setTimeout(r, 5000));
        }

        throw new Error(
          `Timed out waiting for IP address after ${args.timeoutSeconds} seconds.`,
        );
      },
    },
    waitVmStopped: {
      description:
        "Wait for a VirtualMachine to reach the Stopped state (polls; issues an explicit stop as a fallback)",
      arguments: z.object({
        name: z.string().describe("Name of the VM"),
        namespace: z.string().optional().describe(
          "Namespace of the VM (defaults to global namespace or 'default')",
        ),
        timeoutSeconds: z.number().default(300).describe(
          "How long to wait for the VM to stop",
        ),
        graceSeconds: z.number().default(60).describe(
          "Seconds to wait for a graceful guest shutdown before issuing an explicit KubeVirt stop",
        ),
        cluster: z.string().optional().describe(
          "Target Harvester cluster name or ID (overrides global cluster)",
        ),
      }),
      execute: async (
        args: {
          name: string;
          namespace?: string;
          timeoutSeconds: number;
          graceSeconds: number;
          cluster?: string;
        },
        context: BehaviorContext,
      ) => {
        const { server, token } = await resolveCluster(
          context.globalArgs,
          args.cluster ?? context.globalArgs.cluster,
        );
        const namespace = args.namespace ?? context.globalArgs.namespace ??
          "default";
        const headers = {
          "Authorization": `Bearer ${token}`,
          "Accept": "application/json",
          "Content-Type": "application/json",
        };
        const vmUrl =
          `${server}/apis/kubevirt.io/v1/namespaces/${namespace}/virtualmachines/${args.name}`;

        const startTime = Date.now();
        const timeoutMs = args.timeoutSeconds * 1000;
        const graceMs = args.graceSeconds * 1000;
        let stopRequested = false;

        context.logger.info(
          `Waiting for VM ${namespace}/${args.name} to stop...`,
        );

        while (Date.now() - startTime < timeoutMs) {
          const res = await fetch(vmUrl, { headers });
          if (!res.ok) {
            if (res.status === 404) {
              throw new Error(`VM ${namespace}/${args.name} not found`);
            }
            context.logger.warn(
              `Unexpected status from API: ${res.status} ${res.statusText}`,
            );
          } else {
            const data = await res.json();
            const status = data.status?.printableStatus || "Unknown";
            if (status === "Stopped") {
              context.logger.info(`VM is Stopped.`);
              const handle = await context.writeResource(
                "vm",
                `${namespace}-${args.name}`,
                {
                  id: data.metadata?.uid || "",
                  name: data.metadata?.name || args.name,
                  namespace: data.metadata?.namespace || namespace,
                  status,
                  node: data.status?.nodeName || "",
                },
              );
              return { dataHandles: [handle] };
            }
            // If a graceful guest shutdown hasn't landed in time, issue an
            // explicit KubeVirt stop so the root-disk PVC is released.
            if (!stopRequested && Date.now() - startTime > graceMs) {
              context.logger.info(
                `Grace period elapsed (status=${status}); issuing explicit stop.`,
              );
              const stopRes = await fetch(`${vmUrl}/stop`, {
                method: "PUT",
                headers,
                body: "{}",
              });
              if (!stopRes.ok && stopRes.status !== 409) {
                context.logger.warn(
                  `Stop subresource returned ${stopRes.status}: ${await stopRes
                    .text()}`,
                );
              }
              stopRequested = true;
            }
          }
          await new Promise((r) => setTimeout(r, 5000));
        }

        throw new Error(
          `Timed out waiting for VM to stop after ${args.timeoutSeconds} seconds.`,
        );
      },
    },
    createImageFromVm: {
      description:
        "Create a VirtualMachineImage by exporting a VM's root-disk volume (the VM should be stopped)",
      arguments: z.object({
        vmName: z.string().describe("Name of the source VM"),
        namespace: z.string().optional().describe(
          "Namespace of the VM and image (defaults to global namespace or 'default')",
        ),
        displayName: z.string().describe(
          "Display name for the new image (passed to provisionVm's imageDisplayName)",
        ),
        imageName: z.string().optional().describe(
          "Kubernetes object name for the image. Defaults to the displayName.",
        ),
        pvcName: z.string().optional().describe(
          "PVC to export. Defaults to <vmName>-rootdisk.",
        ),
        timeoutSeconds: z.number().default(1800).describe(
          "How long to wait for the image export to complete",
        ),
        cluster: z.string().optional().describe(
          "Target Harvester cluster name or ID (overrides global cluster)",
        ),
      }),
      execute: async (
        args: {
          vmName: string;
          namespace?: string;
          displayName: string;
          imageName?: string;
          pvcName?: string;
          timeoutSeconds: number;
          cluster?: string;
        },
        context: BehaviorContext,
      ) => {
        const { server, token } = await resolveCluster(
          context.globalArgs,
          args.cluster ?? context.globalArgs.cluster,
        );
        const namespace = args.namespace ?? context.globalArgs.namespace ??
          "default";
        const headers = {
          "Authorization": `Bearer ${token}`,
          "Accept": "application/json",
          "Content-Type": "application/json",
        };

        const imageName = args.imageName || args.displayName;
        const pvcName = args.pvcName || `${args.vmName}-rootdisk`;
        const imagesUrl =
          `${server}/apis/harvesterhci.io/v1beta1/namespaces/${namespace}/virtualmachineimages`;

        // Delete any existing image(s) with this name or display name (for
        // rerun scenarios). Harvester's admission webhook enforces uniqueness
        // on spec.displayName, and UI-created images get a random metadata.name
        // (e.g. image-xxxxx), so we must match on displayName, not just name.
        // Deletion is async via finalizers, so we poll until the conflicting
        // objects are actually gone before POSTing the new one.
        const listImages = async (): Promise<HarvesterImageItem[]> => {
          const res = await fetch(imagesUrl, { headers });
          if (!res.ok) return [];
          const data = await res.json() as { items?: HarvesterImageItem[] };
          return (data.items || []).filter((i: HarvesterImageItem) =>
            i.metadata?.name === imageName ||
            i.spec?.displayName === args.displayName
          );
        };
        let stale = await listImages();
        for (const img of stale) {
          if (!img.metadata?.name) continue;
          const delRes = await fetch(`${imagesUrl}/${img.metadata.name}`, {
            method: "DELETE",
            headers,
          });
          // Harvester rejects deletion (422) when the image still backs a
          // volume, i.e. a workspace was provisioned from it. There is no
          // safe rerun in that case — surface a clear, actionable error.
          if (delRes.status === 422) {
            throw new Error(
              `Cannot recreate image '${args.displayName}': it is still in use ` +
                `by an existing volume/VM. Stop and delete the dependent ` +
                `workspace(s), or build the new image under a different ` +
                `displayName. Harvester said: ${await delRes.text()}`,
            );
          }
        }
        // Deletion is async via finalizers; wait for the objects to clear.
        const deleteDeadline = Date.now() + 120000;
        while (stale.length > 0 && Date.now() < deleteDeadline) {
          await new Promise((r) => setTimeout(r, 3000));
          stale = await listImages();
        }
        if (stale.length > 0) {
          throw new Error(
            `Timed out waiting for existing image(s) with display name ` +
              `'${args.displayName}' to delete before recreating.`,
          );
        }

        // Create the image, exporting from the VM's root-disk volume.
        const createRes = await fetch(imagesUrl, {
          method: "POST",
          headers,
          body: JSON.stringify({
            apiVersion: "harvesterhci.io/v1beta1",
            kind: "VirtualMachineImage",
            metadata: { name: imageName, namespace },
            spec: {
              displayName: args.displayName,
              sourceType: "export-from-volume",
              pvcName,
              pvcNamespace: namespace,
            },
          }),
        });
        if (!createRes.ok) {
          throw new Error(
            `Failed to create image: ${createRes.status} ${await createRes
              .text()}`,
          );
        }

        // Poll until the image reports Imported / 100% progress.
        const imageUrl = `${imagesUrl}/${imageName}`;
        const startTime = Date.now();
        const timeoutMs = args.timeoutSeconds * 1000;

        context.logger.info(
          `Exporting image '${args.displayName}' from PVC ${namespace}/${pvcName}...`,
        );

        while (Date.now() - startTime < timeoutMs) {
          const res = await fetch(imageUrl, { headers });
          if (res.ok) {
            const data = await res.json() as HarvesterImageItem;
            const conditions: K8sCondition[] = data.status?.conditions || [];
            const imported = conditions.find((c: K8sCondition) =>
              c.type === "Imported"
            );
            const progress = data.status?.progress;
            if (
              imported?.status === "False" &&
              imported?.reason === "ImportFailed"
            ) {
              throw new Error(
                `Image export failed: ${imported.message || "unknown error"}`,
              );
            }
            if (imported?.status === "True" || progress === 100) {
              context.logger.info(`Image '${args.displayName}' is ready.`);
              const handle = await context.writeResource(
                "image",
                `${namespace}-${imageName}`,
                {
                  id: data.metadata?.uid || "",
                  name: data.metadata?.name || imageName,
                  displayName: data.spec?.displayName || args.displayName,
                  namespace: data.metadata?.namespace || namespace,
                  status: "Imported",
                  progress: 100,
                },
              );
              return { dataHandles: [handle] };
            }
            context.logger.info(`Export progress: ${progress ?? 0}%`);
          } else if (res.status !== 404) {
            context.logger.warn(
              `Unexpected status from API: ${res.status} ${res.statusText}`,
            );
          }
          await new Promise((r) => setTimeout(r, 5000));
        }

        throw new Error(
          `Timed out waiting for image export after ${args.timeoutSeconds} seconds.`,
        );
      },
    },
    deleteVm: {
      description:
        "Delete a VirtualMachine (and, by default, its cloud-init secret and root-disk PVC) for cleanup after image capture",
      arguments: z.object({
        name: z.string().describe("Name of the VM"),
        namespace: z.string().optional().describe(
          "Namespace of the VM (defaults to global namespace or 'default')",
        ),
        deleteVolumes: z.boolean().default(true).describe(
          "Also delete the VM's cloud-init secret and <name>-rootdisk PVC. Safe once an image has been captured from the volume.",
        ),
        timeoutSeconds: z.number().default(120).describe(
          "How long to wait for the VM object to disappear",
        ),
        cluster: z.string().optional().describe(
          "Target Harvester cluster name or ID (overrides global cluster)",
        ),
      }),
      execute: async (
        args: {
          name: string;
          namespace?: string;
          deleteVolumes: boolean;
          timeoutSeconds: number;
          cluster?: string;
        },
        context: BehaviorContext,
      ) => {
        const { server, token } = await resolveCluster(
          context.globalArgs,
          args.cluster ?? context.globalArgs.cluster,
        );
        const namespace = args.namespace ?? context.globalArgs.namespace ??
          "default";
        const headers = {
          "Authorization": `Bearer ${token}`,
          "Accept": "application/json",
          "Content-Type": "application/json",
        };

        const vmUrl =
          `${server}/apis/kubevirt.io/v1/namespaces/${namespace}/virtualmachines/${args.name}`;

        // Delete the VirtualMachine (cascades to its VMI). A 404 means it is
        // already gone, which is fine for an idempotent cleanup step.
        const delRes = await fetch(vmUrl, { method: "DELETE", headers });
        if (!delRes.ok && delRes.status !== 404) {
          throw new Error(
            `Failed to delete VM: ${delRes.status} ${await delRes.text()}`,
          );
        }
        context.logger.info(
          `Requested deletion of VM ${namespace}/${args.name}.`,
        );

        // Best-effort cleanup of the resources provisionVm created alongside the
        // VM. These are not garbage-collected automatically by Harvester.
        if (args.deleteVolumes) {
          const secretUrl =
            `${server}/api/v1/namespaces/${namespace}/secrets/${args.name}`;
          const secretRes = await fetch(secretUrl, {
            method: "DELETE",
            headers,
          });
          if (!secretRes.ok && secretRes.status !== 404) {
            context.logger.warn(
              `Could not delete cloud-init secret: ${secretRes.status} ${await secretRes
                .text()}`,
            );
          }

          const pvcUrl =
            `${server}/api/v1/namespaces/${namespace}/persistentvolumeclaims/${args.name}-rootdisk`;
          const pvcRes = await fetch(pvcUrl, { method: "DELETE", headers });
          if (!pvcRes.ok && pvcRes.status !== 404) {
            context.logger.warn(
              `Could not delete root-disk PVC: ${pvcRes.status} ${await pvcRes
                .text()}`,
            );
          }
        }

        // Poll until the VM object is actually gone (deletion is async via
        // finalizers) so downstream steps can rely on it being absent.
        const startTime = Date.now();
        const timeoutMs = args.timeoutSeconds * 1000;
        while (Date.now() - startTime < timeoutMs) {
          const res = await fetch(vmUrl, { headers });
          if (res.status === 404) {
            context.logger.info(`VM ${namespace}/${args.name} deleted.`);
            const handle = await context.writeResource(
              "vm",
              `${namespace}-${args.name}`,
              {
                id: "",
                name: args.name,
                namespace,
                status: "Deleted",
                node: "",
              },
            );
            return { dataHandles: [handle] };
          }
          await new Promise((r) => setTimeout(r, 3000));
        }

        throw new Error(
          `Timed out waiting for VM ${namespace}/${args.name} to delete after ${args.timeoutSeconds} seconds.`,
        );
      },
    },
  },
};
