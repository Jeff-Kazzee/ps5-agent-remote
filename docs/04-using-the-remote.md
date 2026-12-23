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
aim, simultaneous stick control or timed combinations. Game compatibility
has not been verified on hardware.

## Shortcuts

A shortcut is one saved move for one game, such as holding L1 and pushing
the right stick to take a weapon. An AI agent works the move out with you
once ([how](03-agents.md#shortcuts)). After that it is a button under the
picture, and it runs without the agent.

- **Run:** click it. Nothing has to be held, and anything you were holding
  lets go first.
- **Stop:** click it again, press **Esc**, or press any other control.
- **Remove:** click **Remove…**, then the shortcut. Click **Remove…** again
  when you are done.

Only the shortcuts for the game that is running are shown. Some PS5s don't
report which game that is. There, every shortcut shows all the time, so put the
game in its name, such as "GTA rifle". A shortcut
cannot see the screen, so use it where it was made to be used. They are saved
on this PC in `.ps5-remote\shortcuts.json` in your user folder.

## Pip, your helper

Pip is a small character who works the PS5 for you. Ask in your own words,
such as "wake the PS5", "open my game", "take out my rifle" or "turn on
subtitles", and Pip does it and tells you what changed.

1. Install [Claude Code](https://code.claude.com/docs/en/setup) on this PC and
   sign in to it once. Restart the remote if it was running.
2. Click **Call Pip**, then **Turn on Pip**.
3. Type and press Enter, or click **Talk** and speak. **Talk** shows only in a
   browser that can turn speech into words on this PC, and may first download
   an English speech pack.

- **Stop:** click **Stop**, press **Esc**, or use any control. Pip lets go at once,
  and closing the page stops it too.
- **Pip checks first** before it spends money, deletes something, changes an
  account or accepts terms. Click **Yes** or **No**, or type or say it. There is
  no time limit, and no answer means no. If you asked by voice, Pip listens for
  your answer once, and the button shows **Listening…**.
- **Pip is for games**, and for Home, settings and downloads. It does not use
  YouTube or other video apps, because the PS5 hides their picture from it. While
  the picture is hidden, Pip can only go Home or start rest mode. You can still use
  those apps yourself: press this page's buttons and watch your TV.
- **Let go while Pip works:** it cannot move while you are holding something.
- **Speak out loud** uses a voice on your PC. Untick it for silence.
- **Hide** keeps Pip on. **Turn off** ends it and clears the chat.

**What leaves your PC:** your words and pictures of the PS5 go to Anthropic
through Claude Code, and use your Claude plan or API credit. If you connected
PSN, so do your games and play time when Pip looks them up. Pip gets this
remote's PS5 tools only. It cannot run commands or open files on your PC. It is
told to ask you before it buys or deletes anything, but nothing in the code can
recognize a Buy button, so [ask for a password at checkout](02-ps5-setup.md#24-recommended-require-a-password-for-purchases).

**How fast:** Pip needs time to look and think, so it is for getting things
ready, not for fights. Ask it to save a move as a [shortcut](#shortcuts) for
those. The Activity feed shows how long the first press took after each ask.

**Which sign-in:** Pip uses whichever one Claude Code has. This remote never
reads or stores it. [Anthropic's rules](https://code.claude.com/docs/en/legal-and-compliance#authentication-and-credential-use)
let you sign in to Claude Code with your own plan, and ask developers who
offer a product to others to use an API key. To use a key, set
`ANTHROPIC_API_KEY` in `.env.local`.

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
| `PS5_HELPER_MODEL` | `opus` | Claude model Pip thinks with, such as `haiku` or `sonnet` |
| `IDLE_DISCONNECT_S` | `900` | Close Remote Play after this many idle seconds |
| `PS5_CHIAKI_LOG_MASK` | `7` | Native log detail. `31` logs everything |
| `PS5_REMOTE_URL` | `http://127.0.0.1:8765` | Where the MCP server finds the remote |
| `PS5_REMOTE_HOME` | `~\.ps5-remote` | Where link keys are stored |

Higher resolutions and 60 FPS use more CPU for decoding. 720p is enough for
agents to read menu and store text.
