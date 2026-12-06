# The walkthrough: see one ride story work, start to finish

`pnpm local:walkthrough` runs one complete story on the sample ward and describes each step in plain words. It is the quickest way to see that Seats works on this computer, before you switch on anything real.

Everything in it is pretend. The people are made up, the phone numbers are the fictional `+1 202 555 01xx` numbers, and every text goes to the fake inbox. Nothing reaches a real phone.

## How to run it

With Seats running (`pnpm local:start`, see [README.md](README.md)), in the repository folder:

```
pnpm local:walkthrough
```

It takes about a minute. If you started Seats under another name, add it: `pnpm local:walkthrough seats-mystack`.

It finishes with `Walkthrough finished.` If a step fails, it stops and names the step.

## What you will see

**Step 1. A new member joins with the ward code and the leader approves.**
- The sample leader, Lena (`+12025550101`), signs in. Her code is read from the fake inbox, just as you would read it off your phone.
- She sets a new ward code and accepts the two ride policies.
- Two new people, a rider and a driver, ask to join with the code. Lena approves each, and each accepts membership.

**Step 2. A driver offers a ride, a rider asks for one, and the leader publishes the plan.**
- Both members choose English texts, agree to texts from Seats, and save their traveler facts.
- The rider asks for rides to church on two coming Sundays.
- The driver answers the driver question, adds a five-seat van, and offers to drive on the first Sunday.
- Lena prepares the plan, which puts the rider in the driver's van, and publishes it.

**Step 3. The ride texts land in the fake inbox.**
- In the daytime you see both texts word for word: the rider's names the driver and the van, and the driver's names the rider. They are also listed at the fake inbox address shown at the top of the run (`http://127.0.0.1:…/messages`).
- At night you see something different (see below).

**Step 4. The rider replies STOP, and a later text to them is withheld.**
- The rider texts STOP. Seats records it, and the rider's own record now says texts are **stopped**.
- The driver then offers for the second Sunday, and Lena publishes that plan. The rider is still assigned a ride. The driver gets a text; the rider gets none. The walkthrough shows this from what Seats stored, not just from a missing text: no text was created for the rider, because they opted out.
- Lena's roster shows the rider as opted out.

**Step 5. HELP gets the help reply.** The rider texts HELP, and Seats answers with its help line, shown word for word.

## By day and by night

Seats does not send ride texts during quiet hours, 9:00 pm to 7:30 am in the ward's own time zone (New York for the sample ward). It holds them and sends them at 7:30 am.

- **Daytime:** step 3 shows the texts as they arrived in the fake inbox.
- **Quiet hours:** step 3 shows each text as **held for quiet hours** and the time Seats will send it, read from what Seats stored. Step 4 still proves the STOP: the driver's second text is created and held, and no text is created for the rider.

Either way the run finishes normally. To see the texts themselves, run it again in the daytime.

## About the STOP and HELP replies

In real use, a member's reply reaches Seats through Twilio, at the address described in [texting-replies.md](texting-replies.md). The all-in-one stack that `pnpm local:start` runs keeps that address switched off, because no Twilio setting is passed to it. So the walkthrough runs the same reply handler inside its own program, on this computer only, using a pretend Twilio key and a correctly signed message. The output says so. Nothing goes over the internet.

## Running it again

You can run it as often as you like. Each run makes two new fictional people and uses two Sundays nobody has used yet. The people stay as fictional members.

The test setup publishes one ride per Sunday, and only for Sundays within the next four weeks, so the sample ward has room for about two runs. After that, each run adds its own fresh fictional ward to the test setup (named "Walkthrough Ward …", with its own pretend leader) and says so at step 1. The story is the same. These extra wards stay in the test setup, alongside the sample ward.

After about 30 runs the fictional phone numbers run out. The walkthrough then says so plainly; start a fresh test stack under a new name.

The walkthrough only works on the sample ward. If this computer holds your real ward (`infra/local/ward.local.json`), or if real texts or real sign-in codes are switched on, it refuses to run, so it never adds pretend people to your real ward.
