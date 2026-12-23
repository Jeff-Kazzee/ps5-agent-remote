# 6. HTTP API

The server listens on `http://127.0.0.1:8765` (local only). The page and
the MCP server use this API, and your own scripts can too. Send the header
`X-Client: <name>` to label your actions in the Activity feed.

Any call that needs the console opens the Remote Play session first if it
isn't open.

## Status

| Method | Path | Returns |
|---|---|---|
| GET | `/api/state` | Power, running app, linked, connected, keyboard state, `protected_content`, message |
| GET | `/api/activity` | Last 60 actions |
| GET | `/api/debug` | Video stats and the raw discovery reply |

## Screen and input

| Method | Path | Body | Notes |
|---|---|---|---|
| GET | `/api/screen.jpg?w=1280&enhance=1&crop=0.75,0,0.25,0.2` | | Wait up to two seconds for a frame decoded after the request. Reject stale, protected or disconnected pictures with HTTP 503. Add `live=1` to prevent auto-connect. The `X-Frame-Time` header is the picture's time. Send it back as `after` to get the next newer picture without that wait. `w` from 320 to 1920. `enhance=1` brightens dark scenes. `crop` is x,y,w,h as fractions |
| POST | `/api/play` | `{"steps": [{"left": [1,0], "hold": ["CROSS"], "ms": 400}], "frame_every_ms": 500, "width": 960, "enhance": false}` | Timed controller states, up to 30 s total. Returns `{"frames": [{"t", "jpeg_b64"}]}` (max 12 plus a final frame) |
| GET | `/api/shortcuts` | | The running game and its saved moves, as `{"game", "shortcuts": {name: steps}}` |
| POST | `/api/shortcuts` | `{"name": "Rifle", "steps": [...]}` | Save a move for the running game, with steps as in `/api/play`. Empty steps remove it. Presses nothing |
| POST | `/api/press` | `{"buttons": ["DOWN","CROSS"], "hold_ms": 100, "gap_ms": 250}` | Taps in order |
| POST | `/api/text` | `{"text": "lofi", "submit": true}` | PS5 keyboard must be open |
| POST | `/api/action/home` | | Home screen |
| POST | `/api/action/wake` | | Power on from rest mode |
| POST | `/api/action/rest` | | Rest mode |
| POST | `/api/action/connect` | | Open the session now |
| POST | `/api/action/release` | | Cancel active and queued input, release all buttons and triggers, and center both sticks. Keep Remote Play connected |
| POST | `/api/action/disconnect` | | Close the session |

Buttons: `UP DOWN LEFT RIGHT CROSS CIRCLE SQUARE TRIANGLE L1 R1 L2 R2 L3 R3
OPTIONS SHARE PS TOUCHPAD` (`SHARE` is the Create button).

### Stopping and taking over

Send `POST /api/action/release` with no body to stop input. It works even
when idle or still connecting. The server revokes the current owner before
resetting the controller. It does not wait for a tap, sequence or timed
movement to finish. A successful response confirms local handling only.
It cannot undo a button press already received by the console.

A new manual button press or stick gesture takes over immediately. HTTP
input can return `ok: false` if the controller is busy or the request was
canceled. Never replay a canceled action automatically.

### Assist Mode

Use the remote's own page on `127.0.0.1` or `localhost` at the configured
port. The server checks the Host and requires any browser Origin to match
it for HTTP and WebSocket connections. Local MCP requests omit Origin.
Leaving a tab cancels its pending input even during a slow request body.
Home and Rest from the same tab release its held controls before acting.

`POST /api/assist` accepts a title request for Terraria. Retain the returned
session privately. A request does not authorize input. Only a browser
WebSocket can send `assist_start` or `assist_stop` with the current
`request_id` from state. The server pushes `assist` progress messages.
After Start, POST the session for a fresh JPEG. Return the session, frame,
observed_title and observation as described in [Assist Mode](03-agents.md#assist-mode).
The server chooses each action. No button list or arbitrary command is accepted.

General HTTP input after the initial request is reserved for the manual browser. The
browser receives an ephemeral `manual` key over its socket for the
`X-Manual-Key` header on manual actions and text. Closing the socket
retires it. This separates the MCP interface from manual controls on a
trusted local computer. It is not authentication against local software.
`X-Client` only labels activity. The legacy `X-Assist-Id` press hook does
not operate this route. Never retry a rejected call without its ID.

### WebSocket `/ws`

For held buttons and sticks with low delay:

```json
{"type": "button", "button": "CROSS", "action": "press", "seq": 1}
{"type": "button", "button": "CROSS", "action": "release", "seq": 2}
{"type": "stick", "stick": "left", "phase": "start", "x": 0.0, "y": -1.0, "seq": 3}
{"type": "button", "button": "R2", "action": "press", "force": 0.4, "seq": 4}
{"type": "button", "button": "R2", "action": "adjust", "force": 0.8, "seq": 5}
{"type": "release_all", "seq": 6}
```

`{"type": "shortcut", "name": "Rifle", "seq": 5}` runs a saved move and takes
over from anyone else. Any later press or release stops it. The reply is
`{"type": "shortcut", "name", "ok", "error"}`.

`force`, from 0 to 1, is how far L2 or R2 is pulled. It defaults to 1.
`adjust` changes a trigger you already hold, and cannot take control back.

Stick values run from -1.0 to 1.0. Up is negative `y`.
Send `start` on pointer down, `move` during the drag and `end` at (0, 0)
on release. Only a fresh start can reclaim a stick after takeover. Legacy
stick messages without a phase treat each nonzero position as fresh input.

Send `release_all` before changing layouts and when the window loses focus
or the page hides. It releases only the sending socket's input. The server
also releases the owner on socket close. A five-second heartbeat helps
detect silent drops, but detection time varies. Reconnect with no holds.

Increment `seq` per socket. On `{"type":"input_reset","seq":3}`, clear
local gestures only if this is the current socket and 3 was the last
sequence sent. Start at zero before the first message. Global releases also
notify idle sockets to cancel pending Space activation. Do not echo a reset
or replay held input.

Pip is run by the page with `{"type": "helper_on"}`, `helper_off`,
`helper_stop`, and `{"type": "helper_ask", "text": "..."}`. The server answers
with `{"type": "helper", "view": {"phase", "doing", "messages", "total",
"version"}}`, which is also in `/api/state`. Pip's own tools send
`X-Client: helper` and an `X-Helper-Key` that changes each time Claude Code
starts. They are refused unless the player's request is running.

### WebSocket `/ws/video`

The PS5's original H.264 video, for Live view. Each binary message is one
picture. The first byte is `1` for a key picture and `0` for any other. The rest
is Annex B H.264, and a key picture starts with its SPS and PPS. The first
message is always a key picture. The PS5 sends one when a session starts and then
only now and then, so a client that joins later may wait. If the client reads too
slowly, the server drops the backlog and starts again at the next key picture. This socket does not
open a Remote Play connection, and sends nothing while the screen is protected.

## Setup

| Method | Path | Body |
|---|---|---|
| POST | `/api/sign-in` | `{"npsso": "<token or the whole {\"npsso\":...} line>"}` |
| POST | `/api/link` | `{"pin": "12345678"}` |

## PlayStation Network

| Method | Path | Notes |
|---|---|---|
| GET | `/api/psn/status` | `{"configured": true}` once signed in |
| GET | `/api/psn/presence` | Online status and current game |
| GET | `/api/psn/library?q=elden&limit=25&refresh=0` | Owned and played games |
| GET | `/api/psn/store?q=hades&limit=10` | Store search with price and `owned` |

PSN calls are rate limited by the psnawp library to about one request every
3 seconds. The library list is cached for 30 minutes.

## Example (PowerShell)

```powershell
$h = @{ "X-Client" = "my-script" }
Invoke-RestMethod http://127.0.0.1:8765/api/press -Method Post -Headers $h `
  -ContentType application/json -Body '{"buttons":["PS"]}'
Invoke-WebRequest http://127.0.0.1:8765/api/screen.jpg -OutFile screen.jpg
```
