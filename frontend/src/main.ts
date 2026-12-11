import './styles.css'
import { api, type ModelInfo, type Run } from './api'
import { MaterialsPanel } from './materials'
import { SpeckleScene, UnreadableVersionError, VIEW_MODES } from './speckle'

const PRESETS: Record<string, string> = {
  'Photoreal daylight':
    'Turn this 3D model view into a photorealistic architectural photograph on a clear afternoon: ' +
    'board-formed concrete, clear glass with soft reflections, landscaped surroundings, natural shadows.',
  'Golden hour':
    'Photorealistic architectural render at golden hour: warm low sun, long soft shadows, ' +
    'interior lights starting to glow, people walking nearby for scale.',
  'Blue hour':
    'Photorealistic dusk render at blue hour: deep blue sky, warm interior lighting through every ' +
    'window, wet pavement reflections.',
  'Winter overcast':
    'Photorealistic render on an overcast winter day: fresh snow on the ground and roofs, ' +
    'diffuse light, bare trees, muted palette.',
  'Watercolor sketch':
    'Loose architectural watercolor sketch with ink linework, light washes of color and paper texture.',
  'White card model':
    'A white card architectural scale model photographed in a studio on a plinth, soft box lighting, ' +
    'shallow depth of field.'
}
const GEOMETRY_LOCK =
  ' Keep the exact camera angle, perspective, building massing, proportions, openings and edges ' +
  'unchanged; change only materials, lighting, sky and context.'

const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T

const state = {
  models: [] as ModelInfo[],
  selected: new Set<string>(),
  refs: [] as string[],
  runs: [] as Run[],
  preset: null as string | null,
  aspect: localStorage.getItem('aspect') ?? 'Free',
  pollTimer: 0
}

const scene = new SpeckleScene($('viewer'))
if (import.meta.env.DEV) Object.assign(window, { __scene: scene })
const materials = new MaterialsPanel(
  scene,
  () => frameRect(),
  (src, r) => cropDataUrl(src, r),
  () => {
    syncParams()
    const n = materials.mapped.length
    $('mat-badge').hidden = !n
    $('mat-badge').textContent = String(n)
  },
  (hasMaterials) => {
    // Don't pull the user off the Prompt tab mid-edit: flag the Materials tab instead.
    $('tab-materials').classList.toggle('ping', hasMaterials && activeTab() !== 'materials')
  }
)
scene.onPick((picked) => materials.pick(picked))

// ---------- panel tabs ----------

const activeTab = () => document.querySelector<HTMLElement>('.tabs .active')?.dataset.tab
document.querySelectorAll<HTMLButtonElement>('.tabs [data-tab]').forEach((tab) =>
  tab.addEventListener('click', () => {
    document
      .querySelectorAll<HTMLElement>('.tabs [data-tab]')
      .forEach((t) => t.classList.toggle('active', t === tab))
    document
      .querySelectorAll<HTMLElement>('.pane')
      .forEach((p) => (p.hidden = p.dataset.pane !== tab.dataset.tab))
    tab.classList.remove('ping')
  })
)

// ---------- setup ----------

async function boot() {
  await scene.init()
  renderViewModes()
  renderAspects()
  renderPresets()

  const [health, models] = await Promise.all([api.health(), api.models()])
  const badge = $('mode-badge')
  badge.textContent = health.mode === 'mock' ? 'MOCK API' : 'LIVE · BFL'
  badge.className = `badge ${health.mode}`
  badge.title =
    health.mode === 'mock'
      ? 'No BFL_API_KEY set: the backend serves a fake FLUX API that restyles the capture.'
      : 'Requests go to api.bfl.ai'
  if (health.mode === 'live') refreshCredits()

  state.models = models
  state.selected.add(models.find((m) => m.default)?.id ?? models[0].id)
  renderModels()

  const url = localStorage.getItem('modelUrl') ?? import.meta.env.VITE_DEFAULT_MODEL_URL ?? ''
  $<HTMLInputElement>('model-url').value = url
  $<HTMLInputElement>('token').value = sessionStorage.getItem('token') ?? ''
  if (url) loadModel()

  await refreshRuns()
}

async function refreshCredits() {
  try {
    const { credits } = await api.credits()
    $('credits').textContent = credits != null ? `${credits.toFixed(1)} credits` : ''
  } catch {
    $('credits').textContent = ''
  }
}

// ---------- model loading ----------

$('load-form').addEventListener('submit', (e) => {
  e.preventDefault()
  loadModel()
})

async function loadModel() {
  const url = $<HTMLInputElement>('model-url').value.trim()
  const token = $<HTMLInputElement>('token').value.trim()
  localStorage.setItem('modelUrl', url)
  // The token only ever goes from this browser to the Speckle server, never to our backend.
  sessionStorage.setItem('token', token)
  const msg = $('viewer-msg')
  msg.hidden = false
  $<HTMLButtonElement>('generate').disabled = true
  try {
    await scene.load(url, token, (m) => (msg.textContent = m))
    msg.hidden = true
    $<HTMLButtonElement>('generate').disabled = false
    materials.onModelLoaded()
    syncSection()
  } catch (err) {
    msg.textContent =
      err instanceof UnreadableVersionError
        ? `Could not load the model: ${err.message}. The Speckle WebGL viewer reads only ` +
          'object-based versions. If the model has an older object-based version, pin it with ' +
          '…/models/<model>@<version>; otherwise this viewer cannot show it.'
        : `Could not load the model: ${(err as Error).message}. ` +
          'Is the project public, or the token valid for it?'
  }
}

function renderViewModes() {
  const el = $('viewmodes')
  el.innerHTML = ''
  for (const name of Object.keys(VIEW_MODES)) {
    const b = document.createElement('button')
    b.textContent = name
    b.dataset.viewMode = name
    b.className = name === 'Default' ? 'active' : ''
    b.onclick = () => {
      scene.setViewMode(name)
      el.querySelectorAll('button[data-view-mode]').forEach((x) =>
        x.classList.toggle('active', x === b)
      )
    }
    el.append(b)
  }
  const sep = document.createElement('span')
  sep.className = 'sep'
  el.append(sep)
  for (const [label, p] of [['Perspective', 'perspective'], ['Ortho', 'orthographic']] as const) {
    const b = document.createElement('button')
    b.textContent = label
    b.dataset.projection = p
    b.onclick = () => {
      scene.setProjection(p)
      syncProjection()
    }
    el.append(b)
  }
  syncProjection()

  const sep2 = document.createElement('span')
  sep2.className = 'sep'
  const section = document.createElement('button')
  section.textContent = 'Section'
  section.title = 'Section box: drag its faces to cut the model'
  const reset = document.createElement('button')
  reset.textContent = 'Reset box'
  reset.hidden = true
  section.onclick = () => {
    scene.setSection(!scene.sectionOn)
    section.classList.toggle('active', scene.sectionOn)
    reset.hidden = !scene.sectionOn
  }
  reset.onclick = () => scene.resetSection()
  el.append(sep2, section, reset)
  sectionButtons = { section, reset }
}

let sectionButtons: { section: HTMLButtonElement; reset: HTMLButtonElement } | null = null

/** A new model starts uncut. */
function syncSection() {
  if (!sectionButtons) return
  sectionButtons.section.classList.toggle('active', scene.sectionOn)
  sectionButtons.reset.hidden = !scene.sectionOn
}

function syncProjection() {
  $('viewmodes')
    .querySelectorAll<HTMLButtonElement>('[data-projection]')
    .forEach((b) => b.classList.toggle('active', b.dataset.projection === scene.projection))
}

// ---------- output frame ----------

// 'Free' captures the whole viewport; any other entry crops the capture to that ratio.
const ASPECTS: Record<string, number | null> = {
  Free: null,
  '1:1': 1,
  '4:3': 4 / 3,
  '3:2': 3 / 2,
  '16:9': 16 / 9,
  '21:9': 21 / 9,
  '3:4': 3 / 4,
  '2:3': 2 / 3,
  '9:16': 9 / 16
}
const FRAME_MARGIN = 28

/** Output size the backend will produce for a ratio: <= 1 MP, sides on a 32 px grid. */
function outputSize(ratio: number): [number, number] {
  const h = Math.sqrt(1_000_000 / ratio)
  return [Math.floor((h * ratio) / 32) * 32, Math.floor(h / 32) * 32]
}

function renderAspects() {
  const el = $('aspects')
  el.innerHTML = ''
  for (const name of Object.keys(ASPECTS)) {
    const b = document.createElement('button')
    b.textContent = name
    b.classList.toggle('active', name === state.aspect)
    b.onclick = () => {
      state.aspect = name
      localStorage.setItem('aspect', name)
      el.querySelectorAll('button').forEach((x) => x.classList.toggle('active', x === b))
      layoutFrame()
    }
    el.append(b)
  }
  new ResizeObserver(() => {
    scene.resize()
    layoutFrame()
  }).observe($('stage'))
  layoutFrame()
}

/** The frame as fractions of the stage (which the viewer canvas fills), or null for Free. */
function frameRect(): { x: number; y: number; w: number; h: number } | null {
  const ratio = ASPECTS[state.aspect]
  if (!ratio) return null
  const { width: W, height: H } = $('stage').getBoundingClientRect()
  const w = Math.min(W - 2 * FRAME_MARGIN, (H - 2 * FRAME_MARGIN) * ratio)
  const h = w / ratio
  return { x: (W - w) / 2 / W, y: (H - h) / 2 / H, w: w / W, h: h / H }
}

function layoutFrame() {
  const frame = $('frame')
  const r = frameRect()
  frame.hidden = !r
  if (!r) return
  Object.assign(frame.style, {
    left: `${r.x * 100}%`,
    top: `${r.y * 100}%`,
    width: `${r.w * 100}%`,
    height: `${r.h * 100}%`
  })
  const [w, h] = outputSize(ASPECTS[state.aspect]!)
  $('frame-label').textContent = `${state.aspect} · ${w}×${h}`
}

async function cropDataUrl(src: string, r: { x: number; y: number; w: number; h: number }) {
  const img = new Image()
  img.src = src
  await img.decode()
  const sx = Math.round(r.x * img.naturalWidth)
  const sy = Math.round(r.y * img.naturalHeight)
  const sw = Math.round(r.w * img.naturalWidth)
  const sh = Math.round(r.h * img.naturalHeight)
  const c = document.createElement('canvas')
  c.width = sw
  c.height = sh
  c.getContext('2d')!.drawImage(img, sx, sy, sw, sh, 0, 0, sw, sh)
  return c.toDataURL('image/png')
}

// ---------- prompt & params ----------

function renderPresets() {
  const el = $('presets')
  for (const [name, text] of Object.entries(PRESETS)) {
    const b = document.createElement('button')
    b.className = 'chip'
    b.textContent = name
    b.onclick = () => {
      $<HTMLTextAreaElement>('prompt').value = text
      state.preset = name
      el.querySelectorAll('.chip').forEach((c) => c.classList.toggle('active', c === b))
    }
    el.append(b)
  }
  $('prompt').addEventListener('input', () => {
    state.preset = null
    el.querySelectorAll('.chip').forEach((c) => c.classList.remove('active'))
  })
}

function renderModels() {
  const el = $('models')
  el.innerHTML = ''
  for (const m of state.models) {
    const row = document.createElement('label')
    row.className = 'model'
    row.innerHTML = `<input type="checkbox" ${state.selected.has(m.id) ? 'checked' : ''}/>
      <span><b>${m.label}</b><small>${m.notes}</small></span>`
    row.querySelector('input')!.onchange = (e) => {
      const on = (e.target as HTMLInputElement).checked
      if (on) state.selected.add(m.id)
      else state.selected.delete(m.id)
      syncParams()
    }
    el.append(row)
  }
  syncParams()
}

function syncParams() {
  const flex = [...state.selected].some((id) => state.models.find((m) => m.id === id)?.supports_guidance)
  $('flex-row').hidden = !flex
  const maxRefs = Math.min(...[...state.selected].map((id) => refBudget(modelInfo(id)).refs))
  const maxPhotos = Math.min(...[...state.selected].map((id) => refBudget(modelInfo(id)).photos))
  $('gen-msg').textContent =
    materials.photoCount > maxPhotos
      ? `The selected models take at most ${maxPhotos} material photo(s); extra ones are dropped.`
      : state.refs.length > maxRefs
        ? `The selected models have room for ${maxRefs} reference image(s); extra ones are dropped.`
        : ''
}

const modelInfo = (id: string) => state.models.find((m) => m.id === id)!

/** Image slots per model: capture first, then the material map, material photos, references. */
function refBudget(info: ModelInfo) {
  const free = info.max_images - 1 - (materials.mapped.length ? 1 : 0)
  const photos = Math.min(materials.photoCount, free)
  return { photos, refs: Math.max(0, free - photos) }
}

$('dice').onclick = () => {
  $<HTMLInputElement>('seed').value = String(Math.floor(Math.random() * 2 ** 31))
}

// ---------- reference images ----------

const dropzone = $('dropzone')
const refInput = $<HTMLInputElement>('ref-input')
refInput.onchange = () => addRefs(refInput.files)
dropzone.addEventListener('dragover', (e) => {
  e.preventDefault()
  dropzone.classList.add('over')
})
dropzone.addEventListener('dragleave', () => dropzone.classList.remove('over'))
dropzone.addEventListener('drop', (e) => {
  e.preventDefault()
  dropzone.classList.remove('over')
  addRefs(e.dataTransfer?.files ?? null)
})

async function addRefs(files: FileList | null) {
  if (!files) return
  for (const f of Array.from(files).filter((f) => f.type.startsWith('image/'))) {
    state.refs.push(await readAsDataUrl(f))
  }
  renderRefs()
}

function readAsDataUrl(f: Blob): Promise<string> {
  return new Promise((res, rej) => {
    const r = new FileReader()
    r.onload = () => res(r.result as string)
    r.onerror = () => rej(r.error)
    r.readAsDataURL(f)
  })
}

function renderRefs() {
  const el = $('refs')
  el.innerHTML = ''
  state.refs.forEach((src, i) => {
    const d = document.createElement('div')
    d.className = 'ref'
    d.innerHTML = `<img src="${src}" alt="reference ${i + 1}"/><button title="Remove">×</button>`
    d.querySelector('button')!.onclick = () => {
      state.refs.splice(i, 1)
      renderRefs()
    }
    el.append(d)
  })
  syncParams()
}

// ---------- generate ----------

$('generate').onclick = async () => {
  const promptBase = $<HTMLTextAreaElement>('prompt').value.trim()
  if (!promptBase) return void ($('gen-msg').textContent = 'Write a prompt or pick a preset.')
  if (!state.selected.size) return void ($('gen-msg').textContent = 'Pick at least one model.')
  const btn = $<HTMLButtonElement>('generate')
  btn.disabled = true
  $('gen-msg').textContent = 'Capturing viewport…'
  try {
    materials.suspendPreview()
    const cap = await scene.capture().finally(() => materials.resumePreview())
    $('gen-msg').textContent = materials.mapped.length ? 'Capturing material map…' : ''
    const mat = await materials.buildRequest()
    const frame = frameRect()
    if (frame) {
      ;[cap.viewport, cap.lines] = await Promise.all([
        cropDataUrl(cap.viewport, frame),
        cropDataUrl(cap.lines, frame)
      ])
    }
    const prompt = promptBase + ($<HTMLInputElement>('geometry-lock').checked ? GEOMETRY_LOCK : '')
    const seedRaw = $<HTMLInputElement>('seed').value
    // One seed shared by every model in a comparison, so the runs differ only by model.
    const seed = seedRaw ? Number(seedRaw) : Math.floor(Math.random() * 2 ** 31)
    $('gen-msg').textContent = `Submitting to ${state.selected.size} model(s)…`
    await Promise.all(
      [...state.selected].map((model) => {
        const info = modelInfo(model)
        const budget = refBudget(info)
        let photosLeft = budget.photos
        return api.createRun({
          ...(mat
            ? {
                material_map_png: mat.material_map_png,
                materials: mat.materials.map((m) =>
                  m.photo && photosLeft-- > 0 ? m : { ...m, photo: null }
                )
              }
            : {}),
          prompt,
          model,
          seed,
          preset: state.preset,
          viewport_png: cap.viewport,
          lines_png: cap.lines,
          camera: cap.camera,
          view_mode: cap.viewMode,
          model_url: $<HTMLInputElement>('model-url').value,
          reference_images: state.refs.slice(0, budget.refs),
          prompt_upsampling: $<HTMLInputElement>('upsample').checked,
          ...(info.supports_guidance
            ? {
                guidance: Number($<HTMLInputElement>('guidance').value),
                steps: Number($<HTMLInputElement>('steps').value)
              }
            : {})
        })
      })
    )
    $('gen-msg').textContent = ''
  } catch (err) {
    $('gen-msg').textContent = `Could not start: ${(err as Error).message}`
  } finally {
    btn.disabled = !scene.loaded
    refreshRuns()
  }
}

// ---------- runs ----------

async function refreshRuns() {
  clearTimeout(state.pollTimer)
  try {
    state.runs = await api.runs()
    renderRuns()
    renderStats()
  } catch (err) {
    $('runs').textContent = `Backend unreachable: ${(err as Error).message}`
  }
  const active = state.runs.some((r) => r.status === 'queued' || r.status === 'running')
  state.pollTimer = window.setTimeout(refreshRuns, active ? 1000 : 10000)
  const open = $<HTMLDialogElement>('detail')
  if (open.open && open.dataset.run) {
    const run = state.runs.find((r) => r.id === open.dataset.run)
    if (run && open.dataset.status !== run.status) showDetail(run)
  }
}

const modelLabel = (id: string) => state.models.find((m) => m.id === id)?.label ?? id
const secs = (ms?: number | null) => (ms == null ? '–' : `${(ms / 1000).toFixed(1)}s`)
const pct = (v?: number) => (v == null ? '–' : `${Math.round(v * 100)}%`)

function renderRuns() {
  const el = $('runs')
  if (!state.runs.length) {
    el.innerHTML = '<p class="muted">No runs yet. Load a model, frame a view, and generate.</p>'
    return
  }
  el.innerHTML = ''
  for (const run of state.runs) {
    const card = document.createElement('button')
    card.className = `run ${run.status}`
    const img = api.fileUrl(run, run.files.output ?? run.files.input)
    card.innerHTML = `
      <div class="thumb"><img src="${img}" loading="lazy" alt=""/>
        <span class="pill ${run.status}">${run.status === 'failed' ? run.error?.code ?? 'failed' : run.status}</span>
        ${run.parent_run_id ? '<span class="pill iter">iteration</span>' : ''}
      </div>
      <div class="meta">
        <b>${modelLabel(run.model)}</b>
        <span>${secs(run.timings?.total_ms)}</span>
        <span title="Edge F1 vs. model geometry">F1 ${pct(run.scores?.edge_f1)}</span>
        <span>${'★'.repeat(run.rating ?? 0)}</span>
      </div>
      ${latencyBar(run)}
      <p class="prompt">${escapeHtml(run.preset ?? run.prompt)}</p>`
    card.onclick = () => showDetail(run)
    el.append(card)
  }
}

function latencyBar(run: Run): string {
  const t = run.timings
  if (!t || run.status !== 'succeeded') return '<div class="lat empty"></div>'
  const queue = t.queue_ms ?? 0
  const parts = [
    ['submit', t.submit_ms ?? 0],
    ['queue', queue],
    ['generate', (t.wait_ms ?? 0) - queue],
    ['download', t.download_ms ?? 0]
  ] as const
  return `<div class="lat">${parts
    .map(([k, v]) => `<i class="${k}" style="flex:${Math.max(v, 1)}" title="${k} ${secs(v)}"></i>`)
    .join('')}</div>`
}

function renderStats() {
  const byModel = new Map<string, Run[]>()
  for (const r of state.runs) byModel.set(r.model, [...(byModel.get(r.model) ?? []), r])
  const median = (xs: number[]) => {
    if (!xs.length) return undefined
    const s = [...xs].sort((a, b) => a - b)
    return s[Math.floor(s.length / 2)]
  }
  const mean = (xs: number[]) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : undefined)
  const rows = [...byModel.entries()].map(([model, runs]) => {
    const ok = runs.filter((r) => r.status === 'succeeded')
    const done = runs.filter((r) => r.status === 'succeeded' || r.status === 'failed')
    const ratings = ok.map((r) => r.rating).filter((x): x is number => !!x)
    return `<tr><td>${modelLabel(model)}</td><td>${runs.length}</td>
      <td>${done.length ? pct(ok.length / done.length) : '–'}</td>
      <td>${secs(median(ok.map((r) => r.timings!.total_ms)))}</td>
      <td>${pct(mean(ok.flatMap((r) => (r.scores ? [r.scores.edge_f1] : []))))}</td>
      <td>${pct(mean(ok.flatMap((r) => (r.scores ? [r.scores.edge_recall] : []))))}</td>
      <td>${ratings.length ? mean(ratings)!.toFixed(1) + '★' : '–'}</td></tr>`
  })
  $('stats').innerHTML = rows.length
    ? `<table><thead><tr><th>Model</th><th>Runs</th><th>Success</th><th>Median latency</th>
       <th>Edge F1</th><th>Edge recall</th><th>Rating</th></tr></thead><tbody>${rows.join('')}</tbody></table>`
    : ''
}

// ---------- detail ----------

function showDetail(run: Run) {
  const dlg = $<HTMLDialogElement>('detail')
  dlg.dataset.run = run.id
  dlg.dataset.status = run.status
  const input = api.fileUrl(run, run.files.input)
  const output = api.fileUrl(run, run.files.output)
  const overlay = api.fileUrl(run, run.files.overlay)
  const t = run.timings
  const s = run.scores

  dlg.innerHTML = `
    <header><h2>${modelLabel(run.model)} <small class="muted">${new Date(run.created_at).toLocaleString()} · seed ${run.seed ?? '–'}</small></h2>
      <button class="btn ghost" data-close>Close</button></header>
    <div class="detail-body">
      <div class="compare-wrap">
        ${
          run.status === 'succeeded'
            ? `<div class="compare" style="aspect-ratio:${run.width}/${run.height}">
                <img src="${input}" alt="input"/>
                <img class="top" src="${output}" alt="output"/>
                <input type="range" min="0" max="100" value="50" aria-label="Compare"/>
                <span class="tag l">${run.parent_run_id ? 'Previous output' : 'Viewport'}</span><span class="tag r">FLUX</span>
              </div>
              <div class="seg" role="group">
                <button class="active" data-view="output">Output</button>
                <button data-view="overlay" ${overlay ? '' : 'disabled'}>Geometry overlay</button>
                ${run.files.material_map ? '<button data-view="material_map">Material map</button>' : ''}
              </div>
              <p class="legend small"><i class="g"></i>model edge kept <i class="r"></i>model edge lost <i class="a"></i>edge added by FLUX</p>`
            : run.status === 'failed'
              ? `<div class="error"><b>${run.error?.code}</b><p>${escapeHtml(run.error?.message ?? '')}</p>
                 ${run.error?.http_status ? `<p class="muted">HTTP ${run.error.http_status}</p>` : ''}
                 <p class="muted">${errorHint(run.error?.code)}</p></div>
                 <img class="solo" src="${input}" alt="input"/>`
              : `<div class="pending"><div class="spinner"></div>${run.status}…</div><img class="solo" src="${input}" alt="input"/>`
        }
      </div>
      <div class="facts">
        <h3>Prompt</h3><p class="prompt-full">${escapeHtml(run.prompt)}</p>
        ${
          run.materials?.length
            ? `<h3>Materials</h3><ul class="legend-list">${run.materials
                .map(
                  (m) => `<li><span class="mapchip" style="--c:${m.color_hex}">${m.color_name}</span>
                    <span><b>${escapeHtml(m.name)}</b> → ${escapeHtml(m.description)}</span>
                    ${m.photo ? `<img src="${api.fileUrl(run, m.photo)}" alt=""/>` : ''}</li>`
                )
                .join('')}</ul>
              <details class="small"><summary class="muted">Full prompt sent to FLUX</summary>
                <p class="prompt-full">${escapeHtml(run.prompt_sent ?? '')}</p></details>`
            : ''
        }
        ${run.files.references?.length ? `<h3>References</h3><div class="refs">${run.files.references.map((r) => `<div class="ref"><img src="${api.fileUrl(run, r)}" alt=""/></div>`).join('')}</div>` : ''}
        <h3>Geometry preservation <small class="muted">vs. ${s?.reference === 'lines' ? 'PEN-mode edges' : 'viewport edges'}, ±${s?.tolerance_px ?? 3}px</small></h3>
        <dl class="kv">
          <dt>Edge recall</dt><dd>${pct(s?.edge_recall)}</dd>
          <dt>Edge precision</dt><dd>${pct(s?.edge_precision)}</dd>
          <dt>Edge F1</dt><dd>${pct(s?.edge_f1)}</dd>
          <dt>SSIM</dt><dd>${s ? s.ssim.toFixed(3) : '–'}</dd>
        </dl>
        <h3>Latency</h3>
        ${latencyBar(run)}
        <dl class="kv">
          <dt>Submit</dt><dd>${secs(t?.submit_ms)}${t?.submit_attempts && t.submit_attempts > 1 ? ` (${t.submit_attempts} attempts)` : ''}</dd>
          <dt>Queued</dt><dd>${t?.queue_ms != null ? secs(t.queue_ms) : t?.wait_ms ? 'not reported' : '–'}</dd>
          <dt>Queue + generate</dt><dd>${secs(t?.wait_ms)}</dd>
          <dt>Download</dt><dd>${secs(t?.download_ms)}</dd>
          <dt>Total</dt><dd><b>${secs(t?.total_ms)}</b></dd>
          <dt>Cost</dt><dd>${run.cost != null ? `${run.cost} credits` : '–'}</dd>
        </dl>
        ${t?.statuses?.length ? `<p class="muted small">${t.statuses.map(([ms, st]) => `${st} @ ${secs(ms)}`).join(' → ')}</p>` : ''}
        <h3>Your evaluation</h3>
        <div class="stars">${[1, 2, 3, 4, 5].map((i) => `<button data-star="${i}" class="${(run.rating ?? 0) >= i ? 'on' : ''}">★</button>`).join('')}</div>
        <textarea data-notes rows="3" placeholder="What worked, what drifted (e.g. window count changed, roof line moved)…">${escapeHtml(run.notes ?? '')}</textarea>
        <div class="actions">
          ${run.status === 'succeeded' ? '<button class="btn primary" data-iterate>Iterate on this output</button>' : ''}
          ${run.camera ? '<button class="btn ghost" data-camera>Restore camera</button>' : ''}
          <button class="btn ghost" data-reuse>Reuse prompt</button>
          ${output ? `<a class="btn ghost" href="${output}" download>Download</a>` : ''}
        </div>
      </div>
    </div>`

  dlg.querySelector('[data-close]')!.addEventListener('click', () => dlg.close())
  const range = dlg.querySelector<HTMLInputElement>('.compare input')
  const top = dlg.querySelector<HTMLImageElement>('.compare .top')
  range?.addEventListener('input', () => {
    top!.style.clipPath = `inset(0 0 0 ${range.value}%)`
  })
  if (top) top.style.clipPath = 'inset(0 0 0 50%)'
  dlg.querySelectorAll<HTMLButtonElement>('.seg button').forEach((b) =>
    b.addEventListener('click', () => {
      top!.src =
        b.dataset.view === 'overlay'
          ? overlay
          : b.dataset.view === 'material_map'
            ? api.fileUrl(run, run.files.material_map)
            : output
      dlg.querySelectorAll('.seg button').forEach((x) => x.classList.toggle('active', x === b))
    })
  )
  dlg.querySelectorAll<HTMLButtonElement>('[data-star]').forEach((b) =>
    b.addEventListener('click', async () => {
      const rating = Number(b.dataset.star) === run.rating ? 0 : Number(b.dataset.star)
      Object.assign(run, await api.updateRun(run.id, { rating }))
      dlg.querySelectorAll<HTMLButtonElement>('[data-star]').forEach((x) =>
        x.classList.toggle('on', Number(x.dataset.star) <= rating)
      )
      renderRuns()
      renderStats()
    })
  )
  dlg.querySelector<HTMLTextAreaElement>('[data-notes]')!.addEventListener('change', async (e) => {
    Object.assign(run, await api.updateRun(run.id, { notes: (e.target as HTMLTextAreaElement).value }))
  })
  dlg.querySelector('[data-camera]')?.addEventListener('click', () => {
    scene.setCamera(run.camera!)
    syncProjection()
    dlg.close()
  })
  dlg.querySelector('[data-reuse]')!.addEventListener('click', () => {
    $<HTMLTextAreaElement>('prompt').value = run.prompt.replace(GEOMETRY_LOCK, '')
    $<HTMLInputElement>('geometry-lock').checked = run.prompt.endsWith(GEOMETRY_LOCK)
    if (run.seed != null) $<HTMLInputElement>('seed').value = String(run.seed)
    dlg.close()
  })
  dlg.querySelector('[data-iterate]')?.addEventListener('click', () => iterate(run, dlg))
  if (!dlg.open) dlg.showModal()
}

function iterate(run: Run, dlg: HTMLDialogElement) {
  const actions = dlg.querySelector('.actions')!
  actions.innerHTML = `<textarea data-next rows="2" placeholder="Next edit, e.g. 'make the facade timber cladding'"></textarea>
    <button class="btn primary" data-go>Generate iteration</button>`
  const go = actions.querySelector<HTMLButtonElement>('[data-go]')!
  go.onclick = async () => {
    const text = actions.querySelector<HTMLTextAreaElement>('[data-next]')!.value.trim()
    if (!text) return
    go.disabled = true
    try {
      const child = await api.createRun({
        prompt: text,
        model: run.model,
        seed: run.seed,
        parent_run_id: run.id,
        guidance: run.params.guidance,
        steps: run.params.steps
      })
      await refreshRuns()
      showDetail(child)
    } catch (err) {
      go.disabled = false
      go.textContent = `Failed: ${(err as Error).message}`
    }
  }
}

function errorHint(code?: string): string {
  return (
    {
      insufficient_credits: 'Top up credits at dashboard.bfl.ai, then retry.',
      rate_limited: 'Too many tasks at once. The backend already retried with backoff; wait and retry.',
      moderated: 'BFL moderation blocked the prompt, an input image or the output. Rephrase the prompt or change the reference images.',
      timeout: 'No result before the backend timeout. The task may still finish on BFL’s side.',
      invalid_request: 'BFL rejected the parameters. Check the model’s image and size limits.',
      forbidden: 'The API key has no access to this endpoint.',
      service_unavailable: 'BFL was unreachable or overloaded. Retry in a moment.'
    }[code ?? ''] ?? ''
  )
}

function escapeHtml(s: string) {
  return s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`)
}

boot().catch((err) => {
  $('viewer-msg').textContent = `Startup failed: ${(err as Error).message}. Is the backend running on :8000?`
})
