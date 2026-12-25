# Security of ComfyUI-MCP Agent Panel

For anyone who reviews this package. It describes the version it ships with.

## What the panel does

The panel adds a chat to ComfyUI's sidebar. The chat talks to an AI agent that runs as a
separate program, `comfyui-mcp`, which the user installs and starts. The agent can read and
change the open workflow through the panel.

The package has no ComfyUI nodes and no Python dependencies of its own. Its Python code
adds routes to ComfyUI's web server. It starts no process, installs no package and runs no
code that it received.

The panel can ask ComfyUI-Manager to install or update a node pack or to restart ComfyUI,
when the user or their agent asks for it. ComfyUI-Manager does that work under its own
security level.

## Who can use the routes

**ComfyUI has no login, and this package doesn't add one.** The checks below refuse requests
from other sites' pages. As with ComfyUI's own routes, a page counts as ComfyUI's own if this
ComfyUI serves it, or if its address and the requested address have the same name and port
(80 and 443 count as one). The checks do not stop a program that can reach ComfyUI and
imitates its page. Whoever starts ComfyUI with `--listen` should let only trusted people reach
it, as for ComfyUI itself.

- **Page check** (`_cross_origin_denial` in `__init__.py`): refuses a request that names another
  site's page. One that names no page passes, as a program's does.
- **Private check** (`_private_denial`): the same, and a request that names no page must
  come from ComfyUI's computer.
- **This computer only** (`_register_launcher_routes`): the panel's page, in a browser on
  ComfyUI's computer.
- **Owner setting**: the page check, and other computers are refused until whoever starts
  ComfyUI sets a variable in its environment.
  - `COMFYUI_MCP_MODEL_DOWNLOAD` (`_access` in `py/model_download.py`): without it, a request
    must come from ComfyUI's computer while ComfyUI listens only there. 1 allows every
    caller, 0 switches downloads off.
  - `COMFYUI_MCP_MEDIA_TRASH` (`_needs_setting` in `py/media_routes.py`): without it, moving
    files to the trash and back needs the private check, and emptying the trash works only on
    ComfyUI's computer. 1 allows both from other computers. Emptying always needs the
    panel's page.

What counts as ComfyUI's computer is decided by `_same_machine` in `__init__.py`: the
connection comes from the same computer, no proxy says that it passed the request on, and the
Host and the page both name this computer and ComfyUI's port. So a page opened through a
reverse proxy, a tunnel or Docker normally counts as another computer. Known cases that can't
be recognised:

- A proxy on ComfyUI's computer that replaces the Host and adds nothing, when a program without
  a page calls through it.
- A tunnel that makes ComfyUI look like `localhost` with the same port on both ends, such as an
  SSH port forward.
- A port forward on ComfyUI's computer to ComfyUI's own network address, if it keeps the port
  number and ComfyUI is opened by the computer's name.

All routes start with `/comfyui_mcp_panel`.

| Routes | Check | What they do |
|---|---|---|
| `GET /version`, `GET /status` | none | Version, features, whether an agent answers. ComfyUI's folder is only told to a caller on the same computer. If two entries in `custom_nodes` are, or may be, the same panel folder, `GET /version` also gives their names, after the private check. |
| `POST /advertise_bridge` | page | The agent says where it listens. A local address must be a loopback one. A public one needs a signature, which the browser checks. |
| `GET /bridge_url` | page | That address. The public one only after the private check. |
| `GET /backends`, `POST /connect`, `POST /disconnect`, `POST /reload`, `POST /hard_restart` | private | Which agent programs are installed, and the command that starts the agent. They start and stop nothing. |
| `GET /launcher/status`, `POST /launcher/start`, `POST /launcher/handshake` | this computer only | Three fixed requests to the user's own launcher on 127.0.0.1. Its token stays on the server. |
| `GET /apps`, `POST /apps`, `GET /apps/{id}`, `POST /apps/{id}/run`, `GET /apps/{id}/runs/{prompt_id}` | page | Saved apps, in one folder, named by UUID. Running one queues its workflow in this ComfyUI. A new app never replaces an existing one. At most 500 apps, 24 MB each and 1 GB together. |
| `PUT /apps/{id}`, `DELETE /apps/{id}`, `GET /apps/{id}/bundle`, `GET /apps/{id}/thumbnail` | private | Change, delete and export a saved app, and its picture. |
| `GET /media/list` | page | Lists files in ComfyUI's output, input and temp folders. |
| `POST /media/trash`, `POST /media/restore`, `POST /media/empty-trash` | owner setting | Move those files to a trash folder and back, and delete what is in it. |
| `POST /models/download`, `GET /models/download/{id}`, `GET /models/downloads`, `POST /models/download/{id}/cancel` | owner setting | Download a model into ComfyUI's models folder. |
| `GET /civitai/media` | page | CivitAI pictures, without the user's sign-in. |
| `POST /civitai/api`, `GET /civitai/download` | private | A fixed list of CivitAI requests, and workflow files. The user's CivitAI sign-in is sent only where the CivitAI view needs it. |
| `POST /civitai/oauth/start`, `POST /civitai/oauth/complete`, `POST /civitai/oauth/cancel`, `GET /civitai/oauth/status`, `POST /civitai/oauth/logout` | private | CivitAI sign-in. |
| `POST /training/resolve-paths`, `GET /training/file`, `GET /training/list-outputs` | private | Pictures for LoRA training, from ComfyUI's folders and the training folder. |
| `POST /workflow/recover-save` | ComfyUI's page only | Replaces an existing workflow, if it is still the one the page read. |

File paths are judged by their text first, then resolved and checked again. They can't leave
their folder.

During a CivitAI sign-in on ComfyUI's computer, the package also listens on a temporary port
of 127.0.0.1 for a few minutes. It answers only CivitAI's return address, with the random value
of that sign-in.

## Which hosts are contacted

By the Python code:

| Host | Why |
|---|---|
| 127.0.0.1 | The agent's port, the user's launcher, and this ComfyUI. If ComfyUI listens on one certain address, that address is used for ComfyUI. |
| `civitai.red`, `auth.civitai.com`, `image.civitai.com` | CivitAI search, sign-in and pictures. Redirects are followed only over https and only to public addresses. Workflow files come only from CivitAI's own hosts and its storage. |
| Hugging Face (`huggingface.co`, `hf.co`, the mirror `hf-mirror.com`), CivitAI (`civitai.com`, `civitai.red`), `github.com`, ModelScope (`modelscope.cn`, `modelscope.ai`) | Model downloads. Redirects are followed only to these sites and their download servers (`_MODEL_HOSTS` and `_DOWNLOAD_SERVERS` in `py/model_download.py`), only over https and only to public addresses. The address is checked again while connecting. Only `.safetensors`, `.sft` and `.gguf` files, up to a size limit. |

By the browser, besides links that the user opens:

| Host | Why |
|---|---|
| The agent's address | The chat. This computer by default, or what the user or the signed address names. |
| The agent's own computer | API keys that the user types. They go only to a loopback address or to the host of the connected agent. |
| `api.comfy.org` | The newest version of this package, for the update note. |
| `cmcp-apps-registry.artokun.workers.dev` | The community app gallery: when the user opens it, runs or stars an app from it, or publishes one. Publishing sends the app, its workflow, its picture and a chosen name. |
| Ports 8247 and 5173 on this or ComfyUI's computer, or an address the user types | The user's own Calliope program, when they use it. |

Pictures and videos in an agent's reply or a CivitAI description load only from ComfyUI's own
server (`ownMedia` in `web/js/lib/rich-text.js`). A result of ComfyUI is requested there by its
file name, folder and type, and a CivitAI picture through `GET /civitai/media`, whatever host
the text names. Everything else, and a result that this server doesn't have, appears as a link
and loads when the user opens it.

## What is stored

| Where | What |
|---|---|
| ComfyUI's user folder, `comfyui-mcp-panel/civitai-oauth.json` | The CivitAI sign-in. Readable by the user's account only, on systems with file permissions. |
| ComfyUI's user folder, `comfyui-mcp-panel/apps` | Saved apps. |
| ComfyUI's output, input and temp folders | The trash folder. |
| ComfyUI's models folder | Downloaded models, and unfinished downloads. |
| The browser | Chats, settings, the agent's address and pairing key, and two random keys for the app gallery. API keys typed into the panel's key fields are not stored there. |

The package reads one file of the agent, `~/.comfyui-mcp/launcher.json`, for the launcher's
port and token, and pictures in the agent's training folder. It reads no login files of other
programs.

## What the registry's scan reports

The scan looks for patterns in text, in this file too, so the patterns are described here in
words.

| Finding | File | Reason | Limit |
|---|---|---|---|
| Network | `__init__.py` | One HTTP request to the launcher, one socket to the agent's port. | Loopback only |
| Network | `py/apps_routes.py` | Queues a saved app's workflow. | This ComfyUI only, no redirects |
| Network | `py/civitai_proxy.py` | CivitAI requests. | The hosts above |
| Network | `py/model_download.py` | Model downloads. | The owner setting, the hosts above |
| Network | `web/js/comfyui-mcp-panel.js`, `web/js/lib/restart-tab-identity.js` | Messages over the WebSocket to the agent. | The connected agent |
| Network | `web/js/comfyui-mcp-panel.js`, `web/js/lib/unpack-link-verify.js` | ComfyUI's own method for wiring two nodes. | No network |
| Network | `web/changelog.json` | Old release notes name two socket methods. | Text only |
| Environment | `__init__.py` | The agent's port, ComfyUI's address and folder, and where agent programs are installed. | Read only |
| Environment | `py/apps_routes.py`, `py/training_routes.py` | The folders for apps and training. | Read only |
| Environment | `py/model_download.py`, `py/media_routes.py` | The owner settings, and the size limit for downloads. | Read only |
| Scripts in SVG | `web/js/comfyui-mcp-panel.js`, `web/changelog.json` | The panel draws its icons as SVG and reads ComfyUI's fields for execution errors. Release notes name both words. | No script in any picture |

## Reporting a problem

Please don't describe a security problem in a public issue. Open an issue at
https://github.com/artokun/comfyui-mcp-panel/issues that only asks for a private contact.
