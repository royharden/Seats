## Ward boundary (optional)

Leaders have a **Ward map** screen. It shows a pin at the meetinghouse and, if you supply one, the outline of the ward. The map background comes from OpenStreetMap and needs no account or key.

**The outline is a picture only.** Seats never uses it to decide who belongs to the ward, who may ask for a ride, or who is matched with whom. Membership is decided by leaders approving people, exactly as before. The map shows no members, homes or pickup points.

### What file Seats accepts

One GeoJSON file (usually named `something.geojson`) containing the ward outline:

- a `Polygon` or `MultiPolygon` (a bare shape, a single Feature, or a FeatureCollection holding exactly one feature);
- ordinary GPS coordinates (WGS84, also called EPSG:4326), written longitude first, then latitude;
- every ring closed (its last point repeats its first) with at least 4 points;
- at most 1 MB and 10,000 points.

KML, shapefiles and pictures are not accepted. Most mapping tools can export GeoJSON.

### Where to get an outline

- **The ward or stake clerk.** Ask for the ward boundary as a GeoJSON file.
- **Church tools.** Leader and Clerk Resources shows unit boundaries. Use it only with stake permission, and take the outline only (no member data).
- **County GIS.** If the ward follows streets or county lines, the county's public GIS site may have shapes you can export.
- **Draw it by hand.** Open <https://geojson.io>, draw the outline with the polygon tool, and choose Save, then GeoJSON. Close enough is fine: it is only a picture.

Do not trace or screenshot Google Maps.

### How to import it

Keep the file outside the repository (for example in your Documents folder). With the local stack running and the ward already set up, run this from the repository root, putting your stack's name in place of `<your-stack>` and using the path to your file:

```sh
node --import tsx infra/local/src/import-boundary.ts <your-stack> "C:\Users\you\Documents\ward-outline.geojson" --source-note "from the stake clerk, December 2026"
```

- If the database holds more than one ward, add `--ward-name "Your Ward Name"`.
- On success it prints one line beginning `{"imported":true`. Open **Ward map** as a leader to see it.
- If the file has a problem, nothing is saved and the command says what is wrong (for example "ring 1 is not closed" or "point 3 is out of range"). Check first that each point is written longitude first, then latitude. A swapped pair is not always caught: if both numbers happen to be valid either way round, the outline imports but shows up in the wrong part of the world.
- Running the command again replaces the outline. There is no outline until you import one; the map then shows just the meetinghouse pin.

To try it first with made-up data, import the sample file `packages/geo/fixtures/sample-ward-boundary.fake.geojson` (a fictional square, not a real boundary).
