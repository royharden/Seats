# Text replies: STOP, START, HELP and delivery status

This page is for the owner. It covers how a member's reply to a Seats text gets back to the app, and how Twilio tells the app whether a text arrived. Sending texts is covered in `texting.md`.

**Nothing here is switched on by default.** With the two settings below left empty, Seats behaves exactly as before: texts go to the local mock sink and the two reply addresses refuse every request.

## What the app does with a reply

| The member texts | What Seats does |
|---|---|
| STOP (also STOPALL, UNSUBSCRIBE, END, QUIT, CANCEL, REVOKE, OPTOUT, ALTO, PARAR, PARE, SAIR, CANCELAR, SALIR, BAJA, BASTA) | Turns texts off for that phone number, the same as the member pressing "stop texts" in the app. Their rides are not changed. Seats sends no reply of its own, because the phone carrier sends the confirmation. |
| START or UNSTOP | Turns texts back on, but only if that person had agreed to texts on that number before. START never creates an agreement that did not exist, and never overrides a disputed one. |
| HELP or INFO, from any number | Replies with the short help line, in the member's language when Seats knows it: "Seats ride coordination. Reply STOP to end texts. Sign in to see your rides." |
| Anything else, from a number Seats knows | Changes nothing and replies with the same help line. Answering YES or NO by text is not built yet. |
| Anything else, from a number Seats does not know | Changes nothing and replies with one fixed line saying the number is not linked to a ride. |

A status report from Twilio marks the matching text as delivered or failed. This covers ride assignment texts and event reminder texts: when a reminder goes out through Twilio, Seats keeps Twilio's message id with it, so the report for that reminder is matched and recorded. A text marked delivered or failed stays that way, and reports that a text is still on its way (queued, sent) change nothing. A reminder whose send got no answer from Twilio has no message id, so no report can be matched to it. Texts sent to the pretend inbox get no status reports.

Every request must carry Twilio's signature, which only someone holding your Twilio auth token can produce. A request without a valid signature is refused and changes nothing.

## The two settings

| Name | What it is | Where it goes |
|---|---|---|
| `SMS_WEBHOOK_PUBLIC_URL` | The public `https://` address that reaches the Seats API from the internet, with no trailing path beyond what your tunnel or host adds. Example shape: `https://something.example-tunnel.net`. Not a secret. | `.env.local` in the repository folder (git-ignored; see [README.md](README.md#where-each-value-goes)). |
| `TWILIO_AUTH_TOKEN` | Your Twilio account's auth token, from the Twilio console. **A secret.** It is the same setting `texting.md` and `sign-in.md` use; set it once. 32 characters: digits and letters a to f (hex). | The same `.env.local`. Never in chat, never in a committed file. Agents do not read these files. |

**Replies need real sign-in codes on.** The reply addresses only work when the app runs directly on this computer, and `pnpm local:start` runs it that way only with `OTP_PROVIDER=twilio-verify` ([sign-in.md](sign-in.md)). With sign-in codes still pretend, Seats runs in Docker, ignores both settings and keeps refusing replies; the start output then says `Text replies webhook: set, but NOT in use`.

Rules the app enforces at start, with real sign-in codes on:

- `SMS_WEBHOOK_PUBLIC_URL` empty: replies are off. This is fine even when the auth token is set for sending.
- `SMS_WEBHOOK_PUBLIC_URL` set but `TWILIO_AUTH_TOKEN` empty: the API refuses to start and names the missing setting.
- The address must start with `https://`.
- `TWILIO_AUTH_TOKEN` must look like a Twilio auth token (32 characters: digits and letters a to f (hex)).

A refused value stops `pnpm local:start`. Its very last lines are general (`Command failed`), so scroll up a few lines from the end to the line with `ConfigError:` in it; it names the setting, for example `SMS_WEBHOOK_PUBLIC_URL must use https:`.

To switch on, put both values in `.env.local` (with real sign-in codes already on), then run `pnpm local:start` again. The start output says `Text replies webhook: set`. To switch off: blank `SMS_WEBHOOK_PUBLIC_URL`, stop the app with Ctrl+C and run `pnpm local:start` again.

## What to paste into Twilio

In the Twilio console, open your Messaging Service, then **Integration**:

- **Incoming messages → Send a webhook**, request URL: `<SMS_WEBHOOK_PUBLIC_URL>/v1/sms/twilio/inbound`, method `HTTP POST`.
- **Delivery status callback URL**: `<SMS_WEBHOOK_PUBLIC_URL>/v1/sms/twilio/status`.

The address you paste must match `SMS_WEBHOOK_PUBLIC_URL` exactly (same `https`, same host, same path prefix). If they differ, every request fails the signature check and is refused.

The public address must lead to the Seats **API** port, not the web port. With real sign-in on, `pnpm local:start` prints a line like `{"stack":"seats-local","web":"http://127.0.0.1:20272","api":20273,...}`: the number after `"api":` is the port to point your tunnel at.

## The choice you need to make: how replies reach a local-only app

Seats currently runs only on your own machine, which Twilio cannot reach. Pick one of these. None of them has been set up.

### Option 1: a tunnel to the local app

A tunnel program (Cloudflare Tunnel or ngrok) gives your machine a public `https` address and forwards requests to the local API port.

- **Good:** works today with the app as it is; STOP, START, HELP and delivery status all reach Seats; no hosting needed.
- **Cost:** replies only arrive while your machine, the Seats stack and the tunnel are all running. Twilio does not keep retrying a webhook it could not deliver, so a STOP sent while the machine is off may never reach Seats (the carrier still blocks further texts to that number, but Seats would keep showing texts as on). Free tunnel addresses can change on restart, and then the Twilio settings and `SMS_WEBHOOK_PUBLIC_URL` must be updated together. It needs a tunnel account.

### Option 2: Twilio Advanced Opt-Out, outbound-only texting

Twilio's Messaging Service handles STOP, START and HELP itself, with reply wording you set in the Twilio console. Seats only sends; leave `SMS_WEBHOOK_PUBLIC_URL` empty.

- **Good:** nothing to run or expose; opt-outs are honoured by Twilio around the clock, whether or not your machine is on.
- **Cost:** Seats never learns about a STOP. The member's record keeps showing texts as on, leaders see no "opted out", and Seats keeps trying to text them (Twilio rejects each attempt). No delivery status reaches Seats either. The help wording lives in Twilio, in one language unless you configure more there.

### Option 3: bring hosting forward

Run Seats on a hosted server with a permanent `https` address, and point Twilio at it.

- **Good:** the proper long-term answer; replies and status reports arrive at any hour; the address never changes.
- **Cost:** hosting is not built or approved yet. It needs your decision on a provider and spending, and the production sign-in and security work that is still on the list. It is the slowest of the three.

Options 1 and 2 can be combined later with option 3: whichever you choose now, moving to hosting only changes `SMS_WEBHOOK_PUBLIC_URL` and the two addresses in Twilio.

One thing to check with options 1 and 3: by default Twilio also answers HELP itself, so a member could get two help texts (Twilio's and Seats'). In the Messaging Service's opt-out settings you can edit or silence Twilio's own HELP reply.
