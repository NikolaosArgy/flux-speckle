import type { MaterialMapping } from './api'
import type { ColorGroup, PickedElement, RevitMaterial, SpeckleScene } from './speckle'

type Rect = { x: number; y: number; w: number; h: number }

/** Colours FLUX can be told about by name: the legend says "red surfaces → …". */
export const MAP_COLORS: [name: string, hex: string][] = [
  ['red', '#e6194b'],
  ['green', '#3cb44b'],
  ['blue', '#4363d8'],
  ['yellow', '#ffe119'],
  ['orange', '#f58231'],
  ['purple', '#911eb4'],
  ['cyan', '#42d4f4'],
  ['magenta', '#f032e6'],
  ['lime', '#bfef45'],
  ['brown', '#9a6324']
]
const UNMAPPED = '#d9d9d9'
// Below this share of the framed geometry a material counts as not visible (edge noise).
const VISIBLE_MIN = 0.002

interface Mapping {
  description: string
  photo: string | null
  color: number | null
}

const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T

export class MaterialsPanel {
  materials: RevitMaterial[] | null = null
  private visibility: Map<string, number> | null = null
  private mappings = new Map<string, Mapping>()
  private previewSuspended = false
  private keyById = new Map<string, string>()
  private picked: { element: PickedElement; keys: string[] } | null = null

  constructor(
    private scene: SpeckleScene,
    private frame: () => Rect | null,
    private crop: (src: string, r: Rect) => Promise<string>,
    private onChange: () => void,
    private onPicked: (hasMaterials: boolean) => void
  ) {
    $('scan').onclick = () => this.scan()
    $('preview-map').onchange = () => this.applyPreview()
  }

  get mapped(): [RevitMaterial, Mapping][] {
    return (this.materials ?? []).flatMap((m) => {
      const map = this.mappings.get(m.key)
      return map && map.color != null ? [[m, map] as [RevitMaterial, Mapping]] : []
    })
  }

  get photoCount(): number {
    return this.mapped.filter(([, m]) => m.photo).length
  }

  onModelLoaded() {
    this.scene.clearColors()
    this.materials = this.scene.readMaterials()
    this.mappings.clear()
    this.visibility = null
    this.picked = null
    this.keyById = new Map(
      (this.materials ?? []).flatMap((m) => m.objectIds.map((id) => [id, m.key] as const))
    )
    $('materials-section').hidden = this.materials === null
    $('mat-unavailable').hidden = this.materials !== null
    $('mat-unavailable').textContent =
      'This model was not sent from Revit. Material mapping works with Revit models sent by ' +
      'the v3 Revit connector.'
    $<HTMLInputElement>('preview-map').checked = false
    this.onChange()
    if (this.materials === null) return
    if (!this.materials.length) {
      $('mat-msg').textContent =
        'This Revit model carries no material list. The v3 Revit connector sends one ' +
        '(renderMaterialProxies); versions from the older v2 connector do not.'
      $<HTMLButtonElement>('scan').disabled = true
      this.render()
      return
    }
    $<HTMLButtonElement>('scan').disabled = false
    this.render()
    void this.scan()
  }

  async scan() {
    if (!this.materials?.length) return
    const btn = $<HTMLButtonElement>('scan')
    btn.disabled = true
    btn.textContent = 'Scanning…'
    this.suspendPreview()
    try {
      this.visibility = await this.scene.scanVisibility(this.materials, this.frame())
      const n = this.materials.filter((m) => this.share(m) >= VISIBLE_MIN).length
      $('mat-msg').textContent =
        `${n} of ${this.materials.length} materials are visible in the frame. ` +
        'Rescan after moving the camera or changing the frame.'
    } finally {
      this.resumePreview()
      btn.disabled = false
      btn.textContent = 'Rescan visible materials'
      this.render()
    }
  }

  /** The colour-map capture and legend for a run, or null when nothing is mapped. */
  async buildRequest(): Promise<{ material_map_png: string; materials: MaterialMapping[] } | null> {
    const mapped = this.mapped
    if (!mapped.length) return null
    this.suspendPreview()
    try {
      let map = await this.scene.captureColors(this.groups())
      const r = this.frame()
      if (r) map = await this.crop(map, r)
      return {
        material_map_png: map,
        materials: mapped.map(([m, map]) => ({
          name: m.name,
          color_name: MAP_COLORS[map.color!][0],
          color_hex: MAP_COLORS[map.color!][1],
          description: map.description,
          photo: map.photo
        }))
      }
    } finally {
      this.resumePreview()
    }
  }

  /** Live colour preview must be off while the normal viewport is captured. */
  suspendPreview() {
    this.previewSuspended = true
    this.scene.clearColors()
  }

  resumePreview() {
    this.previewSuspended = false
    this.applyPreview()
  }

  private applyPreview() {
    if (this.previewSuspended || !this.materials) return
    if ($<HTMLInputElement>('preview-map').checked) this.scene.showColors(this.groups())
    else this.scene.clearColors()
  }

  private groups(): ColorGroup[] {
    const mapped = this.mapped
    const mappedKeys = new Set(mapped.map(([m]) => m.key))
    return [
      ...mapped.map(([m, map]) => ({ objectIds: m.objectIds, color: MAP_COLORS[map.color!][1] })),
      {
        objectIds: (this.materials ?? [])
          .filter((m) => !mappedKeys.has(m.key))
          .flatMap((m) => m.objectIds),
        color: UNMAPPED
      }
    ].filter((g) => g.objectIds.length)
  }

  /** Highlights the materials of the element clicked in the viewer; null clears it. */
  pick(element: PickedElement | null) {
    if (!this.materials) return
    if (!element) {
      this.picked = null
    } else {
      const keys = new Set<string>()
      for (const id of element.objectIds) {
        const key = this.keyById.get(id)
        if (key) keys.add(key)
      }
      this.picked = { element, keys: [...keys] }
    }
    this.render()
    const box = $('picked')
    box.hidden = !this.picked
    if (this.picked) {
      const names = new Map((this.materials ?? []).map((m) => [m.key, m.name]))
      box.innerHTML = `<div>Selected <b></b></div><div class="picked-chips"></div>`
      box.querySelector('b')!.textContent = this.picked.element.name
      const chips = box.querySelector('.picked-chips')!
      if (!this.picked.keys.length) chips.textContent = 'No listed material on this element.'
      for (const key of this.picked.keys) {
        const chip = document.createElement('button')
        chip.type = 'button'
        chip.className = 'chip'
        chip.textContent = names.get(key) ?? key
        chip.onclick = () => this.reveal(key)
        chips.append(chip)
      }
      if (this.picked.keys[0]) this.reveal(this.picked.keys[0])
    }
    this.onPicked(!!this.picked?.keys.length)
  }

  /** Scrolls to a material's row, opening the "not visible" list when it sits there. */
  private reveal(key: string) {
    const row = document.querySelector<HTMLElement>(`.mat[data-key="${CSS.escape(key)}"]`)
    if (!row) return
    const details = row.closest('details')
    if (details) details.open = true
    row.scrollIntoView({ block: 'center', behavior: 'smooth' })
  }

  private share(m: RevitMaterial): number {
    return this.visibility?.get(m.key) ?? 0
  }

  private render() {
    const all = this.materials ?? []
    const visible = this.visibility
      ? all.filter((m) => this.share(m) >= VISIBLE_MIN || this.mappings.has(m.key))
      : all
    visible.sort((a, b) => this.share(b) - this.share(a))
    const hidden = this.visibility ? all.filter((m) => !visible.includes(m)) : []

    const list = $('materials')
    list.innerHTML = ''
    list.append(...visible.map((m) => this.row(m)))

    const details = $<HTMLDetailsElement>('hidden-materials')
    details.hidden = !hidden.length
    details.querySelector('summary')!.textContent =
      `Not visible in this frame (${hidden.length})`
    const hiddenList = details.querySelector('.materials')!
    hiddenList.innerHTML = ''
    hiddenList.append(...hidden.map((m) => this.row(m)))
  }

  private row(m: RevitMaterial): HTMLElement {
    const map = this.mappings.get(m.key)
    const row = document.createElement('div')
    row.className =
      `mat${map?.color != null ? ' mapped' : ''}` +
      (this.picked?.keys.includes(m.key) ? ' picked-mat' : '')
    row.dataset.key = m.key
    const share = this.visibility ? `${(this.share(m) * 100).toFixed(1)}%` : ''
    const chip =
      map?.color != null
        ? `<span class="mapchip" style="--c:${MAP_COLORS[map.color][1]}">${MAP_COLORS[map.color][0]}</span>`
        : ''
    row.innerHTML = `
      <span class="swatch" style="background:${m.color}" title="Revit colour"></span>
      <div class="mat-main">
        <div class="mat-head"><b title="${escapeAttr(m.name)}"></b>${chip}<small>${share}</small></div>
        <div class="mat-edit">
          <input type="text" placeholder="becomes… e.g. weathered copper panels" />
          <label class="photo-btn" title="Add a photo of the target material">
            ${map?.photo ? `<img src="${map.photo}" alt=""/>` : '📷'}
            <input type="file" accept="image/*" hidden />
          </label>
          ${map?.photo ? '<button type="button" class="photo-x" title="Remove photo">×</button>' : ''}
        </div>
      </div>`
    row.querySelector('b')!.textContent = m.name
    const input = row.querySelector<HTMLInputElement>('input[type=text]')!
    input.value = map?.description ?? ''
    input.onchange = () => this.setDescription(m, input.value.trim())
    row.querySelector<HTMLInputElement>('input[type=file]')!.onchange = async (e) => {
      const file = (e.target as HTMLInputElement).files?.[0]
      if (!file) return
      const entry = this.entry(m)
      entry.photo = await readAsDataUrl(file)
      this.changed()
    }
    row.querySelector<HTMLButtonElement>('.photo-x')?.addEventListener('click', () => {
      this.entry(m).photo = null
      this.changed()
    })
    return row
  }

  private entry(m: RevitMaterial): Mapping {
    let e = this.mappings.get(m.key)
    if (!e) {
      e = { description: '', photo: null, color: null }
      this.mappings.set(m.key, e)
    }
    return e
  }

  private setDescription(m: RevitMaterial, description: string) {
    const e = this.entry(m)
    e.description = description
    if (description && e.color == null) {
      const used = new Set(this.mapped.map(([, x]) => x.color))
      const free = MAP_COLORS.findIndex((_, i) => !used.has(i))
      if (free < 0) {
        $('mat-msg').textContent =
          `At most ${MAP_COLORS.length} materials can be mapped per run: clear one first.`
        e.description = ''
      } else e.color = free
    }
    if (!e.description) e.color = null
    if (!e.description && !e.photo) this.mappings.delete(m.key)
    this.changed()
  }

  private changed() {
    this.render()
    this.applyPreview()
    this.onChange()
  }
}

function readAsDataUrl(f: Blob): Promise<string> {
  return new Promise((res, rej) => {
    const r = new FileReader()
    r.onload = () => res(r.result as string)
    r.onerror = () => rej(r.error)
    r.readAsDataURL(f)
  })
}

function escapeAttr(s: string) {
  return s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`)
}
