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

To go back to test numbers only, turn either setting off (or both) and restart the stack.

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

Put them in the stack's settings file, `infra/local/environments/<your-stack-name>.env`, one `NAME=value` per line. Git ignores that file, so it is never uploaded. `pnpm stack up` reads it and hands the values to the worker.

If you want to keep a master copy of the auth token and the witness key, keep it in the private `.creds` folder at the Seats project root. Agents never read that folder.

**Never paste the auth token or the witness key into a chat, an email or a document.** If either one is ever exposed, replace it: create a new auth token in the Twilio Console, or generate a new witness key.

## Generate the witness key

Run this once in a terminal, then copy the 64-character line it prints into the settings file as `SMS_SUBMISSION_WITNESS_KEY`:

```sh
node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"
```

Keep the same key from then on. Seats uses it to match its own records to texts already sent, so changing it later means Seats can no longer check earlier sends.

## Switch to Twilio

1. Add the five lines to the settings file, with `SMS_PROVIDER=twilio`.
2. Leave `SINK_URL` as it is. The worker still needs it for its own housekeeping. `LOCAL_PUBLICATION_WITNESS_KEY` is no longer used in twilio mode and can stay or go.
3. Restart the stack: `pnpm stack down <your-stack-name>`, then `pnpm stack up <your-stack-name>`.
   With real phones on (`OTP_PROVIDER=twilio-verify` as well), the all-in-one command will not start; run the app the way `sign-in.md` describes instead (`pnpm stack up <your-stack-name> --services 'postgres,migrate'`, `pnpm build`, then `node --import tsx infra/local/src/host-stack.ts <your-stack-name>`). With `SMS_PROVIDER=twilio` in the settings file, that command also starts the part that sends ride texts.

If a value is missing or has the wrong shape, the worker refuses to start and names the setting to fix, for example `TWILIO_AUTH_TOKEN is required when SMS_PROVIDER=twilio`. It never prints the value itself.

Consent, STOP, quiet hours (21:00 to 07:30) and the one-text-per-notice rule all still apply in twilio mode. They are checked before any text is handed to Twilio.

## Switch back to the mock inbox

Change the line to `SMS_PROVIDER=sink`, or delete it, and restart the stack the same way. The Twilio values can stay in the file; they are ignored while the sink is selected. If you removed `LOCAL_PUBLICATION_WITNESS_KEY`, put it back.

## Delivery reports (optional)

If `SMS_WEBHOOK_PUBLIC_URL` is set (see `texting-replies.md`), Seats also asks Twilio to report whether each text was delivered. Without it, texts are still sent; Seats just records "accepted by Twilio" and nothing later.
