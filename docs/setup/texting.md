# Texting setup: sending ride texts through Twilio

Seats sends ride texts (ride notices and event reminders) through one of two routes:

- **sink** (the default): texts go to a local mock inbox on your own machine. Nothing reaches a phone.
- **twilio**: texts go to Twilio, which delivers them to phones.

You switch between them with one setting. With nothing set, Seats behaves exactly as before and uses the sink.

## Ride texts do not reach real phones yet

**No setting yet lets ride texts reach a real phone.** Even with Twilio switched on here, Seats still sends ride notices and event reminders only to fictional 555 test numbers. That safety rule is built into the worker and the database, and nothing on this page or in `sign-in.md` lifts it. (The real sign-in setting in `sign-in.md` lets real numbers sign in; it does not change who receives ride texts.) Twilio refuses 555 numbers, so in practice nobody receives a ride text yet.

What this page gives you now: everything Twilio needs is in place, so later it is a settings change, not a rebuild. Real ride texts will need two more things:

1. Lifting the 555-only rule for ride texts. That is a separate piece of work the team has not done yet.
2. An approved Twilio sender. Carriers block or filter texts from an unregistered sender. This is item A3 in the owner report (`OWNER-ACTIONS-TO-WORKING-20261205.md`).

Seats still refuses to start with these settings when `SEATS_ENV=production`. This page is for running Seats on your own machine.

## The five settings

| Name | What it is | Where it comes from |
|---|---|---|
| `SMS_PROVIDER` | `sink` or `twilio`. Leave it out for `sink`. | You choose. |
| `TWILIO_ACCOUNT_SID` | Your Twilio account ID. Starts with `AC`, then 32 letters and digits. | Twilio Console, account dashboard. |
| `TWILIO_AUTH_TOKEN` | The password for that account. **Secret.** | Twilio Console, account dashboard. |
| `TWILIO_MESSAGING_SERVICE_SID` | The Messaging Service that holds your approved sender. Starts with `MG`, then 32 letters and digits. | Twilio Console, Messaging, Services. |
| `SMS_SUBMISSION_WITNESS_KEY` | A random key Seats uses to prove later which texts it really sent. 64 characters, digits and lowercase `a` to `f`. **Secret. It does not come from Twilio.** | You generate it on your machine (below). |

Sign-in codes and text replies reuse `TWILIO_ACCOUNT_SID` and `TWILIO_AUTH_TOKEN`, so you enter those two once.

## Where to put the values

Put them in `.env.local` in the repository folder, the file you copied from `.env.local.example` (see [README.md](README.md#where-each-value-goes)). Each name already has a line there; type the value after the `=`. Git ignores that file, so it is never uploaded. `pnpm local:start` reads it and hands the values to the worker, the part of Seats that sends texts.

(The stack's own settings file, `infra/local/environments/seats-local.env`, also works. Put each setting in one of the two files, not both.)

If you want to keep a master copy of the auth token and the witness key, keep it in the private `.creds` folder at the Seats project root. Agents never read that folder.

**Never paste the auth token or the witness key into a chat, an email or a document.** If either one is ever exposed, replace it: create a new auth token in the Twilio Console, or generate a new witness key.

## Generate the witness key

Run this once in a terminal, then copy the 64-character line it prints into `.env.local` as `SMS_SUBMISSION_WITNESS_KEY`:

```sh
node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"
```

Keep the same key from then on. Seats uses it to match its own records to texts already sent, so changing it later means Seats can no longer check earlier sends.

## Switch to Twilio

1. Fill in the five lines in `.env.local`, with `SMS_PROVIDER=twilio`.
2. Run `pnpm local:start` again. The line `Ride texts: REAL (SMS_PROVIDER); ... set` means all five are filled in; `MISSING <name>` means one is still blank.

If a value is missing or has the wrong shape, the worker refuses to start and names the setting to fix, for example `TWILIO_ACCOUNT_SID must be AC followed by 32 hex characters`. It never prints the value itself. `pnpm local:start` still reports that Seats is running, because the rest of the app is fine, so check the worker: in Docker Desktop open **Containers**, then `seats-local`. A `worker` that shows **Exited** has refused a value; click it to read the last lines of its log. While it is stopped no texts or reminders go out at all, not even to the fake inbox.

Consent, STOP, quiet hours (21:00 to 07:30) and the one-text-per-notice rule all still apply in twilio mode. They are checked before any text is handed to Twilio.

## Switch back to the mock inbox

Change the line to `SMS_PROVIDER=sink`, or blank it, and run `pnpm local:start` again. The Twilio values can stay in the file; they are ignored while the sink is selected.

## Delivery reports (optional)

If `SMS_WEBHOOK_PUBLIC_URL` is set (see `texting-replies.md`), Seats also asks Twilio to report whether each text was delivered. Without it, texts are still sent; Seats just records "accepted by Twilio" and nothing later.
