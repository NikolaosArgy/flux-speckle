import {
  CameraController,
  DefaultViewerParams,
  FilteringExtension,
  SectionOutlines,
  SectionTool,
  SelectionExtension,
  SpeckleLoader,
  type SelectionEvent,
  type TreeNode,
  UrlHelper,
  Viewer,
  ViewerEvent,
  ViewMode,
  ViewModes
} from '@speckle/viewer'
import { Vector3 } from 'three'
import type { Camera, Projection } from './api'

export interface Capture {
  viewport: string
  lines: string
  camera: Camera
  viewMode: string
}

export interface RevitMaterial {
  key: string
  name: string
  /** The material's own diffuse colour, as #rrggbb */
  color: string
  /** Speckle ids of the objects rendered with it */
  objectIds: string[]
}

/**
 * The version has no object tree for this viewer. Bundle-only versions (schemaVersion 3) carry
 * either null or `bundle.<project>.<model>.<version>` as referencedObject; their data lives on
 * the server's /v2 artifacts rail, which only the WebGPU viewer reads.
 */
export class UnreadableVersionError extends Error {
  constructor(readonly referencedObject: string) {
    super('this version has no object tree, which usually means Speckle stores it as a bundle')
  }
}

export interface PickedElement {
  name: string
  /** Speckle ids of the clicked element and everything under it (its display meshes) */
  objectIds: Set<string>
}

export interface ColorGroup {
  objectIds: string[]
  color: string
}

export const VIEW_MODES: Record<string, ViewMode> = {
  Default: ViewMode.DEFAULT,
  Shaded: ViewMode.SHADED,
  Solid: ViewMode.SOLID,
  Arctic: ViewMode.ARCTIC,
  Pen: ViewMode.PEN
}

const nextFrame = () => new Promise<void>((r) => requestAnimationFrame(() => r()))

export class SpeckleScene {
  private viewer!: Viewer
  private camera!: CameraController
  private viewModes!: ViewModes
  private filtering!: FilteringExtension
  private selection!: SelectionExtension
  private section!: SectionTool
  private outlines!: SectionOutlines
  private sectionFitted = false
  private pickListener: ((picked: PickedElement | null) => void) | null = null
  loaded = false

  constructor(private container: HTMLElement) {}

  async init() {
    this.viewer = new Viewer(this.container, { ...DefaultViewerParams, verbose: false })
    await this.viewer.init()
    this.camera = this.viewer.createExtension(CameraController)
    this.filtering = this.viewer.createExtension(FilteringExtension)
    this.viewModes = this.viewer.createExtension(ViewModes)
    this.selection = this.viewer.createExtension(SelectionExtension)
    this.section = this.viewer.createExtension(SectionTool)
    this.outlines = this.viewer.createExtension(SectionOutlines)
    this.section.enabled = false
    this.viewer.on(ViewerEvent.ObjectClicked, (e) => this.pickListener?.(this.picked(e)))
  }

  get sectionOn(): boolean {
    return this.section.enabled
  }

  /** Turning the section box on fits it to the model the first time, then keeps its last cut. */
  setSection(on: boolean) {
    if (on && !this.sectionFitted) this.resetSection()
    this.section.enabled = on
    this.section.visible = on
    // SectionOutlines switches itself off while the tool is disabled and never back on.
    this.outlines.enabled = on
    if (on) this.outlines.requestUpdate(true)
    this.viewer.requestRender()
  }

  resetSection() {
    this.section.setBox(this.viewer.getRenderer().sceneBox, 0)
    this.sectionFitted = true
    this.viewer.requestRender()
  }

  /** Calls back with the clicked element, or null when the click hit nothing. */
  onPick(cb: (picked: PickedElement | null) => void) {
    this.pickListener = cb
  }

  private picked(e: SelectionEvent | null): PickedElement | null {
    const node = e?.hits[0]?.node
    if (!node) return null
    const objectIds = new Set<string>()
    node.walk((n: TreeNode) => {
      if (n.model.raw?.id) objectIds.add(n.model.raw.id as string)
      return true
    })
    const raw = node.model.raw ?? {}
    // Revit elements carry family/type; fall back to the last segment of the speckle_type.
    const name =
      [raw.family && raw.type ? `${raw.family} · ${raw.type}` : null, raw.name, raw.category].find(
        (x) => typeof x === 'string' && x
      ) ?? String(raw.speckle_type ?? 'Element').split('.').pop()
    return { name: String(name), objectIds }
  }

  /**
   * Captures must show only the model: the selection highlight is cleared and the section box's
   * handles, box and blue cut outlines hidden (the cut stays) for the duration of fn, then all
   * come back. FLUX would otherwise render the overlays as part of the building.
   */
  private async withoutSelection<T>(fn: () => Promise<T>): Promise<T> {
    const ids = this.selection
      .getSelectedObjects()
      .map((o) => o.id)
      .filter((id): id is string => typeof id === 'string')
    if (ids.length) this.selection.clearSelection()
    const gizmos = this.section.enabled && this.section.visible
    const cut = this.section.enabled
    if (gizmos) this.section.visible = false
    if (cut) this.outlines.enabled = false
    try {
      return await fn()
    } finally {
      if (ids.length) this.selection.selectObjects(ids)
      if (gizmos) this.section.visible = true
      if (cut) this.outlines.enabled = true
      this.viewer.requestRender()
    }
  }

  async load(modelUrl: string, token?: string, onProgress?: (msg: string) => void) {
    this.setSection(false)
    await this.viewer.unloadAll()
    this.loaded = false
    onProgress?.('Resolving model…')
    const urls = await UrlHelper.getResourceUrls(modelUrl, token || undefined)
    if (!urls.length) throw new Error('No objects found at that URL')
    const unreadable = urls.find((u) => {
      const id = new URL(u).pathname.split('/').pop() ?? ''
      return !id || id === 'null' || id === 'undefined' || id.startsWith('bundle.')
    })
    if (unreadable) {
      throw new UnreadableVersionError(new URL(unreadable).pathname.split('/').pop() ?? '')
    }
    for (const [i, url] of urls.entries()) {
      onProgress?.(`Loading object ${i + 1}/${urls.length}…`)
      const loader = new SpeckleLoader(this.viewer.getWorldTree(), url, token || undefined)
      await this.viewer.loadObject(loader, true)
    }
    this.sectionFitted = false
    this.loaded = true
  }

  /** The viewer only listens to window resizes; layout changes inside the page need this. */
  resize() {
    this.viewer?.resize()
  }

  setViewMode(name: string) {
    this.viewModes.setViewMode(VIEW_MODES[name] ?? ViewMode.DEFAULT)
  }

  get viewModeName(): string {
    const mode = this.viewModes.viewMode
    return Object.keys(VIEW_MODES).find((k) => VIEW_MODES[k] === mode) ?? 'Default'
  }

  /**
   * Captures the current view twice: as displayed, and in PEN mode (edges only), which the
   * backend uses as the geometry reference. Progressive passes (AO, TAA) need several frames
   * to converge after a mode change, hence the settle loop before each screenshot.
   */
  async capture(): Promise<Capture> {
    return this.withoutSelection(() => this.captureNow())
  }

  private async captureNow(): Promise<Capture> {
    const mode = this.viewModeName
    await this.settle()
    const viewport = await this.viewer.screenshot()
    this.viewModes.setViewMode(ViewMode.PEN)
    await this.settle()
    const lines = await this.viewer.screenshot()
    this.setViewMode(mode)
    await this.settle(4)
    const p = this.camera.getPosition()
    const t = this.camera.getTarget()
    return {
      viewport,
      lines,
      viewMode: mode,
      camera: { position: [p.x, p.y, p.z], target: [t.x, t.y, t.z], projection: this.projection }
    }
  }

  get projection(): Projection {
    return 'isOrthographicCamera' in this.camera.renderingCamera ? 'orthographic' : 'perspective'
  }

  setProjection(p: Projection) {
    if (p === 'orthographic') this.camera.setOrthoCameraOn()
    else this.camera.setPerspectiveCameraOn()
  }

  setCamera(cam: Camera) {
    this.setProjection(cam.projection ?? 'perspective')
    this.camera.setCameraView(
      { position: new Vector3(...cam.position), target: new Vector3(...cam.target) },
      true
    )
  }

  /**
   * Materials of a Revit model sent by the v3 connector, which lists them on the root as
   * renderMaterialProxies (material + the applicationIds that use it). Returns null for models
   * from any other application, [] for Revit models without proxies (v2 connector).
   */
  readMaterials(): RevitMaterial[] | null {
    let isRevit = false
    const idsByAppId = new Map<string, string[]>()
    const proxies: { value?: Record<string, unknown>; objects?: string[] }[] = []
    this.viewer.getWorldTree().walk((node) => {
      const raw = node.model.raw as Record<string, unknown> | undefined
      if (!raw) return true
      const type = raw.speckle_type
      if (!isRevit && typeof type === 'string' && type.includes('Revit')) isRevit = true
      if (Array.isArray(raw.renderMaterialProxies)) proxies.push(...raw.renderMaterialProxies)
      if (typeof raw.applicationId === 'string' && typeof raw.id === 'string') {
        const list = idsByAppId.get(raw.applicationId) ?? []
        list.push(raw.id)
        idsByAppId.set(raw.applicationId, list)
      }
      return true
    })
    if (!isRevit) return null

    const byName = new Map<string, RevitMaterial>()
    for (const proxy of proxies) {
      const v = proxy.value
      if (!v || typeof v.name !== 'string') continue
      const ids = (proxy.objects ?? []).flatMap((a) => idsByAppId.get(a) ?? [])
      if (!ids.length) continue
      const existing = byName.get(v.name)
      if (existing) {
        existing.objectIds.push(...ids)
        continue
      }
      const diffuse = typeof v.diffuse === 'number' ? v.diffuse >>> 0 : 0xcccccc
      byName.set(v.name, {
        key: v.name,
        name: v.name,
        color: `#${(diffuse & 0xffffff).toString(16).padStart(6, '0')}`,
        objectIds: ids
      })
    }
    return [...byName.values()].sort((a, b) => b.objectIds.length - a.objectIds.length)
  }

  /** Renders the view with each group in a flat colour and returns the screenshot. */
  async captureColors(groups: ColorGroup[], viewMode = ViewMode.DEFAULT): Promise<string> {
    return this.withoutSelection(() => this.captureColorsNow(groups, viewMode))
  }

  private async captureColorsNow(groups: ColorGroup[], viewMode: ViewMode): Promise<string> {
    const mode = this.viewModeName
    this.filtering.setUserObjectColors(groups)
    this.viewModes.setViewMode(viewMode)
    await this.settle()
    const shot = await this.viewer.screenshot()
    this.filtering.removeUserObjectColors()
    this.setViewMode(mode)
    await this.settle(4)
    return shot
  }

  /**
   * Share of the framed geometry each material covers, measured from the GPU render.
   *
   * Lighting and AO shade the override colours, so pixels are classified by hue only. Each
   * material's index is written in base-12 digits, one digit per pass as one of 12 hues
   * (30° apart); a pixel's hue in every pass spells out the index. 2 passes cover 144
   * materials, 3 cover 1728. Every pass colours every material, so none keep their own colours.
   */
  async scanVisibility(
    materials: RevitMaterial[],
    frame: { x: number; y: number; w: number; h: number } | null
  ): Promise<Map<string, number>> {
    return this.withoutSelection(() => this.scanNow(materials, frame))
  }

  private async scanNow(
    materials: RevitMaterial[],
    frame: { x: number; y: number; w: number; h: number } | null
  ): Promise<Map<string, number>> {
    const BASE = 12
    const passes = Math.max(1, Math.ceil(Math.log(Math.max(materials.length, 2)) / Math.log(BASE)))
    const src = this.viewer.getRenderer().renderer.domElement
    const r = frame ?? { x: 0, y: 0, w: 1, h: 1 }
    const sx = r.x * src.width
    const sy = r.y * src.height
    const sw = r.w * src.width
    const sh = r.h * src.height
    const scale = Math.min(1, 400 / Math.max(sw, sh))
    const out = document.createElement('canvas')
    out.width = Math.max(1, Math.round(sw * scale))
    out.height = Math.max(1, Math.round(sh * scale))
    const ctx = out.getContext('2d', { willReadFrequently: true })!

    // Material index per pixel, built digit by digit; -1 marks background or unreadable pixels.
    const index = new Int32Array(out.width * out.height)
    const mode = this.viewModeName
    this.viewModes.setViewMode(ViewMode.DEFAULT)
    try {
      for (let p = 0, place = 1; p < passes; p++, place *= BASE) {
        this.filtering.setUserObjectColors(
          Array.from({ length: BASE }, (_, digit) => ({
            objectIds: materials
              .filter((_, i) => Math.floor(i / place) % BASE === digit)
              .flatMap((m) => m.objectIds),
            color: hueHex((digit * 360) / BASE)
          })).filter((g) => g.objectIds.length)
        )
        await this.settle(3)
        ctx.clearRect(0, 0, out.width, out.height)
        ctx.drawImage(src, sx, sy, sw, sh, 0, 0, out.width, out.height)
        const d = ctx.getImageData(0, 0, out.width, out.height).data
        for (let px = 0; px < index.length; px++) {
          if (index[px] < 0) continue
          const hue = pixelHue(d[px * 4], d[px * 4 + 1], d[px * 4 + 2], d[px * 4 + 3])
          if (hue == null) {
            index[px] = -1
            continue
          }
          index[px] += (Math.round(hue / (360 / BASE)) % BASE) * place
        }
      }
    } finally {
      this.filtering.removeUserObjectColors()
      this.setViewMode(mode)
      this.viewer.requestRender()
    }

    const counts = new Map<string, number>()
    let covered = 0
    for (const i of index) {
      if (i < 0 || i >= materials.length) continue
      covered++
      const key = materials[i].key
      counts.set(key, (counts.get(key) ?? 0) + 1)
    }
    for (const [k, v] of counts) counts.set(k, v / Math.max(covered, 1))
    return counts
  }

  /** Shows the groups' colours in the live viewer until clearColors() is called. */
  showColors(groups: ColorGroup[]) {
    this.filtering.setUserObjectColors(groups)
    this.viewer.requestRender()
  }

  clearColors() {
    this.filtering.removeUserObjectColors()
    this.viewer.requestRender()
  }

  private async settle(frames = 24) {
    this.viewer.requestRender()
    for (let i = 0; i < frames; i++) await nextFrame()
  }
}

function hueHex(hue: number): string {
  const f = (n: number) => {
    const k = (n + hue / 30) % 12
    const v = 0.5 - 0.5 * Math.max(-1, Math.min(k - 3, 9 - k, 1))
    return Math.round(255 * v)
      .toString(16)
      .padStart(2, '0')
  }
  return `#${f(0)}${f(8)}${f(4)}`
}

/** Hue in degrees of a clearly coloured pixel; null for background, edges and deep shadow. */
function pixelHue(r: number, g: number, b: number, a: number): number | null {
  if (a < 128) return null
  const max = Math.max(r, g, b)
  const min = Math.min(r, g, b)
  if (max < 40 || (max - min) / max < 0.35) return null
  let h: number
  if (max === r) h = ((g - b) / (max - min) + 6) % 6
  else if (max === g) h = (b - r) / (max - min) + 2
  else h = (r - g) / (max - min) + 4
  return h * 60
}
