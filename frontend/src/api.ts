export type RunStatus = 'queued' | 'running' | 'succeeded' | 'failed'

export interface ModelInfo {
  id: string
  label: string
  family: string
  max_images: number
  supports_guidance: boolean
  notes: string
  default: boolean
}

export type Projection = 'perspective' | 'orthographic'

export interface Camera {
  position: [number, number, number]
  target: [number, number, number]
  projection?: Projection
}

export interface Run {
  id: string
  created_at: string
  status: RunStatus
  model: string
  prompt: string
  preset: string | null
  seed: number | null
  params: { guidance?: number; steps?: number; prompt_upsampling?: boolean }
  parent_run_id: string | null
  camera: Camera | null
  view_mode: string | null
  model_url: string | null
  width: number
  height: number
  files: {
    input?: string
    viewport?: string
    lines?: string
    references?: string[]
    output?: string
    overlay?: string
    material_map?: string
  }
  materials?: MaterialMapping[] | null
  prompt_sent?: string
  task_id?: string
  cost?: number | null
  timings?: {
    submit_ms?: number
    queue_ms?: number | null
    wait_ms?: number
    download_ms?: number
    total_ms: number
    submit_attempts?: number
    polls?: number
    statuses?: [number, string][]
  }
  scores?: {
    edge_recall: number
    edge_precision: number
    edge_f1: number
    ssim: number
    reference: 'lines' | 'viewport'
    tolerance_px: number
  } | null
  error?: { code: string; message: string; http_status?: number | null }
  rating?: number
  notes?: string
}

export interface MaterialMapping {
  name: string
  color_name: string
  color_hex: string
  description: string
  /** Data URL when sent; stored file name when read back */
  photo?: string | null
}

export interface CreateRun {
  prompt: string
  model: string
  seed?: number | null
  guidance?: number | null
  steps?: number | null
  prompt_upsampling?: boolean
  viewport_png?: string
  lines_png?: string | null
  parent_run_id?: string
  reference_images?: string[]
  camera?: Camera | null
  view_mode?: string
  model_url?: string
  preset?: string | null
  material_map_png?: string
  materials?: MaterialMapping[]
}

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(path, {
    ...init,
    headers: { 'content-type': 'application/json', ...(init?.headers ?? {}) }
  })
  if (!res.ok) {
    let message = `${res.status} ${res.statusText}`
    try {
      const body = await res.json()
      const detail = body.detail
      message =
        typeof detail === 'string'
          ? detail
          : Array.isArray(detail)
            ? detail.map((d: { msg: string }) => d.msg).join('; ')
            : detail?.message ?? message
    } catch {
      /* non-JSON error body: keep the status line */
    }
    throw new Error(message)
  }
  return res.json() as Promise<T>
}

export const api = {
  health: () => request<{ ok: boolean; mode: 'mock' | 'live' }>('/api/health'),
  credits: () => request<{ credits: number | null }>('/api/credits'),
  models: () => request<ModelInfo[]>('/api/models'),
  runs: () => request<Run[]>('/api/runs'),
  createRun: (body: CreateRun) =>
    request<Run>('/api/runs', { method: 'POST', body: JSON.stringify(body) }),
  updateRun: (id: string, body: { rating?: number; notes?: string }) =>
    request<Run>(`/api/runs/${id}`, { method: 'PATCH', body: JSON.stringify(body) }),
  fileUrl: (run: Run, name: string | undefined) =>
    name ? `/api/runs/${run.id}/files/${name}` : ''
}
