# @ucsb-dreamlab/esri-ago-admin

Swamp behavior package for administering an Esri ArcGIS Online organization
using OAuth 2.0 App authentication (`client_credentials`).

This extension bundles:

- `@ucsb-dreamlab/esri-ago-users` — List and audit ArcGIS Online organization
  members (`list_users`), including pagination, server-side filters, and
  inactivity filtering (`inactiveDays` / `lastLoginBefore`).

## Installation

```sh
swamp extension trust add ucsb-dreamlab
swamp extension pull @ucsb-dreamlab/esri-ago-admin
```

## Prerequisites

Create an **OAuth 2.0 credentials** developer item in your ArcGIS Online portal
configured as a **Private application with selected privileges and access** and
**No item access**, with at least:

- **Administrative privileges → Members → View all** (`portal:admin:viewUsers`)

Store the Client ID and Client Secret in a Swamp vault before running any
behavior:

```sh
swamp vault put default AGO_API_CLIENT_ID
swamp vault put default AGO_API_CLIENT_SECRET
```

All `portalUrl` and `tokenUrl` settings enforce `https://` to protect OAuth
credentials and bearer tokens in transit.

## Usage

Create a behavior definition referencing your vaulted OAuth credentials via
`${{ vault.get(default, ...) }}`:

```yaml
type: "@ucsb-dreamlab/esri-ago-users"
name: ago-users
globalArguments:
  portalUrl: "https://example.maps.arcgis.com"
  clientId: "${{ vault.get(default, AGO_API_CLIENT_ID) }}"
  clientSecret: "${{ vault.get(default, AGO_API_CLIENT_SECRET) }}"
```

Run `list_users` through the Swamp CLI:

```sh
# List all organization members (paginated automatically)
swamp behavior run ago-users list_users --json

# List active members who have not signed in for at least 180 days
swamp behavior run ago-users list_users \
  --input inactiveDays=180 \
  --input includeDisabled=false \
  --json

# List members who have not signed in since a specific UTC date
swamp behavior run ago-users list_users \
  --input lastLoginBefore=2026-01-01 \
  --input includeNeverLoggedIn=true \
  --json
```

## License

MIT — see [LICENSE](LICENSE) for details.
