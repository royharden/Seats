# Text replies: STOP, START, HELP and delivery status

This page is for the owner. It covers how a member's reply to a Seats text gets back to the app, and how Twilio tells the app whether a text arrived. Sending texts is covered in `texting.md`.

**Nothing here is switched on by default.** With the two settings below left empty, Seats behaves exactly as before: texts go to the local mock sink and the two reply addresses refuse every request.

**For the pilot you do not need the two settings or the reply addresses.** The supported route is Twilio Advanced Opt-Out plus opt-out sync, described under [How replies reach a local-only app](#how-replies-reach-a-local-only-app): leave `SMS_WEBHOOK_PUBLIC_URL` empty. On that route Seats reads STOP and START from Twilio's records and records them as in the first two rows of the table below; it sends no reply text of its own, because Twilio answers STOP, START and HELP. The settings and addresses further down are for the tunnel and hosting routes only.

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

## How replies reach a local-only app

Seats currently runs only on your own machine, which Twilio cannot reach. There are three routes. **The supported route for the pilot is the first one: Twilio Advanced Opt-Out plus opt-out sync, with no tunnel and `SMS_WEBHOOK_PUBLIC_URL` left empty.** None of them has been set up with a real Twilio account yet.

### The pilot route: Twilio Advanced Opt-Out plus opt-out sync (no tunnel)

Twilio's Messaging Service handles STOP, START and HELP itself and blocks a stopped number inside Twilio, at any hour, whether or not your machine is on. Seats does not wait for Twilio to call it. Instead the part of Seats that sends texts (the worker) reads Twilio's own records:

- **When Seats starts**, before it sends any text, it asks Twilio for the texts members have sent and records every STOP and START it finds, exactly as if the member had pressed the button in the app. It then repeats this about once a minute.
- **When Twilio refuses a text because the number has opted out** (Twilio's error 21610), Seats records a STOP for that number straight away.
- **About once a minute** Seats asks Twilio what happened to each text that is still "accepted by Twilio" and records "delivered" or "failed".

This runs whenever `SMS_PROVIDER=twilio` is set (see `texting.md`). It needs no extra setting.

What you do:

1. In the Twilio console, open your Messaging Service and turn **Advanced Opt-Out** on.
2. In its opt-out settings, put "Seats" and a way to contact you in the HELP reply, and add the Spanish and Portuguese stop words Seats recognizes so Twilio blocks on them too: ALTO, PARAR, PARE, SAIR, CANCELAR, SALIR, BAJA, BASTA.
3. Leave `SMS_WEBHOOK_PUBLIC_URL` empty and leave the Messaging Service's incoming-message webhook unset.
4. **Check once with your own phone (about ten minutes).** With ride texts on for your own number, text STOP to your Seats number. Within about two minutes the leader roster should show your texts as off. Then text START and check that they come back on. This check has not been done yet: it needs your Twilio account, and the team built and tested the reader against a stand-in for Twilio. It confirms that Twilio lists a STOP it handled itself among your incoming texts, which Twilio's support pages say it does. If your STOP does not show up in Seats, tell the team; the refusal route above still records the STOP the next time Seats tries to text that number, and the tunnel route below is the fallback.

Good and cost:

- **Good:** nothing to run or expose and no extra account. Opt-outs are honoured by Twilio around the clock. Seats learns about a STOP within about a minute while it is running, and at its next start otherwise, before it sends anything.
- **Cost:** Seats sends no reply of its own on this route, so the HELP wording lives in Twilio, in one language unless you configure more there. A member who texts a stop word Twilio does not know keeps getting texts until Seats next reads the list, which is why step 2 adds those words to Twilio. If the worker cannot reach Twilio's list when it starts, it tries three times and then starts sending anyway (Twilio still refuses stopped numbers); its log then shows `optout-sync-error`. The reader covers every incoming text on your Twilio account, so if you use the same account for another number, a STOP texted to that number also stops texts to a Seats member with the same phone.

### A tunnel to the local app

A tunnel program (Cloudflare Tunnel or ngrok) gives your machine a public `https` address and forwards requests to the local API port.

- **Good:** STOP, START, HELP and delivery status reach Seats the moment they happen, and Seats can send its own help reply in the member's language.
- **Cost:** replies only arrive this way while your machine, the Seats stack and the tunnel are all running, and Twilio does not keep retrying a webhook it could not deliver. The opt-out sync above still catches a STOP that was missed, the next time Seats starts or within about a minute. A tunnel to the API port also opens every Seats address to the internet, not only the two reply addresses, so restrict it to `/v1/sms/twilio/inbound` and `/v1/sms/twilio/status`. Free tunnel addresses can change on restart, and then the Twilio settings and `SMS_WEBHOOK_PUBLIC_URL` must be updated together. It needs a tunnel account. Not needed for the pilot.

### Bring hosting forward

Run Seats on a hosted server with a permanent `https` address, and point Twilio at it.

- **Good:** the proper long-term answer; replies and status reports arrive at any hour; the address never changes.
- **Cost:** hosting is not built or approved yet. It needs your decision on a provider and spending, and the production sign-in and security work that is still on the list. It is the slowest of the three.

Whichever route you use now, moving to hosting later only means setting `SMS_WEBHOOK_PUBLIC_URL` and pasting the two addresses into Twilio.

One thing to check with a tunnel or hosting: by default Twilio also answers HELP itself, so a member could get two help texts (Twilio's and Seats'). In the Messaging Service's opt-out settings you can edit or silence Twilio's own HELP reply.
