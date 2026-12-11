# FLUX × Speckle

Turn a live 3D model view into an architectural render with
[Black Forest Labs FLUX](https://docs.bfl.ai), then measure how well the render kept the model's
geometry.

![A FLUX.2 [pro] render of a Speckle model, placed in a snowy European street](docs/media/winter-render.jpg)
*FLUX.2 [pro], 8.6 s, from one capture of the tower below and a single text prompt.*

You frame a view of any public [Speckle](https://speckle.systems) model in the open-source
[Speckle WebGL viewer](https://www.npmjs.com/package/@speckle/viewer). The app then:

1. captures it twice: as shown, and as an edges-only PEN render;
2. sends the capture, your prompt, optional reference images and an optional Revit material map
   to one or more FLUX models through a Python backend;
3. scores each result for geometry preservation, records its latency phase by phase, and keeps
   every run on disk so you can compare, rate and iterate.

![The app: Speckle viewer on the left, prompt and model choice on the right, runs along the bottom](docs/media/app-overview.jpg)

```
┌──────────────────────────┐   viewport PNG + PEN-mode PNG + camera + prompt
│  Speckle WebGL viewer    │   + references + material map
│  (Vite + TypeScript)     │ ─────────────────────────────────────────────┐
└──────────────────────────┘                                              ▼
             ▲   runs, scores, latency, images        ┌───────────────────────────────────┐
             └─────────────────────────────────────── │  Python backend (FastAPI)         │
                                                      │  normalise → submit → poll → fetch│
                                                      │  evaluate → store run on disk     │
                                                      └──────────────┬────────────────────┘
                                                                     │ x-key, JSON
                                                      ┌──────────────▼────────────────────┐
                                                      │  BFL API: FLUX 3.1 · FLUX.2       │
                                                      │  [pro|max|flex] · Kontext [pro|max]│
                                                      └───────────────────────────────────┘
```

## What it demonstrates

| Goal | Where |
|---|---|
| Python backend and FLUX API integration | [`backend/app/bfl/client.py`](backend/app/bfl/client.py): async submit, poll `polling_url`, download, typed errors, retries |
| Image generation from a 3D viewport | [`frontend/src/speckle.ts`](frontend/src/speckle.ts): viewer capture, aspect frame, projection, section box; [`backend/app/runs.py`](backend/app/runs.py): resize to about 1 MP on a 32 px grid |
| Prompt and reference-image experiments | Presets, an optional geometry-lock instruction, 6 models side by side on one capture with a shared seed, up to 9 reference images, iteration on any output, Revit material mapping |
| Generation latency and error handling | Per-run submit / queue / generate / download timings and status timeline; every BFL failure mode mapped to a code and a user hint |
| Visual quality and geometry preservation | [`backend/app/evaluation.py`](backend/app/evaluation.py): edge recall / precision / F1 against PEN-mode edges, SSIM, colour overlay; star ratings and notes; [method](docs/EVALUATION.md) |
| Open-source repository with docs | This README, [`docs/EVALUATION.md`](docs/EVALUATION.md), tests, Apache-2.0 |

### From one session

Live runs on the tower above, as the runs table reported them:

| Model | Runs | Success | Median latency | Edge F1 | Edge recall |
|---|---|---|---|---|---|
| FLUX.2 [pro] | 10 | 90% | 8.6 s | 70% | 80% |
| FLUX.2 [max] | 2 | 100% | 26.0 s | 52% | 86% |
| FLUX 3.1 | 2 | 100% | 2.2 s | 88% | 97% |

The one FLUX.2 [pro] failure was a moderated prompt. Scores depend heavily on the prompt: a
render that adds a whole street around the building adds many edges, so precision and F1 fall
while recall, the share of model edges kept, stays high. See [EVALUATION.md](docs/EVALUATION.md).

## Quick start

Requirements: Python ≥ 3.11 and Node ≥ 20.19.

```bash
# backend
cd backend
python -m venv .venv
.venv/bin/pip install -e ".[dev]"        # Windows: .venv\Scripts\pip
cp .env.example .env                     # add BFL_API_KEY for live mode
.venv/bin/python -m uvicorn app.main:app --port 8000 --reload --reload-dir app

# frontend (second terminal)
cd frontend
npm install
cp .env.example .env.local               # optional: default model URL
npm run dev                              # http://localhost:5173
```

With [mise](https://mise.jdx.dev): `mise run setup`, then `mise run backend` and
`mise run frontend`.

**No API key?** The backend then runs in **mock mode**: an in-process fake of the BFL API
([`mock.py`](backend/app/bfl/mock.py)) with the same submit, poll and download sequence. The
whole app works end to end, and the badge in the top bar says `MOCK API`. Put these tags in a
prompt to trigger failure modes: `[mock:402]`, `[mock:429]`, `[mock:422]`,
`[mock:moderated]`, `[mock:error]`, `[mock:slow]`. Mock renders are a warm tint of the input
with a `MOCK FLUX OUTPUT` label, as below.

![The UI in mock mode](docs/ui-mock-mode.jpg)

**Live mode:** get a key at [dashboard.bfl.ai](https://dashboard.bfl.ai), set `BFL_API_KEY`,
and restart the backend. The top bar then shows `LIVE · BFL` and your credit balance. Each run
records the credit `cost` that BFL returns.

### Loading a model

Paste a Speckle model URL, `https://app.speckle.systems/projects/<project>/models/<model>`.
Public projects need no token. For a private model, paste a personal access token; it stays in
your browser's session storage and goes only to the Speckle server, never to this backend.

**Which versions load.** The WebGL viewer (`@speckle/viewer` 2.31.14, the latest on npm) reads
a version's object tree, which it downloads through the id in the version's `referencedObject`.

- **Object-based versions load.** Speckle's GraphQL API reports `schemaVersion: null` for them,
  and `referencedObject` holds an object id.
- **Bundle versions do not load.** Speckle's newer storage format reports `schemaVersion: 3`, and
  `referencedObject` is `null` or a `bundle.<project>.<model>.<version>` reference. The objects
  endpoints have no tree to serve for them. The data is served through the server's `/v2`
  artifacts route, which only Speckle's WebGPU viewer reads.

Bundle versions are not only new uploads: an older version can be converted to a bundle on the
server. The app detects such a version and says so. If the model still has an older
object-based version, pin it with `…/models/<model>@<version>`. The example in
`frontend/.env.example` is Speckle's public *hillside house* demo model, pinned this way.

## Using the app

1. **Load a model.** Paste a Speckle model URL into the top bar and press **Load** (details
   under *Loading a model* above).
2. **Frame the shot.**
   - Orbit and zoom in the viewer.
   - Choose a look: *Default, Shaded, Solid, Arctic, Pen*.
   - Choose *Perspective* or *Ortho*.
   - Use *Section* to cut the model with a section box.
   - Pick an output ratio at the bottom right. The frame shows the size FLUX will return;
     everything outside it is cropped.
3. **Write the prompt** on the **Prompt** tab.
   - Start from a preset (*Photoreal daylight, Golden hour, Blue hour, Winter overcast,
     Watercolor sketch, White card model*) or write your own.
   - Leave **Geometry lock** on to append an instruction that keeps the camera, massing and
     openings.
   - Tick one or more models: ticking several sends the same capture and seed to each, for a
     side-by-side comparison.
   - Optionally set a seed, prompt upsampling, and drop in reference images such as a mood
     image or a facade photo.
4. **Map materials (Revit models).** On the **Materials** tab, describe what a material should
   become, and optionally add a photo of it. Click an element in the viewer to find its
   materials in the list.

   ![Selecting a glazed panel highlights its Glass material in the Materials tab](docs/media/materials-selection.gif)
5. **Generate.** Press **Capture view & generate**. Each run appears in the strip at the bottom
   with its status, model, latency and edge F1. The table on the left sums them up per model.
6. **Inspect a run.** Click a card to open it.
   - Drag the slider to compare the viewport with the render.
   - *Geometry overlay* shows model edges kept (green), lost (red) and added by FLUX (amber).
   - The panel lists the full prompt sent, the scores, the latency phases and the credit cost.

   ![The run view: compare slider and geometry overlay, with prompt, scores and latency](docs/media/geometry-overlay.gif)
7. **Iterate.** From the run view, you can:
   - rate it and add notes;
   - **Iterate** to edit that output with a new prompt;
   - **Restore camera** to return to the exact view and projection;
   - **Reuse prompt**;
   - download the image.

## How a run works

1. **Capture** ([`speckle.ts`](frontend/src/speckle.ts)). `viewer.screenshot()` reads the
   WebGL canvas, which the viewer creates with `preserveDrawingBuffer`. Progressive passes (AO,
   TAA) need frames to converge, so the app waits about 24 frames, captures, switches to
   `ViewMode.PEN`, waits again, captures the edges-only image, and restores the view mode. The
   run stores the camera position and target, so **Restore camera** can bring you back to that
   exact view later.

   **Projection.** *Perspective | Ortho* in the viewer toolbar switches the viewer's camera, for
   axonometric or elevation-style captures. The run saves the projection with the camera, and
   **Restore camera** brings it back.

   **Section box.** *Section* in the viewer toolbar turns on Speckle's section tool, fitted to
   the model. Click a face of the box, then drag its arrow to cut, or use the rotate handles.
   *Reset box* fits it to the model again. Captures keep the cut but hide the box, its handles
   and the blue cut outlines, so FLUX never sees the overlays. The material scan measures only
   what the cut leaves visible.

   **Output frame.** The bar at the bottom right of the viewer sets the aspect ratio: Free, 1:1,
   4:3, 3:2, 16:9, 21:9, 3:4, 2:3 or 9:16. A frame over the viewer shows that ratio and the size
   FLUX will return, for example `16:9 · 1312×736`. Orbit and zoom until the building sits in
   the frame. Both captures are cropped to the frame before upload. *Free* keeps the whole
   viewport.
2. **Normalise** ([`runs.py`](backend/app/runs.py)). Each image is flattened onto white and
   scaled to about 1 MP, up or down, with sides on a multiple of 32. Reference images are only
   ever scaled down. FLUX bills per megapixel, and the
   same size is reused for the request and for evaluation.
3. **Build the request** ([`models.py`](backend/app/bfl/models.py)). The three model families
   take images differently:

   | Family | Endpoints | Images | Size |
   |---|---|---|---|
   | FLUX 3.1 | `/v1/flux-3.1-image` | `images: [...]`, up to 10 | `aspect_ratio: "match_first_image"`, `resolution: "1MP"` |
   | FLUX.2 | `/v1/flux-2-pro`, `-max`, `-flex` | `input_image`, `input_image_2` … `_8` | explicit `width` / `height` |
   | FLUX.1 Kontext | `/v1/flux-kontext-pro`, `-max` | `input_image`, `_2` … `_4` (multi-ref experimental) | keeps the input's size |

   Field names come from BFL's published OpenAPI spec (`https://api.bfl.ai/openapi.json`).
   Only FLUX.2 [flex] takes `guidance` and `steps`. FLUX.2 [pro] and [max] upsample the prompt
   unless `disable_pup` is set. The **Prompt upsampling** box controls this for every model.
4. **Submit, poll, download** ([`client.py`](backend/app/bfl/client.py)):
   - The submit retries 429, 5xx and network errors up to 4 times, with exponential backoff
     and jitter.
   - Polling uses the returned `polling_url` as given; the global endpoint fails over between
     regions.
   - The signed result URL lasts about 10 minutes and sends no CORS headers, so the backend
     downloads it straight away. It uses a separate HTTP client, so the API key never reaches
     the `delivery.*` host.
   - A backend semaphore caps in-flight jobs (default 4) below BFL's concurrency limit of 24
     tasks (6 for Kontext [max]).
5. **Evaluate and store.** See [docs/EVALUATION.md](docs/EVALUATION.md). Each run is a folder
   in `backend/runs/<id>/` holding `meta.json`, `input.png`, `viewport.png`, `lines.png`,
   `reference_*.png`, `output.*` and `overlay.png`.

### Errors

The client maps every failure to a `BflError` subclass with a stable `code`. The run stores
that code, and the UI shows it with a hint:

| Code | Cause |
|---|---|
| `insufficient_credits` | HTTP 402 |
| `forbidden` | HTTP 403: the key cannot use this endpoint |
| `invalid_request` | HTTP 400 / 422: parameters rejected (field errors included) |
| `rate_limited` | HTTP 429 after all retries |
| `service_unavailable` | 5xx or network failure after all retries |
| `moderated` | status `Request Moderated` / `Content Moderated`, with BFL's moderation reasons |
| `generation_failed` | status `Error` / `Task not found`, or the result download failed |
| `timeout` | no `Ready` within `GENERATION_TIMEOUT_S` (default 180 s) |

### Latency

Each run records `submit_ms`, `queue_ms`, `wait_ms` (queue + generate), `download_ms`,
`total_ms`, the number of submit attempts and polls, and a status timeline such as
`Pending @ 0.5s → Generating @ 1.0s → Ready @ 2.1s`. Phase boundaries are accurate to one poll
interval (0.5 s by default). Some endpoints report `Pending` until the result is `Ready`. For
those, `queue_ms` is shown as *not reported* rather than guessed. The runs table shows the
median latency and success rate per model.

## Revit material mapping

The right panel has two tabs: **Prompt** and **Materials**. *Capture view & generate* stays
pinned under both. The Materials tab works for models sent by the **v3 Revit connector**. For
other models it explains why it is empty. A Revit model sent with the older v2 connector shows
a note saying it has no material list.

**Click an element** in the viewer to see its materials. A wall, for example, shows its gypsum,
its metal panel and its default-wall layers.
- A summary pinned to the top of the tab names the element, with one chip per material.
- Those rows are outlined in amber, and the list scrolls to the first one.
- A chip jumps to its row, opening *Not visible in this frame* when needed.
- On the Prompt tab, a dot on *Materials* signals the selection instead of switching tabs.
- Captures clear the viewer's selection highlight and restore it afterwards.

1. **List.** The v3 connector stores the model's materials on the root as
   `renderMaterialProxies`: each Revit material with the applicationIds that use it. The app
   reads them from the viewer's world tree; Snowdon Towers, for example, has 147.
2. **Scan what's visible.** After loading, and on **Rescan**, the app measures how much of the
   framed geometry each material covers.
   - Each material gets an index, written in base-12 digits. Each digit is one of 12 hues
     applied with `FilteringExtension.setUserObjectColors`, one render pass per digit.
   - Lighting shades the colours, so pixels are read by hue only.
   - Two passes cover 144 materials and take about 3 s for Snowdon Towers.
   - Visible materials are listed by area. The rest collapse under *Not visible in this frame*.
3. **Map.** Type what a material should become, for example *weathered copper cladding
   panels*. You can add a photo of the target material. Each mapped material gets a named flat
   colour (red, green, blue, …), up to 10 per run. **Preview colour map** shows the colours in
   the viewer.
4. **Generate.** The run sends a **material map** from the same camera and frame: mapped
   materials in their colours, all other materials light grey. The images go in this order:
   capture, material map, material photos, references. The backend
   ([`materials.py`](backend/app/materials.py)) adds a legend to the prompt:

   > Image 2 is a colour-coded material map of image 1 … red surfaces → weathered copper
   > cladding panels (match the material in image 3); green surfaces → warm board-formed
   > concrete. …

   The run stores the map, the legend and the full prompt sent. In the run view, the
   *Material map* toggle sits next to *Geometry overlay*.

Image limits apply per model: Kontext 4, FLUX.2 8, FLUX 3.1 10. Material photos take priority
over general reference images; extra ones are dropped, and the panel says so.

## API

| Method | Path | |
|---|---|---|
| `GET` | `/api/health` | `{mode: "mock" \| "live"}` |
| `GET` | `/api/credits` | BFL credit balance (live mode) |
| `GET` | `/api/models` | the model registry |
| `POST` | `/api/runs` | start a run: `prompt`, `model`, `viewport_png` + `lines_png` (data URLs) **or** `parent_run_id`, `reference_images[]`, `seed`, `guidance`, `steps`, `prompt_upsampling`, `camera`, optional `material_map_png` + `materials[]` (`name`, `color_name`, `color_hex`, `description`, `photo`); returns `202` with the run |
| `GET` | `/api/runs`, `/api/runs/{id}` | run metadata: status, timings, scores, error |
| `PATCH` | `/api/runs/{id}` | `rating` (0–5), `notes` |
| `GET` | `/api/runs/{id}/files/{name}` | stored images |

Interactive docs: <http://localhost:8000/docs>.

## Development

```bash
cd backend && .venv/bin/python -m pytest -q        # 23 tests: client, errors, mock, metrics, API, materials
.venv/bin/python -m ruff check . && .venv/bin/python -m ruff format --check .
.venv/bin/python -m app.rescore                    # re-score every stored run after a metric change
cd ../frontend && npm run typecheck && npm run build
```

The client tests run against the mock transport and `httpx.MockTransport`. They cover retry
and backoff, every error mapping, the timeout, and that the API key is not sent to the delivery
host.

## Limitations and next steps

- **Live coverage.** FLUX.2 [pro] and [max] and FLUX 3.1 have run live, with base64 inputs.
  FLUX.2 [flex] and Kontext follow BFL's OpenAPI spec but have only run against the mock.
- The section box is not saved with a run: **Restore camera** brings back the view, not the cut.
- The edge metric is a proxy. Added material texture (brick, cladding) lowers precision without
  any geometry changing, so read it with the overlay. A depth or normal pass from the viewer
  would be a stricter reference.
- The WebGL viewer cannot read bundle versions (`schemaVersion: 3`); see *Loading a model*.
- Polling could be replaced by BFL's `webhook_url` when the backend is publicly reachable.

## Keys and privacy

- The BFL key lives only in `backend/.env`, which git ignores. The browser never sees it;
  every FLUX call goes through the backend.
- A Speckle token typed into the top bar stays in the browser's session storage and goes only
  to the Speckle server.
- Runs (inputs, outputs, prompts) are stored under `backend/runs/`, also git-ignored.

## Credits

- [Speckle viewer](https://github.com/specklesystems/speckle-server/tree/main/packages/viewer)
  (Apache-2.0)
- [Black Forest Labs API](https://docs.bfl.ai)
- Demo model: Speckle's public *Speckle Demo Models* project

License: Apache-2.0.
