# Seats setup guide for the owner

This is the one page to start from. It covers what to sign up for, where each value goes, how to switch a pretend service to the real one, and how to start Seats on this computer.

Item numbers such as **A2** refer to the owner report, `OWNER-ACTIONS-TO-WORKING-20261205.md`, in the private Seats project folder. That report explains each item in full; this page only tells you where the result goes.

## Before you start (once per computer)

You need three programs installed: **Docker Desktop** (running), **Node.js 24.18.0** and **pnpm 11.9.0**. The main [README](../../README.md#run-it-locally) explains how to get them and how to download Seats. On Windows, download it with line-ending conversion switched off (the `git clone -c core.autocrlf=false ...` line there), or some database checks fail.

"The repository folder" below means the `Seats` folder that download created. Type every command in a terminal (PowerShell is fine) opened in that folder.

**If you are setting up your real ward, read [Setting up your real ward](#setting-up-your-real-ward-a10) first:** the ward file has to exist before your first start, or Seats creates its fictional sample ward instead.

## Start Seats (works today, nothing to sign up for)

From the repository folder, with Docker running:

```
pnpm install --frozen-lockfile
pnpm local:start
```

The first run builds the app and can take several minutes. When it finishes it prints:

- the web address to open (it starts with `http://127.0.0.1:`),
- which ward it set up,
- one line per service saying **mock** or **REAL**.

With no settings filled in, every line says mock: texts and sign-in codes go to a fake inbox, map locations are made up, and only the pretend phone numbers `+1 202 555 0100` to `0199` work. The sample leader signs in with `+12025550101`.

Running `pnpm local:start` again is safe. It restarts anything that stopped and leaves an existing ward as it is, apart from the meetinghouse location (see below).

To stop: `pnpm stack down seats-local`. Your data is kept. With real sign-in codes on, first press Ctrl+C in the start window (see [sign-in.md](sign-in.md)), then run the same command to stop the database. To back it up, see [backups.md](backups.md).

To see the whole ride story work once, from joining to a STOP reply, run `pnpm local:walkthrough` while Seats is running. [walkthrough.md](walkthrough.md) explains what it shows. It works only on the fictional sample ward: run it before you create your ward file (`infra\local\ward.local.json`, below). Once that file exists it refuses, so it never adds pretend people to your real ward.

## What to sign up for

| What | Owner report | Needed for | Setup page |
|---|---|---|---|
| Twilio account, with a Messaging Service and a Verify service | **A2** | real ride texts and real sign-in codes | [texting.md](texting.md), [sign-in.md](sign-in.md) |
| Sender registration (10DLC or toll-free) | **A3**, after **A4** (public privacy and terms pages) | real ride texts reaching real phones; approval takes 1 to 4 weeks | [texting.md](texting.md) |
| Advanced Opt-Out turned on in the Twilio Messaging Service (no tunnel, no extra account) | **A5** | STOP, START and HELP replies. Seats reads opt-outs from Twilio itself; leave `SMS_WEBHOOK_PUBLIC_URL` empty | [texting-replies.md](texting-replies.md) |
| Geoapify account and key | **A9** | real addresses and drive times | [maps.md](maps.md) |

Nothing else needs an account. Sign-in needs no email service.

Decisions that need no sign-up but do need your answer: the texting rules (**A6**), the meetinghouse address and what the map shows (**A7**), an optional ward outline (**A8**, see [maps.md](maps.md)), no roster import (**A11**), the ride policy (**A12**) and how long data is kept (**A13**). Lifting the "do not build" rule (**A1**) comes before all of it.

## Where each value goes

1. Copy the file `.env.local.example` (in the repository folder) to a new file named `.env.local` in the same folder.
2. Fill in only the lines for the service you are switching on. Leave the rest blank.
3. Save. Git ignores `.env.local`, so it never leaves this computer.

Type secrets (the Twilio auth token, the Geoapify key, the witness key) into the file yourself. Do not paste them into chat or email. Agents working on Seats do not read this file.

Some pages also mention the stack's own settings file, `infra\local\environments\seats-local.env`. That file works too, and `pnpm local:start` reads both. `.env.local` is the simpler place: use it, and put each setting in one file only. If the same setting appears in both files with different values, `pnpm local:start` stops and names the setting.

| Setting | Service | Page |
|---|---|---|
| `SMS_PROVIDER`, `TWILIO_MESSAGING_SERVICE_SID`, `SMS_SUBMISSION_WITNESS_KEY` | ride texts | [texting.md](texting.md) |
| `TWILIO_ACCOUNT_SID`, `TWILIO_AUTH_TOKEN` | shared by ride texts, sign-in codes and text replies; enter once | [texting.md](texting.md) |
| `OTP_PROVIDER`, `TWILIO_VERIFY_SERVICE_SID` | sign-in codes | [sign-in.md](sign-in.md) |
| `SMS_WEBHOOK_PUBLIC_URL` | text replies through a tunnel or hosting only; leave empty for the pilot | [texting-replies.md](texting-replies.md) |
| `GEO_PROVIDER`, `GEOAPIFY_API_KEY` | addresses and drive times | [maps.md](maps.md) |

## Switching a service from mock to real, and back

Each service has one switch line. Blank (or the mock word) means pretend; the real word means real.

| Service | Switch line | Pretend | Real |
|---|---|---|---|
| Ride texts | `SMS_PROVIDER=` | `sink` | `twilio` |
| Sign-in codes | `OTP_PROVIDER=` | `local` | `twilio-verify` |
| Addresses and drive times | `GEO_PROVIDER=` | `fixture` | `geoapify` |

To switch on: fill in that service's values and set its switch line to the real word, then run `pnpm local:start` again. To switch back: blank the switch line (you can leave the other values in place) and run `pnpm local:start` again.

After every start, read the printed service lines. A line that says `REAL ... MISSING <name>` means that value is still blank; the app will refuse to use the real service until it is filled in.

The start command only checks that each value is filled in, not that it is typed correctly, so a line can say `set` while a value is still wrong. Seats checks the values themselves as it starts, and stops the affected part rather than guess:

- **Ride texts:** in Docker Desktop, open **Containers**, then your stack (`seats-local`). If the `worker` line shows **Exited** instead of **Running**, a ride-text value was refused. Click `worker` to see its log, and scroll up a few lines from the end to the line with `ConfigError:` in it; it names the setting to fix (for example `TWILIO_ACCOUNT_SID must be AC followed by 32 hex characters`). It never shows the value. While the worker is stopped, no texts or reminders go out, not even to the fake inbox. Fix the value, then run `pnpm local:start` again.
- **Sign-in codes and text replies:** a wrong value stops `pnpm local:start` itself. Its very last lines are general (`Command failed`), so scroll up a few lines from the end to the line with `ConfigError:` in it; it names the setting (for example `TWILIO_VERIFY_SERVICE_SID is required`).

Real sign-in codes change how Seats runs: `pnpm local:start` then keeps running in its window, and closing the window (or Ctrl+C) stops the app. Real sign-in also lifts the "pretend numbers only" rule. Read [sign-in.md](sign-in.md) before switching it on.

## Setting up your real ward (A10)

By default `pnpm local:start` creates a fictional sample ward. To create your own instead, make a file named `infra\local\ward.local.json` before the first start:

```
{
  "wardName": "<ward name>",
  "timezone": "America/New_York",
  "leaderName": "<first leader's first name>",
  "leaderPhone": "+1XXXXXXXXXX",
  "leaderBirthDate": "YYYY-MM-DD",
  "meetingStart": "11:00",
  "venue": "<meetinghouse name>",
  "meetinghouseAddress": "<meetinghouse street address>"
}
```

`meetinghouseAddress` is optional. With a Geoapify key it is looked up once to place the meetinghouse on the map; without one, add `"lat"` and `"lon"` numbers yourself. See [maps.md](maps.md#your-meetinghouse).

Git ignores this file, and the start command never prints what is in it. You or the first leader type the phone number and birth date into it on this computer; do not send them in chat. A real phone number is accepted only when real sign-in codes are switched on; otherwise use a `+1 202 555 01xx` number.

The file is used once, to create the ward. Later changes to it do not alter a ward that already exists, with one exception: a meetinghouse added or changed in the file is set on the existing ward at the next start. Changing the ward name creates another ward beside the first.

**If you already started Seats once without this file,** the fictional sample ward stays, and your ward is created beside it at the next start. That is harmless, but two things follow: use the web address printed at that start (it opens your ward, not the sample), and commands that work on one ward, such as the ward outline import in [maps.md](maps.md), then need `--ward-name "<your ward name>"`.

Real sign-in codes need this file: with `OTP_PROVIDER=twilio-verify` and no `ward.local.json`, `pnpm local:start` stops and says so, because the sample leader's pretend number can never receive a real code.

## Pages in this folder

- [sign-in.md](sign-in.md): real sign-in codes (A2, A10).
- [texting.md](texting.md): real ride texts (A2, A3).
- [texting-replies.md](texting-replies.md): STOP, START and HELP replies. The supported pilot route is Twilio Advanced Opt-Out plus opt-out sync, with no tunnel; the page also covers a tunnel and hosting (A5, A6).
- [maps.md](maps.md): Geoapify, the meetinghouse location and the optional ward outline (A7, A8, A9).
- [backups.md](backups.md): weekly backups with `pnpm local:backup`, keeping a copy elsewhere, and testing a restore (B3). Do this before real families join.

Some of these pages are written by other parts of the team and arrive separately. If a link does not open yet, that page has not been added to this copy of the repository.

## Limits to know about

- Everything here runs Seats on this computer only. Hosting comes later (owner report B2).
- When real sign-in codes are on, `pnpm local:start` also starts the part of Seats that sends ride texts and reminders (the worker) only if `SMS_PROVIDER=twilio` is set too. With both on, ride texts can reach real phones ([texting.md](texting.md)); with real sign-in alone, no ride texts are sent.
- A setting only takes effect for a service whose own setup page has been added. A value for a service that is not built into this copy is ignored.
