# Texting setup: sending ride texts through Twilio

Seats sends ride texts (ride notices and event reminders) through one of two routes:

- **sink** (the default): texts go to a local mock inbox on your own machine. Nothing reaches a phone.
- **twilio**: texts go to Twilio, which delivers them to phones.

You switch between them with one setting. With nothing set, Seats behaves exactly as before and uses the sink.

## When ride texts reach real phones

By default Seats sends ride texts (notices and event reminders) only to fictional 555 test numbers. Real phone numbers get ride texts only when **both** of these settings are on:

1. `SMS_PROVIDER=twilio`, with the values on this page.
2. `OTP_PROVIDER=twilio-verify`, the real sign-in setting from `sign-in.md`.

If either one is off, the 555-only rule stays in force and texts to any other number are dropped, never sent. Only US numbers in the form `+1` and ten digits are accepted.

Real texts also need an approved Twilio sender. Carriers block or filter texts from an unregistered sender. This is item A3 in the owner report (`OWNER-ACTIONS-TO-WORKING-20261205.md`). Until it is approved, turn on the two settings only to test with your own phone.

To go back to test numbers only, turn either setting off (or both) and run `pnpm local:start` again (stop a running window with Ctrl+C first).

Seats still refuses to start with these settings when `SEATS_ENV=production`. This page is for running Seats on your own machine.

## The five settings

| Name | What it is | Where it comes from |
|---|---|---|
| `SMS_PROVIDER` | `sink` or `twilio`. Leave it out for `sink`. | You choose. |
| `TWILIO_ACCOUNT_SID` | Your Twilio account ID. Starts with `AC`, then 32 characters: digits and letters a to f (hex). | Twilio Console, account dashboard. |
| `TWILIO_AUTH_TOKEN` | The password for that account. **Secret.** | Twilio Console, account dashboard. |
| `TWILIO_MESSAGING_SERVICE_SID` | The Messaging Service that holds your approved sender. Starts with `MG`, then 32 characters: digits and letters a to f (hex). | Twilio Console, Messaging, Services. |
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

With real phones on (`OTP_PROVIDER=twilio-verify` as well), `pnpm local:start` runs the app directly on this computer, as [sign-in.md](sign-in.md) describes, and starts the part that sends ride texts (the worker) with it. Leave its window open.

If a value is missing or has the wrong shape, the worker refuses to start and names the setting to fix, for example `TWILIO_ACCOUNT_SID must be AC followed by 32 hex characters`. It never prints the value itself. With real phones on, `pnpm local:start` stops: scroll up a few lines from the end to the line with `ConfigError:` in it; it names the setting. With ride texts on but sign-in still pretend, `pnpm local:start` still reports that Seats is running, because the rest of the app is fine, so check the worker: in Docker Desktop open **Containers**, then `seats-local`. A `worker` that shows **Exited** has refused a value; click it to read its log and scroll up a few lines from the end to the line with `ConfigError:` in it; it names the setting. While it is stopped no texts or reminders go out at all, not even to the fake inbox.

Consent, STOP, quiet hours (21:00 to 07:30) and the one-text-per-notice rule all still apply in twilio mode. They are checked before any text is handed to Twilio.

## Switch back to the mock inbox

Change the line to `SMS_PROVIDER=sink`, or blank it, and run `pnpm local:start` again. The Twilio values can stay in the file; they are ignored while the sink is selected.

## STOP replies and delivery reports

In twilio mode the worker keeps Seats in step with Twilio without any public address. Leave `SMS_WEBHOOK_PUBLIC_URL` empty; this is the supported route for the pilot (`texting-replies.md` has the Twilio steps and a ten-minute check to do with your own phone).

- Before its first text after every start, and about once a minute after that, the worker reads the texts members have sent to your Twilio number and records each STOP and START.
- If Twilio refuses a text because the number has opted out, the worker records a STOP for that number.
- About once a minute it asks Twilio whether each text still at "accepted by Twilio" was delivered or failed, and records the answer.

If `SMS_WEBHOOK_PUBLIC_URL` is set (a tunnel or hosting, see `texting-replies.md`), Twilio also reports each delivery to Seats as it happens.
