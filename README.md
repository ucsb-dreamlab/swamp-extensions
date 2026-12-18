# UCSB DreamLab Swamp Extensions

A library of [Swamp](https://github.com/swamp-club/swamp) extensions maintained
by UCSB DreamLab (`@ucsb-dreamlab`).

## Extensions

| Extension | Type | Description |
| --- | --- | --- |
| [`@ucsb-dreamlab/coder`](extensions/behaviors/coder/README.md) | Behaviors | Coder deployment administration (templates, workspaces, users, deprecation notices) |
| [`@ucsb-dreamlab/esri-ago-admin`](extensions/behaviors/esri-ago-admin/README.md) | Behaviors | Esri ArcGIS Online organization administration (user listing and auditing) |
| [`@ucsb-dreamlab/harvester`](extensions/behaviors/harvester/README.md) | Behaviors | Harvester / KubeVirt cluster, VM, and VirtualMachineImage management |
| [`@ucsb-dreamlab/ucsb-campus-api`](extensions/behaviors/ucsb-campus-api/README.md) | Behaviors | UCSB Academic Calendar, Academic Curriculums, and Campus Events APIs |

## Repository Structure

Each extension lives in its own self-contained subdirectory under
`extensions/<kind>/<name>/` with `paths.base: manifest`:

```text
extensions/
└── behaviors/
    ├── coder/
    │   ├── manifest.yaml
    │   ├── quality.yaml
    │   ├── README.md
    │   ├── LICENSE
    │   ├── coder.ts
    │   └── coder_test.ts
    ├── esri-ago-admin/
    │   ├── manifest.yaml
    │   ├── quality.yaml
    │   ├── README.md
    │   ├── LICENSE
    │   ├── ago_client.ts
    │   ├── users.ts
    │   └── users_test.ts
    ├── harvester/
    │   ├── manifest.yaml
    │   ├── quality.yaml
    │   ├── README.md
    │   ├── LICENSE
    │   ├── cluster.ts
    │   └── cluster_test.ts
    └── ucsb-campus-api/
        ├── manifest.yaml
        ├── README.md
        ├── LICENSE
        ├── ucsb_client.ts
        ├── academic_calendar.ts
        ├── academic_calendar_test.ts
        ├── academic_curriculums.ts
        ├── academic_curriculums_test.ts
        ├── events.ts
        └── events_test.ts
```

## Using Extensions in Other Projects

### From the Swamp Registry

```sh
swamp extension trust add ucsb-dreamlab
swamp extension pull @ucsb-dreamlab/ucsb-campus-api
```

### From a Local Checkout

```sh
swamp extension source add ~/src/swamp-extensions
```

## Development

Run tests and format/quality checks from the repository root using Swamp's
bundled Deno (`~/.swamp/deno/deno`):

```sh
~/.swamp/deno/deno test extensions/behaviors/ucsb-campus-api
swamp extension fmt extensions/behaviors/ucsb-campus-api/manifest.yaml --check
swamp extension quality extensions/behaviors/ucsb-campus-api/manifest.yaml --isolated --json
swamp extension push extensions/behaviors/ucsb-campus-api/manifest.yaml --dry-run --json
```
