# gteam Licensing

GTeam components use different licenses. Check the license in each component directory.

## Native desktop application

The native desktop client in [apps/desktop-cpui](./apps/desktop-cpui/) declares **GPL-3.0-or-later** in its [Cargo manifest](./apps/desktop-cpui/Cargo.toml). See its [license](./apps/desktop-cpui/LICENSE).

## Apache-2.0 Components

The following components are licensed under the **Apache License 2.0**:

- **Legacy Tauri desktop application** (`apps/desktop/` including `src-tauri/`)
- **MCP Server** (`packages/mcp-server/`)
- **Shared Library** (`packages/shared/`)

These components may be used, modified, and distributed under the terms of the Apache License 2.0.
See the `LICENSE` file in each component directory for full license text.

## AGPL-3.0 Component

The **Server** component (`apps/server/`) is licensed under the **GNU Affero General Public License v3.0 (AGPL-3.0-only)**.

This means:
- If you run a modified version of the server accessible over a network, you must make the complete source code of your modified version available to users of that service.
- Any derivative works must also be licensed under AGPL-3.0.

See `apps/server/LICENSE` for full license text.

## Commercial Licensing

If the AGPL-3.0 license does not suit your use case for the server component, **commercial licensing options are available** from the author.

For commercial licensing inquiries, please contact:
- GitHub: [@ncwtf](https://github.com/ncwtf)

## Root License

The repository root and build configuration are licensed under Apache-2.0.
See the root `LICENSE` file for details.

## Trademark

The **gteam** name and logo are trademarks of Hunter (ncwtf) and are excluded from the code licenses listed above.
Use of the gteam name and logo requires separate permission.
