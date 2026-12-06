# Maps setup

This page covers what Seats needs to know about places: looking up addresses, estimating drive times, and where the ward's meetinghouse is.

Out of the box, Seats uses made-up sample data for all of this. It contacts no outside service and needs no account. You only need this page when you want real addresses and real drive times.

Never paste a key into chat, a document or anything that gets committed. Keys go only in the local files named below, which Git ignores.

## Geoapify (addresses and drive times)

Geoapify is the service Seats uses to turn a typed address into a map point and to estimate drive times between places.

### The two settings

| Setting | What it does | Values |
|---|---|---|
| `GEO_PROVIDER` | Chooses where addresses and drive times come from. | `fixture` (the default: made-up sample data, no network) or `geoapify` |
| `GEOAPIFY_API_KEY` | Your Geoapify key. Only read when `GEO_PROVIDER=geoapify`. | The key from your Geoapify account |

Today these two settings are read only by the address-lookup code itself, not by the running stack (see "What works today" below). When that code is asked for Geoapify and the key is missing, it refuses with a message naming `GEOAPIFY_API_KEY`. It never prints the key.

### Where the key goes

Put both lines in your stack's environment file, `infra/local/environments/<name>.env` (for example `seats-demo.env`). That file is ignored by Git. You can also keep a copy of the key in the private `.creds` folder at the project root for safekeeping.

```
GEO_PROVIDER=geoapify
GEOAPIFY_API_KEY=<your key>
```

### Switching on and off

- **To use Geoapify:** add the two lines above, then restart the stack (`pnpm stack down <name>`, then `pnpm stack up <name>`).
- **To go back to sample data:** set `GEO_PROVIDER=fixture`, or delete the `GEO_PROVIDER` line, and restart the stack. You can leave the key line in place; it is ignored.

### What works today

The Geoapify address lookup and drive-time code is built and tested against recorded sample responses. The running app does not read `GEO_PROVIDER` yet: the local ride-planning screens still use a fixed sample point for every pickup, so setting the key changes nothing on screen and nothing refuses at startup. Connecting the planning screens to Geoapify is a listed follow-up; once that is done, the steps on this page are all you need.

Geoapify asks that its results be credited. Seats stores the line "Powered by Geoapify. Data © OpenStreetMap contributors." with every result.

### Setting the real meetinghouse

A ward records its meetinghouse as an address and a map point (latitude and longitude). A new sample ward gets an invented meetinghouse so the screens have something to show.

To use the real one when you create a ward:

1. Create a small file somewhere outside the code folder, or in the private `.creds` folder, for example `meetinghouse.json`:

   ```json
   { "address": "<street address of the meetinghouse>", "lat": <latitude>, "lon": <longitude> }
   ```

   Latitude and longitude are plain decimal numbers, such as the ones a map app shows when you press and hold on a spot.

2. Pass the file when you seed the ward:

   ```
   node --import tsx infra/local/src/seed-ward.ts <name> --ward-name "<ward name>" --leader-name <name> --leader-phone <phone> --meetinghouse-file <path to meetinghouse.json>
   ```

The real address lives only in that file and in your local database. Do not put it in the repository.
