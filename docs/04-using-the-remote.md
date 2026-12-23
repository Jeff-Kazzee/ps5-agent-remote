# 4. Using the remote

Start the server with `start.cmd` and open http://127.0.0.1:8765.

## The page

- **Top bar:** what the PS5 is running, its power state, and whether the
  remote is connected.
- **Screen:** tick **Live view** to see the PS5 screen move, at up to 60
  pictures a second. The page plays the PS5's original video. When that is not
  available, it shows a fast series of photos instead, by itself. If you turn
  Live view on again partway through, photos can show for a while first.
  Both always show the newest picture. Sound stays on the TV. Turning it off or
  disconnecting clears the picture. If no fresh frame arrives or the video
  is protected, the picture disappears. Check the connection and enable
  **Live view** again to retry.
- **Type box:** select a search box on the PS5 first (press ✕ on it so the
  PS5 keyboard opens), then type here and press Enter. Your text replaces
  the keyboard's contents and submits.
- **Home** jumps to the PS5 Home screen.
- **Activity:** everything the remote and agents did, newest first.
  Agent actions have a 🤖.
- **PlayStation Network:** type a game name, then **My library** or
  **Store**. Store results show the price, or **Owned**.
- **Controller:** choose **Standard** for all buttons and both sticks.
  Hold a button to hold it on the console. Drag inside the round pads to
  move the sticks.
- **Power on / Rest mode / Connect / Disconnect.**

- **Give feedback:** write what works, what doesn't, or what you would like,
  then press **Send**. It is also under **Settings** in full screen. GitHub
  opens with your words filled in, and nothing is posted until you press
  **Create** there. You need a free GitHub account, and the post is public.

The Remote Play connection opens on the first button press, screenshot or
Live view, and closes after 15 minutes without input.

## One-handed controls

Under **Controller layout**, choose **Left** or **Right** to put the
controls on the side you can reach most easily. On the PS5 Home screen,
use the D-pad to move, **Cross (✕)** to select and **Circle (○)** to go
back. Both sticks and every other button are in the same group, beside the
picture, and **Click to hold** is under the picture. Choose **Standard**
to return to the default layout.

Choose **Edit favorites** and pick a button in any of the four lists.
Choose **None** to remove a favorite. **Done** closes the editor.
**Reset layout** clears all four favorites and keeps your chosen side.
Changes save immediately in this browser if local storage is available.

## Click to hold

Ordinary controls work as before. Enable **Click to hold** in the active
controller. Choose **Move Right**, then click Cross. Releasing Cross leaves
the left stick pointing right. Choose **Move Right** again to center it,
choose another direction to replace it, or press **Release all**. These
directions are full-strength left-stick movements, separate from the D-pad.
Dragging the left stick takes over from fixed movement.

Use **Hold L1**, **Hold R1**, **Hold L2** or **Hold R2** to toggle a shoulder
button or trigger. Read the Held line or check marks to see active choices.
With Click to hold enabled, the held list and **Release all** stay at the
top as you scroll, on your chosen side. Press **Esc** to release all
holds without moving focus. During Assist, **Stop and take
over** takes priority. Use Tab and Enter or Space for the same actions.
System actions cannot latch.
Leaving the page, switching tabs or layouts, losing focus or connection,
and resetting clear holds. Only the preference is saved.

Try simple movement and individual actions. This does not provide precision
aim or timed combinations. To move both sticks with one mouse, use
[Full screen](#full-screen). Game compatibility has not been verified on hardware.

## Full screen

Choose **Full screen** under the picture. The game fills your screen, Live view
turns on if it was off, and a see-through controller sits in one corner. It
works in any game, and the mouse pointer stays free. This is still a work in
progress.

- **Push the left stick** and let go. It stays there, so you keep walking. Push it
  another way to turn, or **click it to stop**.
- **Drag the right stick** to look around. It springs back when you let go.
- **Click a button** to press it.
- **Right-click a button** to hold it down. Right-click it again to let go. You
  can hold as many as you like.

So one hand can do several things at once. To jump forward, push the left stick
up, let go, and click the jump button. To mine or shoot as you walk, right-click
**R2** too.

A list in the corner shows everything that is held. **Release all** or **Esc**
lets go of all of it. So does leaving the window, losing the connection or the
picture, and leaving full screen.

**Settings** has Live view, the PS5 keyboard and **Click to hold**, which adds
hold buttons for people who can't right-click. It also changes the controller,
and you see each change at once:

- its corner, size and color, and how see-through it is
- which buttons show

Every choice takes only clicks. Click a slider's line to move it there. The
choices are saved in this browser. **Reset look** goes back to the original.

**To leave,** choose **Exit full screen** or press **Esc**. In Chrome and Edge,
the first Esc lets go of what is held and stays in full screen. The next one
closes Settings or leaves. In other browsers one Esc does both.

If the controller covers something in the game, choose another corner in
**Settings**.

## Assist Mode

On **Games**, start one tile to the left of an installed Terraria tile.
Turn on **Live view** and ask a connected assistant that can read images
to open Terraria with Assist Mode. Check the requested title beside the
picture and choose **Start Assist**. The same button becomes **Stop and
take over**. Click it, activate it with Enter or Space, or press a manual
controller button to take control. Keep this tab visible. Losing focus
cancels assistance. Use a second device or a client that can keep working
while the remote has focus.

The assistant stops at launch. Handle title screens yourself. If it cannot
verify a picture, read the reason beside the screen and continue manually.
Requesting Assist disables ordinary agent input until the server restarts. A new Assist
always needs a new request and player start. The route still needs hardware
validation.

## Keyboard shortcuts

Press Tab to move between controls. Enter or Space activates the focused
button. In a favorites list, use the arrow keys to change the selection.
Click the page background to use the PS5 shortcuts below.

| Key | Button |
|---|---|
| Arrow keys | D-pad |
| Enter | ✕ |
| Backspace | ○ |
| T | △ |
| S | □ |
| P | PS |
| O | Options |
| C | Create |
| Q / E | L1 / R1 |
| 1 / 3 | L2 / R2 |

## When the picture goes black

The PS5 hides protected content, such as video apps, from Remote Play. The
page shows a note when this happens. Buttons still work. Press **Home** to
get the picture back.

## Settings

Set these in `.env.local` (one `NAME=value` per line) or as environment
variables before `start.cmd`.

| Setting | Default | Meaning |
|---|---|---|
| `PS5_HOST` | found automatically | The PS5's IP address |
| `REMOTE_PORT` | `8765` | Port for the page and API |
| `PS5_RESOLUTION` | `720p` | `360p`, `540p`, `720p` or `1080p` |
| `PS5_FPS` | `60` | `30` or `60` |
| `IDLE_DISCONNECT_S` | `900` | Close Remote Play after this many idle seconds |
| `PS5_CHIAKI_LOG_MASK` | `7` | Native log detail. `31` logs everything |
| `PS5_REMOTE_URL` | `http://127.0.0.1:8765` | Where the MCP server finds the remote |
| `PS5_REMOTE_HOME` | `~\.ps5-remote` | Where link keys are stored |

Higher resolutions and 60 FPS use more CPU for decoding. 720p is enough for
agents to read menu and store text.
