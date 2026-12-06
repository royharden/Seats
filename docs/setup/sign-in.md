# Sign-in codes: switching from pretend to real

Seats signs people in with a six-digit code sent to their phone. Out of the box the codes are pretend: they go to the local fake inbox and only the fictional phone numbers `+1 202 555 0100` to `0199` work. This page shows how to switch to real codes sent by Twilio Verify, and how to switch back.

Nothing on this page costs money or sends a text until you do step 3.

## What you need first

A Twilio account with a Verify service (owner report item A2). From the Twilio Console you need three values:

| Setting name | What it is | Looks like | Secret? |
|---|---|---|---|
| `TWILIO_ACCOUNT_SID` | Your Twilio account ID | `AC` followed by 32 characters: digits and letters a to f (hex) | No |
| `TWILIO_AUTH_TOKEN` | Your Twilio account's auth token | 32 characters: digits and letters a to f (hex) | **Yes** |
| `TWILIO_VERIFY_SERVICE_SID` | The ID of the Verify service you created ("Seats sign-in") | `VA` followed by 32 characters: digits and letters a to f (hex) | No |

`TWILIO_ACCOUNT_SID` and `TWILIO_AUTH_TOKEN` are the same two settings the ride-text setup uses (`docs/setup/texting.md`). Enter them once.

A fourth setting turns the real provider on:

| Setting name | Values |
|---|---|
| `OTP_PROVIDER` | `local` (pretend codes, the default) or `twilio-verify` (real codes) |

## Where the values go

Put all four in `.env.local` in the repository folder, the file you copied from `.env.local.example` (see [README.md](README.md#where-each-value-goes)). Each name already has a line there; type the value after the `=`:

```
OTP_PROVIDER=twilio-verify
TWILIO_ACCOUNT_SID=AC...
TWILIO_AUTH_TOKEN=...
TWILIO_VERIFY_SERVICE_SID=VA...
```

Git ignores that file, so it never leaves your computer. Type the auth token into the file yourself. Do not paste it into a chat, an email or any file that is tracked by Git. Agents working on Seats do not read this file.

## Switching to real codes

1. Make sure `infra\local\ward.local.json` exists with your ward and the first leader's real mobile number ([README.md](README.md#setting-up-your-real-ward-a10)). Without it, `pnpm local:start` stops and says so.
2. Fill in the four lines above in `.env.local`.
3. Run `pnpm local:start`. With real codes on it runs the app directly on this computer instead of in Docker, so it keeps running in its window: leave that window open while you use Seats, and press Ctrl+C (or close the window) to stop it.
4. Open the web address it prints and sign in with a real US mobile number. Twilio sends the code. Each successful sign-in costs about five cents (estimate; check Twilio's pricing page).

Real codes run only this way. Real sign-in is only allowed when the app listens on this computer alone (address `127.0.0.1`), which the Docker containers cannot guarantee from the inside. If you start Seats with the older all-in-one command `pnpm stack up seats-local` while `OTP_PROVIDER=twilio-verify` is set, the API part stops and its log says `API_HOST must be a loopback address`.

If a setting is missing or mistyped, `pnpm local:start` stops. Its very last lines are general (`Command failed`), so scroll up a few lines from the end to the line with `ConfigError:` in it; it names the setting (never its value), for example `TWILIO_VERIFY_SERVICE_SID is required`.

## What changes when real codes are on

- **The "pretend numbers only" rule is lifted.** Sign-in and the ward setup command accept real US numbers, written as `+1` and ten digits (for example `+1` then area code then number, no spaces). Numbers from other countries are refused.
- The fake inbox no longer receives sign-in codes. Ride texts are separate and still go to the fake inbox unless you switch them too (`docs/setup/texting.md`).
- Code length (six digits), how long a code lasts, and how many tries are allowed are unchanged.

## Setting up your real ward (owner report A10)

The simple way is the ward file, `infra\local\ward.local.json`, described in [README.md](README.md#setting-up-your-real-ward-a10): `pnpm local:start` creates the ward from it. The command below does the same by hand, for a ward you add without the ward file:

```
node --import tsx infra/local/src/seed-ward.ts <your stack name> --ward-name "<ward name>" --leader-name "<first name>" --leader-phone +1XXXXXXXXXX --leader-birth-date YYYY-MM-DD
```

The first leader's phone number and birth date are entered here, on this computer's screen, by you or by the leader. Do not send them in chat or email. The leader then signs in on the website with that phone and receives a real code.

This by-hand command reads `OTP_PROVIDER` only from the stack's own settings file, `infra\local\environments\seats-local.env`, not from `.env.local`. While that file has no `OTP_PROVIDER=twilio-verify` line, the command refuses any number outside the fictional 555 range. To use it with a real number, add that one line to `seats-local.env` as well (the same value in both files is fine). The ward file route above has no such step.

## Switching back to pretend codes

Change the line to `OTP_PROVIDER=local` (or blank it), stop the running app with Ctrl+C, and run `pnpm local:start` again. The 555-only rule is back in force immediately, the fake inbox receives the codes again, and Seats runs in Docker as before. You can leave the three Twilio lines in the file; they are ignored while the provider is `local`.

People who signed up with real numbers stay in the database, but they cannot receive a code while the provider is `local`.

## Limits to know about

- This is for running Seats on your own computer. Hosted (production) start-up still refuses real sign-in; that is later work.
- Only US numbers are accepted.
- Email sign-in and account recovery by email do not exist. If a member's carrier blocks the code, a leader helps by phone.
