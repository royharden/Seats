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

Keep the file outside the repository (for example in your Documents folder). With the local stack running and the ward already set up, run this from the repository root, putting your stack's name in place of `<your-stack>` and using the path to your file:

```sh
node --import tsx infra/local/src/import-boundary.ts <your-stack> "C:\Users\you\Documents\ward-outline.geojson" --source-note "from the stake clerk, December 2026"
```

- If the database holds more than one ward, add `--ward-name "Your Ward Name"`.
- On success it prints one line beginning `{"imported":true`. Open **Ward map** as a leader to see it.
- If the file has a problem, nothing is saved and the command says what is wrong (for example "ring 1 is not closed" or "point 3 is out of range"). Check first that each point is written longitude first, then latitude. A swapped pair is not always caught: if both numbers happen to be valid either way round, the outline imports but shows up in the wrong part of the world.
- Running the command again replaces the outline. There is no outline until you import one; the map then shows just the meetinghouse pin.

To try it first with made-up data, import the sample file `packages/geo/fixtures/sample-ward-boundary.fake.geojson` or `packages/geo/fixtures/sample-ward-boundary.fake.kml` (the same fictional square, not a real boundary).
