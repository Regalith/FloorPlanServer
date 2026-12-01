# FloorPlanServer

Draw the apartment in a browser; the Madison app on the phone builds its walls from it.

```
npm install        once
npm run build      after changing anything in editor/
npm start          then open http://localhost:5178
```

When it starts it prints the address the phone needs:

```
FloorPlanServer
  Editor:  http://localhost:5178
  Phone:   type 192.168.1.100:5178 into the app's Floor Plan panel
```

On the phone: **Floor Plan** → type that address → **Load plan**. The app remembers the address and
keeps the last plan it got, so the walls are there at startup even with the computer off. With the
server running it checks for a newer plan each time it starts; **Load plan** checks again at any time.

The first time, Windows asks whether Node may accept connections — allow it on **private networks**,
or the phone cannot reach it.

## Working on the editor

`npm run dev` serves the same thing with the editor reloading as you edit `editor/src`. `npm test`
runs the geometry and file-format tests; Node runs the TypeScript directly, no build needed.

## The plan

`data/plan.json`, one file. Every save keeps the previous one in `data/history/` (the last 50).
`FLOORPLAN_DATA` points the server at another folder; `PORT` changes the port — type the port into the
app too if you do (`192.168.1.100:5200`).

The format is shared with the app: `editor/src/model.ts` here, `Source/Madison/FloorPlanJson.cpp`
there. Change one, change the other. In short, all in centimetres, X right and Y down the page:

| | |
|---|---|
| `walls[]` | `start`, `end` as `[x, y]` centreline points; `thickness`, `height`, optional `heightAtEnd`, `baseElevation`; `openings[]` |
| `openings[]` | `type` (`door`, `window`, `passage`), `offset` from the wall start to the near edge, `width`, `bottom`, `top` |
| `rooms[]` | `points` — the inside faces of the walls; `floorElevation`, `ceilingHeight`, `hasFloor`, `hasCeiling` |
| `marker` | `position` of the image centre, `elevation` of it, `facing` in degrees (0 = +X, 90 = +Y), `tiltBack` |

Anything else in the file (`auto`, `attach`, `defaults`, `displayWidth`) is the editor's own and the
app ignores it.

## Coming from Sweet Home 3D

Import `Home.xml` into an `ApartmentPlan` asset in Unreal as before, then click **Export To Floor Plan
Server** on the asset. That writes `data/plan.json` (keeping the old one in `history/`), and the
editor and the phone pick it up from there.

## Security

There is none: anyone on the same network can read and replace the plan. Fine at home; don't run it
on a network you don't trust.
