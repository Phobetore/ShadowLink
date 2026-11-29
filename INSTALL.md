# Installing ShadowLink

This guide assumes you are not a developer. You do not need to know how to code.
Set aside about twenty minutes, follow the steps in order, and at the end a
folder in your vault will be shared with the people you chose.

If you get stuck, jump to [If something goes wrong](#if-something-goes-wrong).

---

## First, the one thing to understand

ShadowLink has two halves.

1. **The server.** One small program, running on one machine. It stores the
   shared folder and passes changes between everybody. It does not need to be
   powerful — an old laptop, a Raspberry Pi or a €4 VPS is plenty.
2. **The plugin.** Installed in each person's Obsidian, in each vault that takes
   part.

Exactly one person sets up the server. Everybody, including that person, installs
the plugin.

There is no account anywhere. What identifies a share is four settings that
everyone types identically, plus a key the server generates for you.

---

## Step 1: run the server

Do this once, on the machine that will host the share.

### What you need

[Node.js](https://nodejs.org) version 22, the one every test runs on. To check
what you have, open a terminal — PowerShell on Windows, Terminal on macOS or
Linux — and run:

```bash
node --version
```

If it prints something lower than `v22`, or an error, install the LTS version
from [nodejs.org](https://nodejs.org) and try again.

### Get it running

```bash
git clone https://github.com/Phobetore/ShadowLink
cd ShadowLink
npm install
npm run server
```

You should see something like:

```
========================================
  SHADOWLINK SERVER
========================================
  Port:       4000
  Creds file: ./data/SHADOWLINK_ADMIN_CREDS.txt
========================================

ShadowLink server listening on ws://0.0.0.0:4000
```

Leave that terminal open. Closing it stops the server.

### Get your server key

On the very first start, the server writes a file called
`data/SHADOWLINK_ADMIN_CREDS.txt`. Open it and find the line beginning with
`SERVER_KEY=`. It looks like `sk_` followed by a long string of characters.

**That key is the password to your server.** Anyone who has it can join. Send it
to your collaborators the way you would send a password — a password manager, a
private message, anything that is not a public channel. Do not put it in a public
repository or a shared document.

### Let the others reach it

If everyone is on the same home or office network, your address is the machine's
local IP: something like `ws://192.168.1.20:4000`. On Windows `ipconfig` will
tell you; on macOS and Linux, `ip addr` or `ifconfig`.

If people need to connect from elsewhere, you have the usual options: a port
forward on your router, a VPN such as [Tailscale](https://tailscale.com), or a
small VPS. A VPN is the easiest thing that is also safe.

> **Encryption.** By default the server speaks plain `ws://`, which is fine on a
> home network or inside a VPN. Across the open internet, put a reverse proxy in
> front of it (Caddy, Nginx or Traefik) so people connect over `wss://` instead,
> and use that `wss://` address in the plugin. ShadowLink does not yet encrypt
> your notes from the server itself — see [SECURITY.md](SECURITY.md).

### Keeping it running

When you close the terminal, the server stops. To keep it alive, the usual
approaches all work: `systemd` on Linux, a scheduled task on Windows, `pm2`, or
`screen`/`tmux`. Anything that restarts it on boot is enough — the server picks
up its state from the `data/` folder.

To check on it from outside, `http://<its address>:4000/health` answers
`{"status":"ok"}`, and 503 with the error code from the moment a save to disk fails
until one succeeds again. The terminal says the same, once per affected document,
in a `[snapshot] … write failed` line, and `write recovered` once saving works
again.

---

## Step 2: install the plugin

Every person doing this, in every vault that takes part.

### Build it

On the same machine as the repository:

```bash
npm run build
```

That produces `main.js` in the project folder.

### Copy it in

Find your vault's folder. Inside it there is a hidden `.obsidian` folder. Create
this path:

```
<your vault>/.obsidian/plugins/shadowlink/
```

Copy two files into it:

- `main.js` (the one you just built)
- `manifest.json` (from the project folder)

> Sharing with someone who is not going to clone a repository? Send them those two
> files. That is the whole plugin.

### Turn it on

In Obsidian: **Settings → Community plugins**. If Restricted mode is on, turn it
off. Then find **ShadowLink** in the installed list and enable it.

---

## Step 3: agree on four settings

Open **Settings → ShadowLink**. There are two groups.

**Identity** — yours alone, nobody has to match:

| Setting | What it is |
|---|---|
| Display name | The name your collaborators see beside your cursor |
| Cursor colour | A hex colour such as `#7c6af7` |

**Shared workspace** — **everybody must type these identically**:

| Setting | What it is | Example |
|---|---|---|
| Server URL | Where the server is | `ws://192.168.1.20:4000` |
| Server key | The `sk_…` from the creds file | `sk_7f3a9c…` |
| Workspace ID | A name you agree on, letters/digits/`-`/`_` | `team-notes` |
| Shared folder | The folder in *your* vault that is shared | `Shared` |

Two things worth knowing:

- **The workspace ID is what pairs you up.** Same ID plus same server means the
  same share. A typo makes a second, empty workspace rather than an error.
- **The shared folder is local to you.** Your `Shared` can be their `Team/Notes`
  if you both prefer. The contents sync; the mount point does not have to match.

Create the folder in your vault if it does not exist, then **turn the plugin off
and on again** so it picks up the settings.

---

## Step 4: the first sync

The first time a vault joins a workspace, ShadowLink shows one dialog before
touching anything, and until you answer it nothing is written to the shared folder,
even while other people are changing it. The status bar says `starting…` meanwhile.
The dialog tells you what is about to happen, in counts — and for
attachments in sizes too, because joining a mature share is a decision about
gigabytes rather than about files:

- **adopt** — files you already have that the workspace also has
- **download** — notes the workspace has and you do not, plus the attachments that
  will come down straight away
- **not yet** — attachments this device will not fetch on its own, with their
  total size
- **upload** — notes and attachments you have that the workspace does not

The toggle marked *Share my local files with this workspace* is on by default.
Turn it off to keep those files on this device, and share them later with the
**ShadowLink: Resolve kept files** command from the command palette.

Press **Start syncing**. Pressing Escape or Cancel touches nothing: the status bar
says `paused` and the folder stays as it was. The safe answer is always the default.

If your copy of a note differs from the workspace's, the workspace version wins on
disk and *your* version is saved into `ShadowLink Recovered/`. An attachment is
kept differently: your copy is renamed where it stands, to `<name> (conflicted
copy — <who>, <8 characters of its hash>)`, and both versions end up in the shared
folder for everybody. Nothing is thrown away without a copy.

---

## Step 5: check that it works

With two people connected:

1. Both open the same note inside the shared folder. Type in one. It should
   appear in the other within a fraction of a second, with a coloured cursor.
2. Create a note in the shared folder on one side. It should appear on the other.
3. Rename it. The rename should follow — and if somebody had it open, their
   cursor should not move.
4. Put a small image in the shared folder on one side. It should be on the other
   side within a second or two. (Over about 10 MB it waits to be asked for instead;
   see below.)
5. Put something *outside* the shared folder. It should stay put and never appear
   anywhere else.

The status bar at the bottom of Obsidian shows the current state. `paused` with a
reason means sync has stopped on purpose; hover for why. `synced` on its own means
everything is here; `synced · 12 attachment(s) available` means the notes are all
here and twelve attachments have deliberately not been downloaded — hover for
the total and what to do about them. `offline` means the connection to your server
is lost: ShadowLink keeps trying, and nothing is shared until it is back.
`attachments failing` means an attachment keeps failing to transfer; hover for which
one and why.

---

## If something goes wrong

**Nothing syncs, and the status bar says `paused`.**
Hover it. "The shared folder no longer exists" means the folder name in settings
does not match the folder in your vault. Fix the setting or create the folder, then
toggle the plugin off and on: creating the folder alone does not lift this pause.
"The first sync was cancelled" means the first-sync dialog was answered with Cancel
or Escape; toggle the plugin off and on to be asked again.

**The status bar says `attachments failing`.**
Hover it for the file and the reason; an upload that keeps failing is also named
once, in a notice. *"the server refused the key"* means this device's Server key is
not the server's:
correct it, then toggle the plugin off and on, because a new key is used from the
next load. *"the server sent an answer that makes no sense"* means something other
than ShadowLink answered, or changed the answer on the way: typically a proxy
serving its own page, or one that drops headers. A proxy in front of the server has
to pass its `ETag`, `Content-Length` and `x-shadowlink-received` headers through
unchanged, because ShadowLink checks them before it believes an attachment is
stored. Either way nothing is lost meanwhile, and the transfer goes through on a
later retry once the cause is fixed, which can be several minutes away; toggling
the plugin off and on retries at once.

**Nothing syncs, and there is no error.**
Check the server terminal is still running, and that the Server URL is reachable
from this machine. `ws://` for a plain server, `wss://` behind a proxy — mixing
them up fails silently.

**"Nothing happens" for one person only.**
Nine times out of ten it is a mismatch in the four settings. Compare them
character by character, especially the workspace ID and the key.

**A note appeared empty on my side.**
That should not happen — ShadowLink refuses to create a file before it has the
content. If you see it, please
[open an issue](https://github.com/Phobetore/ShadowLink/issues), because it means
a guarantee was broken.

**Someone deleted a file and mine went missing.**
Look in `ShadowLink Recovered/` first, then in Obsidian's own trash
(**Settings → Files & Links → Deleted files**). ShadowLink never hard-deletes
anything, so it is in one of the two.

**An image is a broken link.**
Three ordinary causes, and none of them is a fault.

It may be an attachment this device chose not to download: anything over about
10 MB — 2 MB on a phone — waits to be asked for. The status bar counts them and
its tooltip gives the total, a **Download** button appears where the embed would
be, and the *ShadowLink: Download attachments* command lists them.

Or it was never shared, because Obsidian saved it outside the shared folder.
**Settings → Files and links → Default location for new attachments** is
vault-wide, and its default is the vault root. Set it to *Same folder as current
file*, or to a folder inside the shared one, and move the image in.

Or — the one nobody at this end can fix — the sender's copy was refused for being
over a limit, so it was never shared with anybody. There is no **Download**
button and no entry in the download command for this case, because on this side
there is nothing to download and nothing that says why: the note arrived, the
image never existed here. The *sender* was told, with a notice naming the file,
its size and the limit. If an embed is broken for everybody except the person who
made it, ask them whether they saw that notice, and see **About the attachment
limits** below.

Two further causes are rarer, and both name themselves in the status bar rather
than leaving you guessing. *"N too large for this device"* means the attachment is
past what this device will load into memory at all — 100 MB on a desktop, 32 MB on
a phone — and no button will fetch it; open it on a machine with more room.
*"N unavailable"* means the workspace store no longer holds those bytes, which is
what running the sweeper below with a short TTL does to a peer that has been
offline for a long time. Nothing on this device can fetch those either; ask
whoever still has a copy to add it again.

**I changed a setting and nothing changed.**
Settings are read when the plugin loads. Toggle it off and on.

**I want to start over.**
Stop the server, delete its `data/` folder, and start it again. That is a fresh
server with a new key — every member will need the new one. Your notes are not
touched: they are ordinary files in your vault.

---

## Server settings

Environment variables, all optional:

| Variable | Default | What it does |
|---|---|---|
| `PORT` | `4000` | Port to listen on |
| `PERSISTENCE_DIR` | `./data` | Where the shared documents, attachments and the key file live |
| `MAX_FILE_SIZE_MB` | `100` | Largest single attachment the server will store |
| `MAX_TOTAL_STORAGE_GB` | `10` | Ceiling on the whole attachment store. `0` means no limit |
| `INCOMPLETE_UPLOAD_TTL_HOURS` | `24` | How long a half-finished upload waits to be resumed before it is discarded |
| `MAX_BLOB_CONCURRENCY` | `6` | Attachment transfers at once per shared folder, so uploads cannot crowd out typing |
| `BLOB_CHUNK_BYTES` | `4194304` | **Does nothing yet.** Declared and validated, but no server code reads it — see below |
| `BLOB_ORPHAN_TTL_DAYS` | `90` | How long an attachment nothing references is kept. Only the cleanup tool reads this — the server never removes an attachment on its own |

A value that is not a whole number is refused at startup rather than ignored: a
typo in a limit would otherwise remove it instead of changing it.

**`BLOB_CHUNK_BYTES` is not a working knob**, and it is listed rather than hidden
so that nobody finds it in `server/config.js` and assumes it is. The server reads
the variable, validates it, and then no part of the server consults the value:
uploads are cut up by the *plugin*, using its own 4 MB constant, and the server
accepts any chunk whose `content-range` and `content-length` agree. Setting it
changes nothing on either side today. Making it real would mean advertising it
through the `limits` endpoint and having the plugin honour what it is told, which
is a code change rather than a documentation one.

To use them:

```bash
PORT=5000 PERSISTENCE_DIR=/var/lib/shadowlink npm run server
```

**About the attachment limits.** `MAX_FILE_SIZE_MB` is 100 because the plugin
holds a whole attachment in memory to verify it — on a phone as well as on a
laptop — so a larger ceiling is a promise the other end cannot keep. The plugin
has a ceiling of its own for the same reason, 100 MB on a desktop and 32 MB on a
phone, and that one is compiled into the plugin: no environment variable and no
setting raises it. The lower of the two decides what can be *published*.

The two are not interchangeable, and the plugin does not treat them as one
number. `MAX_FILE_SIZE_MB` is checked when an attachment is uploaded and nowhere
else — the server will happily serve an object it already holds, however large
and whatever the limit says today — so lowering it stops new uploads and does not
make anybody's existing attachments unreadable. The device ceiling is the one
that applies in both directions, because the whole file has to fit in memory to
be hashed and verified.

Nothing breaks and nothing is deleted when a file is over a limit or the store is
full. The file stays exactly where its owner put it, and if it had already been
shared, only the new bytes are refused — the version everybody has stays shared.
What happens next differs by cause, and the difference matters:

- **The store is full** (`MAX_TOTAL_STORAGE_GB`). The sender keeps retrying on its
  own backoff, up to five minutes apart, indefinitely. Free some space and it goes
  through on its own.
- **The file is over a size limit.** It does *not* go through when you raise the
  limit. Raising `MAX_FILE_SIZE_MB` needs the server restarted **and** each
  member's plugin toggled off and on, because the plugin asks the server for its
  limit once and remembers the answer until an upload is refused. The device
  ceiling cannot be raised at all. And the refusal itself is remembered: an
  attachment that was never shared is offered again only once it becomes *smaller*
  than the size that was refused, and a refused replacement is retried only when
  the file changes again. The way an over-limit attachment gets shared is to
  shrink it, not to raise the ceiling.

  **Lowering** `MAX_FILE_SIZE_MB` needs no such dance, and this is worth knowing
  before you do it. The first upload the server turns away makes the plugin ask
  for the limit again, and anything now over the new ceiling is refused properly:
  the owner gets one notice per file, the file stays exactly where it is, and
  attachments that had already been shared are untouched — the server never
  refuses to *serve* an object it already holds. Members who were mid-upload when
  you lowered it will see those notices arrive; that is the refusal becoming
  visible, not something breaking.

Back up `PERSISTENCE_DIR`. It holds the server's copy of the share and the key
file. Everyone's vault also holds a full copy of every note, so losing it is
recoverable — but it is not nothing.

**Reclaiming space from deleted attachments.** Deleting a file never removes its
bytes from the server: that is what makes undelete, restore and "someone deleted
it, put it back" work at all. Nothing on the server removes them either — there is
no delete route and no automatic collection. When you want the space back, run the
sweeper yourself:

```bash
node server/tools/sweep-blobs.mjs --dir /var/lib/shadowlink        # a dry run
node server/tools/sweep-blobs.mjs --dir /var/lib/shadowlink --apply
```

It is a **dry run by default** and prints what it would do. With `--apply` it
moves attachments that nothing references and that are older than
`BLOB_ORPHAN_TTL_DAYS` (90) into `blobs/<workspace>/.attic/`, and only removes an
attic entry after a further full TTL — so there are two grace periods between
"unreferenced" and "gone". `--workspace <id>` limits a run to one share,
`--ttl-days <n>` overrides the TTL for that run, and `--json` prints the report
as JSON instead of prose.

**The first pass does not give you the disk back.** This is the part that
surprises people. Moving an object into `.attic/` frees nothing at all — the bytes
are still on the volume, under a different name, for another full TTL. What it
frees immediately is *quota*: the store's accounting counts objects and in-flight
uploads and deliberately does not count `.attic/`, so a store that was against
`MAX_TOTAL_STORAGE_GB` can accept uploads again while the disk it sits on is no
emptier than before. The report says how many objects moved and how many were
unlinked, and only the unlinked line is space you have actually recovered. If you
are sweeping because a volume is full rather than because a quota is, you need two
runs a TTL apart — or a shorter `--ttl-days`.

It refuses a whole workspace, and touches nothing in it, whenever it cannot prove
the picture is complete: no tree snapshot, one it cannot decode, one holding no
nodes at all, one carrying a reference this build cannot parse, or one more than
an hour older than the newest thing beside it. A refusal is per workspace and
never stops the run — eleven good shares are still swept. It also keeps the bytes
of files that have been *deleted*, because a restore needs them.

Run it while the server is stopped, or during quiet hours; the staleness check
will simply refuse a workspace that is being written to. Note edits alone do not
rewrite the tree snapshot, so a share that has seen a busy day of typing and no
structural change can be refused for staleness even though nothing is wrong —
a create, rename, move or delete rewrites it, and so does a server restart or
every peer disconnecting.

Two things a run may tell you, both worth reading rather than scrolling past. A
`FAILED` line is one object the filesystem would not move or unlink; the run
carries on through the rest and exits non-zero, so a scheduled job will not report
success. A `WARNING` line is an object sitting in `.attic/` that the tree names
again — an earlier run condemned bytes that turned out to be live. This run
declines to remove them, and until you move that file back into
`blobs/<workspace>/<first two>/<next two>/` by hand it is a 404 for every peer.

Nothing has to be run at all — the cost of never running it is disk, bounded by
`MAX_TOTAL_STORAGE_GB`. The cost of running it with a very short TTL is that a
peer which has been offline for longer than the TTL may find an attachment it
never downloaded is no longer available; its own files are untouched, and it
reports the attachment as unavailable rather than deleting anything.
