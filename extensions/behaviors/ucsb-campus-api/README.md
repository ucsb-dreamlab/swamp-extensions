# @ucsb-dreamlab/ucsb-campus-api

Swamp behavior package for querying UCSB Campus APIs (`api.ucsb.edu`) using a
vault-backed `ucsb-api-key` header.

This extension bundles three behaviors:

- `@ucsb-dreamlab/academic-calendar` — UCSB Academic Quarter Calendar API v1
  (`get_current_quarter`, `list_quarters`, `get_current_session`,
  `list_sessions`)
- `@ucsb-dreamlab/academic-curriculums` — UCSB Academic Curriculums API v3
  (`get_class`, `search_classes`, `get_class_section`,
  `get_class_space_availability`, `get_finals`)
- `@ucsb-dreamlab/events` — UCSB Campus Events / Localist API v1
  (`list_events`)

## Installation

```sh
swamp extension trust add ucsb-dreamlab
swamp extension pull @ucsb-dreamlab/ucsb-campus-api
```

## Prerequisites

Store your UCSB Developer Portal API key in a Swamp vault before running any
behavior:

```sh
swamp vault put default UCSB_API_KEY
```

All `baseUrl` settings enforce `https://` to protect the `ucsb-api-key` header
in transit.

## Usage

Create behavior definitions that reference your vaulted key via
`${{ vault.get(default, UCSB_API_KEY) }}`:

```yaml
type: "@ucsb-dreamlab/academic-calendar"
name: ucsb-academic-calendar
globalArguments:
  apiKey: "${{ vault.get(default, UCSB_API_KEY) }}"
```

```yaml
type: "@ucsb-dreamlab/academic-curriculums"
name: ucsb-academic-curriculums
globalArguments:
  apiKey: "${{ vault.get(default, UCSB_API_KEY) }}"
```

```yaml
type: "@ucsb-dreamlab/events"
name: ucsb-events
globalArguments:
  apiKey: "${{ vault.get(default, UCSB_API_KEY) }}"
```

Run methods through the Swamp CLI:

```sh
swamp behavior run ucsb-academic-calendar get_current_quarter --json
swamp behavior run ucsb-academic-curriculums search_classes \
  --input quarter=20264 --input subjectCode=CMPSC --json
swamp behavior run ucsb-events list_events \
  --input start=2027-01-04 --input days=14 --json
```

## License

MIT — see [LICENSE](LICENSE) for details.
