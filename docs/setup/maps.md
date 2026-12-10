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

Geoapify is **off by default**. With `GEO_PROVIDER` blank or `fixture`, Seats contacts no map service and ride planning uses made-up estimates, exactly as before. The settings are used for your meetinghouse (see "Your meetinghouse" below) and for members' pickup and start addresses (see "Members' addresses and drive times"). Seats never prints the key: the start output only says whether it is set.

### Where the key goes

Put both lines in `.env.local` at the repository root (see [README.md](README.md)), or in your stack's environment file, `infra/local/environments/<name>.env`. Both files are ignored by Git. You can also keep a copy of the key in the private `.creds` folder at the project root for safekeeping.

```
GEO_PROVIDER=geoapify
GEOAPIFY_API_KEY=<your key>
```

### Switching on and off

- **To use Geoapify:** add the two lines above, then run `pnpm local:start` again.
- **To go back to sample data:** set `GEO_PROVIDER=fixture`, or blank the `GEO_PROVIDER` line, and run `pnpm local:start` again. You can leave the key line in place; it is ignored.

### What works today

- **Your meetinghouse:** with Geoapify switched on, `pnpm local:start` looks up the meetinghouse address from your ward file once and stores its map point (below).
- **Pickups and drive times:** only for addresses their own member has confirmed (next section). Everything else keeps the made-up estimates.

Geoapify asks that its results be credited. Seats stores the line "Powered by Geoapify. Data © OpenStreetMap contributors." with every result and shows it wherever a Geoapify result appears on screen.

### Members' addresses and drive times

**A member's address is looked up only when that member asks.** Saving a ride request or a driving offer sends nothing to Geoapify or any other outside service.

1. A rider saves a ride request with a pickup address, or a driver saves an offer with a start point. This step sends nothing.
2. Under their own saved request or offer, the member sees **Check this address**, with a sentence saying that pressing it sends the saved address to the address lookup. Checking is optional.
3. The member picks the right match and presses **Confirm this place**. Seats records who confirmed, when, and which match. Only a confirmed street-level match is used for planning.
4. A member who never checks, an address with no clear match ("Location needs checking"), and an area-only match ("Needs placement by a leader") are never routed with Geoapify.

Leaders cannot check or confirm an address on a member's behalf. Leaders see only whether each stop is confirmed, never the map position.

When a leader prepares a ride plan and **every** stop in it (driver start, each pickup and the meetinghouse) has a confirmed place, Seats asks Geoapify for drive times between those points and plans with them. The driver's plan then shows drive minutes with the Geoapify credit line. If any stop is unconfirmed, the whole plan uses the made-up estimates and nothing is sent.

### What is sent to Geoapify

Only with `GEO_PROVIDER=geoapify`, and only these two things (each request also carries your Geoapify key, which is how Geoapify knows the account):

| When | What is sent | What is never sent |
|---|---|---|
| A member presses **Check this address** (or `pnpm local:start` looks up your meetinghouse) | That one address as typed, up to 200 characters | Names, phone numbers, ages, who is riding, the ward's name |
| A leader prepares a plan whose stops are all confirmed | The map points (latitude and longitude) of those stops and the travel mode | Address text, names, phone numbers, which point is whose, the date or time of the ride |

With `GEO_PROVIDER` blank or `fixture`, the **Check this address** button still works, against built-in fictional sample addresses, and nothing leaves this computer.

A confirmation counts only for the service it was made under. If members confirmed places while Seats was on sample data and you then turn Geoapify on, those places show "Location needs checking" again, and each member must press **Check this address** once more before their address is sent to Geoapify.

### Your meetinghouse

1. In `infra\local\ward.local.json` (see [README.md](README.md)), add `"meetinghouseAddress": "<street address>"`. If you have no Geoapify key, also add `"lat": <latitude>, "lon": <longitude>` (plain decimal numbers, such as the ones a map app shows when you press and hold on a spot).
2. Run `pnpm local:start`. With lat/lon it stores them as given; otherwise, with Geoapify on, it looks the address up once and stores the point; otherwise the sample location stays and it prints "meetinghouse not geocoded: set GEOAPIFY_API_KEY or lat/lon".
3. This also works after the ward already exists: the start output says whether the meetinghouse was set, looked up, or left as it was. The address never leaves this computer except to Geoapify, and is never printed.

A ward records its meetinghouse as an address and a map point (latitude and longitude). A ward with no meetinghouse in its file keeps an invented sample location so the map has something to show.

#### Without `pnpm local:start`

When you seed a ward by hand instead:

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

## Ward boundary (optional)

Leaders have a **Ward map** screen. It shows a pin at the meetinghouse and, if you supply one, the outline of the ward. The map background comes from OpenStreetMap and needs no account or key.

**The outline is a picture only.** Seats never uses it to decide who belongs to the ward, who may ask for a ride, or who is matched with whom. Membership is decided by leaders approving people, exactly as before. The map shows no members, homes or pickup points.

### What file Seats accepts

One GeoJSON file (`something.geojson`) or KML file (`something.kml`) containing the ward outline:

- a `Polygon` or `MultiPolygon` (a bare shape, a single Feature, or a FeatureCollection holding exactly one feature);
- ordinary GPS coordinates (WGS84, also called EPSG:4326), written longitude first, then latitude;
- every ring closed (its last point repeats its first) with at least 4 points;
- at most 1 MB and 10,000 points.

From a KML file Seats takes only the shapes (polygons); pins, lines, names and colours in the same file are ignored. Every shape in the file is drawn as part of the ward, so the file should hold only the ward outline (remove any other shapes you drew, such as a car park, before exporting). Shapefiles and pictures are not accepted.

**Have a KML?** Export your outline as KML from Google My Maps (the three-dot menu, then "Export to KML/KMZ", ticking "Export as KML"), Google Earth ("Save place as", KML), or your county GIS site. Then run the import command below with the `.kml` file in place of the `.geojson` one. A KMZ file is a zipped KML: choose KML instead, or unzip it and use the `doc.kml` inside.

### Where to get an outline

- **The ward or stake clerk.** Ask for the ward boundary as a GeoJSON file.
- **Church tools.** Leader and Clerk Resources shows unit boundaries. Use it only with stake permission, and take the outline only (no member data).
- **County GIS.** If the ward follows streets or county lines, the county's public GIS site may have shapes you can export.
- **Draw it by hand.** Open <https://geojson.io>, draw the outline with the polygon tool, and choose Save, then GeoJSON. Close enough is fine: it is only a picture.

Do not trace or screenshot Google Maps. Drawing your own outline in Google My Maps and exporting it as KML is fine.

### How to import it

Keep the file outside the repository (for example in your Documents folder). With Seats running (`pnpm local:start`) and your ward already set up, run this from the repository folder, using the path to your file:

```sh
node --import tsx infra/local/src/import-boundary.ts seats-local "C:\Users\you\Documents\ward-outline.geojson" --source-note "from the stake clerk, December 2026"
```

`seats-local` is the name `pnpm local:start` gives Seats on this computer. If you started it under another name (`pnpm local:start <name>`), use that name instead.

- If the database holds more than one ward, add `--ward-name "Your Ward Name"` (the `wardName` from your ward file). This happens if you started Seats once before creating `ward.local.json`: the fictional sample ward is still there beside yours. Without it the command stops with "this database holds 2 wards; name one with --ward-name" and saves nothing.
- On success it prints one line beginning `{"imported":true`. Open **Ward map** as a leader to see it.
- If the file has a problem, nothing is saved and the command says what is wrong (for example "ring 1 is not closed" or "point 3 is out of range"). Check first that each point is written longitude first, then latitude. A swapped pair is not always caught: if both numbers happen to be valid either way round, the outline imports but shows up in the wrong part of the world.
- Running the command again replaces the outline. There is no outline until you import one; the map then shows just the meetinghouse pin.

To try it first with made-up data, import the sample file `packages/geo/fixtures/sample-ward-boundary.fake.geojson` or `packages/geo/fixtures/sample-ward-boundary.fake.kml` (the same fictional square, not a real boundary).
