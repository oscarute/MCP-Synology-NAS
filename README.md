# MCP-Synology-NAS

An MCP server that exposes a Synology NAS through the official DSM WebAPI.

It covers File Station, Download Station, Synology Photos, Container Manager
and DSM system management with purpose-built tools, and reaches everything else
through a guarded generic bridge to the raw DSM WebAPI.

## Why the generic bridge exists

DSM exposes several hundred APIs and Synology publicly documents only a
fraction of them. Shipping one tool per API is neither possible nor useful, so
this server takes a two-layer approach:

- **Curated tools** for the things you actually do every day. They validate
  input, resolve DSM's asynchronous background tasks, translate numeric error
  codes into sentences, and enforce the path allowlist.
- **`list_dsm_apis` + `call_dsm_api`** for everything else: Surveillance
  Station, Hyper Backup, certificates, users and groups, the firewall,
  Synology Drive, task scheduler, and any API a future DSM version adds.

The bridge is not a privilege escalation. Every call still runs as the DSM
account you configured and is bounded by that account's permissions. It is
gated behind a separate switch only because it bypasses the path allowlist and
the read-only heuristics the curated tools apply.

## Tools

### File Station — browse and read

| Tool | Purpose |
| --- | --- |
| `list_shared_folders` | Discover the shared folders the account can reach |
| `list_files` | List a folder with paging, sorting and extension filters |
| `get_file_info` | Size, timestamps, owner and permissions for specific items |
| `search_files` | Indexed DSM search by name, extension, size or modified time |
| `read_file` | Read a text file inline, size-capped and binary-safe |
| `get_folder_size` | Recursive size and item count of folders |
| `get_file_checksum` | MD5 of a file without downloading it |

### File Station — write, archive and share

| Tool | Purpose |
| --- | --- |
| `create_folder` | Create folders, optionally with parents |
| `create_upload_url` | One-time URL to upload a binary or large file with `curl` |
| `write_file` | Create a small text file from content in the call |
| `edit_file` | Replace one exact passage of a text file |
| `append_file` | Add text to the end of a text file |
| `rename_file` | Rename in place |
| `move_files` / `copy_files` | Relocate or duplicate, waiting for completion |
| `delete_files` | Permanent delete, separately gated |
| `compress_files` | Create a ZIP or 7z archive, optionally encrypted |
| `extract_archive` | Extract ZIP, 7z, RAR, TAR or GZ |
| `list_archive_contents` | Inspect an archive without extracting it |
| `create_sharing_link` | Public link with optional expiry and password |
| `list_sharing_links` / `delete_sharing_link` | Audit and revoke public links |

### Download Station

| Tool | Purpose |
| --- | --- |
| `list_download_tasks` | All tasks with progress and speed |
| `get_download_task` | Full detail for specific tasks |
| `create_download_task` | Queue HTTP, FTP or magnet downloads |
| `control_download_task` | Pause, resume or remove tasks |
| `get_download_station_info` | Version, throughput and schedule |

Downloads stay in `waiting` at 0% until the DSM account has a default download
folder. See [Preparing the DSM account](#preparing-the-dsm-account).

### Synology Photos

| Tool | Purpose |
| --- | --- |
| `list_photo_albums` | Albums in the personal or shared space |
| `list_photos` | Photos and videos with EXIF, location and tags |
| `list_photo_folders` | Navigate the Photos folder tree |
| `search_photos` | Search by subject, place, person or filename |

### Container Manager

| Tool | Purpose |
| --- | --- |
| `list_containers` | Containers with state, CPU and memory |
| `get_container_details` | Ports, mounts, environment, network |
| `control_container` | Start, stop, restart, or update a standalone container |
| `list_container_images` | Stored images, their id and size |
| `delete_container_image` | Delete an image no container uses |
| `list_projects` | Projects with their containers and available image updates |
| `control_project` | Start, stop, build, clean or update a project |
| `get_project_update_result` | Continue an update while new images download |

`control_project` `update` downloads newer images while the project keeps
running, then stops the whole project and rebuilds it, and then deletes
the previous images once unused (needs `SYNOLOGY_ALLOW_DELETE`). When standalone
containers share an outdated `latest` image, the affected projects are stopped
first and Container Manager's own image update downloads it and recreates
those containers; the projects are then rebuilt as usual. It refuses the project that runs this server,
since that would cut the connection.

`control_container` `update` uses Container Manager's image update for a
standalone container on a `latest` tag. It refuses containers in a project,
and images that a project also uses, because Container Manager would recreate
those containers without stopping their project.

### System

| Tool | Purpose |
| --- | --- |
| `get_system_info` | Model, DSM version, serial, uptime, temperature |
| `get_resource_usage` | Live CPU, memory, disk I/O and network |
| `get_storage_info` | Volumes, disks, free space and SMART health |
| `list_installed_packages` | Which DSM packages exist and are running |
| `list_shares_admin` | Shared folder configuration and encryption |
| `list_active_connections` | Who is connected and over which protocol |
| `control_system_power` | Reboot or shut down the NAS |

### Generic bridge

| Tool | Purpose |
| --- | --- |
| `list_dsm_apis` | Discover every API this DSM exposes |
| `call_dsm_api` | Invoke any DSM WebAPI method |

`get_container_details` redacts values whose names suggest a credential, but
`call_dsm_api` returns DSM's raw responses, container environments included.
Keep `SYNOLOGY_ALLOW_GENERIC_API` off unless you need it.

## Security model

The server assumes it is being driven by an AI client, so the defaults are the
safe ones and every dangerous capability is opt-in.

**Layer 1 — the DSM account.** Create a dedicated non-administrator user in
DSM and grant it only the shared folders it needs. Nothing this server does can
exceed what that account is allowed to do. Never point it at an admin account.
Then sign in with it once, as described in
[Preparing the DSM account](#preparing-the-dsm-account).

**Layer 2 — the policy switches.** Independent of DSM permissions:

| Setting | Default | Effect |
| --- | --- | --- |
| `SYNOLOGY_READONLY` | `true` | Every mutating tool is hidden and refused |
| `SYNOLOGY_ALLOW_DELETE` | `false` | Deletion refused even when writes are on |
| `SYNOLOGY_ALLOW_SYSTEM_CONTROL` | `false` | No reboot, shutdown or container control |
| `SYNOLOGY_ALLOW_GENERIC_API` | `false` | `call_dsm_api` is hidden |
| `SYNOLOGY_ALLOWED_PATHS` | empty | Restrict File Station to specific folders |
| `SYNOLOGY_DENIED_PATHS` | empty | Always-blocked folders |
| `SYNOLOGY_MAX_READ_BYTES` | `1048576` | Cap on inline file reads and on files edited in place |
| `SYNOLOGY_UPLOAD_PATHS` | empty | Restrict `create_upload_url` further, to these folders |

Paths are validated before every File Station call. Traversal segments are
rejected outright rather than resolved, because a resolved path can still
escape an allowlist through a symlink on the NAS.

Tools that can never succeed under the current policy are hidden from the tool
list rather than advertised and then refused, so the model does not keep
retrying them.

**Layer 3 — the transport.** In HTTP mode `SYNOLOGY_MCP_TOKEN` is required and
every client must send `Authorization: Bearer <token>`; the server refuses to
start without it. Only set `SYNOLOGY_ALLOW_NO_AUTH=true` if another layer in
front of it authenticates clients.

### Suggested rollout

1. **Read-only.** Defaults as shipped. Confirm the tools see what you expect.
2. **Scoped writes.** Set `SYNOLOGY_READONLY=false` and
   `SYNOLOGY_ALLOWED_PATHS` to one or two working folders.
3. **Operations.** Enable delete, system control or the generic bridge only
   once you trust the setup.

## Uploading files

`write_file` carries the content inside the tool call, which stops being
practical at a few KB. For images, video or anything over 20 KB the client
asks `create_upload_url` for a one-time URL and sends the raw file to it:

```bash
curl -sS -X PUT -H 'x-upload-token: <token>' -T ./clip.mp4 \
  'https://mcp.mynas.synology.me/upload/<id>'
```

To enable it, set `SYNOLOGY_PUBLIC_URL` to the public address of the server,
and allow that host in the network settings of the environment that runs
`curl` (in Claude, the allowed domains of code execution or of the cloud
environment). It needs HTTP mode and `SYNOLOGY_READONLY=false`; otherwise the
tool is hidden and the endpoint does not exist.

| Setting | Default | Effect |
| --- | --- | --- |
| `SYNOLOGY_PUBLIC_URL` | empty | Public `https` address; empty disables uploads |
| `SYNOLOGY_UPLOAD_MAX_BYTES` | `209715200` | Largest file accepted (200 MB) |
| `SYNOLOGY_UPLOAD_TTL_SECONDS` | `900` | Lifetime of each URL |
| `SYNOLOGY_UPLOAD_RATE_PER_MINUTE` | `30` | Requests to the endpoint, from all clients together |
| `SYNOLOGY_UPLOAD_TEMP_DIR` | system temp | Where files wait to be verified, inside the container |

How it is protected:

- The token is 32 random bytes, works once and is bound to the path, size and
  SHA-256 given when the URL was created. It travels in a header, so it does
  not end up in proxy access logs, and only its hash is kept in memory.
- The file is streamed to a temporary file in the container, never into a
  shared folder. Only when its size and SHA-256 match is it sent to DSM.
- The path policy, links leading out of the shared folder and `overwrite` are
  all checked again at that point.
- A failed upload spends the URL and leaves no temporary file. A restart
  forgets pending URLs; ask for another one.

| Status | `error` | Meaning |
| --- | --- | --- |
| 201 | | Stored; returns `path`, `size` and `sha256` |
| 400 | `size_mismatch`, `upload_interrupted` | Fewer bytes than declared |
| 401 | `token_missing`, `token_invalid` | The URL is not spent |
| 403 | `path_refused` | The path is no longer allowed |
| 409 | `file_exists` | The file exists and `overwrite` is false |
| 410 | `token_expired`, `token_used` | Ask for a new URL |
| 413 | `size_exceeded` | More bytes than declared |
| 422 | `sha256_mismatch` | The content is not the declared one |
| 429 | `rate_limited`, `busy` | Retry with the same URL |
| 502, 507 | `storage_failed`, `no_space` | DSM or the disk refused the file |

DSM offers no documented atomic write. Uploads and edits hand DSM the complete
file in one call and then check the stored size, and edits of the same file
through this server are queued, but another program could still write to the
file at the same moment. `expected_sha256` narrows that window.

## Installation

The image is published on Docker Hub as
[`oscarute/mcp-synology-nas`](https://hub.docker.com/r/oscarute/mcp-synology-nas)
for x86-64 and ARM64 models; ARM64 is supported but has not been tested on
real hardware. The steps below use only the DSM web interface.

### Preparing the DSM account

Some DSM applications only finish setting up a user the first time that user
opens them, so sign in once with the account the server will use:

1. In **Control Panel → User & Group**, create the dedicated non-administrator
   user. Give it access to the shared folders it needs and to the applications
   you want to use, such as File Station and Download Station.
2. Open DSM in a private browser window and sign in as that user.
3. Open **File Station**. Until this is done, searches can fail for the
   account.
4. If you use the download tools, open **Download Station** and choose a
   default download folder when it asks for one. The user needs write access to
   that folder. Until this is done, DSM accepts new downloads but leaves them
   in `waiting` at 0%, even when `create_download_task` names a destination.
5. Sign out.

Repeat these steps if you ever recreate the user.

### Installing the container

1. In File Station, create a folder named `mcp-synology` inside the `docker`
   shared folder.
2. Download [`compose.yaml`](compose.yaml) from this repository, edit it as
   described in [Configuration](#configuration) and upload it into
   `docker/mcp-synology/`.
3. In **Container Manager → Project → Create**, name the project
   `mcp-synology`, set the path to `/docker/mcp-synology` and choose to use
   the existing `compose.yaml`. Container Manager pulls the image and starts
   the container.

### Updating

Container Manager shows **Update available** next to the image when a new
`latest` is published. Then, in **Project**, stop `mcp-synology`, choose
**Action → Build** and start it again; it pulls the new image and recreates
the container. Your `compose.yaml` is not touched.

Connected Claude conversations reconnect on their own after the restart.

### Building from source

Download the repository (**Code → Download ZIP**), extract it next to your
`compose.yaml` and replace the `image:` line with `build: ./MCP-Synology-NAS-main`.

## Configuration

Everything is configured in a single file, `compose.yaml`: no `.env` or other
files are needed. Edit the values in its `environment` block;
`SYNOLOGY_URL`, `SYNOLOGY_USER` and `SYNOLOGY_PASSWORD` are required and
everything else has a safe default. Each setting is documented inline.

- `SYNOLOGY_INSECURE_TLS` defaults to `"true"` because `SYNOLOGY_URL` is
  normally a LAN IP, and DSM's certificate never matches an IP. It is scoped
  to this client's connection pool rather than disabling TLS verification for
  the whole process. Set it to `"false"` only when `SYNOLOGY_URL` uses the
  hostname the certificate was issued for.
- A literal `$` in any value must be written as `$$`, or Compose treats it as
  a variable reference.
- Set `SYNOLOGY_MCP_TOKEN` to a long random value: it is the only credential
  the Claude connector sends.
- Once filled in, `compose.yaml` holds credentials: keep it private and never
  publish your filled-in copy.
- `build.context` defaults to `./MCP-Synology-NAS-main`, matching the
  layout above. If `compose.yaml` sits next to the `Dockerfile` (for example
  in a `git clone`), set it to `.`. GitHub names the extracted folder
  `<repository>-<branch>`, so a fork or another branch produces a different
  name: adjust `context` to match it exactly (it is case-sensitive).

The container binds to `127.0.0.1:3020`, so only a reverse proxy running on
the NAS can reach it.

### Local stdio

For a desktop MCP client running on the same machine:

```bash
npm install
npm run build
SYNOLOGY_MCP_TRANSPORT=stdio node dist/index.js
```

## Reaching a NAS that sits behind your home router

Claude connects to the MCP server from Anthropic's infrastructure over HTTPS,
so the server has to be reachable from the internet. The simplest way when it
runs on the NAS is DSM's built-in reverse proxy.

### DSM reverse proxy

**Requirements**

- Your router has a public IP address and is **not** behind CG-NAT.
- The router forwards TCP port 443 (HTTPS) to port 443 of the NAS's local IP
  address.
- A DSM hostname, such as a Synology DDNS name (`mynas.synology.me`), with a
  certificate that covers the subdomain you will use.

All the settings below live in **Control Panel → Login Portal → Advanced**.

**1. Access Control Profile.** Create a profile named `Claude` with these
rules, in this order:

| Action | Source | Purpose |
| --- | --- | --- |
| Allow | `160.79.104.0/21` | Anthropic's outbound range, used by Claude connectors |
| Allow | `153.61.208.0/20` | Anthropic's second outbound range |
| Allow | `192.168.1.0/24` | Your local network; adjust it to your own subnet |
| Deny | All | Everything else |

Anthropic may change its IP ranges; check its
[list of outbound addresses](https://platform.claude.com/docs/en/api/ip-addresses)
if the connector stops reaching the server.

**2. Reverse Proxy.** Create a rule named `MCP`:

| | Protocol | Hostname | Port |
| --- | --- | --- | --- |
| Source | HTTPS | A subdomain of your choice, e.g. `mcp.mynas.synology.me` | 443 |
| Destination | HTTP | `localhost` | 3020 |

In the source section, set **Access control profile** to `Claude`, then save.
The destination port matches the `ports` entry in `compose.yaml`.

### Alternatives

If you would rather not open port 443, or the MCP server runs on another host
that needs to reach DSM, use a private overlay network or a tunnel instead:

- **Tailscale** — install on the NAS and the host running this server, then use
  the NAS's tailnet address. Simplest option, no router changes.
- **WireGuard** — a manual tunnel if you already run one.
- **frp / Cloudflare Tunnel** — a reverse tunnel initiated from the NAS.

## Claude connector configuration

1. In Claude, open the connector settings and choose **Add custom connector**.
2. Give the connector a name of your choice.
3. Enter the URL of your MCP server as configured in the reverse proxy, for
   example `https://mcp.mynas.synology.me/`.
4. Choose the option without login (no OAuth).
5. Add the header `Authorization: Bearer <token>`, where `<token>` is the
   value of `SYNOLOGY_MCP_TOKEN` in your `compose.yaml`.

## Endpoints

| Path | Purpose |
| --- | --- |
| `POST /` or `POST /mcp` | MCP Streamable HTTP endpoint |
| `PUT /upload/<id>` | File upload, authenticated by its own one-time token |
| `GET /healthz` | Liveness, active sessions, exposed tool count, active policy |

`/healthz` reports the policy in force, so the running security posture is
auditable without reading the container environment.

## Behaviour worth knowing

- **Session renewal.** DSM invalidates sessions on idle timeout, duplicate
  login and reboot. The client detects codes 106, 107 and 119, re-authenticates
  once and replays the call, so this never surfaces as a tool failure.
- **Idle sessions.** Most clients never close their MCP session, so the server
  drops those idle for `SYNOLOGY_MCP_SESSION_IDLE_MINUTES` (60 by default).
  Clients then start a new one on their own.
- **API discovery.** Endpoint paths and version ranges are read from
  `SYNO.API.Info` at runtime and cached, so the same build works across DSM 6
  and DSM 7 and against APIs that moved between CGI handlers.
- **Background tasks.** Copy, move, delete, compress, extract, folder size and
  checksum all run asynchronously on the NAS. Each tool polls to completion
  instead of returning a task id, and reports partial progress if the timeout
  elapses.
- **Error messages.** DSM returns numeric codes inside a 200 OK body, and the
  same number means different things per API family. Codes are translated
  against the correct table and phrased as something you can act on.

## Development

```bash
npm ci
npm test
```

The tests run the real HTTP server and an MCP client against a simulated DSM.

## Reference

Built against Synology's published *File Station API*, *Download Station API*
and *DSM Login Web API* guides, plus runtime discovery via `SYNO.API.Info`.

## License

[MIT](LICENSE). Originally created by [Mrquj](https://github.com/Mrquj/mcp-server-synology).
This project is not affiliated with or endorsed by Synology Inc.
