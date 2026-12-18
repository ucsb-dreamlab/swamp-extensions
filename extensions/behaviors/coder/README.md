# @ucsb-dreamlab/coder

Swamp behavior package for administering a [Coder](https://coder.com) deployment
via the Coder REST API and the `coder` CLI, authenticating ephemerally with
vault-backed admin credentials or an explicit session token.

This extension bundles:

- `@ucsb-dreamlab/coder` — Verify authentication (`whoami`), list templates
  (`list_templates`), push Terraform templates (`push_template`), update
  template metadata and autostop schedules (`update_template_settings`), list
  users and workspaces (`list_users`, `list_workspaces`,
  `list_workspace_emails`), and coordinate quarterly template deprecation
  (`check_quarter_transition`, `compose_deprecation_email`).

## Installation

```sh
swamp extension trust add ucsb-dreamlab
swamp extension pull @ucsb-dreamlab/coder
```

## Prerequisites

- The `coder` CLI must be installed on `PATH` (or configured via `coderBinary`)
  when running `push_template`.
- Store Coder admin credentials in a Swamp vault before running any method:

```sh
swamp vault put default CODER_ADMIN_PWD
```

## Usage

Create a behavior definition referencing your vaulted credentials via
`${{ vault.get(default, ...) }}`:

```yaml
type: "@ucsb-dreamlab/coder"
name: coder-prod
globalArguments:
  endpoint: https://coder.example.edu
  adminEmail: admin@example.edu
  adminPassword: ${{ vault.get("default", "CODER_ADMIN_PWD") }}
```

Run methods through the Swamp CLI:

```sh
# Verify authentication
swamp behavior run coder-prod whoami --json

# List templates
swamp behavior run coder-prod list_templates --json

# Push a template version
swamp behavior run coder-prod push_template \
  --input templateName=2027-winter \
  --input directory=coder-templates/2027-winter \
  --input activate=true \
  --json

# Update autostop schedule (4h default TTL, 1h activity bump)
swamp behavior run coder-prod update_template_settings \
  --input templateName=2027-winter \
  --input defaultTtlHours=4 \
  --input activityBumpHours=1 \
  --json
```

## License

MIT — see [LICENSE](LICENSE) for details.
