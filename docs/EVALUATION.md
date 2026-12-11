# Evaluating FLUX renders of a 3D model

An architectural render from a model view is only useful if it shows **the designed building**.
New materials, light and context are welcome. Moved windows, an extra storey or a changed roof
line are not. This app judges a render on two axes:

1. **Geometry preservation**: measured automatically against the model.
2. **Visual quality and prompt adherence**: rated by a person (1–5 stars and notes), because
   no cheap metric captures "does this look like a good photograph of *this* building at dusk".

## Geometry metrics

Code: [`backend/app/evaluation.py`](../backend/app/evaluation.py). All images are compared at
512 px on the long side.

**Reference edges.** At capture time the viewer renders the same view in `ViewMode.PEN`: model
edges only, mid-gray on white, with no shading, shadows or AO. Pixels darker than 0.85 become
the reference edge map. These are the model's actual edges, not edges guessed from shading.
When a run has no PEN capture, Sobel edges of the shaded capture are the reference.

**Generated edges.** The output is lightly blurred, then Sobel-filtered. The strongest 10 % of
gradients count as edges, with a floor so flat images produce no edges.

Both maps drop a 4 px border, then are compared with a ±3 px tolerance (a dilation):

| Metric | Question it answers | Low when |
|---|---|---|
| **Edge recall** | How much of the model's linework is still in the render? | windows, mullions or roof edges vanished or moved |
| **Edge precision** | How much of the render's linework lies on model edges? | FLUX added geometry, *or* textures such as brick, cladding or foliage |
| **Edge F1** | Both, balanced | either of the above |
| **SSIM** | Overall structural similarity with the shaded capture (grayscale, 7 px window) | lighting changed a lot, even when the geometry held |

Recall matters most for geometry preservation. Precision is a weaker signal: a correct
photoreal render adds texture edges, so read precision together with the overlay. SSIM is
reported for completeness. A night render can keep every edge and still score low SSIM.

**Overlay** (`overlay.png`, the *Geometry overlay* toggle) draws over the output:
green = model edge kept, red = model edge lost, amber = edge FLUX added. It shows *where* a
render drifted, which a single number cannot.

## Experiment protocol

The UI is built to vary one factor at a time:

| Experiment | How |
|---|---|
| Model comparison | Tick several models. All get **the same capture and the same seed**, so only the model differs. |
| Prompt wording | Same view and seed (**Reuse prompt** restores both), then change one phrase or pick another preset. |
| Geometry lock | Run the same prompt with the lock instruction on and off. Compare recall. |
| Reference images | Add 1–3 material or mood photos. Check whether the style transfers without lowering recall. |
| Adherence vs. fidelity | FLUX.2 [flex]: sweep `guidance` (1.5–10) and `steps` at a fixed seed. |
| Iteration drift | **Iterate on this output** several times. Each child is still scored against the **original** model capture, so drift adds up visibly. |
| Seed variance | Same everything, new seed (🎲). The spread of recall shows how much a single number can be trusted. |

For each run, rate it 1–5 and write a note on what drifted, such as "window count on the east
facade changed". The runs table shows, per model: number of runs, success rate, median
latency, mean edge F1, mean edge recall and mean rating.

## Re-scoring

Every input is stored, so a metric change can be re-run over the whole history:

```bash
cd backend && python -m app.rescore
```

## Known limits

- The edge maps ignore depth. A render that redraws a façade in the same place with different
  depth cues still scores well.
- Strong perspective changes, where a model "improves" the camera, show up only as low recall.
  Nothing estimates the camera change itself.
- Thresholds (10 % strongest gradients, 0.85 line cut-off, ±3 px) were tuned on a handful of
  views. Re-check them on new kinds of models.
- Possible next step: render a depth pass from the viewer and compare it with a monocular depth
  estimate of the output. That would catch massing changes that edges miss.
