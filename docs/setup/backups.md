# Backing up Seats on this computer

Owner report item **B3**: before real families join, make backups and keep a copy away from this computer.

## What a backup holds, and why it matters

A backup is a full copy of the Seats database: ward members' names, phone numbers, children's details, accessibility needs and ride schedules. Treat every backup file, and every copy you make of one, as sensitive as the app itself:

- Keep copies only where you alone (or people you trust with the ward's data) can open them.
- Do not email a backup or share it by link.
- Backups are **not encrypted** by Seats. Whether to encrypt them, and how, is your decision (B3). An encrypted external drive or a cloud folder with its own encryption both work.

## Make a backup

With Seats running (`pnpm local:start`), from the repository folder:

```
pnpm local:backup
```

This backs up `seats-local`, the copy `pnpm local:start` runs. If you started Seats under another name (`pnpm local:start <name>`), add that name: `pnpm local:backup <name>`.

It prints the backup's location, its size and how many backups are in that folder. Each backup is two files with the same time in the name; keep them together, because a restore needs both:

- `seats-<date and time>.dump`: the data.
- `seats-<date and time>.roles.sql`: the database accounts the data belongs to (no passwords).

By default the files go to `%LOCALAPPDATA%\Seats-Backups\seats-local\` (for example `C:\Users\<you>\AppData\Local\Seats-Backups\seats-local\`). That folder is on purpose **not** inside OneDrive or the code folder, so backups are never synced or published by accident. To use another folder, set `SEATS_BACKUP_DIR` before running the command. The command refuses a folder inside the code folder.

Nothing is ever deleted or overwritten. Old backups pile up until you remove ones you no longer want yourself.

## When to back up

- Once a week.
- Before every Seats upgrade (before pulling a new version or running `pnpm install`).
- Before any change you are unsure about.

## Keep a copy somewhere else

A backup on the same computer does not help if the computer fails or is lost. After each backup, copy both new files to a place you choose (B3), for example:

- an external drive you keep somewhere else, or
- a private cloud folder (see "What a backup holds" above).

Seats does not copy anything off this computer for you, and does not schedule backups. Set a weekly reminder.

## Test a restore

A backup you have never restored is a guess. Every month or two, check that one works. A restore always builds a **new, separate copy** of Seats; it never touches the copy you use:

```
pnpm local:restore "<full path to a .dump file>" --into seats-restore-check
```

The `.roles.sql` file must be in the same folder as the `.dump`. When it finishes it prints a web address (port 20280 unless you add `--ports web,api,sink,postgres`) and how many wards the copy holds. Open it and check that your ward is there.

Then stop the test copy:

```
pnpm stack down seats-restore-check
```

That stops it and keeps its data. A test copy also keeps its name and its ports, even when stopped. So the next test needs:

- a different name (for example `seats-restore-check-2`), because restore refuses a name that already exists and refuses to restore over a database that holds data, and
- four other port numbers, for example `--ports 20284,20285,20286,20287`. If the ports are already taken, restore stops before creating anything and says so.

To remove an old test copy for good (which frees its name and ports), ask the team.

## Limits

- Backups cover the database only. Your settings in `.env.local` and `infra\local\ward.local.json` are not in them; keep your own note of which services you switched on.
- Restore is for checking a backup and for getting data back onto a new copy. Moving a restored copy into place as your everyday Seats is a step to do with the team.
