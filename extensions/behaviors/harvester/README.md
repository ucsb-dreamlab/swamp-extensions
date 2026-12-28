# @ucsb-dreamlab/harvester

Swamp behavior package for managing [Harvester](https://harvesterhci.io)
(KubeVirt) clusters, VirtualMachines, and VirtualMachineImages directly over the
Rancher and Kubernetes REST APIs.

This extension bundles:

- `@ucsb-dreamlab/harvester` — List clusters, VMs, images, and VM networks
  (`listClusters`, `listVms`, `listImages`, `listNetworks`); inspect manifests,
  events, PVCs, images, and StorageClasses (`getVm`, `getEvents`, `getPvc`,
  `getImage`, `getStorageClass`); provision, wait for IP/stop, and delete VMs
  (`provisionVm`, `getVmIp`, `waitVmStopped`, `deleteVm`); and export, download,
  and upload VirtualMachineImages (`createImageFromVm`, `getImageLinks`,
  `downloadImage`, `uploadImage`).

## Installation

```sh
swamp extension trust add ucsb-dreamlab
swamp extension pull @ucsb-dreamlab/harvester
```

## Prerequisites

The behavior authenticates with either a Rancher API key or a kubeconfig.

**Rancher API key (recommended).** In Rancher, create an API key under Account &
API Keys, ideally scoped to the Harvester cluster, and store its bearer token
(`access-key:secret-key`) in a Swamp vault:

```sh
swamp vault put default HARVESTER_API_TOKEN
```

**Kubeconfig.** Store a Harvester / Rancher kubeconfig instead:

```sh
swamp vault put default HARVESTER_KUBECONFIG < ~/.kube/harvester.yaml
```

## Usage

Create a behavior definition that references the vaulted credential via
`${{ vault.get(default, ...) }}`. With an API key, give the Rancher URL and the
cluster's name or ID:

```yaml
type: "@ucsb-dreamlab/harvester"
name: dreamlab-harvester
globalArguments:
  rancherUrl: https://rancher.example.edu
  apiToken: ${{ vault.get("default", "HARVESTER_API_TOKEN") }}
  cluster: outerrim
  namespace: dreamlab
```

With a kubeconfig, the cluster defaults to the kubeconfig's first cluster:

```yaml
type: "@ucsb-dreamlab/harvester"
name: dreamlab-harvester
globalArguments:
  kubeconfig: ${{ vault.get("default", "HARVESTER_KUBECONFIG") }}
  namespace: dreamlab
```

Run methods through the Swamp CLI:

```sh
# List VirtualMachineImages in the default namespace
swamp behavior run dreamlab-harvester listImages --json

# List VirtualMachines
swamp behavior run dreamlab-harvester listVms --json

# Export a stopped VM's root disk into a new VirtualMachineImage
swamp behavior run dreamlab-harvester createImageFromVm \
  --input vmName=coder-base-2027-winter \
  --input displayName=coder-base-2027-winter-20261218 \
  --json
```

## License

MIT — see [LICENSE](LICENSE) for details.
