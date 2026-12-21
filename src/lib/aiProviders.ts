import type { ConnectedProviders } from '../types'

export type AiProviderId = 'gemini' | 'anthropic' | 'openai'

export type AiProviderMeta = {
  id: AiProviderId
  shortName: string
  vendor: string
  displayName: string
  keyLabel: string
  placeholder: string
  helpUrl: string
  helpLabel: string
  verifyingLabel: string
  minKeyLength: number
  accentBorder: string
  accentBg: string
  standaloneSummary: string
  defaultWaterfall: string[]
  hasMediaTools: boolean
}

/**
 * Canonical N-provider frontend registry.
 * Adding a 4th/5th BYOK provider in the future only requires adding a single entry here
 * (plus its matching backend adapter in backend/ai_providers.py) — KeyModal, Studio model
 * dropdown groups, Waterfall tags, Settings, and chat quick-prompts all adapt automatically.
 */
export const AI_PROVIDERS: readonly AiProviderMeta[] = [
  {
    id: 'gemini',
    shortName: 'Gemini',
    vendor: 'Google AI',
    displayName: 'Google Gemini',
    keyLabel: 'Google AI Studio API key',
    placeholder: 'AIza...',
    helpUrl: 'https://aistudio.google.com/apikey',
    helpLabel: 'Get a key from Google AI Studio',
    verifyingLabel: 'Verifying your key with Google…',
    minKeyLength: 12,
    accentBorder: 'rgba(167,139,250,0.75)',
    accentBg: 'rgba(139,92,246,0.16)',
    standaloneSummary:
      'Unlocks all live Google Gemini chat models, Antigravity coding, Nano Banana 3 transparent sprites, Gemini TTS voices, Google Search Grounding, and headless game vision.',
    defaultWaterfall: ['gemini-3.8-flash', 'gemini-3.6-flash', 'gemini-3.5-flash-lite'],
    hasMediaTools: true,
  },
  {
    id: 'anthropic',
    shortName: 'Claude',
    vendor: 'Anthropic',
    displayName: 'Anthropic Claude',
    keyLabel: 'Anthropic Claude API key',
    placeholder: 'sk-ant-...',
    helpUrl: 'https://console.anthropic.com/settings/keys',
    helpLabel: 'Get a key from Anthropic Console',
    verifyingLabel: 'Verifying your key with Anthropic…',
    minKeyLength: 16,
    accentBorder: 'rgba(251,191,36,0.75)',
    accentBg: 'rgba(245,158,11,0.15)',
    standaloneSummary:
      'Unlocks all live Anthropic Claude models (Opus, Sonnet, Haiku) with adaptive thinking, full Antigravity coding, and headless game vision/playtesting — works standalone or alongside Gemini/OpenAI!',
    defaultWaterfall: ['claude-opus-5-5', 'claude-sonnet-5-5', 'claude-haiku-5-5'],
    hasMediaTools: false,
  },
  {
    id: 'openai',
    shortName: 'OpenAI',
    vendor: 'GPT / Responses',
    displayName: 'OpenAI GPT',
    keyLabel: 'OpenAI Platform API key',
    placeholder: 'sk-proj-...',
    helpUrl: 'https://platform.openai.com/api-keys',
    helpLabel: 'Get a key from OpenAI Platform',
    verifyingLabel: 'Verifying your key with OpenAI…',
    minKeyLength: 20,
    accentBorder: 'rgba(52,211,153,0.75)',
    accentBg: 'rgba(16,185,129,0.16)',
    standaloneSummary:
      'Unlocks all live OpenAI GPT models (GPT-6 Astra/Sol/Terra/Luna, GPT-5, o-series) via the Responses API with reasoning summaries, prompt caching, GPT Image transparent sprites, OpenAI Audio voices, and live Web Search — works standalone or with Gemini & Claude!',
    defaultWaterfall: ['gpt-6.3-astra', 'gpt-6.2-sol', 'gpt-6-luna'],
    hasMediaTools: true,
  },
] as const

export const AI_PROVIDER_BY_ID: Record<AiProviderId, AiProviderMeta> = AI_PROVIDERS.reduce(
  (acc, item) => {
    acc[item.id] = item
    return acc
  },
  {} as Record<AiProviderId, AiProviderMeta>,
)

export const EMPTY_CONNECTED_PROVIDERS: ConnectedProviders = {
  gemini: false,
  anthropic: false,
  openai: false,
}

export function normalizeConnectedProviders(
  raw?: Partial<ConnectedProviders> | null,
  fallbackHasKey = false,
): ConnectedProviders {
  const base: ConnectedProviders = {
    gemini: Boolean(raw?.gemini),
    anthropic: Boolean(raw?.anthropic),
    openai: Boolean(raw?.openai),
  }
  if (raw) {
    for (const [k, v] of Object.entries(raw)) {
      if (typeof v === 'boolean') base[k] = v
    }
  }
  if (fallbackHasKey && !hasAnyConnectedProvider(base)) {
    base.gemini = true
  }
  return base
}

export function isProviderConnected(
  map: ConnectedProviders | null | undefined,
  providerId: string,
): boolean {
  if (!map) return false
  return Boolean(map[providerId])
}

export function getConnectedProviderIds(map?: ConnectedProviders | null): AiProviderId[] {
  if (!map) return []
  return AI_PROVIDERS.filter((p) => Boolean(map[p.id])).map((p) => p.id)
}

export function hasAnyConnectedProvider(
  map?: ConnectedProviders | null,
  fallbackHasKey = false,
): boolean {
  if (map && Object.values(map).some(Boolean)) return true
  return Boolean(fallbackHasKey)
}

export function hasMediaToolProvider(map?: ConnectedProviders | null): boolean {
  if (!map) return false
  return AI_PROVIDERS.some((p) => p.hasMediaTools && Boolean(map[p.id]))
}

export function inferModelProvider(modelId: string, explicitProvider?: string): AiProviderId {
  const exp = (explicitProvider || '').trim().toLowerCase()
  if (exp === 'gemini' || exp === 'anthropic' || exp === 'openai') return exp
  const low = (modelId || '').trim().toLowerCase().replace(/^models\//, '')
  if (low === 'anthropic' || low === 'claude' || low.startsWith('anthropic:') || low.startsWith('claude:') || low.startsWith('claude-')) return 'anthropic'
  if (
    low === 'openai' ||
    low === 'gpt' ||
    low === 'chatgpt' ||
    low.startsWith('openai:') ||
    low.startsWith('gpt:') ||
    low.startsWith('chatgpt:') ||
    low.startsWith('gpt-') ||
    low.startsWith('chatgpt-') ||
    low === 'chat-latest' ||
    low.startsWith('codex-') ||
    low.startsWith('ft:gpt-') ||
    low.startsWith('ft:o') ||
    /^o[1345](?:-|$)/.test(low)
  ) {
    return 'openai'
  }
  return 'gemini'
}

export function getProviderShortLabel(providerId: string): string {
  const meta = AI_PROVIDER_BY_ID[providerId as AiProviderId]
  return meta ? meta.shortName : providerId.charAt(0).toUpperCase() + providerId.slice(1)
}

export function getProviderDisplayLabel(providerId: string): string {
  const meta = AI_PROVIDER_BY_ID[providerId as AiProviderId]
  return meta ? meta.displayName : providerId.charAt(0).toUpperCase() + providerId.slice(1)
}

export function formatConnectedProvidersList(map?: ConnectedProviders | null): string {
  const ids = getConnectedProviderIds(map)
  if (ids.length === 0) return 'none'
  const names = ids.map((id) => AI_PROVIDER_BY_ID[id].displayName)
  if (names.length === 1) return names[0]
  if (names.length === 2) return `${names[0]} & ${names[1]}`
  return `${names.slice(0, -1).join(', ')} & ${names[names.length - 1]}`
}

export function getDefaultWaterfallForProviders(map?: ConnectedProviders | null): string[] {
  const connected = getConnectedProviderIds(map)
  if (connected.length === 0) return [...AI_PROVIDER_BY_ID.gemini.defaultWaterfall]
  if (connected.length === 1) return [...AI_PROVIDER_BY_ID[connected[0]].defaultWaterfall]
  const out: string[] = []
  for (let slot = 0; slot < 3; slot += 1) {
    for (const pid of connected) {
      const wf = AI_PROVIDER_BY_ID[pid].defaultWaterfall
      if (slot < wf.length && !out.includes(wf[slot])) out.push(wf[slot])
      if (out.length >= 6) return out
    }
  }
  return out
}
