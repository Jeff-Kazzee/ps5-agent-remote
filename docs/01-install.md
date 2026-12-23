# 1. Install

You need a Windows 10 or 11 PC, 64-bit. You do not type any commands, and you do
not need an administrator account for this part.

1. Open the [newest release](https://github.com/Jeff-Kazzee/ps5-agent-remote/releases/latest)
   and download **PS5-Remote.zip**.
2. Right-click the ZIP file and choose **Extract All**. Pick a folder you will
   keep, such as Documents. PS5 Remote runs from that folder.
3. In the new folder, open **Set up PS5 Remote**. Windows may warn that it does
   not know who made the file. See [Windows warnings](#windows-warnings).
4. Wait a few minutes. A window says what is happening. When it is done, your
   browser opens and guides you through the PS5 part.

Next: [2. PS5 setup](02-ps5-setup.md) describes the same steps as that page.

## Every day

Open **PS5 Remote** on the desktop or in the Start menu. It starts what it needs
and opens the live picture. If the PS5 is resting, it offers **Wake PS5**. If
the PS5 can't be found, it offers **Find my PS5** and keeps your link. Opening
it never presses a button on the PS5.

**PS5 Remote settings** in the Start menu can open it when you sign in to
Windows, link a PS5, or turn it off. It keeps running after you close the
browser, until you turn it off or shut down the PC.

With Windows Voice Access, say "Open PS5 Remote".

## Windows warnings

The project does not have a paid signing certificate, so Windows can't tell who
made the files. You may see:

- **A security warning when you open Set up PS5 Remote.** Choose **Run**. If the
  window says "Windows protected your PC", choose **More info**, then **Run anyway**.
- **A question about Python and your network.** Choose **Allow**, for private
  networks. The PS5 sends its picture to this PC, and Windows blocks it otherwise.
  On an account that isn't an administrator, Windows asks for an administrator's
  password. If that isn't you, you need their help once.
- **Smart App Control blocked a file.** Some Windows 11 PCs have this on. It
  [blocks these file types](https://support.microsoft.com/en-us/topic/smart-app-control-has-blocked-an-app-with-a-dangerous-file-extension-60343058-66f2-4548-b978-e484e13abe89)
  when they come from the internet, so PS5 Remote does not work there yet.

## Updating

Choose **Turn off PS5 Remote** in **PS5 Remote settings**. Download the new ZIP
and extract it over the same folder, then open **Set up PS5 Remote** again. Your sign-in and PS5 link are kept.

From version 0.2, close the old PS5 Agent Remote window first. The new version
reminds you if you forget. If you made a
`.env.local` file in the old folder, copy it into the new folder before you open
**Set up PS5 Remote**.

With Git, run `git pull` and then open **Set up PS5 Remote**. It checks
`native\ps5bridge.dll` and gets the right one if yours is damaged or older.

## Removing

In **PS5 Remote settings**, turn off opening with Windows and choose **Turn off
PS5 Remote**. Then delete the shortcuts and the folder. To remove the PS5 link
too, delete `C:\Users\<you>\.ps5-remote`.

## Installing by hand

For developers. **Set up PS5 Remote** does all of this. It also works in a Git
clone.

### 1.1 Install Python

You need Python 3.11 or newer.

1. Open **PowerShell** (press Start, type `powershell`, press Enter).
2. Check whether Python is already there:

   ```powershell
   py --version
   ```

   If it prints `Python 3.11` or higher, skip to 1.2.
3. Otherwise install it with winget:

   ```powershell
   winget install Python.Python.3.12
   ```

   Or download it from https://www.python.org/downloads/windows/. In the
   installer, tick **Add python.exe to PATH**.
4. Close and reopen PowerShell, then run `py --version` again.

### 1.2 Download PS5 Agent Remote

**With Git:**

```powershell
cd $HOME
git clone https://github.com/Jeff-Kazzee/ps5-agent-remote.git
cd ps5-agent-remote
```

**Without Git:** on the GitHub page click **Code**, then **Download ZIP**.
Extract it to a folder you will keep, for example
`C:\Users\<you>\ps5-agent-remote`, and `cd` into that folder in PowerShell.

All commands below run from inside this folder.

### 1.3 Install the Python packages

```powershell
py -3.12 -m venv .venv
.venv\Scripts\python.exe -m pip install --upgrade pip
.venv\Scripts\python.exe -m pip install -r requirements.txt
```

This creates a private Python environment in `.venv` and installs the
packages into it. If `py -3.12` says the version isn't installed, use the
version you have, for example `py -3.11`.

### 1.4 Get the native library

The Remote Play connection lives in `native\ps5bridge.dll`. Download the
prebuilt file, or [build it yourself](07-building.md).

1. Open the project's **Releases** page on GitHub and download
   `ps5bridge.dll` from the newest release.
2. Put it in the `native` folder, so the path is `native\ps5bridge.dll`.
3. Check that the file matches the release:

   ```powershell
   Get-FileHash native\ps5bridge.dll -Algorithm SHA256
   ```

   The hash must equal the one in `native\ps5bridge.dll.sha256`. If it
   doesn't, delete the file and download it again. PS5 Remote checks this
   too, and won't load a file that doesn't match.

The release DLL is built by GitHub Actions from this repository's source,
using [`tools/build_native.py`](../tools/build_native.py). The workflow is in
[`.github/workflows/build-native.yml`](../.github/workflows/build-native.yml).

### 1.5 Start it

Double-click **`start.cmd`**. A console window shows the server's messages, and
your browser goes to http://127.0.0.1:8765. Close the window to stop.
