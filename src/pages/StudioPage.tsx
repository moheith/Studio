import { useEffect, useMemo, useRef, useState } from 'react'
import type * as React from 'react'
import Editor from '@monaco-editor/react'
import { domToJpeg } from 'modern-screenshot'
import {
  AlertTriangle, ArrowUp, ArrowUpRight, Bell, BookOpen, Braces, Brain, Camera, Check, ChevronDown, ChevronRight, CircleHelp,
  Code2, Command, Copy, Crosshair, Download, ExternalLink, Eye, EyeOff, FileCode2, FileImage, FilePlus, Files, Folder,
  FolderMinus, FolderInput, FolderOpen, FolderPlus, Gauge, Globe, Image as ImageIcon, Loader2, LockKeyhole, Maximize2,
  Monitor, MoreHorizontal, PanelBottomClose, PanelLeft, Pencil, Plus, Radio, RefreshCw,
  Rocket, ScreenShare, ScreenShareOff, Search, Settings2, SlidersHorizontal, Smartphone, Sparkles, Square, StretchHorizontal, Tablet, Terminal, Trash2, Upload, User as UserIcon, Volume2, X, XCircle, Zap,
  Gamepad2, LogOut
} from 'lucide-react'
import { api, getFileRawUrl, resolveApiUrl, saveFile, submitAiToolResult } from '../api'

function isSafeHttpUrl(raw: string): boolean {
  return /^https?:\/\//i.test((raw || '').trim())
}

function isSafeMediaUrl(raw: string): boolean {
  const s = (raw || '').trim()
  if (!s || /^\/\//.test(s)) return false
  return /^(?:\/api\/|https?:\/\/|blob:|data:image\/(?:png|jpe?g|webp|gif);base64,|data:audio\/(?:wav|mpeg|mp3|ogg|mp4|webm);base64,)/i.test(s)
}

let _termSeq = 0
function nextTermId(prefix = 'term'): string {
  _termSeq += 1
  return `${prefix}-${Date.now()}-${_termSeq}`
}

function normalizeWaterfallId(raw: string): string {
  return raw.replace(/^models\//i, '').replace(/^(?:gemini|anthropic|openai):/i, '').trim().toLowerCase()
}
import AssetPreview, { isPreviewableBinaryAsset } from '../components/AssetPreview'
import CommandPalette from '../components/CommandPalette'
import {
  AI_PROVIDERS,
  AI_PROVIDER_BY_ID,
  getConnectedProviderIds,
  getDefaultWaterfallForProviders,
  getProviderShortLabel,
  hasMediaToolProvider,
  inferModelProvider,
  isProviderConnected,
} from '../lib/aiProviders'
import { bundleProjectToHtml, buildCompileErrorHtml, buildLocalPreviewFallbackHtml, projectNeedsTranspile } from '../lib/esbuildBundler'
import type { AiModelOption, ChatMessage, FileEntry, Game, Page, User } from '../types'

type StudioProps = {
  user: User | null
  currentGame: Game | null
  activeFile: string
  openFiles: string[]
  code: Record<string, string>
  language: string
  tree: FileEntry[]
  sidebarOpen: boolean
  terminalOpen: boolean
  chat: string
  chatMessages: ChatMessage[]
  saveState: string
  previewKey: number
  mobileNav: boolean
  currentProjectId: string
  previewUrl: string
  newFileName: string
  modal: 'new-project' | 'api-key' | 'new-file' | 'game' | null
  models: AiModelOption[]
  selectedModel: string
  dirtyFiles?: Set<string>
  setDirtyFiles?: React.Dispatch<React.SetStateAction<Set<string>>>
  setPage: (p: Page) => void
  setModal: (m: 'new-project' | 'api-key' | 'new-file' | 'game' | null) => void
  setActiveFile: (s: string) => void
  setOpenFiles: React.Dispatch<React.SetStateAction<string[]>>
  setSidebarOpen: (v: boolean) => void
  setTerminalOpen: (v: boolean) => void
  setChat: (s: string) => void
  handleEditor: (s?: string) => void
  submitPrompt: (images?: string[]) => Promise<boolean> | void
  shareLink: () => void
  notify: (s: string) => void
  setPreviewKey: React.Dispatch<React.SetStateAction<number>>
  setMobileNav: (v: boolean) => void
  setTree: React.Dispatch<React.SetStateAction<FileEntry[]>>
  setNewFileName: (s: string) => void
  addFile: (explicitName?: string) => void
  deleteProjectFile: (path: string) => Promise<void> | void
  renameProjectFile?: (oldPath: string, newPath: string, isFolder?: boolean) => Promise<void> | void
  toggleVisibility: () => void
  setSelectedModel: (s: string) => void
  onRefreshModels?: () => Promise<void> | void
  uploadProjectAsset: (file: File) => void
  onClearChat: () => void
  onReloadFiles: () => void
  isAiGenerating?: boolean
  aiStatusText?: string
  stopAiGeneration?: () => void
  isAntigravityMode?: boolean
  setIsAntigravityMode?: (v: boolean) => void
  useWaterfall?: boolean
  setUseWaterfall?: (v: boolean) => void
  updateWaterfall?: (models: string[]) => Promise<void>
  onUpdateThumbnail?: (projectId: string, thumbnail: string) => Promise<void>
  onDownloadZip?: () => Promise<void> | void
  onUpdateProjectDetails?: (projectId: string, details: { title: string; description: string; genre: string }) => Promise<void>
  playOrigin?: string
  aiMode?: 'build' | 'plan'
  setAiMode?: (mode: 'build' | 'plan') => void
  onRefreshPreviewToken?: () => Promise<void> | void
  onFlushDirtyFiles?: () => Promise<boolean | void> | void
}

type ActivityTab = 'explorer' | 'search' | 'assets'
type DeviceMode = 'desktop' | 'tablet' | 'mobile' | 'responsive'

interface TerminalLogEntry {
  id: string
  type: 'input' | 'output' | 'error' | 'system'
  text: string
  time: string
}

interface FileNode {
  id: string
  name: string
  path: string
  kind: 'file' | 'folder'
  depth: number
  children?: FileNode[]
  language?: string
}

function buildTreeHierarchy(entries: FileEntry[], emptyFolders: Set<string>): FileNode[] {
  type RawFolder = {
    __isFolder: true
    __path: string
    __name: string
    __children: Record<string, any>
  }
  type RawFile = {
    __isFolder: false
    __path: string
    __name: string
    __language?: string
  }

  const root: Record<string, any> = {}

  const ensureBranch = (parts: string[]) => {
    let curr = root
    let accumulated = ''
    for (const part of parts) {
      accumulated = accumulated ? `${accumulated}/${part}` : part
      if (!curr[part] || !curr[part].__isFolder) {
        curr[part] = {
          __isFolder: true,
          __path: accumulated,
          __name: part,
          __children: {}
        } as RawFolder
      }
      curr = curr[part].__children
    }
  }

  // 1. Add empty folders
  for (const folder of emptyFolders) {
    const parts = folder.replace(/\\/g, '/').split('/').filter(Boolean)
    if (parts.length > 0) ensureBranch(parts)
  }

  // 2. Add files from entries
  for (const file of entries) {
    const parts = file.name.replace(/\\/g, '/').split('/').filter(Boolean)
    if (parts.length === 0) continue
    const fileName = parts.pop()!
    if (parts.length > 0) ensureBranch(parts)
    if (fileName === '.keep.json') continue
    let curr = root
    let validParent = true
    for (const part of parts) {
      if (!curr[part] || !curr[part].__isFolder || !curr[part].__children) {
        validParent = false
        break
      }
      curr = curr[part].__children
    }
    if (!validParent) continue
    if (curr[fileName]?.__isFolder) continue
    curr[fileName] = {
      __isFolder: false,
      __path: file.name,
      __name: fileName,
      __language: file.language
    } as RawFile
  }

  // 3. Convert nested dict into sorted FileNode array recursively
  const toNodes = (dict: Record<string, any>, depth: number): FileNode[] => {
    const folders: FileNode[] = []
    const files: FileNode[] = []

    for (const key of Object.keys(dict).sort((a, b) => a.localeCompare(b))) {
      const item = dict[key]
      if (item.__isFolder) {
        folders.push({
          id: item.__path,
          name: item.__name,
          path: item.__path,
          kind: 'folder',
          depth,
          children: toNodes(item.__children, depth + 1)
        })
      } else {
        files.push({
          id: item.__path,
          name: item.__name,
          path: item.__path,
          kind: 'file',
          depth,
          language: item.__language
        })
      }
    }

    return [...folders, ...files]
  }

  return toNodes(root, 0)
}


function MarkdownBody({ text, projectId, onOpenImage }: { text: string; projectId?: string; onOpenImage?: (url: string) => void }) {
  const [copiedId, setCopiedId] = useState<string | null>(null)

  const handleCopy = (code: string, id: string) => {
    navigator.clipboard?.writeText(code)?.catch(() => {})
    setCopiedId(id)
    window.setTimeout(() => setCopiedId(null), 2000)
  }

  const parts = useMemo(() => {
    const regex = /```([a-zA-Z0-9_-]*)\n([\s\S]*?)```/g
    const result: Array<{ type: 'code' | 'text'; lang?: string; content: string; id: string }> = []
    let lastIndex = 0
    let match: RegExpExecArray | null
    let blockCount = 0

    while ((match = regex.exec(text)) !== null) {
      if (match.index > lastIndex) {
        result.push({
          type: 'text',
          content: text.slice(lastIndex, match.index),
          id: `t-${blockCount}`
        })
      }
      result.push({
        type: 'code',
        lang: (match[1] || 'code').toUpperCase(),
        content: match[2].trimEnd(),
        id: `c-${blockCount++}`
      })
      lastIndex = regex.lastIndex
    }

    if (lastIndex < text.length) {
      result.push({
        type: 'text',
        content: text.slice(lastIndex),
        id: `t-${blockCount}`
      })
    }
    return result
  }, [text])

  const renderInline = (str: string) => {
    const codeParts = str.split(/(`[^`]+`)/g)
    return codeParts.map((part, i) => {
      if (part.startsWith('`') && part.endsWith('`') && part.length > 2) {
        return <code key={i} className="inline-code">{part.slice(1, -1)}</code>
      }
      const boldParts = part.split(/(\*\*[^*]+\*\*)/g)
      return boldParts.map((bpart, j) => {
        if (bpart.startsWith('**') && bpart.endsWith('**') && bpart.length > 4) {
          return <strong key={j}>{bpart.slice(2, -2)}</strong>
        }
        return bpart
      })
    })
  }

  return (
    <div className="copilot-markdown-body">
      {parts.map(part => {
        if (part.type === 'code') {
          const isCopied = copiedId === part.id
          return (
            <div key={part.id} className="md-code-block">
              <div className="md-code-header">
                <span className="md-code-lang">{part.lang}</span>
                <button
                  type="button"
                  className="md-code-copy-btn"
                  onClick={() => handleCopy(part.content, part.id)}
                  title="Copy Code"
                >
                  {isCopied ? (
                    <>
                      <Check size={11} className="text-success" />
                      <span>Copied</span>
                    </>
                  ) : (
                    <>
                      <Copy size={11} />
                      <span>Copy</span>
                    </>
                  )}
                </button>
              </div>
              <pre className="md-code-content">
                <code>{part.content}</code>
              </pre>
            </div>
          )
        }

        const lines = part.content.split('\n')
        return (
          <div key={part.id} className="md-text-block">
            {lines.map((line, idx) => {
              const trimmed = line.trim()
              if (!trimmed) return <div key={idx} className="md-empty-gap" />
              if (trimmed.startsWith('### ')) {
                return <h4 key={idx} className="md-h4">{renderInline(trimmed.slice(4))}</h4>
              }
              if (trimmed.startsWith('## ')) {
                return <h3 key={idx} className="md-h3">{renderInline(trimmed.slice(3))}</h3>
              }
              if (trimmed.startsWith('# ')) {
                return <h2 key={idx} className="md-h2">{renderInline(trimmed.slice(2))}</h2>
              }
              if (trimmed.startsWith('- ') || trimmed.startsWith('* ')) {
                return (
                  <div key={idx} className="md-list-item">
                    <span className="md-bullet">•</span>
                    <span>{renderInline(trimmed.slice(2))}</span>
                  </div>
                )
              }
              const imgMatch = trimmed.match(/^!\[([^\]]*)\]\(([^)]+)\)$/)
              if (imgMatch) {
                const altText = imgMatch[1] || 'Generated image'
                const rawSrc = imgMatch[2].trim()
                let resolvedSrc = ''
                if (/^\/api\//i.test(rawSrc)) {
                  resolvedSrc = resolveApiUrl(rawSrc)
                } else if (/^https?:\/\//i.test(rawSrc) || /^data:image\/(?:png|jpe?g|webp|gif);base64,/i.test(rawSrc)) {
                  resolvedSrc = rawSrc
                } else if (
                  projectId &&
                  !/^(?:javascript|vbscript|data|file):/i.test(rawSrc) &&
                  !rawSrc.startsWith('//') &&
                  !rawSrc.includes('..')
                ) {
                  resolvedSrc = getFileRawUrl(projectId, rawSrc.replace(/^\.?\//, ''))
                }
                if (resolvedSrc && isSafeMediaUrl(resolvedSrc)) {
                  return (
                    <div key={idx} className="md-inline-image-wrap">
                      <img
                        src={resolvedSrc}
                        alt={altText}
                        className="md-inline-image"
                        loading="lazy"
                        onClick={() => onOpenImage?.(resolvedSrc)}
                      />
                      {altText && <span className="md-inline-image-caption">{altText}</span>}
                    </div>
                  )
                }
                return <p key={idx} className="md-p">{renderInline(line)}</p>
              }
              return <p key={idx} className="md-p">{renderInline(line)}</p>
            })}
          </div>
        )
      })}
    </div>
  )
}

export default function StudioPage(p: StudioProps) {
  // Activity bar tab: explorer, search, assets
  const [activityTab, setActivityTab] = useState<ActivityTab>('explorer')
  // Dedicated vertical AI Copilot panel on the right
  const [aiChatOpen, setAiChatOpen] = useState(true)
  // Collapsible live game preview
  const [previewOpen, setPreviewOpen] = useState(true)
  // Device mode for preview — default to 'responsive' (100% crisp full-bleed fill; desktop/tablet/mobile frames 1 click away)
  const [device, setDevice] = useState<DeviceMode>('responsive')
  // Virtual viewport scaling & AI playtest state
  const [stageSize, setStageSize] = useState<{ width: number; height: number }>({ width: 0, height: 0 })
  const [aiCursor, setAiCursor] = useState<{ active: boolean; x: number; y: number; clicking: boolean; label?: string }>({
    active: false,
    x: 0,
    y: 0,
    clicking: false
  })
  const [aiActiveKeys, setAiActiveKeys] = useState<string[]>([])
  // AI Playtest control & ephemeral floating pill state
  const [isAiControlling, setIsAiControlling] = useState(false)
  const [inspectionPill, setInspectionPill] = useState<{
    visible: boolean
    open: boolean
    dataUrl?: string
    width?: number
    height?: number
    errorCount: number
    time: string
  } | null>(null)
  const prevViewSettingsRef = useRef<{ device: DeviceMode; previewWidth: number } | null>(null)
  const gameErrorCountRef = useRef<number>(0)
  const previewIframeRef = useRef<HTMLIFrameElement | null>(null)
  // Search state
  const [searchQuery, setSearchQuery] = useState('')
  // Widths & Heights
  const [leftWidth, setLeftWidth] = useState(250)
  const [aiPanelWidth, setAiPanelWidth] = useState(360)
  const [previewWidth, setPreviewWidth] = useState(45) // percentage of editor area
  const [bottomHeight, setBottomHeight] = useState(200)
  const [dragging, setDragging] = useState(false)

  // 3-dots menus open states
  const [aiMenuOpen, setAiMenuOpen] = useState(false)
  const [topMenuOpen, setTopMenuOpen] = useState(false)
  const [explorerMenuOpen, setExplorerMenuOpen] = useState(false)
  const [ideProfileMenuOpen, setIdeProfileMenuOpen] = useState<'top' | 'bottom' | null>(null)

  // Explorer advanced features: collapsing folders, empty folders, inline creation, renaming, context menu, loading
  const [collapsedFolders, setCollapsedFolders] = useState<Set<string>>(new Set())
  const [emptyFolders, setEmptyFolders] = useState<Set<string>>(new Set())
  const [creatingItem, setCreatingItem] = useState<{ type: 'file' | 'folder'; parentPath: string } | null>(null)
  const [renamingItem, setRenamingItem] = useState<{ path: string; name: string; kind: 'file' | 'folder' } | null>(null)
  const [contextMenu, setContextMenu] = useState<{ x: number; y: number; item: { path: string; name: string; kind: 'file' | 'folder' } | null } | null>(null)
  const [isRefreshing, setIsRefreshing] = useState(false)
  const [isUploading, setIsUploading] = useState(false)
  const [processingPath, setProcessingPath] = useState<string | null>(null)

  // Drag and drop & move to folder
  const [draggedItem, setDraggedItem] = useState<{ path: string; name: string; kind: 'file' | 'folder' } | null>(null)
  const [dragOverTarget, setDragOverTarget] = useState<string | null>(null)
  const [moveModalItem, setMoveModalItem] = useState<{ path: string; name: string; kind: 'file' | 'folder' } | null>(null)
  const [customMoveTarget, setCustomMoveTarget] = useState('')
  const [copiedMsgId, setCopiedMsgId] = useState<string | null>(null)
  const [expandedThoughts, setExpandedThoughts] = useState<Record<string, boolean>>({})
  const [expandedErrors, setExpandedErrors] = useState<Record<string, boolean>>({})
  const [isSnapping, setIsSnapping] = useState(false)
  const [lastSnapshot, setLastSnapshot] = useState<string | null>(null)
  const [shutterFlash, setShutterFlash] = useState(false)
  const [showCoverModal, setShowCoverModal] = useState(false)
  const [confirmDialog, setConfirmDialog] = useState<{
    title: string
    message: string
    confirmLabel: string
    danger?: boolean
    onConfirm: () => Promise<void> | void
  } | null>(null)
  const [confirmBusy, setConfirmBusy] = useState(false)
  const confirmBusyRef = useRef(false)
  confirmBusyRef.current = confirmBusy
  const [avatarBroken, setAvatarBroken] = useState(false)
  const pendingSnapshotRef = useRef(false)
  useEffect(() => { setAvatarBroken(false) }, [p.user?.avatar])

  const formatDuration = (sec: number | null | undefined): string => {
    if (sec === null || sec === undefined) return '0s'
    if (sec < 60) return `${sec.toFixed(1)}s`
    const mins = Math.floor(sec / 60)
    const rem = Math.round(sec % 60)
    return `${mins}m ${rem}s`
  }

  // Waterfall Cascade & Telemetry modal state
  const [waterfallModalOpen, setWaterfallModalOpen] = useState(false)
  const [openTelemetryId, setOpenTelemetryId] = useState<string | null>(null)
  const defaultWaterfallForUser = () => {
    if (p.user?.waterfall && p.user.waterfall.length > 0) return p.user.waterfall
    return getDefaultWaterfallForProviders(p.user?.connected_providers)
  }
  const [customWaterfall, setCustomWaterfall] = useState<string[]>(defaultWaterfallForUser)
  const [selectedNewFallback, setSelectedNewFallback] = useState('')
  const [isSavingWaterfall, setIsSavingWaterfall] = useState(false)
  const inputQueueTokenRef = useRef(0)
  const inlineEditCancelRef = useRef(false)
  const coverSnapResolverRef = useRef<(() => void) | null>(null)

  // Pro IDE features: Command Palette, Click-to-Edit Picker, Live Perf HUD, esbuild-wasm, Multimodal Chat & Headless Game Screen Share
  const [paletteOpen, setPaletteOpen] = useState(false)
  const [pickerActive, setPickerActive] = useState(false)
  const [perfHudActive, setPerfHudActive] = useState(false)
  const [perfStats, setPerfStats] = useState<{ fps: number; memMb: number | null; domNodes: number } | null>(null)
  const [compiledSrcDoc, setCompiledSrcDoc] = useState<string | null>(null)
  const [esbuildStatus, setEsbuildStatus] = useState<string>('')
  const [previewLoaded, setPreviewLoaded] = useState(false)
  const [previewBridgeReady, setPreviewBridgeReady] = useState(false)
  const [previewCrashError, setPreviewCrashError] = useState<string | null>(null)
  const [useLocalFallbackPreview, setUseLocalFallbackPreview] = useState(false)
  const [pendingChatImages, setPendingChatImages] = useState<string[]>([])
  const [chatLightboxUrl, setChatLightboxUrl] = useState<string | null>(null)
  const [chatDragOver, setChatDragOver] = useState(false)
  const [screenShareActive, setScreenShareActive] = useState(false)
  const screenShareActiveRef = useRef(screenShareActive)
  screenShareActiveRef.current = screenShareActive
  const [sharedGameFrame, setSharedGameFrame] = useState<{ dataUrl: string; width: number; height: number; time: string } | null>(null)
  const [mobileTab, setMobileTab] = useState<'files' | 'code' | 'preview' | 'chat'>('code')
  const [svgCodeMode, setSvgCodeMode] = useState(false)
  const monacoRef = useRef<any>(null)
  const pendingJumpLineRef = useRef<{ file: string; line: number } | null>(null)
  const chatImageInputRef = useRef<HTMLInputElement | null>(null)
  const pendingVisionCallsRef = useRef<Map<string, { forCover?: boolean }>>(new Map())
  const pendingStateCallsRef = useRef<Set<string>>(new Set())
  const pendingChatAttachIdsRef = useRef<Set<string>>(new Set())
  const pendingHeadlessIdsRef = useRef<Set<string>>(new Set())
  const pendingCoverSnapIdsRef = useRef<Set<string>>(new Set())
  const remoteRetryRef = useRef(false)
  const pendingAiEvalIdsRef = useRef<Set<string>>(new Set())
  const esbuildCompilingRef = useRef(false)
  const isCompileErrorDocRef = useRef(false)
  const esbuildLastErrorRef = useRef('')
  const dragCleanupRef = useRef<(() => void) | null>(null)
  const propsRef = useRef(p)
  propsRef.current = p
  const previewOpenRef = useRef(previewOpen)
  previewOpenRef.current = previewOpen
  const previewBridgeReadyRef = useRef(previewBridgeReady)
  previewBridgeReadyRef.current = previewBridgeReady
  const isAiControllingRef = useRef(isAiControlling)
  isAiControllingRef.current = isAiControlling
  const deviceRef = useRef(device)
  deviceRef.current = device
  const previewWidthRef = useRef(previewWidth)
  previewWidthRef.current = previewWidth

  // Base URL of the isolated play sandbox directory so relative assets (images, Nano Banana sprites, TTS WAVs) load inside srcDoc too
  const previewAssetBaseUrl = useMemo(() => {
    if (!p.previewUrl) return ''
    try {
      const u = new URL(p.previewUrl, window.location.origin)
      const dirPath = u.pathname.endsWith('/') ? u.pathname : u.pathname.slice(0, u.pathname.lastIndexOf('/') + 1)
      return `${u.origin}${dirPath}`
    } catch {
      return ''
    }
  }, [p.previewUrl])

  // Self-contained local fallback HTML if remote isolated preview is unavailable or still initializing
  const localFallbackSrcDoc = useMemo(() => {
    if (compiledSrcDoc) return null
    if (!useLocalFallbackPreview && p.previewUrl) return null
    if (!p.code || Object.keys(p.code).length === 0) return null
    return buildLocalPreviewFallbackHtml(p.code, typeof window !== 'undefined' ? window.location.origin : '*', previewAssetBaseUrl)
  }, [compiledSrcDoc, useLocalFallbackPreview, p.previewUrl, p.code, previewAssetBaseUrl])

  const effectiveSrcDoc = compiledSrcDoc || localFallbackSrcDoc
  const effectiveSrcDocRef = useRef<string | null>(effectiveSrcDoc)
  effectiveSrcDocRef.current = effectiveSrcDoc

  // Compress any screenshot data URL to a crisp 16:9 cover image <= 320 KiB so Arcade & OG covers always succeed cleanly
  const compressCoverDataUrl = (rawUrl: string, targetW = 960, targetH = 540): Promise<string> =>
    new Promise((resolve) => {
      if (!rawUrl || !rawUrl.startsWith('data:image/')) { resolve(rawUrl); return }
      const img = new Image()
      img.onload = () => {
        try {
          const canvas = document.createElement('canvas')
          canvas.width = targetW
          canvas.height = targetH
          const ctx = canvas.getContext('2d')
          if (!ctx) { resolve(rawUrl); return }
          ctx.fillStyle = '#0f172a'
          ctx.fillRect(0, 0, targetW, targetH)
          const sw = img.width || targetW
          const sh = img.height || targetH
          const scale = Math.max(targetW / sw, targetH / sh)
          const dw = sw * scale
          const dh = sh * scale
          ctx.drawImage(img, (targetW - dw) / 2, (targetH - dh) / 2, dw, dh)
          for (const q of [0.86, 0.76, 0.64]) {
            let out = canvas.toDataURL('image/jpeg', q)
            try {
              const wp = canvas.toDataURL('image/webp', q)
              if (wp && wp.startsWith('data:image/webp') && wp.length < out.length) out = wp
            } catch {}
            if (out.length <= 420_000) { resolve(out); return }
          }
          resolve(canvas.toDataURL('image/jpeg', 0.56))
        } catch {
          resolve(rawUrl)
        }
      }
      img.onerror = () => resolve(rawUrl)
      img.src = rawUrl
    })

  // Wait until esbuild finishes compiling (if active) and preview iframe reports bridge-ready (or timeout) so AI tools never capture stale or black frames
  const waitForPreviewReady = async (maxMs = 3500): Promise<void> => {
    const start = Date.now()
    while (Date.now() - start < maxMs) {
      if (!esbuildCompilingRef.current && previewBridgeReadyRef.current && previewIframeRef.current?.contentWindow) {
        await new Promise((r) => window.setTimeout(r, 120))
        return
      }
      await new Promise((r) => window.setTimeout(r, 60))
    }
  }

  const compressImageToDataUrl = (file: Blob): Promise<string | null> =>
    new Promise((resolve) => {
      const reader = new FileReader()
      reader.onload = () => {
        const src = typeof reader.result === 'string' ? reader.result : ''
        if (!src) { resolve(null); return }
        const img = new Image()
        img.onload = () => {
          const maxDim = 1280
          const scale = Math.min(1, maxDim / Math.max(img.width || 1, img.height || 1))
          const w = Math.max(1, Math.round(img.width * scale))
          const h = Math.max(1, Math.round(img.height * scale))
          const canvas = document.createElement('canvas')
          canvas.width = w
          canvas.height = h
          const ctx = canvas.getContext('2d')
          if (!ctx) { resolve(src); return }
          ctx.drawImage(img, 0, 0, w, h)
          try { resolve(canvas.toDataURL('image/jpeg', 0.84)) } catch { resolve(src) }
        }
        img.onerror = () => resolve(null)
        img.src = src
      }
      reader.onerror = () => resolve(null)
      reader.readAsDataURL(file)
    })

  const attachChatImageBlobs = async (files: FileList | Blob[]) => {
    const arr = Array.from(files).filter((f) => (f.type || '').startsWith('image/')).slice(0, 4)
    if (!arr.length) return
    const urls: string[] = []
    for (const f of arr) {
      const du = await compressImageToDataUrl(f)
      if (du) urls.push(du)
    }
    if (urls.length) {
      setPendingChatImages((prev) => [...prev, ...urls].slice(0, 4))
      setAiChatOpen(true)
      setMobileTab('chat')
    }
  }

  const stopScreenShare = () => {
    pendingHeadlessIdsRef.current.clear()
    setScreenShareActive(false)
    setSharedGameFrame(null)
  }

  const requestHeadlessGameFrame = () => {
    const reqId = `headless-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`
    pendingHeadlessIdsRef.current.add(reqId)
    if (pendingHeadlessIdsRef.current.size > 12) {
      const first = pendingHeadlessIdsRef.current.values().next().value
      if (first) pendingHeadlessIdsRef.current.delete(first)
    }
    postToPreview({ type: 'yulya:capture-screen', reqId })
  }

  const startScreenShare = () => {
    if (!previewOpen) setPreviewOpen(true)
    setScreenShareActive(true)
    setAiChatOpen(true)
    setMobileTab('chat')
    p.notify('Headless game screen share ON — streaming ONLY your live game preview to AI')
    window.setTimeout(() => requestHeadlessGameFrame(), previewOpen ? 80 : 450)
  }

  // Continuously keep the headless live game feed fresh while active (zero OS popups!)
  useEffect(() => {
    if (!screenShareActive) return
    const timer = window.setInterval(() => {
      if (!document.hidden && previewOpen) {
        requestHeadlessGameFrame()
      }
    }, 2600)
    return () => window.clearInterval(timer)
  }, [screenShareActive, previewOpen, p.previewKey, effectiveSrcDoc])

  // Reset ALL per-project UI & capture state cleanly whenever switching projects (S1-5)
  useEffect(() => {
    inputQueueTokenRef.current += 1
    remoteRetryRef.current = false
    pendingHeadlessIdsRef.current.clear()
    pendingChatAttachIdsRef.current.clear()
    pendingCoverSnapIdsRef.current.clear()
    pendingVisionCallsRef.current.clear()
    pendingStateCallsRef.current.clear()
    pendingAiEvalIdsRef.current.clear()
    gameErrorCountRef.current = 0
    setLastSnapshot(null)
    setSharedGameFrame(null)
    setScreenShareActive(false)
    setPendingChatImages([])
    setTermHistory([])
    setEmptyFolders(new Set())
    setCollapsedFolders(new Set())
    setInspectionPill(null)
    setIsAiControlling(false)
    setAiActiveKeys([])
    setAiCursor({ active: false, x: 0, y: 0, clicking: false, label: '' })
    setPickerActive(false)
    setPerfHudActive(false)
    setPerfStats(null)
    setSvgCodeMode(false)
    setUseLocalFallbackPreview(false)
    setCompiledSrcDoc(null)
    setEsbuildStatus('')
    esbuildCompilingRef.current = false
    isCompileErrorDocRef.current = false
    esbuildLastErrorRef.current = ''
  }, [p.currentProjectId])

  // Reset preview loading state on project/url/key/srcDoc changes WITHOUT clearing compile errors or remoteRetryRef
  useEffect(() => {
    setPreviewLoaded(false)
    setPreviewBridgeReady(false)
    previewBridgeReadyRef.current = false
    if (!isCompileErrorDocRef.current) {
      setPreviewCrashError(null)
    }
  }, [p.currentProjectId, p.previewUrl, p.previewKey, effectiveSrcDoc])

  // Watchdog: if remote preview doesn't report bridge-ready within 4.5s (e.g., expired token, cold start, or 403/500 error page), auto-renew once, then fall back to instant local srcDoc so preview NEVER gets stuck!
  useEffect(() => {
    if (!previewOpen || effectiveSrcDoc || previewBridgeReady) return
    if (!p.previewUrl) return
    const t = window.setTimeout(() => {
      if (!remoteRetryRef.current && p.onRefreshPreviewToken) {
        remoteRetryRef.current = true
        void p.onRefreshPreviewToken()
      } else if (!previewBridgeReady) {
        setUseLocalFallbackPreview(true)
      }
    }, 4500)
    return () => window.clearTimeout(t)
  }, [previewOpen, effectiveSrcDoc, previewBridgeReady, p.previewUrl, p.previewKey])

  const attachPreviewFrameToChat = () => {
    const wasClosed = !previewOpenRef.current
    if (wasClosed) setPreviewOpen(true)
    const reqId = `chat-snap-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`
    pendingChatAttachIdsRef.current.add(reqId)
    void (async () => {
      if (wasClosed) await waitForPreviewReady(2000)
      postToPreview({ type: 'yulya:capture-screen', reqId })
    })()
    window.setTimeout(() => {
      if (pendingChatAttachIdsRef.current.has(reqId)) {
        pendingChatAttachIdsRef.current.delete(reqId)
        p.notify('Could not capture live preview frame')
      }
    }, 3800)
  }

  const handleSendChat = async () => {
    if (p.isAiGenerating) return
    const imagesToSend = [...pendingChatImages]
    if (screenShareActive && sharedGameFrame?.dataUrl && imagesToSend.length < 4) {
      imagesToSend.push(sharedGameFrame.dataUrl)
    }
    if (!p.chat.trim() && imagesToSend.length === 0) return
    const accepted = await p.submitPrompt(imagesToSend)
    if (accepted !== false) {
      setPendingChatImages([])
    }
  }

  const targetPreviewOrigin = useMemo(() => {
    try {
      if (p.previewUrl) return new URL(p.previewUrl, window.location.origin).origin
    } catch {}
    return (p.playOrigin || window.location.origin).replace(/\/$/, '')
  }, [p.previewUrl, p.playOrigin])
  const targetPreviewOriginRef = useRef(targetPreviewOrigin)
  targetPreviewOriginRef.current = targetPreviewOrigin

  const postToPreview = (payload: Record<string, unknown>) => {
    const win = previewIframeRef.current?.contentWindow
    if (!win) return
    // Always read live refs so async/event handlers never send with a stale targetOrigin
    const dest = effectiveSrcDocRef.current ? '*' : targetPreviewOriginRef.current
    try { win.postMessage(payload, dest) } catch {}
  }

  // Global Ctrl+K / Ctrl+P Command Palette, Ctrl+` Terminal toggle & Shift+Alt+F Format Document shortcuts
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && (e.key.toLowerCase() === 'k' || e.key.toLowerCase() === 'p')) {
        e.preventDefault()
        setPaletteOpen((prev) => !prev)
      } else if ((e.ctrlKey || e.metaKey) && (e.key === '`' || e.code === 'Backquote')) {
        e.preventDefault()
        propsRef.current.setTerminalOpen(!propsRef.current.terminalOpen)
      } else if (e.shiftKey && e.altKey && e.key.toLowerCase() === 'f') {
        e.preventDefault()
        void formatDocumentRef.current()
      }
    }
    window.addEventListener('keydown', onKey)
    return () => {
      window.removeEventListener('keydown', onKey)
      dragCleanupRef.current?.()
    }
  }, [])

  // Dispose cached Monaco models when switching projects so memory & undo stacks stay strictly scoped per project
  useEffect(() => {
    return () => {
      try {
        const models = monacoRef.current?.editor?.getModels?.()
        if (Array.isArray(models)) {
          models.forEach((m: any) => { try { m.dispose() } catch {} })
        }
      } catch {}
    }
  }, [p.currentProjectId])

  // Dispose stale Monaco models when files are deleted or renamed out of the project tree
  useEffect(() => {
    try {
      const models = monacoRef.current?.editor?.getModels?.()
      if (!Array.isArray(models) || models.length === 0) return
      const pidPrefix = `/${encodeURI(p.currentProjectId || 'local')}/`
      const activeUris = new Set(
        p.tree.map((f) => `/${encodeURI(`${p.currentProjectId || 'local'}/${f.name}`)}`)
      )
      for (const m of models) {
        const uriPath = String(m?.uri?.path || '')
        if (uriPath.startsWith(pidPrefix) && !activeUris.has(uriPath)) {
          try { m.dispose() } catch {}
        }
      }
    } catch {}
  }, [p.tree, p.currentProjectId])

  // Jump to exact line in Monaco when navigating from Search in Files
  useEffect(() => {
    const target = pendingJumpLineRef.current
    if (!target || target.file !== p.activeFile) return
    const timer = window.setTimeout(() => {
      const ed = editorRef.current
      if (ed) {
        try {
          ed.revealLineInCenter(target.line)
          ed.setPosition({ lineNumber: target.line, column: 1 })
          ed.focus()
        } catch {}
        pendingJumpLineRef.current = null
      }
    }, 60)
    return () => window.clearTimeout(timer)
  }, [p.activeFile, p.code])

  // In-browser esbuild-wasm bundler for TypeScript / JSX / TSX projects (lazy-loaded only when needed)
  useEffect(() => {
    if (!projectNeedsTranspile(p.code)) {
      esbuildCompilingRef.current = false
      isCompileErrorDocRef.current = false
      esbuildLastErrorRef.current = ''
      setCompiledSrcDoc(null)
      setEsbuildStatus('')
      return
    }
    let cancelled = false
    esbuildCompilingRef.current = true
    previewBridgeReadyRef.current = false
    const timer = window.setTimeout(() => {
      setEsbuildStatus('Bundling TS/JSX…')
      bundleProjectToHtml(p.code, window.location.origin, previewAssetBaseUrl)
        .then((res) => {
          if (cancelled) return
          previewBridgeReadyRef.current = false
          if (res.ok) {
            isCompileErrorDocRef.current = false
            esbuildLastErrorRef.current = ''
            setCompiledSrcDoc(res.html)
            setPreviewCrashError(null)
            setEsbuildStatus(`esbuild ${res.buildMs}ms`)
          } else {
            const wasClean = esbuildLastErrorRef.current === ''
            const isNewErr = res.error !== esbuildLastErrorRef.current
            esbuildLastErrorRef.current = res.error
            isCompileErrorDocRef.current = true
            setEsbuildStatus('Build error')
            setPreviewCrashError(res.error)
            setCompiledSrcDoc(buildCompileErrorHtml(res.error, window.location.origin))
            if (isNewErr) {
              setTermHistory((prev) => [
                ...prev,
                { id: nextTermId('esbuild'), type: 'error', text: `[esbuild-wasm] ${res.error}`, time: new Date().toLocaleTimeString() },
              ])
            }
            if (wasClean) {
              p.setTerminalOpen(true)
            }
          }
        })
        .catch((err) => {
          if (cancelled) return
          const msg = err instanceof Error ? err.message : String(err)
          previewBridgeReadyRef.current = false
          isCompileErrorDocRef.current = true
          setEsbuildStatus('Build error')
          setPreviewCrashError(msg)
          setCompiledSrcDoc(buildCompileErrorHtml(msg, window.location.origin))
        })
        .finally(() => {
          if (!cancelled) esbuildCompilingRef.current = false
        })
    }, 350)
    return () => {
      cancelled = true
      esbuildCompilingRef.current = false
      window.clearTimeout(timer)
    }
  }, [p.code, previewAssetBaseUrl])

  const connectedProvidersSignature = getConnectedProviderIds(p.user?.connected_providers).join(',')
  useEffect(() => {
    if (waterfallModalOpen) {
      setCustomWaterfall(defaultWaterfallForUser())
      setSelectedNewFallback('')
    }
  }, [waterfallModalOpen, p.user?.waterfall, connectedProvidersSignature])

  // Live stopwatch and duration timer for AI generation
  const [elapsedSeconds, setElapsedSeconds] = useState<number>(0)
  const timerRef = useRef<number | null>(null)
  const startTimeRef = useRef<number | null>(null)

  useEffect(() => {
    if (p.isAiGenerating) {
      startTimeRef.current = Date.now()
      setElapsedSeconds(0)
      if (timerRef.current) clearInterval(timerRef.current)
      timerRef.current = window.setInterval(() => {
        if (startTimeRef.current) {
          const diff = (Date.now() - startTimeRef.current) / 1000
          setElapsedSeconds(Math.round(diff * 10) / 10)
        }
      }, 100)
    } else {
      if (timerRef.current) {
        clearInterval(timerRef.current)
        timerRef.current = null
      }
      startTimeRef.current = null
    }
    return () => {
      if (timerRef.current) {
        clearInterval(timerRef.current)
        timerRef.current = null
      }
    }
  }, [p.isAiGenerating])

  const copyMessageText = (id: string, text: string) => {
    navigator.clipboard?.writeText(text)?.catch(() => {})
    setCopiedMsgId(id)
    window.setTimeout(() => setCopiedMsgId(null), 1500)
    p.notify('Copied to clipboard')
  }

  // Terminal interactive state
  const [termInput, setTermInput] = useState('')
  const [termHistory, setTermHistory] = useState<TerminalLogEntry[]>([
    {
      id: 'init-1',
      type: 'system',
      text: 'Yulya Studio Web Game Terminal [Sandboxed Client Runtime]',
      time: new Date().toLocaleTimeString()
    },
    {
      id: 'init-2',
      type: 'system',
      text: 'Type "help" for commands or evaluate JavaScript expressions.',
      time: new Date().toLocaleTimeString()
    }
  ])
  const [historyCmds, setHistoryCmds] = useState<string[]>([])
  const [historyIdx, setHistoryIdx] = useState(-1)
  const termEndRef = useRef<HTMLDivElement | null>(null)
  const chatEndRef = useRef<HTMLDivElement | null>(null)
  const editorRef = useRef<any>(null)
  const previewWrapRef = useRef<HTMLDivElement | null>(null)

  const [cursorPos, setCursorPos] = useState<{ line: number; col: number }>({ line: 1, col: 1 })

  const activeLangLabel = useMemo(() => {
    if (!p.activeFile) return 'Plain Text'
    const ext = p.activeFile.split('.').pop()?.toLowerCase()
    switch (ext) {
      case 'html': return 'HTML'
      case 'css': return 'CSS'
      case 'js':
      case 'javascript': return 'JavaScript'
      case 'json': return 'JSON'
      case 'ts':
      case 'typescript': return 'TypeScript'
      case 'md': return 'Markdown'
      default: return p.language ? p.language.toUpperCase() : 'Plain Text'
    }
  }, [p.activeFile, p.language])

  const [termFilter, setTermFilter] = useState<'all' | 'errors' | 'logs'>('all')

  const errorCount = useMemo(() => {
    return termHistory.filter(t => t.type === 'error').length
  }, [termHistory])

  const warnCount = useMemo(() => {
    return termHistory.filter(t => t.type === 'system' && t.text.startsWith('[Game warn]')).length
  }, [termHistory])

  const filteredTermHistory = useMemo(() => {
    if (termFilter === 'errors') return termHistory.filter(t => t.type === 'error')
    if (termFilter === 'logs') return termHistory.filter(t => t.type !== 'error' && t.type !== 'input')
    return termHistory
  }, [termHistory, termFilter])

  const copyTerminalLogs = () => {
    const text = termHistory.map(t => `[${t.time || ''}] [${t.type.toUpperCase()}] ${t.text}`).join('\n')
    navigator.clipboard?.writeText(text)?.then(() => p.notify('Terminal logs copied to clipboard')).catch(() => p.notify('Could not access clipboard'))
  }

  const title = p.currentGame?.title ?? 'Opening project'
  const ownerUsername = p.user?.username || p.currentGame?.creator || ''
  const publicUrl = p.currentGame && ownerUsername ? `${window.location.origin}/${encodeURIComponent(ownerUsername)}/${encodeURIComponent(p.currentGame.id)}` : ''

  // Auto-scroll chat to bottom
  useEffect(() => {
    if (aiChatOpen) {
      chatEndRef.current?.scrollIntoView({ behavior: 'smooth' })
    }
  }, [p.chatMessages, aiChatOpen])

  // Auto-scroll terminal to bottom
  useEffect(() => {
    if (p.terminalOpen) {
      termEndRef.current?.scrollIntoView({ behavior: 'smooth' })
    }
  }, [termHistory, p.terminalOpen])

  // Track preview stage dimensions via ResizeObserver for virtual viewport scaling
  useEffect(() => {
    const el = previewWrapRef.current
    if (!el) return
    const measure = () => {
      const rect = el.getBoundingClientRect()
      if (rect.width > 0 && rect.height > 0) {
        setStageSize({ width: rect.width, height: rect.height })
      }
    }
    measure()
    if (typeof ResizeObserver !== 'undefined') {
      const ro = new ResizeObserver(entries => {
        for (const entry of entries) {
          const cr = entry.contentRect
          if (cr.width > 0 && cr.height > 0) {
            setStageSize({ width: cr.width, height: cr.height })
          }
        }
      })
      ro.observe(el)
      return () => ro.disconnect()
    }
  }, [previewOpen, previewWidth])

  // Clear simulated keys & pause synthetic input when user switches tabs or window minimizes
  useEffect(() => {
    const handleVisibility = () => {
      if (document.hidden) {
        setAiActiveKeys([])
        setAiCursor(prev => ({ ...prev, active: false, clicking: false }))
      }
    }
    document.addEventListener('visibilitychange', handleVisibility)
    window.addEventListener('blur', handleVisibility)
    return () => {
      document.removeEventListener('visibilitychange', handleVisibility)
      window.removeEventListener('blur', handleVisibility)
    }
  }, [])

  // Capture game runtime errors, logs, screen captures, element picks, REPL results & perf telemetry with strict origin + source checks (SEC-01 & BUG-09)
  useEffect(() => {
    const handleGameMessage = (event: MessageEvent) => {
      const iframeWin = previewIframeRef.current?.contentWindow
      if (!iframeWin || event.source !== iframeWin) return
      const curProps = propsRef.current
      let expectedOrigin = (curProps.playOrigin || window.location.origin).replace(/\/$/, '')
      try {
        if (curProps.previewUrl) expectedOrigin = new URL(curProps.previewUrl, window.location.origin).origin
      } catch {}
      // Allow opaque 'null' origin ONLY when rendering local srcDoc (esbuild or fallback preview)
      if (event.origin !== expectedOrigin && !(event.origin === 'null' && effectiveSrcDocRef.current)) return
      if (!event.data || typeof event.data !== 'object') return

      if (event.data.type === 'yulya:bridge-ready') {
        setPreviewLoaded(true)
        setPreviewBridgeReady(true)
        previewBridgeReadyRef.current = true
        return
      }
      if (event.data.type === 'yulya:state-snapshot') {
        const targetId = curProps.currentProjectId || curProps.currentGame?.projectId || curProps.currentGame?.id
        const reqId = String(event.data.reqId || '')
        const matched = reqId && pendingStateCallsRef.current.has(reqId)
        const cid = matched ? reqId : (!reqId && pendingStateCallsRef.current.size > 0 ? String(pendingStateCallsRef.current.values().next().value) : '')
        if (cid && targetId) {
          pendingStateCallsRef.current.delete(cid)
          void submitAiToolResult(targetId, cid, {
            title: String(event.data.title || ''),
            width: Number(event.data.width) || 1280,
            height: Number(event.data.height) || 720,
            canvases: Array.isArray(event.data.canvases) ? event.data.canvases : [],
            domElements: Array.isArray(event.data.domElements) ? event.data.domElements : [],
            consoleLogs: Array.isArray(event.data.consoleLogs) ? event.data.consoleLogs : [],
            consoleErrors: Array.isArray(event.data.consoleErrors) ? event.data.consoleErrors : [],
            textSnippet: String(event.data.textSnippet || ''),
          }).catch(() => {})
        }
        return
      }
      if (event.data.type === 'yulya:submit-score' && typeof event.data.score === 'number' && Number.isFinite(event.data.score)) {
        setTermHistory(prev => [
          ...prev,
          {
            id: nextTermId('sdk'),
            type: 'system',
            text: `[YulyaSDK] submitScore(${event.data.score}) received in preview (saved to live leaderboard on published Arcade page).`,
            time: new Date().toLocaleTimeString()
          }
        ])
        return
      }
      if (event.data.type === 'yulya:game-error') {
        gameErrorCountRef.current += 1
        const msgStr = String(event.data.message || 'Script execution failed')
        setPreviewCrashError(msgStr)
        const errorText = `[Game Runtime Error] ${msgStr}`
        setTermHistory(prev => [
          ...prev,
          { id: nextTermId('err'), type: 'error', text: errorText, time: new Date().toLocaleTimeString() }
        ])
        curProps.setTerminalOpen(true)
        curProps.notify(`Game Error: ${msgStr}`)
      } else if (event.data.type === 'yulya:game-log') {
        const logText = `[Game ${event.data.level || 'info'}] ${event.data.message || ''}`
        setTermHistory(prev => [
          ...prev,
          {
            id: nextTermId('log'),
            type: event.data.level === 'error' ? 'error' : event.data.level === 'warn' ? 'system' : 'output',
            text: logText,
            time: new Date().toLocaleTimeString()
          }
        ])
      } else if (event.data.type === 'yulya:eval-result') {
        const evalId = String(event.data.evalId || '')
        const targetId = curProps.currentProjectId || curProps.currentGame?.projectId || curProps.currentGame?.id
        if (evalId && pendingAiEvalIdsRef.current.has(evalId) && targetId) {
          pendingAiEvalIdsRef.current.delete(evalId)
          void submitAiToolResult(targetId, evalId, {
            ok: Boolean(event.data.ok),
            output: String(event.data.output ?? ''),
          }).catch(() => {})
        } else {
          setTermHistory(prev => [
            ...prev,
            {
              id: nextTermId('eval'),
              type: event.data.ok ? 'output' : 'error',
              text: event.data.ok ? `➔ ${event.data.output ?? 'undefined'}` : `Error: ${event.data.output || 'Evaluation failed'}`,
              time: new Date().toLocaleTimeString()
            }
          ])
        }
      } else if (event.data.type === 'yulya:element-picked' && event.data.element) {
        const el = event.data.element
        setPickerActive(false)
        setAiChatOpen(true)
        setMobileTab('chat')
        const snippet = `[Selected Element: <${el.tag}> selector="${el.selector}"${el.text ? ` text="${el.text}"` : ''} color=${el.styles?.color || ''} bg=${el.styles?.background || ''}] `
        curProps.setChat(curProps.chat ? `${curProps.chat}\n${snippet}` : snippet)
        curProps.notify(`Attached <${el.tag}> (${el.selector}) to Copilot prompt`)
      } else if (event.data.type === 'yulya:perf-stats') {
        setPerfStats({ fps: Number(event.data.fps) || 0, memMb: event.data.memMb ?? null, domNodes: Number(event.data.domNodes) || 0 })
      } else if (event.data.type === 'yulya:screen-captured') {
        const targetId = curProps.currentProjectId || curProps.currentGame?.projectId || curProps.currentGame?.id
        const reqId = String(event.data.reqId || '')
        const rawUrl = String(event.data.dataUrl || '')
        const capW = Number(event.data.width) || 1280
        const capH = Number(event.data.height) || 720

        // 1. Background headless screenshare tick (strict reqId routing — never collides with AI vision!)
        if (reqId && pendingHeadlessIdsRef.current.has(reqId)) {
          pendingHeadlessIdsRef.current.delete(reqId)
          if (screenShareActiveRef.current && rawUrl.length > 500) {
            setSharedGameFrame({ dataUrl: rawUrl, width: capW, height: capH, time: new Date().toLocaleTimeString() })
          }
          return
        }

        // 2. Manual "Attach Live Preview" to chat composer (strict reqId routing)
        if (reqId && pendingChatAttachIdsRef.current.has(reqId)) {
          pendingChatAttachIdsRef.current.delete(reqId)
          if (rawUrl.length > 500) {
            setPendingChatImages(prev => [...prev, rawUrl].slice(0, 4))
            setAiChatOpen(true)
            setMobileTab('chat')
            curProps.notify('Attached live preview screenshot to chat')
          } else {
            curProps.notify('Preview frame was empty — ensure your preview is rendered')
          }
          return
        }

        // Keep headless live thumbnail synced only while headless screen share is active
        if (screenShareActiveRef.current && rawUrl.length > 500) {
          setSharedGameFrame({ dataUrl: rawUrl, width: capW, height: capH, time: new Date().toLocaleTimeString() })
        }

        // 3. Manual Cover Camera button capture (strict reqId routing)
        if (reqId && pendingCoverSnapIdsRef.current.has(reqId)) {
          pendingCoverSnapIdsRef.current.delete(reqId)
          pendingSnapshotRef.current = false
          setIsSnapping(false)
          coverSnapResolverRef.current?.()
          coverSnapResolverRef.current = null
          const updateThumbnailFn = curProps.onUpdateThumbnail
          if (rawUrl && rawUrl.length > 500 && targetId && updateThumbnailFn) {
            void compressCoverDataUrl(rawUrl, 960, 540).then((sizedUrl) => {
              void updateThumbnailFn(targetId, sizedUrl).catch(() => {})
              setLastSnapshot(sizedUrl)
            })
          }
          return
        }

        // 4. AI Vision broker callback (inspect_game_screen, send_game_input(capture_after), capture_cover_snapshot)
        const visionMeta = reqId ? pendingVisionCallsRef.current.get(reqId) : undefined
        if (visionMeta && targetId) {
          pendingVisionCallsRef.current.delete(reqId)
          void (async () => {
            const payloadUrl = visionMeta.forCover && rawUrl.length > 500
              ? await compressCoverDataUrl(rawUrl, 960, 540)
              : rawUrl
            if (visionMeta.forCover && payloadUrl.length > 500) {
              setLastSnapshot(payloadUrl)
            }
            await submitAiToolResult(targetId, reqId, {
              dataUrl: payloadUrl,
              width: capW,
              height: capH,
              consoleErrors: Array.isArray(event.data.consoleErrors) ? event.data.consoleErrors : [],
              domElements: Array.isArray(event.data.domElements) ? event.data.domElements : [],
            }).catch(() => {})
          })()
        }

        if (visionMeta || reqId.startsWith('playtest-')) {
          setInspectionPill({
            visible: true,
            open: true,
            dataUrl: rawUrl,
            width: capW,
            height: capH,
            errorCount: gameErrorCountRef.current,
            time: new Date().toLocaleTimeString()
          })
        }
      } else if (event.data.type === 'yulya:input-held-released') {
        if (event.data.key) {
          const k = String(event.data.key).toUpperCase()
          setAiActiveKeys(prev => prev.filter(item => item !== k))
        }
      } else if (event.data.type === 'yulya:target-located') {
        setAiCursor(prev => ({
          ...prev,
          active: true,
          x: event.data.x,
          y: event.data.y,
          clicking: true,
          label: event.data.label ? `Clicking ${event.data.label}` : 'Click'
        }))
      }
    }
    window.addEventListener('message', handleGameMessage)
    return () => window.removeEventListener('message', handleGameMessage)
  }, [])

  // Start & Stop AI Playtest handlers
  const startAiPlaytest = () => {
    if (!previewOpen) setPreviewOpen(true)
    prevViewSettingsRef.current = { device, previewWidth }
    setIsAiControlling(true)
    setDevice('desktop')
    if (previewWidth < 50) setPreviewWidth(52)
    p.notify('AI Playtest started — 16:9 HD Desktop view active')
    postToPreview({ type: 'yulya:capture-screen', reqId: `playtest-${Date.now()}` })
  }

  const stopAiPlaytest = () => {
    inputQueueTokenRef.current += 1
    setIsAiControlling(false)
    setAiActiveKeys([])
    setAiCursor(prev => ({ ...prev, active: false, clicking: false }))
    postToPreview({ type: 'yulya:release-all-keys' })
    if (prevViewSettingsRef.current) {
      setDevice(prevViewSettingsRef.current.device)
      setPreviewWidth(prevViewSettingsRef.current.previewWidth)
    }
    setInspectionPill(null)
    p.notify('AI Playtest stopped — Manual control restored')
  }

  const captureLivePreview = async (): Promise<string | null> => {
    const iframe = previewIframeRef.current
    if (!iframe) return null
    let doc: Document | null = null
    try {
      doc = iframe.contentDocument || iframe.contentWindow?.document || null
    } catch {
      // Cross-origin isolated iframe (play.yulya.me): handled cleanly via postMessage bridge below!
      return null
    }
    if (!doc) return null

    const createThumbnail = (source: HTMLCanvasElement): string | null => {
      try {
        const off = document.createElement('canvas')
        off.width = 960
        off.height = 540
        const octx = off.getContext('2d')
        if (!octx) return null
        octx.fillStyle = '#101114'
        octx.fillRect(0, 0, 960, 540)
        const sw = source.width || 960
        const sh = source.height || 540
        const scale = Math.max(960 / sw, 540 / sh)
        const dw = sw * scale
        const dh = sh * scale
        octx.drawImage(source, (960 - dw) / 2, (540 - dh) / 2, dw, dh)
        for (const q of [0.85, 0.74, 0.62]) {
          let dUrl = off.toDataURL('image/jpeg', q)
          try {
            const wp = off.toDataURL('image/webp', q)
            if (wp && wp.startsWith('data:image/webp') && wp.length < dUrl.length) dUrl = wp
          } catch {}
          if (dUrl && dUrl.length > 500 && dUrl.length <= 420_000) return dUrl
        }
        const fallbackUrl = off.toDataURL('image/jpeg', 0.54)
        if (fallbackUrl && fallbackUrl.length > 500) return fallbackUrl
      } catch {}
      return null
    }

    try {
      const canvases = doc.querySelectorAll('canvas')
      for (let i = 0; i < canvases.length; i++) {
        const c = canvases[i]
        if ((c.width || c.clientWidth) > 20 && (c.height || c.clientHeight) > 20) {
          const dUrl = createThumbnail(c)
          if (dUrl) return dUrl
        }
      }
    } catch {}

    if (doc.body) {
      try {
        const du = await domToJpeg(doc.body, { quality: 0.82, scale: 0.75, backgroundColor: '#101114' })
        if (du && du.length > 500) return du
      } catch (err) {
        console.warn('modern-screenshot capture warning:', err)
      }
    }
    return null
  }

  const snapCover = async () => {
    const targetId = p.currentProjectId || p.currentGame?.projectId || p.currentGame?.id
    if (!targetId) {
      p.notify('Open a project before taking a snapshot')
      return
    }
    if (p.onFlushDirtyFiles && p.dirtyFiles && p.dirtyFiles.size > 0) {
      try {
        await p.onFlushDirtyFiles()
      } catch {}
    } else if (p.dirtyFiles && p.dirtyFiles.size > 0 && p.code[p.activeFile] !== undefined) {
      try {
        await saveFile(p.currentProjectId, p.activeFile, p.code[p.activeFile])
        if (p.setDirtyFiles) {
          p.setDirtyFiles(prev => {
            const next = new Set(prev)
            next.delete(p.activeFile)
            return next
          })
        }
      } catch {}
    }

    setIsSnapping(true)
    setShutterFlash(true)
    setTimeout(() => setShutterFlash(false), 220)
    p.notify('📸 Capturing cover from isolated game preview…')

    try {
      const snapUrl = await captureLivePreview()
      if (snapUrl && p.onUpdateThumbnail) {
        await p.onUpdateThumbnail(targetId, snapUrl)
        setLastSnapshot(snapUrl)
        return
      }

      // Cross-origin isolated iframe capture via origin-verified postMessage bridge (reqId-matched, resolves immediately!)
      const coverReqId = `cover-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`
      pendingSnapshotRef.current = true
      pendingCoverSnapIdsRef.current.add(coverReqId)
      postToPreview({ type: 'yulya:capture-screen', reqId: coverReqId })

      await new Promise<void>(resolve => {
        const timer = window.setTimeout(resolve, 2800)
        coverSnapResolverRef.current = () => { window.clearTimeout(timer); resolve() }
      })
      coverSnapResolverRef.current = null
      if (pendingCoverSnapIdsRef.current.has(coverReqId)) {
        pendingCoverSnapIdsRef.current.delete(coverReqId)
        pendingSnapshotRef.current = false
        p.notify('Preview frame did not respond in time')
      }
    } catch {
      p.notify('Could not capture preview snapshot')
    } finally {
      setIsSnapping(false)
    }
  }


  // Handle agent SSE game actions relayed via window events (uses live refs — zero stale closures!)
  useEffect(() => {
    const handleAiGameAction = (e: Event) => {
      const customEvt = e as CustomEvent
      const detail = customEvt.detail
      if (!detail) return

      if (detail.type === 'inspect_game_screen') {
        const wasClosed = !previewOpenRef.current
        if (wasClosed) setPreviewOpen(true)
        if (!isAiControllingRef.current) {
          prevViewSettingsRef.current = { device: deviceRef.current, previewWidth: previewWidthRef.current }
          setIsAiControlling(true)
          if (previewWidthRef.current < 46) setPreviewWidth(50)
        }
        if (detail.data?.device_mode) {
          const m = detail.data.device_mode
          if (m === 'desktop' || m === 'tablet' || m === 'mobile' || m === 'responsive') {
            setDevice(m)
          }
        }
        const callId = String(detail.data?.call_id || `vis-${Date.now()}`)
        pendingVisionCallsRef.current.set(callId, { forCover: Boolean(detail.data?.for_cover) })
        window.setTimeout(() => { pendingVisionCallsRef.current.delete(callId) }, 25000)
        void (async () => {
          await waitForPreviewReady(wasClosed ? 3800 : 2800)
          postToPreview({ type: 'yulya:capture-screen', reqId: callId })
        })()
      } else if (detail.type === 'get_preview_state') {
        const wasClosed = !previewOpenRef.current
        if (wasClosed) setPreviewOpen(true)
        const cid = String(detail.data?.call_id || '')
        if (cid) {
          pendingStateCallsRef.current.add(cid)
          window.setTimeout(() => { pendingStateCallsRef.current.delete(cid) }, 25000)
          void (async () => {
            await waitForPreviewReady(wasClosed ? 3500 : 2400)
            postToPreview({ type: 'yulya:get-state', reqId: cid })
          })()
        }
      } else if (detail.type === 'evaluate_in_preview') {
        const wasClosed = !previewOpenRef.current
        if (wasClosed) setPreviewOpen(true)
        const cid = String(detail.data?.call_id || '')
        const codeStr = String(detail.data?.code || '')
        if (cid && codeStr) {
          pendingAiEvalIdsRef.current.add(cid)
          window.setTimeout(() => { pendingAiEvalIdsRef.current.delete(cid) }, 25000)
          void (async () => {
            await waitForPreviewReady(wasClosed ? 3500 : 2400)
            postToPreview({ type: 'yulya:eval-code', evalId: cid, code: codeStr })
          })()
        }
      } else if (detail.type === 'send_game_input') {
        const wasClosed = !previewOpenRef.current
        if (wasClosed) setPreviewOpen(true)
        if (!isAiControllingRef.current) {
          prevViewSettingsRef.current = { device: deviceRef.current, previewWidth: previewWidthRef.current }
          setIsAiControlling(true)
          if (previewWidthRef.current < 46) setPreviewWidth(50)
        }
        const actions = detail.data?.actions || []
        const callId = detail.data?.call_id ? String(detail.data.call_id) : ''
        const captureAfter = detail.data?.capture_after !== false
        const sleep = (ms: number) => new Promise(r => setTimeout(r, ms))

        const myToken = ++inputQueueTokenRef.current
        const isCancelled = () => inputQueueTokenRef.current !== myToken
        const runPacedInputQueue = async () => {
          await waitForPreviewReady(wasClosed ? 3800 : 2400)
          if (isCancelled()) return
          for (const action of actions) {
            if (isCancelled()) return
            const actType = String(action.type || '').toLowerCase()
            const actKind = String(action.action || '').toLowerCase()
            if (actType === 'wait') {
              await sleep(Math.max(40, Math.min(4000, Number(action.duration_ms) || 300)))
              continue
            }
            if (actType === 'release_all') {
              postToPreview({ type: 'yulya:release-all-keys' })
              setAiActiveKeys([])
              continue
            }
            if (actType === 'type') {
              postToPreview({ type: 'yulya:simulate-input', inputKind: 'type', selector: action.selector, text: action.text || '' })
              await sleep(120)
              continue
            }
            if (actType === 'scroll') {
              postToPreview({ type: 'yulya:simulate-input', inputKind: 'scroll', selector: action.selector, x: action.x, y: action.y, deltaX: action.deltaX || 0, deltaY: action.deltaY ?? 240 })
              await sleep(140)
              continue
            }
            if (actType === 'drag' || actKind === 'drag') {
              const x1 = typeof action.x === 'number' ? action.x : 200
              const y1 = typeof action.y === 'number' ? action.y : 200
              const x2 = typeof action.toX === 'number' ? action.toX : x1 + 180
              const y2 = typeof action.toY === 'number' ? action.toY : y1
              setAiCursor({ active: true, x: x1, y: y1, clicking: true, label: action.label || 'Dragging…' })
              postToPreview({ type: 'yulya:simulate-input', inputKind: 'drag', selector: action.selector, x: x1, y: y1, toX: x2, toY: y2, steps: 10 })
              await sleep(240)
              if (isCancelled()) return
              setAiCursor({ active: true, x: x2, y: y2, clicking: false, label: action.label || 'Dropped' })
              await sleep(120)
              continue
            }
            if (actType === 'touch') {
              const tx = typeof action.x === 'number' ? action.x : 200
              const ty = typeof action.y === 'number' ? action.y : 300
              postToPreview({ type: 'yulya:simulate-input', inputKind: 'touchstart', x: tx, y: ty })
              if (actKind === 'swipe') {
                await sleep(80)
                if (isCancelled()) return
                postToPreview({ type: 'yulya:simulate-input', inputKind: 'touchmove', x: action.toX ?? tx + 120, y: action.toY ?? ty })
              }
              await sleep(120)
              if (isCancelled()) return
              postToPreview({ type: 'yulya:simulate-input', inputKind: 'touchend', x: action.toX ?? tx, y: action.toY ?? ty })
              await sleep(100)
              continue
            }

            const isKeyAction = actType === 'key' || (Boolean(action.key) && actType !== 'mouse')
            const hasCoords = typeof action.x === 'number' && typeof action.y === 'number'
            const isClickOrMove = actType === 'mouse' || ['click', 'double_click', 'right_click', 'down', 'up', 'move'].includes(actKind) || Boolean(action.selector || action.text)

            if (isKeyAction && action.key) {
              const keyLabel = String(action.key).toUpperCase()
              if (actKind === 'up') {
                postToPreview({ type: 'yulya:simulate-input', inputKind: 'keyup', key: action.key })
                setAiActiveKeys(prev => prev.filter(k => k !== keyLabel))
                await sleep(60)
              } else if (actKind === 'down' && !(action.duration_ms && action.duration_ms > 0)) {
                setAiActiveKeys(prev => prev.includes(keyLabel) ? prev : [...prev, keyLabel])
                postToPreview({ type: 'yulya:simulate-input', inputKind: 'keydown', key: action.key })
                await sleep(80)
              } else {
                setAiActiveKeys(prev => prev.includes(keyLabel) ? prev : [...prev, keyLabel])
                postToPreview({ type: 'yulya:simulate-input', inputKind: 'keydown', key: action.key })
                const holdTime = action.duration_ms && action.duration_ms > 0 ? Math.min(3000, action.duration_ms) : 200
                await sleep(holdTime)
                if (isCancelled()) return
                postToPreview({ type: 'yulya:simulate-input', inputKind: 'keyup', key: action.key })
                setAiActiveKeys(prev => prev.filter(k => k !== keyLabel))
                await sleep(60)
              }
            } else if (hasCoords || isClickOrMove) {
              const targetX = typeof action.x === 'number' ? action.x : 640
              const targetY = typeof action.y === 'number' ? action.y : 360
              const actionLabel = action.label || (actKind === 'right_click' ? 'Right-clicking…' : actKind === 'double_click' ? 'Double-clicking…' : actKind === 'move' ? 'Moving…' : 'Clicking…')
              const btnCode = actKind === 'right_click' ? 2 : 0

              setAiCursor({ active: true, x: targetX, y: targetY, clicking: false, label: actionLabel })
              postToPreview({ type: 'yulya:simulate-input', inputKind: 'mousemove', selector: action.selector, text: action.text, label: action.label, x: targetX, y: targetY })
              await sleep(160)
              if (isCancelled()) return

              if (actKind === 'down') {
                setAiCursor(prev => ({ ...prev, clicking: true, label: action.label || 'Mouse down' }))
                postToPreview({ type: 'yulya:simulate-input', inputKind: 'mousedown', selector: action.selector, text: action.text, label: action.label, x: targetX, y: targetY, button: btnCode })
                await sleep(100)
              } else if (actKind === 'up') {
                postToPreview({ type: 'yulya:simulate-input', inputKind: 'mouseup', selector: action.selector, text: action.text, label: action.label, x: targetX, y: targetY, button: btnCode })
                setAiCursor(prev => ({ ...prev, clicking: false }))
                await sleep(80)
              } else if (actKind !== 'move') {
                setAiCursor(prev => ({ ...prev, clicking: true, label: action.label || 'Click' }))
                postToPreview({ type: 'yulya:simulate-input', inputKind: 'mousedown', selector: action.selector, text: action.text, label: action.label, x: targetX, y: targetY, button: btnCode })
                await sleep(110)
                if (isCancelled()) return
                postToPreview({ type: 'yulya:simulate-input', inputKind: 'mouseup', selector: action.selector, text: action.text, label: action.label, x: targetX, y: targetY, button: btnCode })
                postToPreview({ type: 'yulya:simulate-input', inputKind: actKind === 'right_click' ? 'contextmenu' : actKind === 'double_click' ? 'dblclick' : 'click', selector: action.selector, text: action.text, label: action.label, x: targetX, y: targetY, button: btnCode })
                await sleep(120)
                if (isCancelled()) return
                setAiCursor(prev => ({ ...prev, clicking: false }))
              }
            }
          }
          // Automatically capture post-action headless frame back to AI via broker!
          if (!isCancelled() && callId && captureAfter) {
            await sleep(220)
            if (isCancelled()) return
            pendingVisionCallsRef.current.set(callId, { forCover: false })
            window.setTimeout(() => { pendingVisionCallsRef.current.delete(callId) }, 25000)
            postToPreview({ type: 'yulya:capture-screen', reqId: callId })
          }
          await sleep(1200)
          if (!isCancelled()) setAiCursor(prev => ({ ...prev, active: false, clicking: false }))
        }
        void runPacedInputQueue()
      } else if (detail.type === 'set_game_device') {
        const mode = detail.data?.device_mode
        if (mode && (mode === 'desktop' || mode === 'tablet' || mode === 'mobile' || mode === 'responsive')) {
          setDevice(mode)
        }
      } else if (detail.type === 'stop_game_playtest') {
        stopAiPlaytest()
      }
    }

    window.addEventListener('yulya:ai-game-action', handleAiGameAction)
    return () => window.removeEventListener('yulya:ai-game-action', handleAiGameAction)
  }, [])

  // List of all folder paths in the project (for Move to Folder dialog)
  const existingFolderPaths = useMemo(() => {
    const set = new Set<string>()
    for (const file of p.tree) {
      const parts = file.name.split('/')
      if (parts.length > 1) {
        let current = ''
        for (let i = 0; i < parts.length - 1; i++) {
          current = current ? `${current}/${parts[i]}` : parts[i]
          set.add(current)
        }
      }
    }
    for (const folder of emptyFolders) {
      set.add(folder)
    }
    return Array.from(set).sort()
  }, [p.tree, emptyFolders])

  // Hierarchical file tree calculation
  const hierarchicalTree = useMemo(() => {
    return buildTreeHierarchy(p.tree, emptyFolders)
  }, [p.tree, emptyFolders])

  const toggleFolder = (folderPath: string) => {
    setCollapsedFolders(prev => {
      const next = new Set(prev)
      if (next.has(folderPath)) next.delete(folderPath)
      else next.add(folderPath)
      return next
    })
  }

  const collapseAllFolders = () => {
    const allFolderPaths: string[] = []
    const collect = (nodes: FileNode[]) => {
      for (const node of nodes) {
        if (node.kind === 'folder') {
          allFolderPaths.push(node.path)
          if (node.children) collect(node.children)
        }
      }
    }
    collect(hierarchicalTree)
    setCollapsedFolders(new Set(allFolderPaths))
  }

  const expandAllFolders = () => {
    setCollapsedFolders(new Set())
  }

  const startCreate = (type: 'file' | 'folder', parentPath: string = '') => {
    inlineEditCancelRef.current = false
    setCreatingItem({ type, parentPath })
    if (parentPath) {
      setCollapsedFolders(prev => {
        const next = new Set(prev)
        next.delete(parentPath)
        return next
      })
    }
  }

  const commitCreate = async (type: 'file' | 'folder', parentPath: string, rawName: string) => {
    const clean = rawName.replace(/\\/g, '/').replace(/^\/+|\/+$/g, '').trim()
    if (!clean || clean.includes('..')) {
      p.notify('Invalid name')
      return
    }
    const fullPath = parentPath ? `${parentPath}/${clean}` : clean

    if (type === 'folder') {
      const keepPath = `${fullPath}/.keep.json`
      if (p.currentProjectId) {
        try {
          await saveFile(p.currentProjectId, keepPath, '{"folder": true}')
          p.setTree(prev => prev.some(f => f.name === keepPath) ? prev : [...prev, { name: keepPath, kind: 'file', language: 'json' }])
        } catch (err) {
          p.notify(err instanceof Error ? err.message : `Could not create folder "${clean}"`)
          return
        }
      }
      setEmptyFolders(prev => new Set([...prev, fullPath]))
      setCollapsedFolders(prev => {
        const next = new Set(prev)
        next.delete(fullPath)
        if (parentPath) next.delete(parentPath)
        return next
      })
      p.notify(`Folder "${clean}" created`)
      return
    }

    const ext = fullPath.split('.').pop()?.toLowerCase()
    const hasExt = ext && ext !== fullPath
    const finalFilePath = hasExt ? fullPath : `${fullPath}.js`

    setProcessingPath(finalFilePath)
    try {
      p.addFile(finalFilePath)
      if (parentPath) {
        setCollapsedFolders(prev => {
          const next = new Set(prev)
          next.delete(parentPath)
          return next
        })
      }
    } finally {
      setProcessingPath(null)
    }
  }

  const executeDeleteFolder = async (folderPath: string) => {
    const filesInFolder = p.tree.filter(f => f.name === folderPath || f.name.startsWith(`${folderPath}/`))
    setProcessingPath(folderPath)
    try {
      for (const file of filesInFolder) {
        if (file.name === 'index.html') continue
        await p.deleteProjectFile(file.name)
      }
      setEmptyFolders(prev => {
        const next = new Set(prev)
        for (const f of next) {
          if (f === folderPath || f.startsWith(`${folderPath}/`)) next.delete(f)
        }
        return next
      })
      p.notify(`Deleted folder "${folderPath}"`)
    } catch (err: any) {
      p.notify(err?.message || 'Could not delete folder')
    } finally {
      setProcessingPath(null)
    }
  }

  const deleteFolder = (folderPath: string) => {
    const filesInFolder = p.tree.filter(f => f.name === folderPath || f.name.startsWith(`${folderPath}/`))
    const visibleFilesInFolder = filesInFolder.filter(f => !f.name.endsWith('/.keep.json') && f.name !== '.keep.json')
    const confirmMsg = visibleFilesInFolder.length > 0
      ? `Delete folder "${folderPath}" and all ${visibleFilesInFolder.length} file(s) inside it?`
      : `Delete empty folder "${folderPath}"?`
    setConfirmDialog({
      title: 'Delete Folder',
      message: confirmMsg,
      confirmLabel: 'Delete Folder',
      danger: true,
      onConfirm: () => executeDeleteFolder(folderPath),
    })
  }

  const renameFolder = async (oldFolderPath: string, newFolderName: string) => {
    const cleanName = newFolderName.replace(/\\/g, '/').replace(/^\/+|\/+$/g, '').trim()
    if (!cleanName || cleanName.includes('..') || cleanName.includes('/')) {
      p.notify('Please enter a valid folder name (no slashes or dots)')
      return
    }
    const parent = oldFolderPath.includes('/') ? oldFolderPath.slice(0, oldFolderPath.lastIndexOf('/')) : ''
    const newFolderPath = parent ? `${parent}/${cleanName}` : cleanName
    if (newFolderPath === oldFolderPath) return

    setProcessingPath(oldFolderPath)
    try {
      if (p.renameProjectFile) {
        await p.renameProjectFile(oldFolderPath, newFolderPath, true)
      }
      setEmptyFolders(prev => {
        const next = new Set(prev)
        if (next.has(oldFolderPath)) {
          next.delete(oldFolderPath)
          next.add(newFolderPath)
        }
        for (const f of Array.from(next)) {
          if (f.startsWith(`${oldFolderPath}/`)) {
            next.delete(f)
            next.add(`${newFolderPath}${f.slice(oldFolderPath.length)}`)
          }
        }
        return next
      })
      setCollapsedFolders(prev => {
        const next = new Set(prev)
        if (next.has(oldFolderPath)) {
          next.delete(oldFolderPath)
          next.add(newFolderPath)
        }
        return next
      })
      p.notify(`Renamed folder to "${newFolderPath}"`)
    } catch (err: any) {
      p.notify(err?.message || 'Could not rename folder')
    } finally {
      setProcessingPath(null)
    }
  }

  const moveFolder = async (oldFolderPath: string, targetParentFolderPath: string) => {
    const cleanTarget = targetParentFolderPath.replace(/\\/g, '/').replace(/^\/+|\/+$/g, '').trim()
    const folderName = oldFolderPath.split('/').pop() || oldFolderPath
    const newFolderPath = cleanTarget ? `${cleanTarget}/${folderName}` : folderName
    if (newFolderPath === oldFolderPath) return
    if (cleanTarget === oldFolderPath || cleanTarget.startsWith(`${oldFolderPath}/`)) {
      p.notify('Cannot move a folder into itself or its subfolder')
      return
    }
    setProcessingPath(oldFolderPath)
    try {
      if (p.renameProjectFile) {
        await p.renameProjectFile(oldFolderPath, newFolderPath, true)
      }
      setEmptyFolders(prev => {
        const next = new Set(prev)
        if (next.has(oldFolderPath)) {
          next.delete(oldFolderPath)
          next.add(newFolderPath)
        }
        for (const f of Array.from(next)) {
          if (f.startsWith(`${oldFolderPath}/`)) {
            next.delete(f)
            next.add(`${newFolderPath}${f.slice(oldFolderPath.length)}`)
          }
        }
        return next
      })
      setCollapsedFolders(prev => {
        const next = new Set(prev)
        if (next.has(oldFolderPath)) {
          next.delete(oldFolderPath)
          next.add(newFolderPath)
        }
        if (cleanTarget) next.delete(cleanTarget)
        return next
      })
      p.notify(`Moved folder to "${newFolderPath}/"`)
    } catch (err: any) {
      p.notify(err?.message || 'Could not move folder')
    } finally {
      setProcessingPath(null)
    }
  }

  const moveItem = async (sourcePath: string, targetFolderPath: string, kind: 'file' | 'folder') => {
    if (kind === 'folder') {
      await moveFolder(sourcePath, targetFolderPath)
      return
    }
    const cleanTarget = targetFolderPath.replace(/\\/g, '/').replace(/^\/+|\/+$/g, '').trim()
    if (sourcePath === 'index.html' && cleanTarget) {
      p.notify('index.html must remain in the project root directory')
      return
    }
    const fileName = sourcePath.split('/').pop() || sourcePath
    const newPath = cleanTarget ? `${cleanTarget}/${fileName}` : fileName
    if (newPath === sourcePath) return
    if (p.tree.some(f => f.name === newPath)) {
      p.notify(`File "${newPath}" already exists`)
      return
    }
    setProcessingPath(sourcePath)
    try {
      if (p.renameProjectFile) {
        await p.renameProjectFile(sourcePath, newPath)
        if (cleanTarget) {
          setCollapsedFolders(prev => {
            const next = new Set(prev)
            next.delete(cleanTarget)
            return next
          })
        }
        p.notify(`Moved "${fileName}" to ${cleanTarget ? `"${cleanTarget}/"` : 'root'}`)
      }
    } catch (err: any) {
      p.notify(err?.message || 'Could not move file')
    } finally {
      setProcessingPath(null)
    }
  }

  const downloadFile = async (filePath: string) => {
    try {
      let blob: Blob
      if (p.code[filePath] !== undefined) {
        blob = new Blob([p.code[filePath]], { type: 'text/plain;charset=utf-8' })
      } else if (p.currentProjectId) {
        const resp = await fetch(getFileRawUrl(p.currentProjectId, filePath), { credentials: 'include' })
        if (!resp.ok) throw new Error(`Could not download ${filePath}`)
        blob = await resp.blob()
      } else {
        blob = new Blob([''], { type: 'application/octet-stream' })
      }
      const url = URL.createObjectURL(blob)
      const a = document.createElement('a')
      a.href = url
      a.download = filePath.split('/').pop() || 'file'
      document.body.appendChild(a)
      a.click()
      document.body.removeChild(a)
      window.setTimeout(() => URL.revokeObjectURL(url), 1000)
      p.notify(`Downloaded ${filePath}`)
    } catch (err: any) {
      p.notify(err?.message || `Could not download ${filePath}`)
    }
  }

  const handleRefresh = async () => {
    if (isRefreshing) return
    setIsRefreshing(true)
    try {
      await p.onReloadFiles()
    } finally {
      setIsRefreshing(false)
    }
  }

  const triggerUpload = () => {
    document.getElementById('vsc-asset-file-input')?.click()
  }

  const handleContextMenu = (e: React.MouseEvent, node: FileNode | null) => {
    e.preventDefault()
    e.stopPropagation()
    const x = Math.max(8, Math.min(e.clientX, window.innerWidth - 220))
    const y = Math.max(8, Math.min(e.clientY, window.innerHeight - 270))
    setContextMenu({
      x,
      y,
      item: node ? { path: node.path, name: node.name, kind: node.kind } : null
    })
  }

  useEffect(() => {
    const handleGlobalClick = (e: MouseEvent) => {
      const target = e.target as HTMLElement | null
      if (
        target?.closest('.vsc-menu-container') ||
        target?.closest('.vsc-context-menu') ||
        target?.closest('.vsc-profile-menu-container') ||
        target?.closest('.bubble-telemetry-corner')
      ) {
        return
      }
      setContextMenu(null)
      setExplorerMenuOpen(false)
      setAiMenuOpen(false)
      setTopMenuOpen(false)
      setIdeProfileMenuOpen(null)
      setOpenTelemetryId(null)
    }
    const handleGlobalKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setContextMenu(null)
        setExplorerMenuOpen(false)
        setAiMenuOpen(false)
        setTopMenuOpen(false)
        setIdeProfileMenuOpen(null)
        setOpenTelemetryId(null)
        setCreatingItem(null)
        setRenamingItem(null)
        setMoveModalItem(null)
        setWaterfallModalOpen(false)
        setShowCoverModal(false)
        setChatLightboxUrl(null)
        if (!confirmBusyRef.current) setConfirmDialog(null)
      }
    }
    window.addEventListener('click', handleGlobalClick)
    window.addEventListener('keydown', handleGlobalKeyDown)
    return () => {
      window.removeEventListener('click', handleGlobalClick)
      window.removeEventListener('keydown', handleGlobalKeyDown)
    }
  }, [])

  const renderTreeNodes = (nodes: FileNode[]) => {
    return nodes.map(node => {
      if (node.kind === 'folder') {
        const isCollapsed = collapsedFolders.has(node.path)
        const isProcessing = processingPath === node.path
        const isRenaming = renamingItem?.path === node.path
        const childCount = (node.children?.length ?? 0)

        return (
          <div key={node.id} className="vsc-tree-folder-group">
            <div
              className={`vsc-tree-row vsc-folder-row ${isProcessing ? 'is-loading' : ''} ${dragOverTarget === node.path ? 'is-drag-over' : ''} ${draggedItem?.path === node.path ? 'is-dragging' : ''}`}
              style={{ paddingLeft: `${node.depth * 14 + 10}px` }}
              onClick={() => toggleFolder(node.path)}
              onContextMenu={e => handleContextMenu(e, node)}
              title={node.path}
              draggable
              onDragStart={e => {
                e.stopPropagation()
                setDraggedItem({ path: node.path, name: node.name, kind: 'folder' })
                e.dataTransfer.setData('text/plain', node.path)
                e.dataTransfer.effectAllowed = 'move'
              }}
              onDragEnd={() => {
                setDraggedItem(null)
                setDragOverTarget(null)
              }}
              onDragOver={e => {
                e.preventDefault()
                e.stopPropagation()
                e.dataTransfer.dropEffect = 'move'
                if (dragOverTarget !== node.path) setDragOverTarget(node.path)
              }}
              onDragLeave={e => {
                e.preventDefault()
                if (dragOverTarget === node.path) setDragOverTarget(null)
              }}
              onDrop={e => {
                e.preventDefault()
                e.stopPropagation()
                setDragOverTarget(null)
                if (draggedItem && draggedItem.path !== node.path) {
                  void moveItem(draggedItem.path, node.path, draggedItem.kind)
                }
              }}
            >
              <span className="tree-folder-chevron">
                {isCollapsed ? <ChevronRight size={13} /> : <ChevronDown size={13} />}
              </span>
              <span className="tree-folder-icon">
                {isCollapsed ? <Folder size={14} className="folder-icon" /> : <FolderOpen size={14} className="folder-icon-open" />}
              </span>

              {isRenaming ? (
                <input
                  className="vsc-inline-tree-input"
                  autoFocus
                  defaultValue={node.name}
                  onKeyDown={e => {
                    if (e.key === 'Enter') { inlineEditCancelRef.current = false; e.currentTarget.blur() }
                    else if (e.key === 'Escape') { inlineEditCancelRef.current = true; setRenamingItem(null) }
                  }}
                  onBlur={e => {
                    if (inlineEditCancelRef.current) { inlineEditCancelRef.current = false; setRenamingItem(null); return }
                    const val = e.currentTarget.value.trim()
                    setRenamingItem(null)
                    if (val && val !== node.name) {
                      void renameFolder(node.path, val)
                    }
                  }}
                  onClick={e => e.stopPropagation()}
                />
              ) : (
                <span className="tree-file-name folder-name">
                  {node.name}
                  {childCount > 0 && <span className="tree-child-count">{childCount}</span>}
                </span>
              )}

              {isProcessing ? (
                <Loader2 size={12} className="animate-spin text-muted" />
              ) : (
                <div className="tree-row-actions">
                  <button
                    className="tree-row-action-btn"
                    title="New File Inside Folder"
                    onClick={e => {
                      e.stopPropagation()
                      startCreate('file', node.path)
                    }}
                  >
                    <FilePlus size={12} />
                  </button>
                  <button
                    className="tree-row-action-btn"
                    title="New Folder Inside Folder"
                    onClick={e => {
                      e.stopPropagation()
                      startCreate('folder', node.path)
                    }}
                  >
                    <FolderPlus size={12} />
                  </button>
                  <button
                    className="tree-row-action-btn danger"
                    title="Delete Folder"
                    onClick={e => {
                      e.stopPropagation()
                      void deleteFolder(node.path)
                    }}
                  >
                    <Trash2 size={12} />
                  </button>
                </div>
              )}
            </div>

            {/* Inline creation inside this folder */}
            {!isCollapsed && creatingItem?.parentPath === node.path && (
              <div
                className="vsc-tree-row vsc-inline-create-row"
                style={{ paddingLeft: `${(node.depth + 1) * 14 + 10}px` }}
              >
                <span className="tree-file-icon">
                  {creatingItem.type === 'file' ? <FileCode2 size={13} className="text-accent" /> : <FolderPlus size={13} className="text-folder" />}
                </span>
                <input
                  className="vsc-inline-tree-input"
                  autoFocus
                  placeholder={creatingItem.type === 'file' ? 'filename.js' : 'folder-name'}
                  onKeyDown={e => {
                    if (e.key === 'Enter') { inlineEditCancelRef.current = false; e.currentTarget.blur() }
                    else if (e.key === 'Escape') { inlineEditCancelRef.current = true; setCreatingItem(null) }
                  }}
                  onBlur={e => {
                    if (inlineEditCancelRef.current) { inlineEditCancelRef.current = false; setCreatingItem(null); return }
                    const val = e.currentTarget.value.trim()
                    const type = creatingItem.type
                    const parent = creatingItem.parentPath
                    setCreatingItem(null)
                    if (val) void commitCreate(type, parent, val)
                  }}
                  onClick={e => e.stopPropagation()}
                />
              </div>
            )}

            {/* Child nodes */}
            {!isCollapsed && node.children && (
              <div className="vsc-folder-children">
                {renderTreeNodes(node.children)}
              </div>
            )}
          </div>
        )
      }

      // File Node
      const isProcessing = processingPath === node.path
      const isRenaming = renamingItem?.path === node.path
      const isActive = p.activeFile === node.path

      return (
        <div
          key={node.id}
          className={`vsc-tree-row ${isActive ? 'active' : ''} ${isProcessing ? 'is-loading' : ''} ${draggedItem?.path === node.path ? 'is-dragging' : ''}`}
          style={{ paddingLeft: `${node.depth * 14 + 10}px` }}
          onClick={() => openFileTab(node.path)}
          onContextMenu={e => handleContextMenu(e, node)}
          title={node.path}
          draggable={node.path !== 'index.html'}
          onDragStart={e => {
            e.stopPropagation()
            setDraggedItem({ path: node.path, name: node.name, kind: 'file' })
            e.dataTransfer.setData('text/plain', node.path)
            e.dataTransfer.effectAllowed = 'move'
          }}
          onDragEnd={() => {
            setDraggedItem(null)
            setDragOverTarget(null)
          }}
        >
          <span className="tree-file-icon">
            <FileIcon name={node.name} />
          </span>

          {isRenaming ? (
            <input
              className="vsc-inline-tree-input"
              autoFocus
              defaultValue={node.name}
              onKeyDown={e => {
                if (e.key === 'Enter') { inlineEditCancelRef.current = false; e.currentTarget.blur() }
                else if (e.key === 'Escape') { inlineEditCancelRef.current = true; setRenamingItem(null) }
              }}
              onBlur={e => {
                if (inlineEditCancelRef.current) { inlineEditCancelRef.current = false; setRenamingItem(null); return }
                const val = e.currentTarget.value.trim()
                setRenamingItem(null)
                if (val && val !== node.name && p.renameProjectFile) {
                  const parent = node.path.includes('/') ? node.path.slice(0, node.path.lastIndexOf('/')) : ''
                  const newFilePath = parent ? `${parent}/${val}` : val
                  setProcessingPath(node.path)
                  Promise.resolve(p.renameProjectFile(node.path, newFilePath)).catch(() => {}).finally(() => setProcessingPath(null))
                }
              }}
              onClick={e => e.stopPropagation()}
            />
          ) : (
            <span className="tree-file-name">{node.name}</span>
          )}

          {isProcessing ? (
            <Loader2 size={12} className="animate-spin text-muted" />
          ) : (
            <div className="tree-row-actions">
              {node.path !== 'index.html' && (
                <button
                  className="tree-row-action-btn"
                  title={`Rename ${node.name}`}
                  onClick={e => {
                    e.stopPropagation()
                    setRenamingItem({ path: node.path, name: node.name, kind: 'file' })
                  }}
                >
                  <Pencil size={11} />
                </button>
              )}
              {node.path !== 'index.html' && (
                <button
                  className="tree-row-action-btn danger"
                  title={`Delete ${node.name}`}
                  onClick={e => {
                    e.stopPropagation()
                    setConfirmDialog({
                      title: `Delete ${node.name}?`,
                      message: `Permanently delete "${node.path}" from this project?`,
                      confirmLabel: 'Delete File',
                      danger: true,
                      onConfirm: async () => {
                        setProcessingPath(node.path)
                        try { await p.deleteProjectFile(node.path) } finally { setProcessingPath(null) }
                      },
                    })
                  }}
                >
                  <Trash2 size={11} />
                </button>
              )}
            </div>
          )}
        </div>
      )
    })
  }

  // Drag resizers
  const startDrag = (kind: 'left' | 'ai' | 'preview' | 'bottom', e: React.MouseEvent) => {
    e.preventDefault()
    dragCleanupRef.current?.()
    setDragging(true)
    const move = (event: MouseEvent) => {
      if (kind === 'left') {
        setLeftWidth(Math.max(180, Math.min(420, event.clientX - 48)))
      } else if (kind === 'ai') {
        const maxWidth = Math.max(450, window.innerWidth - (p.sidebarOpen ? leftWidth + 48 : 48) - 160)
        setAiPanelWidth(Math.max(240, Math.min(maxWidth, window.innerWidth - event.clientX)))
      } else if (kind === 'preview') {
        const editorAreaWidth = Math.max(120, window.innerWidth - (p.sidebarOpen ? leftWidth + 48 : 48) - (aiChatOpen ? aiPanelWidth : 0))
        const pct = Math.max(25, Math.min(75, ((event.clientX - (p.sidebarOpen ? leftWidth + 48 : 48)) / editorAreaWidth) * 100))
        setPreviewWidth(100 - pct)
      } else if (kind === 'bottom') {
        setBottomHeight(Math.max(120, Math.min(window.innerHeight - 150, window.innerHeight - event.clientY)))
      }
    }
    const up = () => {
      setDragging(false)
      window.removeEventListener('mousemove', move)
      window.removeEventListener('mouseup', up)
      window.removeEventListener('blur', up)
      dragCleanupRef.current = null
    }
    dragCleanupRef.current = up
    window.addEventListener('mousemove', move)
    window.addEventListener('mouseup', up)
    window.addEventListener('blur', up)
  }

  // Format document action (reads live propsRef so Shift+Alt+F never captures a stale file!)
  const formatDocument = async () => {
    const cur = propsRef.current
    const value = editorRef.current?.getValue() ?? ''
    if (cur.activeFile.toLowerCase().endsWith('.json')) {
      try {
        cur.handleEditor(JSON.stringify(JSON.parse(value), null, 2))
        cur.notify('JSON formatted')
      } catch {
        cur.notify('JSON syntax error: cannot format')
      }
      return
    }
    const formatter = editorRef.current?.getAction('editor.action.formatDocument')
    if (formatter) {
      try {
        await formatter.run()
        cur.notify('Document formatted')
      } catch {
        cur.notify('Formatting completed')
      }
    } else {
      cur.notify('Formatting completed')
    }
  }
  const formatDocumentRef = useRef(formatDocument)
  formatDocumentRef.current = formatDocument

  // Interactive Terminal Command Execution
  const handleTerminalSubmit = (e: React.FormEvent) => {
    e.preventDefault()
    const raw = termInput.trim()
    if (!raw) return

    const time = new Date().toLocaleTimeString()
    const newLogs: TerminalLogEntry[] = [
      ...termHistory,
      { id: nextTermId('in'), type: 'input', text: `yulya-shell:~$ ${raw}`, time }
    ]

    setHistoryCmds(prev => [raw, ...prev])
    setHistoryIdx(-1)
    setTermInput('')

    const cmd = raw.toLowerCase()
    if (cmd === 'clear' || cmd === 'cls') {
      setTermHistory([])
      return
    }

    if (cmd === 'help') {
      newLogs.push({
        id: nextTermId('out'),
        type: 'output',
        text: 'Commands:\n  help        Display help\n  clear       Clear screen\n  ls          List project files\n  status      Display project status\n  reload      Refresh game preview\n  <js code>   Evaluate any JavaScript expression',
        time
      })
    } else if (cmd === 'ls' || cmd === 'dir') {
      const fileList = p.tree.map(f => `  ${f.name} (${f.language || 'asset'})`).join('\n')
      newLogs.push({
        id: nextTermId('out'),
        type: 'output',
        text: fileList ? `Project Files (${p.tree.length}):\n${fileList}` : 'No files in project.',
        time
      })
    } else if (cmd === 'status') {
      newLogs.push({
        id: nextTermId('out'),
        type: 'output',
        text: `Project: ${p.currentGame?.title} (${p.currentGame?.id})\nVisibility: ${p.currentGame?.visibility}\nActive File: ${p.activeFile}`,
        time
      })
    } else if (cmd === 'reload') {
      p.setPreviewKey(k => k + 1)
      newLogs.push({
        id: nextTermId('out'),
        type: 'output',
        text: 'Preview reloaded.',
        time
      })
    } else {
      // Evaluate strictly inside the sandboxed preview iframe, NEVER in the parent IDE window (SEC-09)
      if (!previewIframeRef.current?.contentWindow) {
        newLogs.push({
          id: nextTermId('err'),
          type: 'error',
          text: 'Preview panel must be open to evaluate JavaScript inside the sandbox.',
          time
        })
      } else {
        postToPreview({ type: 'yulya:eval-code', evalId: nextTermId('eval'), code: raw })
      }
    }

    setTermHistory(newLogs)
  }

  // Search in files results (capped at 200 to prevent browser freezes on broad single-char queries)
  const searchResultsData = useMemo(() => {
    if (!searchQuery.trim()) return { items: [] as Array<{ file: string; line: number; text: string }>, truncated: false }
    const q = searchQuery.toLowerCase()
    const items: Array<{ file: string; line: number; text: string }> = []
    let truncated = false
    for (const [file, content] of Object.entries(p.code)) {
      const lines = content.split('\n')
      for (let idx = 0; idx < lines.length; idx++) {
        if (lines[idx].toLowerCase().includes(q)) {
          if (items.length >= 200) {
            truncated = true
            break
          }
          items.push({ file, line: idx + 1, text: lines[idx].trim() })
        }
      }
      if (truncated) break
    }
    return { items, truncated }
  }, [searchQuery, p.code])
  const searchResults = searchResultsData.items

  // Media assets filter (matches all backend BINARY_ASSET_EXTENSIONS)
  const assetFiles = useMemo(() => {
    return p.tree.filter(f => /\.(png|jpe?g|webp|gif|svg|ico|mp3|wav|ogg|m4a|mp4|webm|woff2?|ttf|otf|glb|gltf)$/i.test(f.name))
  }, [p.tree])

  const visibleFileCount = useMemo(() => {
    return p.tree.filter(f => !f.name.endsWith('/.keep.json') && f.name !== '.keep.json').length
  }, [p.tree])

  // Open a file into editor tabs (optionally jumping to a specific line in Monaco)
  const openFileTab = (fileName: string, jumpLine?: number) => {
    if (jumpLine && jumpLine > 0) {
      pendingJumpLineRef.current = { file: fileName, line: jumpLine }
      if (fileName === p.activeFile && editorRef.current) {
        try {
          editorRef.current.revealLineInCenter(jumpLine)
          editorRef.current.setPosition({ lineNumber: jumpLine, column: 1 })
          editorRef.current.focus()
          pendingJumpLineRef.current = null
        } catch {}
      }
    }
    p.setActiveFile(fileName)
    p.setOpenFiles(prev => (prev.includes(fileName) ? prev : [...prev, fileName]))
    setMobileTab('code')
  }

  // Run fast local diagnostics and print summary into the integrated terminal
  const runQuickDiagnostics = () => {
    const issues: string[] = []
    const allPaths = new Set(p.tree.map((f) => f.name))
    if (!allPaths.has('index.html')) issues.push('[ERROR] Missing root index.html entrypoint.')
    for (const [fPath, content] of Object.entries(p.code)) {
      if (fPath.toLowerCase().endsWith('.json')) {
        try { JSON.parse(content) } catch (err: any) { issues.push(`[ERROR] ${fPath}: Invalid JSON (${err?.message || 'parse error'})`) }
      }
      if (fPath.toLowerCase().endsWith('.html')) {
        const opens = (content.match(/<script\b/gi) || []).length
        const closes = (content.match(/<\/script>/gi) || []).length
        if (opens !== closes) issues.push(`[ERROR] ${fPath}: Mismatched <script> tags (${opens} open vs ${closes} closed)`)
      }
    }
    const time = new Date().toLocaleTimeString()
    setTermHistory((prev) => [
      ...prev,
      {
        id: `diag-${Date.now()}`,
        type: issues.length > 0 ? 'error' : 'output',
        text: issues.length > 0
          ? `Project Diagnostics (${issues.length} issue${issues.length === 1 ? '' : 's'}):\n${issues.join('\n')}`
          : `Project Diagnostics: Clean! Checked ${Object.keys(p.code).length} code file(s) with 0 errors.`,
        time,
      },
    ])
    p.setTerminalOpen(true)
    p.notify(issues.length > 0 ? `Diagnostics found ${issues.length} issue(s)` : 'Project diagnostics passed with 0 errors')
  }

  // Inspect connected AI providers, live models & specialist sub-agents in Terminal
  const inspectProvidersAndAgents = async () => {
    try {
      const data = await api<{
        providers: Array<{ id: string; display_name: string; status: string; connected: boolean }>
        available_models?: Array<{ provider: string; id: string }>
        specialists?: Array<{ agent_id: string; default_provider: string; default_model: string; available: boolean }>
      }>('/api/ai/agents')
      const summary = (data.providers || [])
        .map((pr) => {
          const count = (data.available_models || []).filter((m) => m.provider === pr.id).length
          return `  • ${pr.display_name} [${pr.id}]: ${pr.connected ? `CONNECTED (${count} live models)` : pr.status === 'planned' ? 'Extensible BYOK slot (planned)' : 'Not connected'}`
        })
        .join('\n')
      const specLines = (data.specialists || [])
        .map((s) => `  • ${s.agent_id}: ${s.available ? `${s.default_provider}:${s.default_model}` : 'unavailable'}`)
        .join('\n')
      setTermHistory((prev) => [
        ...prev,
        {
          id: `prov-${Date.now()}`,
          type: 'output',
          text: `AI Providers & Agent Orchestration Registry:\n${summary}\nSpecialists:\n${specLines || '  architect · gameplay_engineer · shader_graphics · ui_ux_designer · qa_debugger'}`,
          time: new Date().toLocaleTimeString(),
        },
      ])
      p.setTerminalOpen(true)
      p.notify('Listed connected AI providers & specialist agents in Terminal')
    } catch (err: any) {
      p.notify(err?.message || 'Could not inspect AI providers')
    }
  }

  // Close an editor tab (pure state updater — compute next active file outside setOpenFiles)
  const closeFileTab = (e: React.MouseEvent, fileName: string) => {
    e.stopPropagation()
    const next = p.openFiles.filter(f => f !== fileName)
    p.setOpenFiles(next)
    if (p.activeFile === fileName) {
      const idx = p.openFiles.indexOf(fileName)
      const nextActive = next[Math.max(0, idx - 1)] || next[0] || ''
      p.setActiveFile(nextActive)
    }
  }

  return (
    <div className={`vscode-ide ${dragging ? 'is-resizing' : ''}`} data-mobile-tab={mobileTab}>
      <input
        ref={chatImageInputRef}
        type="file"
        accept="image/png,image/jpeg,image/webp,image/gif"
        multiple
        style={{ display: 'none' }}
        onChange={(e) => {
          if (e.target.files?.length) void attachChatImageBlobs(e.target.files)
          e.target.value = ''
        }}
      />
      {/* Top Navbar */}
      <header className="vsc-topbar">
        <div className="vsc-brand-group">
          <button className="vsc-brand" onClick={() => p.setPage('home')} title="Yulya Studio Home">
            <span className="brand-mark">✳</span>
            <span className="brand-title">yulya</span>
            <span className="brand-sub">studio</span>
          </button>
          <div className="vsc-breadcrumb">
            <button className="vsc-crumb-btn" onClick={() => p.setPage('profile')}>My Games</button>
            <ChevronRight size={13} className="crumb-arrow" />
            <span className="crumb-project">{title.toLowerCase().replace(/\s/g, '-')}</span>
          </div>
        </div>

        <div className="vsc-top-actions">
          {/* Toggle Live Game Preview */}
          <button
            className={`vsc-action-btn ${previewOpen ? 'active' : ''}`}
            title={previewOpen ? 'Hide Game Preview' : 'Show Game Preview'}
            onClick={() => setPreviewOpen(!previewOpen)}
          >
            {previewOpen ? <EyeOff size={14} /> : <Eye size={14} />}
            <span>Preview</span>
          </button>

          {/* Toggle Vertical Copilot Chat Panel */}
          <button
            className={`vsc-action-btn ${aiChatOpen ? 'active' : ''}`}
            title={aiChatOpen ? 'Hide AI Copilot' : 'Show AI Copilot'}
            onClick={() => setAiChatOpen(!aiChatOpen)}
          >
            <Sparkles size={14} />
            <span>Copilot</span>
          </button>

          {/* Publish / Private Button */}
          <button
            className={`vsc-btn ${p.currentGame?.visibility === 'public' ? 'vsc-btn-secondary' : 'vsc-btn-primary'}`}
            onClick={p.toggleVisibility}
            title={p.currentGame?.visibility === 'public' ? 'Make game private' : 'Publish game to arcade'}
          >
            <Rocket size={13} />
            <span>{p.currentGame?.visibility === 'public' ? 'Private' : 'Publish'}</span>
          </button>

          {/* 3-dots top menu */}
          <div className="vsc-menu-container">
            <button
              className="vsc-action-btn icon-only"
              title="More actions"
              onClick={e => {
                e.stopPropagation()
                setTopMenuOpen(prev => !prev)
              }}
            >
              <MoreHorizontal size={15} />
            </button>
            {topMenuOpen && (
              <div className="vsc-dropdown-menu right-aligned" onClick={e => e.stopPropagation()}>
                <button onClick={() => { p.shareLink(); setTopMenuOpen(false) }}>
                  <Copy size={13} />
                  <span>Copy Game Link</span>
                </button>
                <button onClick={() => { p.setModal('api-key'); setTopMenuOpen(false) }}>
                  <Settings2 size={13} />
                  <span>Configure AI Keys (Gemini, Claude &amp; OpenAI)</span>
                </button>
                <button onClick={() => { void formatDocument(); setTopMenuOpen(false) }}>
                  <Braces size={13} />
                  <span>Format Active File</span>
                </button>
                {p.onDownloadZip && (
                  <button onClick={() => { p.onDownloadZip?.(); setTopMenuOpen(false) }}>
                    <Download size={13} />
                    <span>Export Game (.zip)</span>
                  </button>
                )}
                <button onClick={() => { p.onReloadFiles(); setTopMenuOpen(false) }}>
                  <RefreshCw size={13} />
                  <span>Reload Project Files</span>
                </button>
                <button onClick={() => { p.setPage('docs'); setTopMenuOpen(false) }}>
                  <BookOpen size={13} />
                  <span>Documentation & Guides</span>
                </button>
                <button onClick={() => { p.notify('Shortcuts: Ctrl/Cmd+S saves; Enter sends to AI; Shift+Enter adds line.'); setTopMenuOpen(false) }}>
                  <CircleHelp size={13} />
                  <span>Editor Help & Shortcuts</span>
                </button>
              </div>
            )}
          </div>

          {/* Profile Avatar */}
          <div className="vsc-profile-menu-container">
            <button
              type="button"
              className="vsc-profile-badge"
              onClick={() => setIdeProfileMenuOpen(prev => prev === 'top' ? null : 'top')}
              title={`Logged in as ${p.user?.username || 'Creator'} (Click for menu)`}
              aria-expanded={ideProfileMenuOpen === 'top'}
            >
              {p.user?.avatar && !avatarBroken ? (
                <img src={p.user.avatar} alt={p.user?.username || 'Profile'} className="vsc-avatar-img" referrerPolicy="no-referrer" onError={() => setAvatarBroken(true)} />
              ) : (
                p.user?.username?.[0]?.toUpperCase() ?? 'Y'
              )}
            </button>
            {ideProfileMenuOpen === 'top' && (
              <IdeProfileMenu
                user={p.user}
                align="top"
                onClose={() => setIdeProfileMenuOpen(null)}
                onGoProfile={() => p.setPage('profile')}
                onOpenSettings={() => p.setModal('api-key')}
                onOpenArcade={() => window.open('/arcade', '_blank', 'noopener,noreferrer')}
                onOpenDocs={() => p.setPage('docs')}
                onDownloadZip={p.onDownloadZip}
                onNotify={p.notify}
              />
            )}
          </div>
        </div>
      </header>

      {/* Responsive Tablet / Mobile Workspace Switcher (visible <= 960px) */}
      <nav className="vsc-mobile-tabs" aria-label="Workspace View">
        <button
          type="button"
          className={`vsc-mobile-tab-btn ${mobileTab === 'files' ? 'active' : ''}`}
          onClick={() => { setMobileTab('files'); p.setSidebarOpen(true) }}
        >
          <Files size={14} />
          <span>Files</span>
        </button>
        <button
          type="button"
          className={`vsc-mobile-tab-btn ${mobileTab === 'code' ? 'active' : ''}`}
          onClick={() => setMobileTab('code')}
        >
          <Code2 size={14} />
          <span>Code</span>
        </button>
        <button
          type="button"
          className={`vsc-mobile-tab-btn ${mobileTab === 'preview' ? 'active' : ''}`}
          onClick={() => { setMobileTab('preview'); setPreviewOpen(true) }}
        >
          <Eye size={14} />
          <span>Preview</span>
        </button>
        <button
          type="button"
          className={`vsc-mobile-tab-btn ${mobileTab === 'chat' ? 'active' : ''}`}
          onClick={() => { setMobileTab('chat'); setAiChatOpen(true) }}
        >
          <Sparkles size={14} />
          <span>AI Chat</span>
        </button>
      </nav>

      {/* Main Studio Workspace */}
      <div className="vsc-body">
        {/* VS Code Left Activity Bar */}
        <aside className="vsc-activity-bar">
          <div className="activity-top">
            <button
              className={`activity-icon-btn ${activityTab === 'explorer' && p.sidebarOpen ? 'active' : ''}`}
              title="Explorer (Files)"
              onClick={() => {
                if (activityTab === 'explorer' && p.sidebarOpen) p.setSidebarOpen(false)
                else { setActivityTab('explorer'); p.setSidebarOpen(true) }
              }}
            >
              <Files size={19} />
            </button>
            <button
              className={`activity-icon-btn ${activityTab === 'search' && p.sidebarOpen ? 'active' : ''}`}
              title="Search in Files"
              onClick={() => {
                if (activityTab === 'search' && p.sidebarOpen) p.setSidebarOpen(false)
                else { setActivityTab('search'); p.setSidebarOpen(true) }
              }}
            >
              <Search size={19} />
            </button>
            <button
              className={`activity-icon-btn ${activityTab === 'assets' && p.sidebarOpen ? 'active' : ''}`}
              title="Game Assets (Images, Sounds, Fonts)"
              onClick={() => {
                if (activityTab === 'assets' && p.sidebarOpen) p.setSidebarOpen(false)
                else { setActivityTab('assets'); p.setSidebarOpen(true) }
              }}
            >
              <ImageIcon size={19} />
            </button>
            <button
              className={`activity-icon-btn ${aiChatOpen ? 'active' : ''}`}
              title="Copilot Chat"
              onClick={() => setAiChatOpen(!aiChatOpen)}
            >
              <Sparkles size={19} />
            </button>
            <button
              className={`activity-icon-btn ${p.terminalOpen ? 'active' : ''}`}
              title="Terminal Console"
              onClick={() => p.setTerminalOpen(!p.terminalOpen)}
            >
              <Terminal size={19} />
            </button>
          </div>

          <div className="activity-bottom">
            <button
              className="activity-icon-btn"
              title="AI API Keys (Gemini, Claude & OpenAI)"
              onClick={() => p.setModal('api-key')}
            >
              <Settings2 size={18} />
            </button>
            <div className="vsc-profile-menu-container">
              <button
                type="button"
                className="activity-avatar-btn"
                title="Profile & Options"
                onClick={() => setIdeProfileMenuOpen(prev => prev === 'bottom' ? null : 'bottom')}
                aria-expanded={ideProfileMenuOpen === 'bottom'}
              >
                {p.user?.avatar && !avatarBroken ? (
                  <img src={p.user.avatar} alt={p.user?.username || 'Profile'} className="vsc-avatar-img" referrerPolicy="no-referrer" onError={() => setAvatarBroken(true)} />
                ) : (
                  p.user?.username?.[0]?.toUpperCase() ?? 'Y'
                )}
              </button>
              {ideProfileMenuOpen === 'bottom' && (
                <IdeProfileMenu
                  user={p.user}
                  align="bottom"
                  onClose={() => setIdeProfileMenuOpen(null)}
                  onGoProfile={() => p.setPage('profile')}
                  onOpenSettings={() => p.setModal('api-key')}
                  onOpenArcade={() => window.open('/arcade', '_blank', 'noopener,noreferrer')}
                  onOpenDocs={() => p.setPage('docs')}
                  onDownloadZip={p.onDownloadZip}
                  onNotify={p.notify}
                />
              )}
            </div>
          </div>
        </aside>

        {/* VS Code Left Sidebar (Explorer, Search, Assets) */}
        {p.sidebarOpen && (
          <aside className="vsc-sidebar" style={{ width: leftWidth }}>
            {activityTab === 'explorer' && (
              <div className="sidebar-view">
                <div className="sidebar-header">
                  <span className="sidebar-title">EXPLORER</span>
                  <div className="sidebar-tools">
                    <button
                      className="vsc-tool-btn"
                      title="New File (Root)"
                      onClick={() => startCreate('file', '')}
                    >
                      <FilePlus size={14} />
                    </button>
                    <button
                      className="vsc-tool-btn"
                      title="New Folder (Root)"
                      onClick={() => startCreate('folder', '')}
                    >
                      <FolderPlus size={14} />
                    </button>
                    <button
                      className="vsc-tool-btn"
                      title="Upload Game Asset (PNG, JPG, Audio, Fonts)"
                      onClick={triggerUpload}
                    >
                      <Upload size={14} />
                    </button>
                    <input
                      id="vsc-asset-file-input"
                      type="file"
                      accept=".png,.jpg,.jpeg,.webp,.gif,.svg,.ico,.mp3,.wav,.ogg,.m4a,.mp4,.webm,.woff,.woff2,.ttf,.otf,.glb,.gltf"
                      hidden
                      onChange={e => {
                        const file = e.target.files?.[0]
                        if (file) {
                          setIsUploading(true)
                          Promise.resolve(p.uploadProjectAsset(file)).finally(() => setIsUploading(false))
                        }
                        e.currentTarget.value = ''
                      }}
                    />
                    <button
                      className={`vsc-tool-btn ${isRefreshing ? 'is-spinning' : ''}`}
                      title="Refresh Project Files"
                      onClick={handleRefresh}
                      disabled={isRefreshing}
                    >
                      <RefreshCw size={13} className={isRefreshing ? 'animate-spin' : ''} />
                    </button>
                    <button
                      className="vsc-tool-btn"
                      title="Collapse All Folders"
                      onClick={collapseAllFolders}
                    >
                      <FolderMinus size={14} />
                    </button>
                    {/* Explorer 3-dots Menu */}
                    <div className="vsc-menu-container">
                      <button
                        className="vsc-tool-btn"
                        title="More Explorer Options"
                        onClick={e => {
                          e.stopPropagation()
                          setExplorerMenuOpen(prev => !prev)
                        }}
                      >
                        <MoreHorizontal size={14} />
                      </button>
                      {explorerMenuOpen && (
                        <div className="vsc-dropdown-menu" onClick={e => e.stopPropagation()}>
                          <button onClick={() => { setExplorerMenuOpen(false); startCreate('file', '') }}>
                            <FilePlus size={13} />
                            <span>New File…</span>
                          </button>
                          <button onClick={() => { setExplorerMenuOpen(false); startCreate('folder', '') }}>
                            <FolderPlus size={13} />
                            <span>New Folder…</span>
                          </button>
                          <button onClick={() => { setExplorerMenuOpen(false); triggerUpload() }}>
                            <Upload size={13} />
                            <span>Upload Asset…</span>
                          </button>
                          <button onClick={() => { setExplorerMenuOpen(false); void handleRefresh() }}>
                            <RefreshCw size={13} />
                            <span>Refresh Explorer</span>
                          </button>
                          <button onClick={() => { setExplorerMenuOpen(false); collapseAllFolders() }}>
                            <FolderMinus size={13} />
                            <span>Collapse All Folders</span>
                          </button>
                          <button onClick={() => { setExplorerMenuOpen(false); expandAllFolders() }}>
                            <FolderOpen size={13} />
                            <span>Expand All Folders</span>
                          </button>
                        </div>
                      )}
                    </div>
                  </div>
                </div>

                {/* Progress bar during refresh/scan */}
                {isRefreshing && <div className="vsc-explorer-progress-bar" />}

                {/* Project Header Row */}
                <div
                  className="vsc-project-header"
                  onContextMenu={e => handleContextMenu(e, null)}
                >
                  <ChevronDown size={14} />
                  <Folder size={14} className="folder-icon" />
                  <span className="project-name-label">
                    {p.currentGame?.id?.toUpperCase() ?? 'PROJECT'}
                  </span>
                  {isRefreshing ? (
                    <span className="vsc-scan-indicator">
                      <Loader2 size={10} className="animate-spin" />
                      <span>Scanning…</span>
                    </span>
                  ) : isUploading ? (
                    <span className="vsc-scan-indicator">
                      <Loader2 size={10} className="animate-spin" />
                      <span>Uploading…</span>
                    </span>
                  ) : (
                    <span className="vsc-file-count-badge">
                      {visibleFileCount} {visibleFileCount === 1 ? 'file' : 'files'}
                    </span>
                  )}
                </div>

                {/* File Tree View with Hierarchy and Right-Click support */}
                <div
                  className={`vsc-file-tree ${dragOverTarget === '__root__' ? 'is-root-drag-over' : ''}`}
                  onContextMenu={e => handleContextMenu(e, null)}
                  onDragOver={e => {
                    e.preventDefault()
                    e.dataTransfer.dropEffect = 'move'
                    if (dragOverTarget !== '__root__') setDragOverTarget('__root__')
                  }}
                  onDragLeave={e => {
                    if (e.currentTarget === e.target) setDragOverTarget(null)
                  }}
                  onDrop={e => {
                    e.preventDefault()
                    setDragOverTarget(null)
                    if (draggedItem) {
                      void moveItem(draggedItem.path, '', draggedItem.kind)
                    }
                  }}
                >
                  {/* Root inline creation row */}
                  {creatingItem && creatingItem.parentPath === '' && (
                    <div className="vsc-tree-row vsc-inline-create-row" style={{ paddingLeft: '10px' }}>
                      <span className="tree-file-icon">
                        {creatingItem.type === 'file' ? <FileCode2 size={13} className="text-accent" /> : <FolderPlus size={13} className="text-folder" />}
                      </span>
                      <input
                        className="vsc-inline-tree-input"
                        autoFocus
                        placeholder={creatingItem.type === 'file' ? 'filename.js' : 'folder-name'}
                        onKeyDown={e => {
                          if (e.key === 'Enter') { inlineEditCancelRef.current = false; e.currentTarget.blur() }
                          else if (e.key === 'Escape') { inlineEditCancelRef.current = true; setCreatingItem(null) }
                        }}
                        onBlur={e => {
                          if (inlineEditCancelRef.current) { inlineEditCancelRef.current = false; setCreatingItem(null); return }
                          const val = e.currentTarget.value.trim()
                          const type = creatingItem.type
                          setCreatingItem(null)
                          if (val) void commitCreate(type, '', val)
                        }}
                        onClick={e => e.stopPropagation()}
                      />
                    </div>
                  )}

                  {/* Render Hierarchical Tree */}
                  {renderTreeNodes(hierarchicalTree)}

                  {!p.tree.length && !creatingItem && (
                    <div className="vsc-empty-tree">
                      <Folder size={16} />
                      <span>Loading project files…</span>
                    </div>
                  )}
                </div>


              </div>
            )}

            {activityTab === 'search' && (
              <div className="sidebar-view">
                <div className="sidebar-header">
                  <span className="sidebar-title">SEARCH IN FILES</span>
                </div>
                <div className="vsc-search-box">
                  <Search size={14} className="search-icon" />
                  <input
                    type="text"
                    placeholder="Search in project…"
                    value={searchQuery}
                    onChange={e => setSearchQuery(e.target.value)}
                    autoFocus
                  />
                  {searchQuery && (
                    <button className="clear-search-btn" onClick={() => setSearchQuery('')}>
                      <X size={12} />
                    </button>
                  )}
                </div>
                <div className="vsc-search-results">
                  {searchResults.map((res, i) => (
                    <div
                      key={i}
                      className="search-result-item"
                      onClick={() => openFileTab(res.file, res.line)}
                    >
                      <div className="result-file">
                        <FileIcon name={res.file} />
                        <span>{res.file}:{res.line}</span>
                      </div>
                      <div className="result-snippet">{res.text}</div>
                    </div>
                  ))}
                  {searchResultsData.truncated && (
                    <div className="search-prompt">Showing first 200 matches — refine your search query.</div>
                  )}
                  {searchQuery && !searchResults.length && (
                    <div className="no-results">No matching text found.</div>
                  )}
                  {!searchQuery && (
                    <div className="search-prompt">Type any word or code snippet to search across all project files.</div>
                  )}
                </div>
              </div>
            )}

            {activityTab === 'assets' && (
              <div className="sidebar-view">
                <div className="sidebar-header">
                  <span className="sidebar-title">GAME ASSETS</span>
                  <button
                    className="vsc-tool-btn"
                    title="Upload Media Asset"
                    onClick={() => document.getElementById('vsc-asset-file-input-2')?.click()}
                  >
                    <Upload size={14} />
                  </button>
                  <input
                    id="vsc-asset-file-input-2"
                    type="file"
                    accept=".png,.jpg,.jpeg,.webp,.gif,.svg,.ico,.mp3,.wav,.ogg,.m4a,.mp4,.webm,.woff,.woff2,.ttf,.otf,.glb,.gltf"
                    hidden
                    onChange={e => {
                      const file = e.target.files?.[0]
                      if (file) {
                        setIsUploading(true)
                        Promise.resolve(p.uploadProjectAsset(file)).finally(() => setIsUploading(false))
                      }
                      e.currentTarget.value = ''
                    }}
                  />
                </div>
                <p className="assets-help-text">
                  Upload images, sound FX, music, or web fonts. Assets stay inside this game project.
                </p>
                <div className="vsc-assets-list">
                  {assetFiles.map(asset => (
                    <div
                      key={asset.name}
                      className="vsc-asset-card"
                      style={{ cursor: 'pointer' }}
                      onClick={() => openFileTab(asset.name)}
                      title={`Preview ${asset.name}`}
                    >
                      <div className="asset-icon-preview">
                        <FileIcon name={asset.name} />
                      </div>
                      <div className="asset-meta">
                        <span className="asset-name" title={asset.name}>{asset.name}</span>
                        <span className="asset-type">{asset.name.split('.').pop()?.toUpperCase()} Asset</span>
                      </div>
                      <div className="asset-actions">
                        <button
                          className="vsc-tool-btn"
                          title="Copy Asset Path"
                          onClick={(e) => {
                            e.stopPropagation()
                            navigator.clipboard?.writeText(asset.name)?.catch(() => {})
                            p.notify(`Copied "${asset.name}"`)
                          }}
                        >
                          <Copy size={12} />
                        </button>
                        <button
                          className="vsc-tool-btn"
                          title="Delete Asset"
                          onClick={(e) => {
                            e.stopPropagation()
                            setConfirmDialog({
                              title: `Delete ${asset.name}?`,
                              message: `Permanently delete media asset "${asset.name}" from this project?`,
                              confirmLabel: 'Delete Asset',
                              danger: true,
                              onConfirm: () => p.deleteProjectFile(asset.name),
                            })
                          }}
                        >
                          <Trash2 size={12} />
                        </button>
                      </div>
                    </div>
                  ))}
                  {!assetFiles.length && (
                    <div className="vsc-empty-tree">
                      <ImageIcon size={20} />
                      <span>No media assets yet. Click upload to add images or sounds.</span>
                    </div>
                  )}
                </div>
              </div>
            )}
          </aside>
        )}

        {/* Resizer between Sidebar & Editor */}
        {p.sidebarOpen && (
          <div
            className="vsc-resizer-v"
            onMouseDown={e => startDrag('left', e)}
            role="separator"
            aria-label="Resize Sidebar"
          />
        )}

        {/* Editor + Live Preview Container */}
        <div className="vsc-center-workspace">
          {/* Editor Column */}
          <section
            className="vsc-editor-column"
            style={{ width: previewOpen ? `${100 - previewWidth}%` : '100%' }}
          >
            {/* Tabs Bar */}
            <div className="vsc-tabs-bar">
              <button
                className="vsc-sidebar-toggle"
                onClick={() => p.setSidebarOpen(!p.sidebarOpen)}
                title={p.sidebarOpen ? 'Hide Explorer' : 'Show Explorer'}
              >
                <PanelLeft size={15} />
              </button>

              <div
                className="vsc-tabs-scroll"
                onWheel={e => {
                  if (e.deltaY !== 0) {
                    e.currentTarget.scrollLeft += e.deltaY
                  }
                }}
              >
                {p.openFiles.map(fileName => {
                  const isDirty = p.dirtyFiles?.has(fileName)
                  return (
                    <div
                      key={fileName}
                      className={`vsc-tab ${p.activeFile === fileName ? 'active-tab' : ''} ${isDirty ? 'is-dirty' : ''}`}
                      onClick={() => p.setActiveFile(fileName)}
                      title={isDirty ? `${fileName} (Unsaved changes - Ctrl+S to save)` : fileName}
                    >
                      <FileIcon name={fileName} />
                      <span className="tab-label">{fileName}</span>
                      {isDirty ? (
                        <button
                          type="button"
                          className="tab-dirty-dot"
                          title="Unsaved changes. Click to close."
                          onClick={e => closeFileTab(e, fileName)}
                        >
                          <span className="dirty-indicator" />
                          <X size={11} className="dirty-close-icon" />
                        </button>
                      ) : (
                        <button
                          type="button"
                          className="tab-close-btn"
                          title="Close Tab"
                          onClick={e => closeFileTab(e, fileName)}
                        >
                          <X size={12} />
                        </button>
                      )}
                    </div>
                  )
                })}
                <button
                  className="vsc-tab-plus"
                  title="Create New File"
                  onClick={() => p.setModal('new-file')}
                >
                  <Plus size={13} />
                </button>
              </div>

              <div className="vsc-tab-actions">
                <button
                  className="vsc-tool-btn"
                  title="Command Palette (Ctrl+K / Ctrl+P)"
                  onClick={() => setPaletteOpen(true)}
                >
                  <Command size={14} />
                </button>
                <button
                  className="vsc-tool-btn"
                  title="Format Document (Shift+Alt+F)"
                  onClick={() => void formatDocument()}
                >
                  <Braces size={14} />
                </button>
                <button
                  className={`vsc-tool-btn ${previewOpen ? 'active-tool' : ''}`}
                  title={previewOpen ? 'Collapse Preview' : 'Expand Preview'}
                  onClick={() => setPreviewOpen(!previewOpen)}
                >
                  {previewOpen ? <EyeOff size={14} /> : <Eye size={14} />}
                </button>
                <button
                  className={`vsc-tool-btn ${aiChatOpen ? 'active-tool' : ''}`}
                  title={aiChatOpen ? 'Close Copilot Chat' : 'Open Copilot Chat'}
                  onClick={() => setAiChatOpen(!aiChatOpen)}
                >
                  <Sparkles size={14} />
                </button>
              </div>
            </div>

            {/* Breadcrumbs Bar */}
            <div className="vsc-breadcrumb-bar">
              <span className="vsc-crumb-project">{p.currentGame?.id ?? 'project'}</span>
              <ChevronRight size={12} className="vsc-crumb-sep" />
              <b className="vsc-crumb-file">
                <FileIcon name={p.activeFile} />
                <span>{p.activeFile || 'Select a file'}</span>
              </b>
              {p.dirtyFiles?.has(p.activeFile) && (
                <span className="breadcrumb-unsaved-dot" title="Unsaved changes (press Ctrl+S to save)">
                  ● Unsaved
                </span>
              )}
              {esbuildStatus && (
                <span className="vsc-esbuild-badge">
                  ⚡ {esbuildStatus}
                </span>
              )}
              <span className="vsc-spacer" />
              {p.activeFile.toLowerCase().endsWith('.svg') && (
                <button
                  type="button"
                  className="vsc-tool-btn"
                  style={{ width: 'auto', height: 20, padding: '0 8px', marginRight: 8, fontSize: 11, whiteSpace: 'nowrap', flexShrink: 0, border: '1px solid rgba(148,163,184,0.25)', borderRadius: 5 }}
                  onClick={async () => {
                    if (svgCodeMode && p.onFlushDirtyFiles && p.dirtyFiles && p.dirtyFiles.size > 0) {
                      try { await p.onFlushDirtyFiles() } catch {}
                      p.setPreviewKey((v) => v + 1)
                    }
                    setSvgCodeMode((v) => !v)
                  }}
                  title={svgCodeMode ? 'Switch to Visual SVG Preview' : 'Edit SVG XML Code'}
                >
                  {svgCodeMode ? 'Visual Preview' : 'Edit SVG'}
                </button>
              )}
              <span className="lang-tag">{(p.language || 'text').toUpperCase()}</span>
            </div>

            {/* Monaco Editor or Visual Asset Previewer */}
            <div className="vsc-monaco-wrapper">
              {p.activeFile && isPreviewableBinaryAsset(p.activeFile) && !(p.activeFile.toLowerCase().endsWith('.svg') && svgCodeMode) && p.currentProjectId ? (
                <AssetPreview
                  projectId={p.currentProjectId}
                  path={p.activeFile}
                  cacheKey={p.previewKey}
                  onEditCode={p.activeFile.toLowerCase().endsWith('.svg') ? () => setSvgCodeMode(true) : undefined}
                  onNotify={p.notify}
                />
              ) : p.activeFile ? (
                <Editor
                  path={`file:///${encodeURI(`${p.currentProjectId || 'local'}/${p.activeFile}`)}`}
                  keepCurrentModel={true}
                  height="100%"
                  language={p.language}
                  theme="vs-dark"
                  value={p.code[p.activeFile] ?? ''}
                  onMount={(editor, monaco) => {
                    editorRef.current = editor
                    monacoRef.current = monaco
                    const pos = editor.getPosition()
                    if (pos) setCursorPos({ line: pos.lineNumber, col: pos.column })
                    editor.onDidChangeCursorPosition((e: any) => {
                      if (e?.position) {
                        setCursorPos({ line: e.position.lineNumber, col: e.position.column })
                      }
                    })
                  }}
                  onChange={p.handleEditor}
                  options={{
                    minimap: { enabled: false },
                    fontSize: 13,
                    fontFamily: "'DM Mono', 'Consolas', 'Courier New', monospace",
                    lineNumbers: 'on',
                    roundedSelection: false,
                    scrollBeyondLastLine: false,
                    automaticLayout: true,
                    wordWrap: 'on',
                    padding: { top: 12, bottom: 12 },
                    cursorBlinking: 'smooth',
                    smoothScrolling: true,
                    renderLineHighlight: 'all',
                    tabSize: 2
                  }}
                />
              ) : (
                <div className="vsc-editor-empty">
                  <Code2 size={24} />
                  <p>Select a file from the explorer on the left or create a new file.</p>
                </div>
              )}
            </div>

            {/* Interactive Bottom Terminal Drawer (collapsible) */}
            {p.terminalOpen && (
              <>
                <div
                  className="vsc-resizer-h"
                  onMouseDown={e => startDrag('bottom', e)}
                  role="separator"
                  aria-label="Resize Terminal"
                />
                <div className="vsc-terminal-drawer" style={{ height: bottomHeight }}>
                  <div className="drawer-header">
                    <div className="drawer-tabs">
                      <button
                        type="button"
                        className={`drawer-tab-btn ${termFilter === 'all' ? 'active' : ''}`}
                        onClick={() => setTermFilter('all')}
                      >
                        <Terminal size={12} />
                        <span>Console</span>
                        <span className="drawer-tab-badge">{termHistory.length}</span>
                      </button>
                      <button
                        type="button"
                        className={`drawer-tab-btn ${termFilter === 'errors' ? 'active' : ''} ${errorCount > 0 ? 'has-errors' : ''}`}
                        onClick={() => setTermFilter('errors')}
                      >
                        <AlertTriangle size={12} />
                        <span>Errors</span>
                        {errorCount > 0 && <span className="drawer-tab-badge danger">{errorCount}</span>}
                      </button>
                      <button
                        type="button"
                        className={`drawer-tab-btn ${termFilter === 'logs' ? 'active' : ''}`}
                        onClick={() => setTermFilter('logs')}
                      >
                        <Code2 size={12} />
                        <span>Logs</span>
                      </button>
                    </div>
                    <div className="drawer-tools">
                      <button
                        type="button"
                        className="vsc-tool-btn"
                        title="Copy All Terminal Logs"
                        onClick={copyTerminalLogs}
                      >
                        <Copy size={13} />
                      </button>
                      <button
                        type="button"
                        className="vsc-tool-btn"
                        title="Clear Terminal Output"
                        onClick={() => setTermHistory([])}
                      >
                        <Trash2 size={13} />
                      </button>
                      <button
                        type="button"
                        className="vsc-tool-btn"
                        title="Close Terminal"
                        onClick={() => p.setTerminalOpen(false)}
                      >
                        <PanelBottomClose size={13} />
                      </button>
                    </div>
                  </div>
                  <div className="terminal-view">
                    <div className="terminal-log-flow">
                      {filteredTermHistory.length === 0 ? (
                        <div className="terminal-empty-hint">
                          <span>No {termFilter === 'errors' ? 'runtime errors' : 'output logs'} recorded. Game logs and console errors appear here in real-time.</span>
                        </div>
                      ) : (
                        filteredTermHistory.map(entry => (
                          <div key={entry.id} className={`term-line term-${entry.type}`} style={{ alignItems: 'center' }}>
                            {entry.time && <span className="term-timestamp">{entry.time}</span>}
                            <span className={`term-kind-tag kind-${entry.type}`}>{entry.type.toUpperCase()}</span>
                            <pre className="term-text" style={{ flex: 1 }}>{entry.text}</pre>
                            {entry.type === 'error' && (
                              <button
                                type="button"
                                className="vsc-tool-btn"
                                style={{ fontSize: 11, padding: '2px 7px', color: '#c4b5fd', gap: 4, display: 'inline-flex', alignItems: 'center' }}
                                title="Send error to Copilot for instant fix"
                                onClick={() => {
                                  setAiChatOpen(true)
                                  setMobileTab('chat')
                                  p.setChat(`Fix this runtime error cleanly:\n${entry.text}`)
                                  p.notify('Error attached to Copilot prompt — press Enter to fix!')
                                }}
                              >
                                <Sparkles size={11} /> Fix
                              </button>
                            )}
                          </div>
                        ))
                      )}
                      <div ref={termEndRef} />
                    </div>
                    <form className="terminal-prompt-row" onSubmit={handleTerminalSubmit}>
                      <span className="term-prompt-label">❯</span>
                      <input
                        type="text"
                        value={termInput}
                        onChange={e => setTermInput(e.target.value)}
                        onKeyDown={e => {
                          if (e.key === 'ArrowUp') {
                            e.preventDefault()
                            if (historyCmds.length > 0) {
                              const nextIdx = Math.min(historyCmds.length - 1, historyIdx + 1)
                              setHistoryIdx(nextIdx)
                              setTermInput(historyCmds[nextIdx])
                            }
                          } else if (e.key === 'ArrowDown') {
                            e.preventDefault()
                            if (historyIdx > 0) {
                              const nextIdx = historyIdx - 1
                              setHistoryIdx(nextIdx)
                              setTermInput(historyCmds[nextIdx])
                            } else if (historyIdx === 0) {
                              setHistoryIdx(-1)
                              setTermInput('')
                            }
                          }
                        }}
                        placeholder="Type JavaScript or 'help'…"
                        autoComplete="off"
                        spellCheck={false}
                      />
                    </form>
                  </div>
                </div>
              </>
            )}
          </section>

          {/* Resizer between Editor & Live Preview */}
          {previewOpen && (
            <div
              className="vsc-resizer-v center-resizer"
              onMouseDown={e => startDrag('preview', e)}
              role="separator"
              aria-label="Resize Preview"
            />
          )}

          {/* Collapsible Live Game Preview Pane */}
          {previewOpen && (
            <section className="vsc-preview-column" style={{ width: `${previewWidth}%` }}>
              <div className="vsc-preview-header">
                <div className="preview-label-group">
                  <span className="status-dot saved live-pulse" />
                  <b className="preview-heading">PREVIEW</b>
                </div>

                <div className="vsc-device-controls">
                  <button
                    className={`device-btn ${device === 'desktop' ? 'active' : ''}`}
                    title="Desktop 16:9 View (1280×720 - Scaled)"
                    onClick={() => setDevice('desktop')}
                  >
                    <Monitor size={14} />
                  </button>
                  <button
                    className={`device-btn ${device === 'tablet' ? 'active' : ''}`}
                    title="Tablet View (768×1024 - Scaled)"
                    onClick={() => setDevice('tablet')}
                  >
                    <Tablet size={14} />
                  </button>
                  <button
                    className={`device-btn ${device === 'mobile' ? 'active' : ''}`}
                    title="Mobile View (390×844 - Phone Frame)"
                    onClick={() => setDevice('mobile')}
                  >
                    <Smartphone size={14} />
                  </button>
                  <button
                    className={`device-btn ${device === 'responsive' ? 'active' : ''}`}
                    title="Fluid View (100% Fill)"
                    onClick={() => setDevice('responsive')}
                  >
                    <StretchHorizontal size={14} />
                  </button>
                  <span className="vsc-header-sep" />
                  {!isAiControlling ? (
                    <button
                      className="device-btn playtest-btn"
                      title="Start AI Playtest & Vision Session"
                      onClick={startAiPlaytest}
                    >
                      <Sparkles size={13} className="playtest-sparkle-icon" />
                      <span className="playtest-btn-text">Playtest</span>
                    </button>
                  ) : (
                    <button
                      className="device-btn playtest-stop-btn active-danger"
                      title="Stop AI Control (Reclaim manual input)"
                      onClick={stopAiPlaytest}
                    >
                      <Square size={11} fill="currentColor" />
                      <span className="playtest-btn-text">Stop AI</span>
                    </button>
                  )}
                  <span className="vsc-header-sep" />
                  <button
                    className={`device-btn ${pickerActive ? 'active' : ''}`}
                    title="Click-to-Edit Visual Element Picker (click any element in preview to attach it to Copilot)"
                    onClick={() => {
                      const next = !pickerActive
                      setPickerActive(next)
                      postToPreview({ type: 'yulya:set-picker', active: next })
                      if (next) p.notify('Click any element inside the preview to target it with Copilot')
                    }}
                  >
                    <Crosshair size={13} />
                  </button>
                  <button
                    className={`device-btn ${perfHudActive ? 'active' : ''}`}
                    title="Toggle Live FPS & Memory Performance HUD"
                    onClick={() => {
                      const next = !perfHudActive
                      setPerfHudActive(next)
                      if (!next) setPerfStats(null)
                      postToPreview({ type: 'yulya:set-perf', active: next })
                    }}
                  >
                    <Gauge size={13} />
                  </button>
                  <button
                    className="device-btn"
                    title="Reload Preview"
                    onClick={async () => {
                      if (p.onFlushDirtyFiles && p.dirtyFiles && p.dirtyFiles.size > 0) {
                        try { await p.onFlushDirtyFiles() } catch {}
                      } else if (p.currentProjectId && p.dirtyFiles && p.dirtyFiles.size > 0 && p.code[p.activeFile] !== undefined) {
                        try {
                          await saveFile(p.currentProjectId, p.activeFile, p.code[p.activeFile])
                          if (p.setDirtyFiles) {
                            p.setDirtyFiles(prev => {
                              const next = new Set(prev)
                              next.delete(p.activeFile)
                              return next
                            })
                          }
                        } catch (e) {}
                      }
                      p.setPreviewKey(k => k + 1)
                    }}
                  >
                    <RefreshCw size={13} />
                  </button>
                  <button
                    type="button"
                    className={`device-btn snapshot-btn ${isSnapping ? 'active' : ''}`}
                    title="Capture Game Snapshot (Full-screen preview cover for Arcade & Profile)"
                    onClick={snapCover}
                    disabled={isSnapping}
                    aria-label="Capture Game Snapshot"
                  >
                    <Camera size={13} />
                  </button>
                  {(lastSnapshot || p.currentGame?.thumbnail) && (
                    <div
                      className="current-thumb-mini-preview"
                      title="Current Game Cover Snapshot — Click to view full preview"
                      onClick={() => setShowCoverModal(true)}
                    >
                      <img src={lastSnapshot || p.currentGame?.thumbnail} alt="Cover preview" />
                    </div>
                  )}
                  <button
                    className="device-btn"
                    title="Open in New Tab"
                    onClick={() => p.previewUrl && window.open(p.previewUrl, '_blank', 'noopener,noreferrer')}
                  >
                    <ArrowUpRight size={13} />
                  </button>
                  <button
                    className="device-btn"
                    title="Fullscreen"
                    onClick={() => {
                      const el = previewWrapRef.current as (HTMLDivElement & { webkitRequestFullscreen?: () => Promise<void> | void }) | null
                      const req = el?.requestFullscreen || el?.webkitRequestFullscreen
                      if (typeof req === 'function') {
                        Promise.resolve(req.call(el)).catch(() => p.notify('Fullscreen not supported'))
                      } else {
                        p.notify('Fullscreen not supported on this browser')
                      }
                    }}
                  >
                    <Maximize2 size={13} />
                  </button>
                  <button
                    className="device-btn collapse-btn"
                    title="Collapse Preview Panel"
                    onClick={() => setPreviewOpen(false)}
                  >
                    <X size={14} />
                  </button>
                </div>
              </div>

              <div className="vsc-address-bar">
                <LockKeyhole size={11} className="lock-icon" />
                <span className="address-text" title={publicUrl || 'Isolated live preview'}>
                  {useLocalFallbackPreview
                    ? 'Instant Local Sandbox Preview'
                    : p.currentGame?.visibility === 'public'
                    ? publicUrl
                    : 'Private Isolated Preview (24h shareable)'}
                </span>
                {useLocalFallbackPreview && p.previewUrl && (
                  <button
                    className="copy-url-btn"
                    onClick={() => { remoteRetryRef.current = false; setUseLocalFallbackPreview(false); void p.onRefreshPreviewToken?.() }}
                    title="Reconnect remote play.yulya.me preview"
                    style={{ marginRight: 4, fontSize: 10, padding: '0 6px', width: 'auto' }}
                  >
                    Retry
                  </button>
                )}
                <button
                  className="copy-url-btn"
                  onClick={p.shareLink}
                  title={p.currentGame?.visibility === 'public' ? 'Copy public game link' : 'Copy 24h isolated live preview link'}
                >
                  <Copy size={12} />
                </button>
              </div>

              {/* Virtual Viewport Scaling Container */}
              {(() => {
                const DEVICE_RESOLUTIONS: Record<string, { width: number; height: number; label: string }> = {
                  desktop: { width: 1280, height: 720, label: '1280×720' },
                  tablet: { width: 768, height: 1024, label: '768×1024' },
                  mobile: { width: 390, height: 844, label: '390×844' },
                }

                const currentSpec = device !== 'responsive' ? DEVICE_RESOLUTIONS[device] : null
                const stagePadX = 24
                const stagePadY = 24
                const availW = Math.max(60, (stageSize.width || 400) - stagePadX)
                const availH = Math.max(60, (stageSize.height || 400) - stagePadY)

                const scale = currentSpec
                  ? Math.min(availW / currentSpec.width, availH / currentSpec.height, 1.0)
                  : 1.0

                const displayW = currentSpec ? Math.round(currentSpec.width * scale) : 0
                const displayH = currentSpec ? Math.round(currentSpec.height * scale) : 0

                return (
                  <div className="vsc-preview-stage" ref={previewWrapRef}>
                    {shutterFlash && <div className="preview-shutter-flash" />}
                    {!previewLoaded && (effectiveSrcDoc || p.previewUrl) && (
                      <div className="preview-boot-overlay" role="status" aria-live="polite">
                        <span className="loading-spinner" />
                        <span>Starting live game preview…</span>
                      </div>
                    )}
                    {previewCrashError && (
                      <div className="preview-crash-banner" role="alert">
                        <AlertTriangle size={14} />
                        <span title={previewCrashError}>{previewCrashError}</span>
                        <button
                          type="button"
                          className="preview-crash-fix-btn"
                          onClick={() => {
                            setAiChatOpen(true)
                            setMobileTab('chat')
                            p.setChat(`Fix this runtime error in the live preview and verify it renders cleanly:\n${previewCrashError}`)
                            p.notify('Runtime error loaded in Copilot — press Enter to fix!')
                          }}
                        >
                          Fix with AI
                        </button>
                        <button type="button" className="preview-crash-close" onClick={() => setPreviewCrashError(null)} aria-label="Dismiss error">
                          <X size={12} />
                        </button>
                      </div>
                    )}
                    {perfHudActive && perfStats && (
                      <div style={{ position: 'absolute', top: 10, left: 10, zIndex: 30, background: 'rgba(10,12,20,0.86)', border: '1px solid rgba(56,189,248,0.35)', borderRadius: 8, padding: '4px 10px', fontSize: 11, color: '#38bdf8', fontFamily: 'monospace', pointerEvents: 'none' }}>
                        {perfStats.fps} FPS · {perfStats.domNodes} DOM{perfStats.memMb !== null ? ` · ${perfStats.memMb} MB` : ''}
                      </div>
                    )}
                    {(() => {
                      const isResponsive = device === 'responsive' || !currentSpec
                      return (
                        <div
                          className={
                            isResponsive
                              ? 'preview-viewport-container device-responsive'
                              : `vsc-virtual-device-outer device-${device} ${isAiControlling ? 'ai-controlling' : ''}`
                          }
                          style={
                            isResponsive
                              ? undefined
                              : {
                                  width: displayW > 0 ? `${displayW}px` : `${Math.min(currentSpec.width, 420)}px`,
                                  height: displayH > 0 ? `${displayH}px` : `${Math.min(currentSpec.height, 300)}px`,
                                }
                          }
                        >
                          <div
                            className={isResponsive ? 'vsc-virtual-device-inner is-responsive-fill' : 'vsc-virtual-device-inner'}
                            style={
                              isResponsive
                                ? { width: '100%', height: '100%', position: 'relative' }
                                : {
                                    width: `${currentSpec.width}px`,
                                    height: `${currentSpec.height}px`,
                                    transform: `scale(${scale})`,
                                    transformOrigin: '0 0',
                                  }
                            }
                          >
                            {!isResponsive && device === 'mobile' && (
                              <div className="phone-notch">
                                <span className="phone-speaker" />
                              </div>
                            )}
                            {effectiveSrcDoc ? (
                              <iframe
                                ref={previewIframeRef}
                                key={`srcdoc-${p.previewKey}-${useLocalFallbackPreview ? 'fb' : 'esb'}`}
                                title={compiledSrcDoc ? 'Compiled TypeScript/React preview' : 'Local sandbox game preview'}
                                className="vsc-game-iframe"
                                sandbox="allow-scripts allow-modals allow-forms allow-pointer-lock"
                                srcDoc={effectiveSrcDoc}
                                onLoad={() => setPreviewLoaded(true)}
                                referrerPolicy="no-referrer"
                              />
                            ) : p.previewUrl ? (
                              <iframe
                                ref={previewIframeRef}
                                key={p.previewKey}
                                title="Isolated game preview"
                                className="vsc-game-iframe"
                                sandbox="allow-scripts allow-same-origin allow-modals allow-forms allow-pointer-lock allow-popups"
                                src={`${p.previewUrl}${p.previewUrl.includes('?') ? '&' : '?'}t=${p.previewKey}`}
                                onLoad={() => setPreviewLoaded(true)}
                                referrerPolicy="no-referrer"
                              />
                            ) : (
                              <div className="preview-loading-box">
                                <span className="loading-spinner" />
                                <p>Opening preview…</p>
                              </div>
                            )}

                            {/* AI Virtual Cursor Overlay (persistent across responsive & device frames) */}
                            {aiCursor.active && (
                              <div
                                className={`vsc-virtual-ai-cursor ${aiCursor.clicking ? 'clicking' : ''}`}
                                style={{
                                  transform: `translate3d(${aiCursor.x}px, ${aiCursor.y}px, 0)`,
                                }}
                              >
                                <svg width="22" height="22" viewBox="0 0 24 24" fill="none" className="ai-cursor-svg">
                                  <path d="M4.5 3L11.5 21L14.5 13.5L22 10.5L4.5 3Z" fill="#a855f7" stroke="#ffffff" strokeWidth="1.5" strokeLinejoin="round" />
                                </svg>
                                <span className="ai-cursor-tag">{aiCursor.label || 'Antigravity AI'}</span>
                                {aiCursor.clicking && <span className="ai-cursor-ripple" />}
                              </div>
                            )}
                          </div>

                          {/* Resolution & Scale Badge */}
                          {!isResponsive && currentSpec && (
                            <div className="vsc-resolution-pill" title={`Virtual Canvas: ${currentSpec.width}×${currentSpec.height}px (Render scale: ${Math.round(scale * 100)}%)`}>
                              <span>{currentSpec.width}×{currentSpec.height}</span>
                              <span className="res-sep">•</span>
                              <span>{Math.round(scale * 100)}%</span>
                            </div>
                          )}

                          {/* Active simulated keys HUD */}
                          {aiActiveKeys.length > 0 && (
                            <div className="vsc-preview-keys-hud">
                              <span className="keys-hud-label">AI Input:</span>
                              {aiActiveKeys.map(k => (
                                <kbd key={k} className="keys-hud-key">{k}</kbd>
                              ))}
                            </div>
                          )}
                        </div>
                      )
                    })()}
                  </div>
                )
              })()}
            </section>
          )}
        </div>

        {/* Resizer between Editor Area & Dedicated Vertical AI Copilot Panel */}
        {aiChatOpen && (
          <div
            className="vsc-resizer-v"
            onMouseDown={e => startDrag('ai', e)}
            role="separator"
            aria-label="Resize Copilot Panel"
          />
        )}

        {/* Dedicated Vertical Copilot Chat Panel (Right Side - VS Code Style) */}
        {aiChatOpen && (
          <aside
            className="vsc-copilot-vertical-panel"
            style={{ width: aiPanelWidth, '--copilot-width': `${aiPanelWidth}px` } as React.CSSProperties}
          >
            <div className="copilot-panel-header">
              <div className="copilot-title-group">
                <Sparkles size={14} className="copilot-icon" />
                <span className="copilot-title">COPILOT</span>
                <span className="copilot-model-badge" title={p.selectedModel || 'Copilot'}>
                  {p.isAntigravityMode
                    ? `✦ Antigravity (${p.selectedModel ? p.selectedModel.replace('models/', '').replace('antigravity-', '') : 'auto'})`
                    : (p.selectedModel ? p.selectedModel.replace('models/', '') : 'Copilot')}
                </span>
              </div>

              <div className="copilot-header-actions">
                <button
                  className="vsc-tool-btn"
                  title="New Chat Session"
                  onClick={() => {
                    if (p.chatMessages.length === 0) return
                    setConfirmDialog({
                      title: 'Start New Chat Session?',
                      message: 'This will clear the current AI chat history for this project.',
                      confirmLabel: 'Clear Chat',
                      danger: true,
                      onConfirm: () => p.onClearChat(),
                    })
                  }}
                >
                  <Plus size={14} />
                </button>

                {/* 3-dots menu */}
                <div className="vsc-menu-container">
                  <button
                    className="vsc-tool-btn"
                    title="Copilot Options"
                    onClick={e => {
                      e.stopPropagation()
                      setAiMenuOpen(prev => !prev)
                    }}
                  >
                    <MoreHorizontal size={14} />
                  </button>
                  {aiMenuOpen && (
                    <div className="vsc-dropdown-menu right-aligned" onClick={e => e.stopPropagation()}>
                      <button onClick={() => { setWaterfallModalOpen(true); setAiMenuOpen(false) }}>
                        <Sparkles size={13} className="text-accent" />
                        <span>Configure Model Waterfall…</span>
                      </button>
                      <button onClick={() => { p.setModal('api-key'); setAiMenuOpen(false) }}>
                        <Settings2 size={13} />
                        <span>Configure API Key</span>
                      </button>
                      <button onClick={() => {
                        setAiMenuOpen(false)
                        setConfirmDialog({
                          title: 'Clear Chat History?',
                          message: 'Remove all saved AI conversation messages for this project?',
                          confirmLabel: 'Clear History',
                          danger: true,
                          onConfirm: () => p.onClearChat(),
                        })
                      }}>
                        <Trash2 size={13} />
                        <span>Clear Chat History</span>
                      </button>
                      <button onClick={() => { p.onReloadFiles(); setAiMenuOpen(false) }}>
                        <RefreshCw size={13} />
                        <span>Rescan Project Files</span>
                      </button>
                      <button onClick={() => {
                        setAiMenuOpen(false)
                        const transcript = p.chatMessages.map(m => `### ${m.role === 'user' ? 'User' : 'Copilot'}\n${m.text}`).join('\n\n')
                        navigator.clipboard?.writeText(transcript)?.catch(() => {})
                        p.notify('Chat transcript copied to clipboard')
                      }}>
                        <Copy size={13} />
                        <span>Copy Transcript</span>
                      </button>
                    </div>
                  )}
                </div>

                <button
                  className="vsc-tool-btn"
                  title="Close Copilot Panel"
                  onClick={() => setAiChatOpen(false)}
                >
                  <X size={14} />
                </button>
              </div>
            </div>

            {/* Chat Message Scroll */}
            <div className="copilot-chat-scroll">
              {p.chatMessages.length === 0 && (
                <div className="copilot-empty-state">
                  <div className="empty-sparkle-icon">
                    <Sparkles size={20} />
                  </div>
                  <div className="empty-title">Ask Copilot or choose a prompt</div>
                  <div className="copilot-quick-commands">
                    <button onClick={() => p.setChat('Review the project code, run diagnostics, and fix any bugs')}>
                      <code>/fix</code>
                      <span>Fix bugs</span>
                    </button>
                    {hasMediaToolProvider(p.user?.connected_providers) || !p.user?.has_api_key ? (
                      <>
                        <button
                          onClick={() =>
                            p.setChat(
                              isProviderConnected(p.user?.connected_providers, 'openai') && !isProviderConnected(p.user?.connected_providers, 'gemini')
                                ? 'Generate a custom transparent hero sprite with GPT Image and wire it into the game'
                                : 'Generate a custom transparent hero sprite and wire it into the game',
                            )
                          }
                        >
                          <code>/sprite</code>
                          <span>
                            {isProviderConnected(p.user?.connected_providers, 'openai') && !isProviderConnected(p.user?.connected_providers, 'gemini')
                              ? 'GPT Image art'
                              : isProviderConnected(p.user?.connected_providers, 'gemini') && !isProviderConnected(p.user?.connected_providers, 'openai')
                              ? 'Nano Banana art'
                              : 'AI sprite art'}
                          </span>
                        </button>
                        <button onClick={() => p.setChat('Generate an energetic arcade voice line ("READY, GO!") using AI voice audio and play it on start')}>
                          <code>/voice</code>
                          <span>AI voice audio</span>
                        </button>
                      </>
                    ) : (
                      <>
                        <button onClick={() => p.setChat('Craft a crisp custom SVG hero sprite + layered Canvas 2D VFX and wire them into the game')}>
                          <code>/sprite</code>
                          <span>SVG / Canvas art</span>
                        </button>
                        <button onClick={() => p.setChat('Synthesize juicy Web Audio API sound effects (jump, coin, hit, game over) and wire them into the game')}>
                          <code>/sfx</code>
                          <span>Web Audio SFX</span>
                        </button>
                      </>
                    )}
                    <button onClick={() => p.setChat('Add responsive touch controls and mobile layout polish')}>
                      <code>/touch</code>
                      <span>Mobile controls</span>
                    </button>
                  </div>
                </div>
              )}

              {p.chatMessages.map((msg, idx) => {
                const isUser = msg.role === 'user'
                const modelDisplay = msg.model
                  ? msg.model.replace('models/', '')
                  : (p.selectedModel ? p.selectedModel.replace('models/', '') : 'Copilot')
                const isAntigravity = !isUser && Boolean(
                  msg.model
                    ? msg.model.toLowerCase().includes('antigravity')
                    : p.isAntigravityMode
                )
                const isThoughtOpen = expandedThoughts[msg.id] !== false

                return (
                  <div key={msg.id} className={`copilot-bubble ${isUser ? 'user-msg' : 'ai-msg'} ${!isUser && (msg.text.startsWith('Error:') || msg.text.startsWith('Studio AI: Error')) ? 'is-error-msg' : ''}`}>
                    <div className="bubble-top">
                      {!isUser ? (
                        <>
                          <span className={`bubble-avatar-tag ${isAntigravity ? 'antigravity-tag' : ''}`}>
                            <Sparkles size={11} />
                          </span>
                          <span className="bubble-name">{isAntigravity ? 'Antigravity Agent' : 'Copilot'}</span>
                          {msg.time && (
                            <span className="bubble-timestamp">
                              {new Date(msg.time > 1e12 ? msg.time : msg.time * 1000).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}
                            </span>
                          )}
                        </>
                      ) : (
                        <>
                          {msg.time && (
                            <span className="bubble-timestamp">
                              {new Date(msg.time > 1e12 ? msg.time : msg.time * 1000).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}
                            </span>
                          )}
                          <span className="bubble-name">{p.user?.username ?? 'You'}</span>
                          <span className="bubble-avatar-tag">
                            {p.user?.username?.[0]?.toUpperCase() ?? 'U'}
                          </span>
                        </>
                      )}
                    </div>

                    {msg.thought && (
                      <div className="copilot-thought-accordion">
                        <button
                          type="button"
                          className="thought-accordion-toggle"
                          onClick={() => setExpandedThoughts(prev => ({ ...prev, [msg.id]: prev[msg.id] === undefined ? false : !prev[msg.id] }))}
                        >
                          <Brain size={12} className="thought-icon" />
                          <span className="thought-toggle-title">
                            {p.isAiGenerating && idx === p.chatMessages.length - 1 ? 'Thinking & Executing Tools…' : 'Antigravity Reasoning & Tool Activity'}
                          </span>
                          <ChevronDown
                            size={12}
                            className={`thought-chevron ${isThoughtOpen ? 'is-open' : ''}`}
                          />
                        </button>
                        {isThoughtOpen && (
                          <div className="thought-accordion-body">
                            <pre>{msg.thought}</pre>
                          </div>
                        )}
                      </div>
                    )}

                    {/* Model Errors Shown Above AI Output (Collapsible Accordion) */}
                    {msg.waterfallTransitions && msg.waterfallTransitions.length > 0 && (
                      <div className="bubble-error-cascade-list">
                        {msg.waterfallTransitions.map((tr, tIdx) => {
                          const errKey = `${msg.id}-tr-${tIdx}`
                          const isExpanded = expandedErrors[errKey] ?? false
                          return (
                            <div key={tIdx} className={`bubble-error-accordion ${isExpanded ? 'is-open' : ''}`}>
                              <button
                                type="button"
                                className="bubble-error-header"
                                onClick={() => setExpandedErrors(prev => ({ ...prev, [errKey]: !prev[errKey] }))}
                                title="Click to view error details"
                              >
                                <div className="error-header-left">
                                  <span className="error-model-badge">{tr.from_alias}: {tr.from_model}</span>
                                  <span className="error-summary-text">{tr.reason}</span>
                                </div>
                                <ChevronDown size={12} className={`error-chevron ${isExpanded ? 'is-open' : ''}`} />
                              </button>
                              {isExpanded && (
                                <div className="bubble-error-drawer">
                                  <div className="error-drawer-row">
                                    <span className="error-drawer-label">Exhausted Model:</span>
                                    <span className="error-drawer-val">{tr.from_alias} ({tr.from_model})</span>
                                  </div>
                                  <div className="error-drawer-row">
                                    <span className="error-drawer-label">Error Reason:</span>
                                    <span className="error-drawer-val error-val-danger">{tr.reason}</span>
                                  </div>
                                  <div className="error-drawer-row">
                                    <span className="error-drawer-label">Waterfall Cascade:</span>
                                    <span className="error-drawer-val cascade-val">
                                      Moved to <strong>{tr.to_alias}</strong> ({tr.to_model})
                                    </span>
                                  </div>
                                </div>
                              )}
                            </div>
                          )
                        })}
                      </div>
                    )}

                    {/* AI Output & Multimodal Attachments */}
                    <div className="bubble-body">
                      {isUser && msg.images && msg.images.length > 0 && (
                        <div className="chat-user-images-grid">
                          {msg.images.map((imgUrl, iIdx) => (
                            <button
                              key={iIdx}
                              type="button"
                              className="chat-user-image-btn"
                              onClick={() => setChatLightboxUrl(imgUrl)}
                              title="Click to zoom image"
                            >
                              <img src={imgUrl} alt={`Attachment ${iIdx + 1}`} />
                            </button>
                          ))}
                        </div>
                      )}
                      {isUser ? (
                        <pre className="user-plain-text">{msg.text}</pre>
                      ) : msg.text === 'Thinking…' && !msg.thought && !(msg.media && msg.media.length > 0) ? (
                        <div className="bubble-thinking-placeholder">
                          <Loader2 size={12} className="animate-spin text-accent" />
                          <span>Thinking…</span>
                        </div>
                      ) : (
                        <MarkdownBody text={msg.text} projectId={p.currentProjectId} onOpenImage={setChatLightboxUrl} />
                      )}
                    </div>

                    {/* Inline Generated Images (Nano Banana / GPT Image), Captured Previews & AI Voice Audio Players */}
                    {!isUser && msg.media && msg.media.length > 0 && (
                      <div className="chat-media-gallery">
                        {msg.media.map((item, mIdx) => {
                          if (!isSafeMediaUrl(item.url)) return null
                          const resolvedMediaUrl = resolveApiUrl(item.url)
                          const badgeLabel = item.kind === 'vision'
                            ? 'Vision'
                            : item.path === 'Arcade Cover'
                            ? 'Arcade Cover'
                            : item.engine === 'openai'
                            ? 'GPT Image'
                            : 'Nano Banana'
                          const audioEngineLabel = item.engine === 'openai' ? 'OpenAI Audio' : item.engine === 'gemini' ? 'Gemini TTS' : ''
                          return item.kind === 'audio' ? (
                            <div key={mIdx} className="chat-audio-card">
                              <div className="chat-audio-header">
                                <Volume2 size={13} className="chat-audio-icon" />
                                <span className="chat-media-path" title={item.path}>{item.path}</span>
                                {audioEngineLabel && <span className="chat-media-badge">{audioEngineLabel}</span>}
                                <a href={resolvedMediaUrl} download={item.path.split('/').pop() || 'voice.wav'} className="chat-media-dl" title="Download WAV">
                                  <Download size={12} />
                                </a>
                              </div>
                              {item.caption && <div className="chat-media-caption">{item.caption}</div>}
                              <audio controls preload="metadata" src={resolvedMediaUrl} className="chat-audio-player" />
                            </div>
                          ) : (
                            <div key={mIdx} className={`chat-image-card ${item.kind === 'vision' ? 'is-vision' : ''}`}>
                              <button
                                type="button"
                                className="chat-image-preview-btn"
                                onClick={() => setChatLightboxUrl(resolvedMediaUrl)}
                                title="Click to view full size"
                              >
                                <img src={resolvedMediaUrl} alt={item.caption || item.path} loading="lazy" />
                              </button>
                              <div className="chat-image-meta">
                                <span className="chat-media-badge">{badgeLabel}</span>
                                <span className="chat-media-path" title={item.path}>{item.path}</span>
                                {item.kind !== 'vision' && item.path !== 'Arcade Cover' && (
                                  <button
                                    type="button"
                                    className="chat-media-open-btn"
                                    onClick={() => openFileTab(item.path)}
                                    title="Open asset in workspace"
                                  >
                                    Open
                                  </button>
                                )}
                              </div>
                            </div>
                          )
                        })}
                      </div>
                    )}

                    {msg.grounding && ((msg.grounding.queries && msg.grounding.queries.length > 0) || (msg.grounding.sources && msg.grounding.sources.length > 0)) && (
                      <div className="bubble-grounding-section">
                        <div className="grounding-header">
                          <Globe size={11} className="grounding-globe-icon" />
                          <span className="grounding-title">
                            {msg.grounding.provider === 'openai'
                              ? 'Grounded with OpenAI Web Search'
                              : msg.grounding.provider === 'gemini'
                              ? 'Grounded with Google Search'
                              : 'Grounded with Web Search'}
                          </span>
                        </div>
                        {msg.grounding.queries && msg.grounding.queries.length > 0 && (
                          <div className="grounding-queries-list">
                            {msg.grounding.queries.map((q, qIdx) => (
                              <span key={qIdx} className="grounding-query-chip">
                                <Search size={9} />
                                <span>{q}</span>
                              </span>
                            ))}
                          </div>
                        )}
                        {msg.grounding.sources && msg.grounding.sources.length > 0 && (
                          <div className="grounding-sources-list">
                            {msg.grounding.sources.filter((src) => isSafeHttpUrl(src.url)).map((src, sIdx) => (
                              <a
                                key={sIdx}
                                href={src.url}
                                target="_blank"
                                rel="noopener noreferrer"
                                className="grounding-source-link"
                                title={src.title || src.url}
                              >
                                <span className="grounding-source-num">{sIdx + 1}</span>
                                <span className="grounding-source-title">{src.title || src.url.replace(/^https?:\/\//, '')}</span>
                                <ExternalLink size={9} className="grounding-ext-icon" />
                              </a>
                            ))}
                          </div>
                        )}
                      </div>
                    )}

                    {msg.tools && msg.tools.length > 0 && (
                      <div className="bubble-tool-pills">
                        {msg.tools.map((toolEntry, tIdx) => {
                          const isObj = typeof toolEntry === 'object' && toolEntry !== null
                          const actName = isObj ? toolEntry.name : 'edit_file'
                          const actPath = isObj ? toolEntry.path : String(toolEntry)
                          const verb =
                            actName === 'create_file' ? 'Created' :
                            actName === 'create_folder' ? 'Folder' :
                            actName === 'delete_file' ? 'Deleted' :
                            actName === 'rename_file' ? 'Renamed' :
                            actName === 'generate_image_asset' ? 'Sprite' :
                            actName === 'generate_audio_asset' ? 'Voice' :
                            actName === 'capture_cover_snapshot' ? 'Cover' :
                            actName === 'update_project_metadata' ? 'Metadata' :
                            actName === 'delegate_agent_task' ? 'Agent' :
                            'Edited'
                          return (
                            <span key={tIdx} className="tool-pill">
                              <Check size={10} /> {verb} {actPath}
                            </span>
                          )
                        })}
                      </div>
                    )}

                    {/* Bottom row for User message: Copy button at bottom */}
                    {isUser && (
                      <div className="bubble-user-footer">
                        <button
                          className="vsc-copy-btn"
                          title="Copy prompt"
                          onClick={() => copyMessageText(msg.id, msg.text)}
                        >
                          {copiedMsgId === msg.id ? <Check size={12} className="text-success" /> : <Copy size={12} />}
                        </button>
                      </div>
                    )}

                    {/* Bottom row for AI message: Model name, clickable duration/telemetry, and Copy button at bottom */}
                    {!isUser && (
                      <div className="bubble-model-footer">
                        <div className="bubble-footer-left">
                          <span className="bubble-model-name">
                            {isAntigravity
                              ? (modelDisplay.startsWith('Antigravity') ? modelDisplay : `Antigravity (${modelDisplay.replace('antigravity:', '')})`)
                              : modelDisplay}
                          </span>
                        </div>

                        <div className="bubble-footer-right">
                          {msg.telemetry && (
                            <div className="bubble-telemetry-corner">
                              <button
                                type="button"
                                className={`telemetry-pill-btn ${openTelemetryId === msg.id ? 'is-active' : ''}`}
                                onClick={(e) => {
                                  e.stopPropagation()
                                  setOpenTelemetryId(prev => prev === msg.id ? null : msg.id)
                                }}
                                title="Click to view Model Waterfall, Tokens & Timing Breakdown"
                              >
                                <span className="telemetry-stat">
                                  {formatDuration(msg.telemetry.total_duration ?? 0)}
                                </span>
                                <ChevronDown size={10} className={`telemetry-chevron ${openTelemetryId === msg.id ? 'is-open' : ''}`} />
                              </button>

                              {openTelemetryId === msg.id && (
                                <div className="telemetry-dropdown-card" onClick={e => e.stopPropagation()}>
                                  <div className="telemetry-card-header">
                                    <span className="telemetry-card-title">Execution Telemetry</span>
                                    <span className="telemetry-card-total">
                                      {formatDuration(msg.telemetry.total_duration ?? 0)} • {(msg.telemetry.total_tokens ?? 0).toLocaleString()} tokens
                                    </span>
                                  </div>
                                  <div className="telemetry-models-list">
                                    {msg.telemetry.models?.map((mod, mi) => (
                                      <div key={mi} className="telemetry-model-row clean-view">
                                        <div className="model-row-name">
                                          <span className="model-alias-badge">{mod.alias}</span>
                                          <span className="model-name-text">{mod.name}</span>
                                          <span className={`model-status-tag status-${mod.status}`}>
                                            {mod.status === 'completed' ? 'Completed' : mod.status === 'cascaded' ? 'Cascaded' : 'Failed'}
                                          </span>
                                        </div>
                                        <div className="model-row-metrics-clean">
                                          <span className="clean-metric">
                                            <span className="clean-label">Time:</span>
                                            <strong>{formatDuration(mod.duration_seconds ?? 0)}</strong>
                                          </span>
                                          <span className="clean-metric">
                                            <span className="clean-label">In:</span>
                                            <strong>{(mod.input_tokens ?? 0).toLocaleString()}</strong>
                                          </span>
                                          <span className="clean-metric">
                                            <span className="clean-label">Out:</span>
                                            <strong>{(mod.output_tokens ?? 0).toLocaleString()}</strong>
                                          </span>
                                          <span className="clean-metric">
                                            <span className="clean-label">Total:</span>
                                            <strong>{(mod.total_tokens ?? 0).toLocaleString()}</strong>
                                          </span>
                                        </div>
                                        {mod.error && (
                                          <div className="model-row-error-hint">
                                            <span>Error: {mod.error}</span>
                                          </div>
                                        )}
                                      </div>
                                    ))}
                                  </div>
                                </div>
                              )}
                            </div>
                          )}

                          <button
                            className="vsc-copy-btn"
                            title="Copy response"
                            onClick={() => copyMessageText(msg.id, msg.text)}
                          >
                            {copiedMsgId === msg.id ? <Check size={12} className="text-success" /> : <Copy size={12} />}
                          </button>
                        </div>
                      </div>
                    )}
                  </div>
                )
              })}
              {p.isAiGenerating && (
                <div className="copilot-generating-bar">
                  <Loader2 size={12} className="animate-spin" />
                  <span>{p.aiStatusText || 'Copilot is writing code…'}</span>
                  <span className="copilot-live-timer">⏱️ {elapsedSeconds.toFixed(1)}s</span>
                  {p.stopAiGeneration && (
                    <button className="stop-link" onClick={p.stopAiGeneration}>Stop</button>
                  )}
                </div>
              )}
              <div ref={chatEndRef} />
            </div>

            {/* Ephemeral Floating Inspection Pill in Copilot Chat */}
            {inspectionPill && inspectionPill.visible && (
              <div className="copilot-floating-inspection-pill">
                <div
                  className="pill-header"
                  onClick={() => setInspectionPill(prev => prev ? { ...prev, open: !prev.open } : null)}
                  role="button"
                  tabIndex={0}
                >
                  <Eye size={13} className="pill-eye-icon" />
                  <span className="pill-title">AI Vision: Screen Captured ({inspectionPill.width}×{inspectionPill.height})</span>
                  <span className={`pill-badge ${inspectionPill.errorCount > 0 ? 'has-errors' : 'clean'}`}>
                    {inspectionPill.errorCount} {inspectionPill.errorCount === 1 ? 'error' : 'errors'}
                  </span>
                  <ChevronDown size={12} className={`pill-chevron ${inspectionPill.open ? 'rotate' : ''}`} />
                </div>
                <button
                  className="pill-close-btn"
                  title="Dismiss preview"
                  onClick={e => {
                    e.stopPropagation()
                    setInspectionPill(null)
                  }}
                >
                  <X size={12} />
                </button>
                {inspectionPill.open && (
                  <div className="pill-expanded-body">
                    {inspectionPill.dataUrl ? (
                      <img src={inspectionPill.dataUrl} alt="Game preview snapshot" className="pill-screenshot" />
                    ) : (
                      <div className="pill-empty-state">No canvas visual detected</div>
                    )}
                    <div className="pill-meta-row">
                      <span>Captured at {inspectionPill.time}</span>
                      <span className="pill-ephemeral-note">Ephemeral • Session only (not saved in DB)</span>
                    </div>
                  </div>
                )}
              </div>
            )}

            {/* Copilot Chat Composer (VS Code Style Multimodal Card: Images + Live Screen Share + Tools) */}
            <div className="vsc-composer-wrapper">
              <div
                className={`vsc-composer-card ${chatDragOver ? 'is-drag-over' : ''}`}
                onDragOver={(e) => { e.preventDefault(); setChatDragOver(true) }}
                onDragLeave={() => setChatDragOver(false)}
                onDrop={(e) => {
                  e.preventDefault()
                  setChatDragOver(false)
                  if (e.dataTransfer.files?.length) void attachChatImageBlobs(e.dataTransfer.files)
                }}
              >
                {/* Active Headless Game-Only Live Screen Share Bar (Zero Browser Popup!) */}
                {screenShareActive && (
                  <div className="chat-screenshare-bar">
                    {sharedGameFrame?.dataUrl ? (
                      <img
                        src={sharedGameFrame.dataUrl}
                        alt="Live game preview feed"
                        className="screenshare-pip-thumb"
                        onClick={() => setChatLightboxUrl(sharedGameFrame.dataUrl)}
                        title="Click to zoom live game preview frame"
                      />
                    ) : (
                      <span className="screenshare-live-dot" />
                    )}
                    <div className="screenshare-meta">
                      <span className="screenshare-label">
                        <span className="screenshare-live-dot" /> Headless Game Stream
                      </span>
                      <span className="screenshare-sub">
                        {sharedGameFrame ? `${sharedGameFrame.width}×${sharedGameFrame.height} · Game preview only` : 'Syncing live game frame…'}
                      </span>
                    </div>
                    <button
                      type="button"
                      className="screenshare-action-btn"
                      onClick={() => {
                        if (sharedGameFrame?.dataUrl) {
                          setPendingChatImages((prev) => [...prev, sharedGameFrame.dataUrl].slice(0, 4))
                        } else {
                          attachPreviewFrameToChat()
                        }
                      }}
                      title="Attach current live game frame"
                    >
                      Snap
                    </button>
                    <button
                      type="button"
                      className="screenshare-action-btn danger"
                      onClick={stopScreenShare}
                      title="Stop headless game stream"
                    >
                      Stop
                    </button>
                  </div>
                )}

                {/* Pending Attached Images Strip */}
                {pendingChatImages.length > 0 && (
                  <div className="chat-pending-images">
                    {pendingChatImages.map((imgUrl, idx) => (
                      <div key={idx} className="chat-pending-thumb">
                        <img src={imgUrl} alt={`Attached ${idx + 1}`} onClick={() => setChatLightboxUrl(imgUrl)} />
                        <button
                          type="button"
                          className="chat-pending-remove"
                          onClick={() => setPendingChatImages((prev) => prev.filter((_, i) => i !== idx))}
                          aria-label="Remove image"
                        >
                          <X size={10} />
                        </button>
                      </div>
                    ))}
                  </div>
                )}

                {/* Textarea on the left, Up Arrow button at the right end */}
                <div className="vsc-composer-input-row">
                  <textarea
                    className="vsc-composer-textarea"
                    value={p.chat}
                    onChange={e => p.setChat(e.target.value)}
                    onPaste={(e) => {
                      const items = e.clipboardData?.items
                      if (!items) return
                      const imageFiles: Blob[] = []
                      for (let i = 0; i < items.length; i++) {
                        if (items[i].type.startsWith('image/')) {
                          const blob = items[i].getAsFile()
                          if (blob) imageFiles.push(blob)
                        }
                      }
                      if (imageFiles.length) {
                        e.preventDefault()
                        void attachChatImageBlobs(imageFiles)
                      }
                    }}
                    onKeyDown={e => {
                      if (e.key === 'Enter' && !e.shiftKey) {
                        e.preventDefault()
                        handleSendChat()
                      }
                    }}
                    placeholder={
                      !p.user?.has_api_key
                        ? "Connect a Gemini, Claude, or OpenAI API key to chat and build games with AI…"
                        : p.isAntigravityMode
                        ? (!hasMediaToolProvider(p.user?.connected_providers)
                          ? `Ask Antigravity (${getConnectedProviderIds(p.user?.connected_providers).map(getProviderShortLabel).join(' + ') || 'AI'})… paste/drop screenshots, build SVG/Canvas games & Web Audio SFX`
                          : "Ask Antigravity… paste/drop images, request AI sprites, voice audio, or web search")
                        : "Chat with Copilot… paste images, ask for sprites/audio or code changes"
                    }
                    rows={2}
                  />

                  {/* Up arrow / stop button always at the right end of the chatbox */}
                  <div className="vsc-composer-send-wrap">
                    {p.isAiGenerating ? (
                      <button
                        type="button"
                        className="vsc-chat-send-btn stop"
                        onClick={() => { inputQueueTokenRef.current += 1; p.stopAiGeneration?.() }}
                        title="Stop generation"
                      >
                        <Square size={8} fill="currentColor" />
                      </button>
                    ) : (
                      <button
                        type="button"
                        className="vsc-chat-send-btn"
                        disabled={(!p.chat.trim() && pendingChatImages.length === 0 && !(screenShareActive && sharedGameFrame?.dataUrl)) || (Boolean(p.user?.has_api_key) && !p.selectedModel)}
                        onClick={() => void handleSendChat()}
                        title={!p.user?.has_api_key ? 'Connect Gemini, Claude, or OpenAI key to send' : 'Send message (Enter)'}
                      >
                        <ArrowUp size={12} strokeWidth={2.2} />
                      </button>
                    )}
                  </div>
                </div>

                {/* Bottom Action Bar inside the card: Row 1 = Media & Modes, Row 2 = Model & Waterfall */}
                <div className="vsc-composer-toolbar">
                  <div className="vsc-toolbar-row">
                    <div className="vsc-toolbar-group">
                      {/* Attach Image from device */}
                      <button
                        type="button"
                        className="vsc-composer-icon-btn"
                        title="Attach image / mockup / screenshot (or paste/drop)"
                        aria-label="Attach image"
                        onClick={() => chatImageInputRef.current?.click()}
                      >
                        <ImageIcon size={12} />
                      </button>

                      {/* Attach live game preview screenshot */}
                      <button
                        type="button"
                        className="vsc-composer-icon-btn"
                        title="Attach live preview frame to chat"
                        aria-label="Attach live preview screenshot"
                        onClick={attachPreviewFrameToChat}
                      >
                        <Camera size={12} />
                      </button>

                      {/* Headless Game-Only Live Screen Share (Zero browser popup!) */}
                      <button
                        type="button"
                        className={`vsc-composer-icon-btn ${screenShareActive ? 'is-sharing' : ''}`}
                        title={screenShareActive ? 'Stop headless game stream' : 'Headless share ONLY your live game screen to AI (no popup)'}
                        aria-label={screenShareActive ? 'Stop headless game stream' : 'Share live game screen with AI'}
                        onClick={() => (screenShareActive ? stopScreenShare() : startScreenShare())}
                      >
                        {screenShareActive ? <ScreenShareOff size={12} /> : <ScreenShare size={12} />}
                      </button>

                      {/* Plan vs Build Mode Pill */}
                      {p.setAiMode && (
                        <button
                          type="button"
                          className={`vsc-chat-pill-btn ${p.aiMode === 'plan' ? 'is-active' : ''}`}
                          onClick={() => p.setAiMode?.(p.aiMode === 'plan' ? 'build' : 'plan')}
                          title={p.aiMode === 'plan' ? 'Plan Mode (Read-only analysis). Click to switch to Build Mode.' : 'Build Mode (Edits code + media/vision tools). Click for Plan Mode.'}
                        >
                          <span>{p.aiMode === 'plan' ? 'Plan' : 'Build'}</span>
                        </button>
                      )}

                      {/* Antigravity Pill */}
                      <button
                        type="button"
                        className={`vsc-chat-pill-btn ${p.isAntigravityMode ? 'is-active' : ''}`}
                        onClick={() => p.setIsAntigravityMode?.(!p.isAntigravityMode)}
                        title={p.isAntigravityMode ? "Antigravity Mode active (Full Autonomous Tools & Multi-AI Delegation). Click to turn OFF" : "Click to activate Antigravity Mode"}
                      >
                        <Code2 size={11} className="pill-agent-icon" />
                        <span>Antigravity</span>
                      </button>
                    </div>
                  </div>

                  <div className="vsc-toolbar-row vsc-toolbar-row-model">
                    {/* AI Model Selector (or accessible Connect Key button when 0 keys are connected!) */}
                    {p.user?.has_api_key && p.models.length > 0 ? (
                      <div className="vsc-chat-model-wrapper" title="Select any live model from your connected AI providers">
                        <Sparkles size={10} className="vsc-model-icon" />
                        <select
                          className="vsc-chat-model-select"
                          value={p.selectedModel}
                          onChange={e => p.setSelectedModel(e.target.value)}
                          aria-label="AI Model"
                        >
                          {(() => {
                            const dynamicModels = p.models.filter((m) => m.dynamic)
                            const staticModels = p.models.filter((m) => !m.dynamic)
                            const grouped = new Map<string, AiModelOption[]>()
                            for (const m of staticModels) {
                              const pid = inferModelProvider(m.id, m.provider)
                              const list = grouped.get(pid) || []
                              list.push(m)
                              grouped.set(pid, list)
                            }
                            const orderedGroupIds = [
                              ...AI_PROVIDERS.map((pr) => pr.id).filter((id) => (grouped.get(id)?.length || 0) > 0),
                              ...Array.from(grouped.keys()).filter((id) => !AI_PROVIDER_BY_ID[id as keyof typeof AI_PROVIDER_BY_ID]),
                            ]
                            const hasMultipleGroups = orderedGroupIds.length > 1
                            return (
                              <>
                                {dynamicModels.map((m) => (
                                  <option key={m.id} value={m.id}>
                                    {m.display_name}
                                  </option>
                                ))}
                                {hasMultipleGroups
                                  ? orderedGroupIds.map((pid) => (
                                      <optgroup
                                        key={pid}
                                        label={AI_PROVIDER_BY_ID[pid as keyof typeof AI_PROVIDER_BY_ID]?.displayName || pid}
                                      >
                                        {(grouped.get(pid) || []).map((m) => (
                                          <option key={m.id} value={m.id}>
                                            {m.display_name || m.id} ({m.id})
                                          </option>
                                        ))}
                                      </optgroup>
                                    ))
                                  : orderedGroupIds.flatMap((pid) => grouped.get(pid) || []).map((m) => (
                                      <option key={m.id} value={m.id}>
                                        {m.display_name || m.id} ({m.id})
                                      </option>
                                    ))}
                              </>
                            )
                          })()}
                        </select>
                        <ChevronDown size={9} className="vsc-model-chevron" />
                      </div>
                    ) : p.user?.has_api_key ? (
                      <button
                        type="button"
                        className="vsc-chat-pill-btn"
                        onClick={() => (p.onRefreshModels ? void p.onRefreshModels() : p.setModal('api-key'))}
                        title="No chat models loaded yet — click to retry syncing from your connected AI provider"
                        style={{ flex: 1, justifyContent: 'center', gap: 5 }}
                      >
                        <RefreshCw size={10} />
                        <span>Sync / Retry AI Models</span>
                      </button>
                    ) : (
                      <button
                        type="button"
                        className="vsc-chat-pill-btn"
                        onClick={() => p.setModal('api-key')}
                        title="Connect a Google Gemini, Anthropic Claude, or OpenAI API key"
                        style={{ flex: 1, justifyContent: 'center', gap: 5 }}
                      >
                        <Sparkles size={10} />
                        <span>Connect AI Key (Gemini / Claude / OpenAI)</span>
                      </button>
                    )}
                    {p.onRefreshModels && p.user?.has_api_key && (
                      <button
                        type="button"
                        className="vsc-chat-pill-btn"
                        onClick={() => void p.onRefreshModels?.()}
                        title="Refresh live chat models from connected AI provider(s)"
                        aria-label="Refresh live chat models"
                        style={{ padding: '3px 6px', flexShrink: 0 }}
                      >
                        <RefreshCw size={10} />
                      </button>
                    )}

                    {/* Waterfall & Setup Composite Pill */}
                    <div className={`vsc-composite-pill ${p.useWaterfall ? 'is-active' : ''}`}>
                      <button
                        type="button"
                        className="vsc-composite-left"
                        onClick={() => p.setUseWaterfall?.(!p.useWaterfall)}
                        title={p.useWaterfall ? "Waterfall is ON (cascades on failure). Click to turn OFF" : "Waterfall is OFF. Click to turn ON"}
                      >
                        <Zap size={10} className="vsc-pill-icon" />
                        <span>Waterfall</span>
                      </button>
                      <span className="vsc-composite-divider">|</span>
                      <button
                        type="button"
                        className="vsc-composite-right"
                        onClick={() => setWaterfallModalOpen(true)}
                        title="Configure Model Waterfall Cascade Sequence"
                      >
                        <SlidersHorizontal size={9} />
                        <span>Setup</span>
                      </button>
                    </div>
                  </div>
                </div>
              </div>
            </div>
          </aside>
        )}
      </div>

      {/* VS Code Native Status Bar Footer */}
      <footer className="vsc-ide-footer" role="contentinfo" aria-label="Status Bar">
        <div className="vsc-footer-left">
          <button
            type="button"
            className="vsc-footer-item"
            title={`Workspace status: ${p.saveState || 'Saved'}`}
            onClick={() => p.notify(`Workspace status: ${p.saveState || 'All changes saved'}`)}
          >
            {p.saveState?.toLowerCase().includes('saving') ? (
              <Loader2 size={13} className="animate-spin" />
            ) : p.saveState?.toLowerCase().includes('fail') ? (
              <AlertTriangle size={13} className="icon-err" />
            ) : (
              <Check size={13} />
            )}
            <span>{p.saveState || 'Saved'}</span>
          </button>

          <button
            type="button"
            className={`vsc-footer-item ${errorCount > 0 ? 'vsc-footer-problems-has-errors' : ''}`}
            title={`${errorCount} error(s), ${warnCount} warning(s). Click to view in Terminal.`}
            onClick={() => { setTermFilter(errorCount > 0 ? 'errors' : 'all'); p.setTerminalOpen(true) }}
          >
            <XCircle size={13} className={errorCount > 0 ? 'icon-err' : ''} />
            <span>{errorCount}</span>
            <AlertTriangle size={13} />
            <span>{warnCount}</span>
          </button>

          <button
            type="button"
            className={`vsc-footer-item vsc-footer-hide-mobile ${p.terminalOpen ? 'active' : ''}`}
            title="Toggle Integrated Terminal"
            onClick={() => p.setTerminalOpen(!p.terminalOpen)}
          >
            <Terminal size={13} />
            <span>Terminal</span>
          </button>

          <button
            type="button"
            className={`vsc-footer-item vsc-footer-hide-mobile ${previewOpen ? 'active' : ''}`}
            title="Toggle Isolated Live Preview"
            onClick={() => setPreviewOpen(!previewOpen)}
          >
            <Radio size={13} />
            <span>{compiledSrcDoc ? 'esbuild Live' : 'Sandbox Preview'}</span>
          </button>
        </div>

        <div className="vsc-footer-right">
          <button
            type="button"
            className="vsc-footer-item vsc-footer-hide-mobile"
            title="Current Cursor Position"
            onClick={() => editorRef.current?.focus()}
          >
            <span>Ln {cursorPos.line}, Col {cursorPos.col}</span>
          </button>

          <span className="vsc-footer-item vsc-footer-hide-mobile" title="Indentation: 2 spaces">
            <span>Spaces: 2</span>
          </span>

          <span className="vsc-footer-item vsc-footer-hide-mobile" title="File Encoding">
            <span>UTF-8</span>
          </span>

          <span className="vsc-footer-item vsc-footer-hide-mobile" title="End of Line Sequence">
            <span>LF</span>
          </span>

          <span className="vsc-footer-item vsc-footer-hide-mobile" title={`Language Mode: ${activeLangLabel}`}>
            <span>{activeLangLabel}</span>
          </span>

          <button
            type="button"
            className={`vsc-footer-item vsc-footer-ai-item ${p.isAiGenerating ? 'pulse-ai' : ''} ${aiChatOpen ? 'active' : ''}`}
            title={p.user?.has_api_key
              ? `AI Assistant (${p.isAntigravityMode ? 'Antigravity Agent' : 'Standard Copilot'}): ${p.selectedModel || 'Auto'}. Click to toggle chat.`
              : 'No AI API key connected — click to connect Gemini, Claude, or OpenAI'}
            onClick={() => (p.user?.has_api_key ? setAiChatOpen(!aiChatOpen) : p.setModal('api-key'))}
          >
            <Sparkles size={13} />
            <span>
              {p.user?.has_api_key
                ? `${p.isAntigravityMode ? 'Antigravity' : 'Copilot'}: ${(p.selectedModel || 'auto').replace(/^models\//, '').replace(/^antigravity-/, '')}`
                : 'Connect AI Key'}
            </span>
          </button>

          <button
            type="button"
            className="vsc-footer-item"
            title={errorCount > 0 ? `${errorCount} runtime error(s) in Terminal` : 'Project status & alerts'}
            onClick={() => {
              if (errorCount > 0 || warnCount > 0) {
                setTermFilter('errors')
                p.setTerminalOpen(true)
              } else {
                runQuickDiagnostics()
              }
            }}
          >
            <Bell size={13} />
          </button>
        </div>
      </footer>
      {contextMenu && (
        <div
          className="vsc-context-menu"
          style={{ left: `${contextMenu.x}px`, top: `${contextMenu.y}px` }}
          onClick={e => e.stopPropagation()}
        >
          {contextMenu.item?.kind === 'file' && (
            <>
              <div className="context-menu-header">{contextMenu.item.path}</div>
              <button onClick={() => { openFileTab(contextMenu.item!.path); setContextMenu(null) }}>
                <FileCode2 size={13} />
                <span>Open File</span>
              </button>
              {contextMenu.item.path !== 'index.html' && (
                <button onClick={() => { setRenamingItem(contextMenu.item!); setContextMenu(null) }}>
                  <Pencil size={13} />
                  <span>Rename File…</span>
                </button>
              )}
              <button onClick={() => {
                navigator.clipboard?.writeText(contextMenu.item!.path)?.catch(() => {})
                p.notify(`Copied "${contextMenu.item!.path}"`)
                setContextMenu(null)
              }}>
                <Copy size={13} />
                <span>Copy Path</span>
              </button>
              <button onClick={() => { downloadFile(contextMenu.item!.path); setContextMenu(null) }}>
                <Download size={13} />
                <span>Download File</span>
              </button>
              {contextMenu.item!.path !== 'index.html' && (
                <button onClick={() => { setMoveModalItem(contextMenu.item!); setContextMenu(null) }}>
                  <FolderInput size={13} />
                  <span>Move to Folder…</span>
                </button>
              )}
              <div className="context-menu-sep" />
              {contextMenu.item.path !== 'index.html' && (
                <button className="danger" onClick={() => {
                  const path = contextMenu.item!.path
                  setContextMenu(null)
                  setConfirmDialog({
                    title: `Delete ${path.split('/').pop() || path}?`,
                    message: `Permanently delete "${path}" from this project?`,
                    confirmLabel: 'Delete File',
                    danger: true,
                    onConfirm: async () => {
                      setProcessingPath(path)
                      try { await p.deleteProjectFile(path) } finally { setProcessingPath(null) }
                    },
                  })
                }}>
                  <Trash2 size={13} />
                  <span>Delete File</span>
                </button>
              )}
            </>
          )}

          {contextMenu.item?.kind === 'folder' && (
            <>
              <div className="context-menu-header">📁 {contextMenu.item.path}</div>
              <button onClick={() => { startCreate('file', contextMenu.item!.path); setContextMenu(null) }}>
                <FilePlus size={13} />
                <span>New File in Folder…</span>
              </button>
              <button onClick={() => { startCreate('folder', contextMenu.item!.path); setContextMenu(null) }}>
                <FolderPlus size={13} />
                <span>New Folder in Folder…</span>
              </button>
              <button onClick={() => { setRenamingItem(contextMenu.item!); setContextMenu(null) }}>
                <Pencil size={13} />
                <span>Rename Folder…</span>
              </button>
              <button onClick={() => {
                navigator.clipboard?.writeText(contextMenu.item!.path)?.catch(() => {})
                p.notify(`Copied "${contextMenu.item!.path}"`)
                setContextMenu(null)
              }}>
                <Copy size={13} />
                <span>Copy Path</span>
              </button>
              <div className="context-menu-sep" />
              <button className="danger" onClick={() => {
                const path = contextMenu.item!.path
                setContextMenu(null)
                void deleteFolder(path)
              }}>
                <Trash2 size={13} />
                <span>Delete Folder</span>
              </button>
            </>
          )}

          {!contextMenu.item && (
            <>
              <div className="context-menu-header">PROJECT EXPLORER</div>
              <button onClick={() => { startCreate('file', ''); setContextMenu(null) }}>
                <FilePlus size={13} />
                <span>New File…</span>
              </button>
              <button onClick={() => { startCreate('folder', ''); setContextMenu(null) }}>
                <FolderPlus size={13} />
                <span>New Folder…</span>
              </button>
              <button onClick={() => { triggerUpload(); setContextMenu(null) }}>
                <Upload size={13} />
                <span>Upload Asset…</span>
              </button>
              <div className="context-menu-sep" />
              <button onClick={() => { setContextMenu(null); void handleRefresh() }}>
                <RefreshCw size={13} />
                <span>Refresh Explorer</span>
              </button>
              <button onClick={() => { expandAllFolders(); setContextMenu(null) }}>
                <FolderOpen size={13} />
                <span>Expand All Folders</span>
              </button>
              <button onClick={() => { collapseAllFolders(); setContextMenu(null) }}>
                <FolderMinus size={13} />
                <span>Collapse All Folders</span>
              </button>
            </>
          )}
        </div>
      )}

      {/* Move to Folder Modal */}
      {moveModalItem && (
        <div
          className="vsc-move-modal-backdrop"
          role="dialog"
          aria-modal="true"
          aria-label="Move item to folder"
          onMouseDown={(e) => e.target === e.currentTarget && setMoveModalItem(null)}
        >
          <div className="vsc-move-modal">
            <div className="vsc-modal-header">
              <div className="vsc-modal-title">
                <FolderInput size={15} className="text-accent" />
                <span>Move {moveModalItem.kind === 'folder' ? 'Folder' : 'File'}</span>
              </div>
              <button className="vsc-tool-btn" onClick={() => setMoveModalItem(null)}>
                <X size={14} />
              </button>
            </div>

            <div className="vsc-move-source-info">
              Moving: <code>{moveModalItem.path}</code>
            </div>

            <div className="vsc-move-list-title">Select destination folder:</div>

            <div className="vsc-move-folders-list">
              <button
                className="vsc-move-folder-item"
                onClick={() => {
                  const item = moveModalItem
                  setMoveModalItem(null)
                  void moveItem(item.path, '', item.kind)
                }}
              >
                <Folder size={14} />
                <span>/ (Project Root)</span>
              </button>

              {existingFolderPaths.map((folder: string) => {
                if (moveModalItem.kind === 'folder' && (folder === moveModalItem.path || folder.startsWith(`${moveModalItem.path}/`))) {
                  return null
                }
                return (
                  <button
                    key={folder}
                    className="vsc-move-folder-item"
                    onClick={() => {
                      const item = moveModalItem
                      setMoveModalItem(null)
                      void moveItem(item.path, folder, item.kind)
                    }}
                  >
                    <Folder size={14} />
                    <span>{folder}</span>
                  </button>
                )
              })}
            </div>

            <div className="vsc-move-custom-divider">
              <span>or enter a folder path</span>
            </div>

            <div className="vsc-move-custom-input-group">
              <input
                className="vsc-move-input"
                placeholder="e.g. src/entities or assets/audio"
                value={customMoveTarget}
                onChange={e => setCustomMoveTarget(e.target.value)}
                onKeyDown={e => {
                  if (e.key === 'Enter' && customMoveTarget.trim()) {
                    const item = moveModalItem
                    const target = customMoveTarget.trim()
                    setMoveModalItem(null)
                    setCustomMoveTarget('')
                    void moveItem(item.path, target, item.kind)
                  }
                }}
              />
              <button
                className="vsc-btn vsc-btn-primary"
                disabled={!customMoveTarget.trim()}
                onClick={() => {
                  if (customMoveTarget.trim()) {
                    const item = moveModalItem
                    const target = customMoveTarget.trim()
                    setMoveModalItem(null)
                    setCustomMoveTarget('')
                    void moveItem(item.path, target, item.kind)
                  }
                }}
              >
                Move
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Configure Model Waterfall Modal */}
      {waterfallModalOpen && (
        <div
          className="modal-backdrop"
          role="dialog"
          aria-modal="true"
          aria-label="Configure Model Waterfall"
          onMouseDown={(e) => e.target === e.currentTarget && setWaterfallModalOpen(false)}
        >
          <div className="modal-card modal-waterfall">
            <button className="modal-close" onClick={() => setWaterfallModalOpen(false)} aria-label="Close">
              <X size={17} />
            </button>
            <div className="eyebrow">AI ARCHITECTURE & FAILOVER</div>
            <h2>Configure Model Waterfall</h2>
            <p className="modal-subtitle">
              When your chosen model hits rate limits (429), overload (529/503), or output token caps, execution automatically cascades down this list—including cross-provider failovers across Gemini, Claude, and OpenAI—without losing progress.
            </p>

            <div className="waterfall-list-container">
              <div className="waterfall-list-header">
                <span>Cascade Sequence (First ➔ Last)</span>
                <span className="waterfall-count">{customWaterfall.length} model{customWaterfall.length === 1 ? '' : 's'}</span>
              </div>
              <div className="waterfall-list">
                {customWaterfall.map((modName, idx) => {
                  const modProv = inferModelProvider(modName)
                  const provConnected = isProviderConnected(p.user?.connected_providers, modProv)
                  return (
                    <div key={`${modName}-${idx}`} className="waterfall-item-row">
                      <span className="waterfall-alias-tag">M{idx + 1}</span>
                      <span className="waterfall-model-name">
                        {modName}{' '}
                        <small style={{ opacity: 0.65, fontSize: 10 }}>
                          ({getProviderShortLabel(modProv)})
                        </small>
                        {!provConnected && (
                          <small style={{ marginLeft: 6, color: '#fbbf24', fontSize: 10, fontWeight: 600 }}>
                            · Disconnected
                          </small>
                        )}
                      </span>
                      <div className="waterfall-item-actions">
                        <button
                          type="button"
                          className="wf-action-btn"
                          title="Move Up"
                          disabled={idx === 0}
                          onClick={() => {
                            if (idx === 0) return
                            const next = [...customWaterfall]
                            const temp = next[idx - 1]
                            next[idx - 1] = next[idx]
                            next[idx] = temp
                            setCustomWaterfall(next)
                          }}
                        >
                          ▲
                        </button>
                        <button
                          type="button"
                          className="wf-action-btn"
                          title="Move Down"
                          disabled={idx === customWaterfall.length - 1}
                          onClick={() => {
                            if (idx === customWaterfall.length - 1) return
                            const next = [...customWaterfall]
                            const temp = next[idx + 1]
                            next[idx + 1] = next[idx]
                            next[idx] = temp
                            setCustomWaterfall(next)
                          }}
                        >
                          ▼
                        </button>
                        <button
                          type="button"
                          className="wf-action-btn delete"
                          title="Remove from Waterfall"
                          disabled={customWaterfall.length <= 1}
                          onClick={() => {
                            if (customWaterfall.length <= 1) return
                            setCustomWaterfall(customWaterfall.filter((_, i) => i !== idx))
                          }}
                        >
                          ✕
                        </button>
                      </div>
                    </div>
                  )
                })}
              </div>
            </div>

            <div className="waterfall-add-section">
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 6 }}>
                <label className="wf-add-label" style={{ marginBottom: 0 }}>
                  Add Fallback Model ({p.models.filter(m => !m.dynamic).length} live chat models · max 15)
                </label>
                {p.onRefreshModels && p.user?.has_api_key && (
                  <button
                    type="button"
                    className="button button-outline button-small"
                    style={{ fontSize: 11, padding: '2px 8px' }}
                    onClick={() => void p.onRefreshModels?.()}
                  >
                    <RefreshCw size={11} /> Sync Latest
                  </button>
                )}
              </div>
              <div className="wf-add-controls">
                <select
                  className="wf-select-model"
                  value={selectedNewFallback}
                  onChange={e => setSelectedNewFallback(e.target.value)}
                  disabled={customWaterfall.length >= 15}
                >
                  <option value="">{customWaterfall.length >= 15 ? '-- Maximum 15 models reached --' : '-- Select model to add --'}</option>
                  {p.models
                    .filter(m => {
                      if (m.dynamic) return false
                      const normCandidate = normalizeWaterfallId(m.id)
                      return !customWaterfall.some(existing => normalizeWaterfallId(existing) === normCandidate)
                    })
                    .map(m => {
                      const provTag = getProviderShortLabel(inferModelProvider(m.id, m.provider))
                      const cleanId = m.id.replace('models/', '')
                      return (
                        <option key={m.id} value={cleanId}>
                          [{provTag}] {m.display_name} ({cleanId})
                        </option>
                      )
                    })
                  }
                </select>
                <button
                  type="button"
                  className="button button-outline button-small wf-add-btn"
                  disabled={!selectedNewFallback || customWaterfall.length >= 15 || customWaterfall.some(existing => normalizeWaterfallId(existing) === normalizeWaterfallId(selectedNewFallback))}
                  onClick={() => {
                    if (!selectedNewFallback || customWaterfall.length >= 15) return
                    const normSel = normalizeWaterfallId(selectedNewFallback)
                    if (customWaterfall.some(existing => normalizeWaterfallId(existing) === normSel)) return
                    setCustomWaterfall(prev => [...prev, selectedNewFallback])
                    setSelectedNewFallback('')
                  }}
                >
                  + Add Model
                </button>
              </div>
            </div>

            <div className="waterfall-modal-footer">
              <button
                type="button"
                className="wf-cancel-btn"
                onClick={() => setWaterfallModalOpen(false)}
              >
                Cancel
              </button>
              <button
                type="button"
                className="wf-save-btn"
                disabled={isSavingWaterfall || customWaterfall.length === 0}
                onClick={async () => {
                  setIsSavingWaterfall(true)
                  try {
                    if (p.updateWaterfall) {
                      await p.updateWaterfall(customWaterfall)
                    }
                    setWaterfallModalOpen(false)
                  } catch {
                    // Error toast already emitted by updateWaterfall
                  } finally {
                    setIsSavingWaterfall(false)
                  }
                }}
              >
                {isSavingWaterfall ? 'Saving to Profile…' : 'Save Waterfall to Profile'}
              </button>
            </div>
          </div>
        </div>
      )}

      {showCoverModal && (
        <div
          className="vsc-modal-overlay"
          role="dialog"
          aria-modal="true"
          aria-label="Game Cover Preview"
          onMouseDown={(e) => e.target === e.currentTarget && setShowCoverModal(false)}
        >
          <div className="vsc-modal-box cover-preview-dialog">
            <div className="vsc-modal-header">
              <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                <Camera size={16} className="text-lilac" />
                <h3>Game Cover Preview</h3>
              </div>
              <button className="vsc-modal-close" onClick={() => setShowCoverModal(false)}>
                <X size={15} />
              </button>
            </div>
            <div className="cover-preview-dialog-body" style={{ padding: '16px' }}>
              <div className="cover-preview-img-wrap">
                <img src={lastSnapshot || p.currentGame?.thumbnail || ''} alt="Current game snapshot" />
              </div>
              <p className="cover-preview-dialog-note">
                This full-screen screenshot is used across the Arcade catalog, your Creator Profile, and game cards. Click the <strong>Camera button</strong> anytime in the Studio to re-capture and replace it.
              </p>
            </div>
            <div className="vsc-modal-footer">
              <button
                type="button"
                className="vsc-btn vsc-btn-secondary"
                onClick={() => {
                  setShowCoverModal(false)
                  void snapCover()
                }}
              >
                <Camera size={13} />
                <span>Re-capture Now</span>
              </button>
              <button
                type="button"
                className="vsc-btn vsc-btn-primary"
                onClick={() => setShowCoverModal(false)}
              >
                Close
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Command Palette (Ctrl+K / Ctrl+P) */}
      <CommandPalette
        open={paletteOpen}
        onClose={() => setPaletteOpen(false)}
        files={p.tree.map((f) => f.name)}
        onOpenFile={(path) => openFileTab(path)}
        actions={[
          { id: 'cmd-screenshare', label: screenShareActive ? 'Stop Live Screen Share' : 'Share Screen Live with AI', hint: 'Vision', icon: 'preview', run: () => (screenShareActive ? stopScreenShare() : void startScreenShare()) },
          { id: 'cmd-picker', label: pickerActive ? 'Disable Element Picker' : 'Enable Click-to-Edit Element Picker', hint: 'Preview', icon: 'picker', run: () => { const n = !pickerActive; setPickerActive(n); postToPreview({ type: 'yulya:set-picker', active: n }) } },
          { id: 'cmd-diagnostics', label: 'Run Static Project Diagnostics', hint: 'Audit', icon: 'terminal', run: () => runQuickDiagnostics() },
          { id: 'cmd-providers', label: 'Inspect AI Providers & Specialist Agents', hint: 'Multi-Agent', icon: 'ai', run: () => void inspectProvidersAndAgents() },
          { id: 'cmd-format', label: 'Format Current Document', hint: 'Shift+Alt+F', icon: 'file', run: () => void formatDocument() },
          { id: 'cmd-preview', label: previewOpen ? 'Collapse Live Preview' : 'Expand Live Preview', hint: 'View', icon: 'preview', run: () => setPreviewOpen(!previewOpen) },
          { id: 'cmd-terminal', label: p.terminalOpen ? 'Hide Terminal Console' : 'Show Terminal Console', hint: 'View', icon: 'terminal', run: () => p.setTerminalOpen(!p.terminalOpen) },
          { id: 'cmd-ai', label: aiChatOpen ? 'Close Copilot Chat' : 'Open Copilot Chat', hint: 'AI', icon: 'ai', run: () => setAiChatOpen(!aiChatOpen) },
          { id: 'cmd-zip', label: 'Export Project as ZIP', hint: 'Download', icon: 'download', run: () => p.onDownloadZip?.() },
          { id: 'cmd-settings', label: 'Open Account & Security Settings', hint: 'Settings', icon: 'settings', run: () => p.setPage('settings') },
        ]}
      />

      {/* Accessible In-App Confirmation Dialog (replaces blocking native window.confirm) */}
      {confirmDialog && (
        <div
          className="vsc-modal-overlay"
          role="alertdialog"
          aria-modal="true"
          aria-label={confirmDialog.title}
          onMouseDown={(e) => e.target === e.currentTarget && !confirmBusy && setConfirmDialog(null)}
        >
          <div className="vsc-modal-box" style={{ maxWidth: 420 }}>
            <div className="vsc-modal-header">
              <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                <AlertTriangle size={15} className={confirmDialog.danger ? 'icon-err' : 'text-lilac'} />
                <h3>{confirmDialog.title}</h3>
              </div>
              <button
                type="button"
                className="vsc-modal-close"
                disabled={confirmBusy}
                onClick={() => setConfirmDialog(null)}
                aria-label="Cancel"
              >
                <X size={15} />
              </button>
            </div>
            <div style={{ padding: '14px 16px', fontSize: 13, lineHeight: 1.5, color: '#cbd5e1' }}>
              {confirmDialog.message}
            </div>
            <div className="vsc-modal-footer">
              <button
                type="button"
                className="vsc-btn vsc-btn-secondary"
                disabled={confirmBusy}
                onClick={() => setConfirmDialog(null)}
              >
                Cancel
              </button>
              <button
                type="button"
                className={confirmDialog.danger ? 'vsc-btn vsc-btn-danger' : 'vsc-btn vsc-btn-primary'}
                disabled={confirmBusy}
                style={confirmDialog.danger ? { background: '#ef4444', color: '#fff', borderColor: '#ef4444' } : undefined}
                onClick={async () => {
                  const action = confirmDialog.onConfirm
                  setConfirmBusy(true)
                  try {
                    await action()
                    setConfirmDialog(null)
                  } catch (err) {
                    p.notify(err instanceof Error ? err.message : 'Could not complete action')
                  } finally {
                    setConfirmBusy(false)
                  }
                }}
              >
                {confirmBusy ? 'Working…' : confirmDialog.confirmLabel}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Full-Screen Chat Image Lightbox */}
      {chatLightboxUrl && (
        <div
          className="chat-lightbox-backdrop"
          role="dialog"
          aria-modal="true"
          aria-label="Full-size image preview"
          onMouseDown={(e) => e.target === e.currentTarget && setChatLightboxUrl(null)}
        >
          <div className="chat-lightbox-content">
            <button type="button" className="chat-lightbox-close" onClick={() => setChatLightboxUrl(null)} aria-label="Close image preview">
              <X size={18} />
            </button>
            <img src={chatLightboxUrl} alt="Full preview" className="chat-lightbox-img" />
          </div>
        </div>
      )}
    </div>
  )
}


function FileIcon({ name }: { name: string }) {
  const ext = name.split('.').pop()?.toLowerCase()
  if (ext === 'html' || ext === 'htm') return <FileCode2 size={14} className="icon-html" />
  if (ext === 'css') return <Braces size={14} className="icon-css" />
  if (['png', 'jpg', 'jpeg', 'webp', 'gif', 'svg', 'ico'].includes(ext ?? '')) return <FileImage size={14} className="icon-image" />
  if (['mp3', 'wav', 'ogg', 'm4a', 'mp4', 'webm'].includes(ext ?? '')) return <Volume2 size={14} className="icon-audio" />
  if (ext === 'json') return <Braces size={14} className="icon-json" />
  return <Code2 size={14} className="icon-js" />
}

function IdeProfileMenu({
  user,
  align,
  onClose,
  onGoProfile,
  onOpenSettings,
  onOpenArcade,
  onOpenDocs,
  onDownloadZip,
  onNotify
}: {
  user: User | null
  align: 'top' | 'bottom'
  onClose: () => void
  onGoProfile: () => void
  onOpenSettings: () => void
  onOpenArcade: () => void
  onOpenDocs?: () => void
  onDownloadZip?: () => void
  onNotify: (msg: string) => void
}) {
  const initial = user?.display_name?.[0]?.toUpperCase() || user?.username?.[0]?.toUpperCase() || 'Y'
  const displayName = user?.display_name || user?.username || 'Creator'
  const username = user?.username ? `@${user.username}` : '@creator'
  const hasKey = Boolean(user?.has_api_key)
  const [menuAvatarBroken, setMenuAvatarBroken] = useState(false)
  useEffect(() => { setMenuAvatarBroken(false) }, [user?.avatar])

  return (
    <div className={`vsc-profile-popover ${align === 'top' ? 'vsc-popover-top' : 'vsc-popover-bottom'}`}>
      <div className="vsc-popover-header">
        <div className="vsc-popover-avatar">
          {user?.avatar && !menuAvatarBroken ? (
            <img src={user.avatar} alt={displayName} className="vsc-popover-avatar-img" referrerPolicy="no-referrer" onError={() => setMenuAvatarBroken(true)} />
          ) : (
            <span>{initial}</span>
          )}
        </div>
        <div className="vsc-popover-info">
          <div className="vsc-popover-name" title={displayName}>{displayName}</div>
          <div className="vsc-popover-username">{username}</div>
          <div className={`vsc-popover-badge ${hasKey ? 'badge-active' : 'badge-idle'}`}>
            <span className="vsc-popover-badge-dot" />
            {(() => {
              const ids = getConnectedProviderIds(user?.connected_providers)
              if (ids.length === 0) return hasKey ? 'AI Key Ready' : 'No AI Key'
              return `${ids.map((id) => getProviderShortLabel(id)).join(' + ')} Ready`
            })()}
          </div>
        </div>
      </div>

      <div className="vsc-popover-divider" />

      <div className="vsc-popover-actions">
        <button
          type="button"
          className="vsc-popover-item"
          onClick={() => {
            onClose()
            onGoProfile()
          }}
        >
          <UserIcon size={15} />
          <div className="vsc-popover-item-text">
            <span>My Profile & Games</span>
            <small>Manage portfolio and project settings</small>
          </div>
        </button>

        <button
          type="button"
          className="vsc-popover-item"
          onClick={() => {
            onClose()
            onOpenSettings()
          }}
        >
          <Settings2 size={15} />
          <div className="vsc-popover-item-text">
            <span>AI Keys &amp; Models</span>
            <small>Connect &amp; manage Gemini, Claude &amp; OpenAI keys</small>
          </div>
        </button>

        <button
          type="button"
          className="vsc-popover-item"
          onClick={() => {
            onClose()
            onOpenArcade()
          }}
        >
          <Gamepad2 size={15} />
          <div className="vsc-popover-item-text">
            <span>Explore Arcade</span>
            <small>Play community games in new tab</small>
          </div>
        </button>

        {onOpenDocs && (
          <button
            type="button"
            className="vsc-popover-item"
            onClick={() => {
              onClose()
              onOpenDocs()
            }}
          >
            <BookOpen size={15} />
            <div className="vsc-popover-item-text">
              <span>Documentation & Guides</span>
              <small>Explore A to Z studio features & guides</small>
            </div>
          </button>
        )}

        {onDownloadZip && (
          <button
            type="button"
            className="vsc-popover-item"
            onClick={() => {
              onClose()
              onDownloadZip()
            }}
          >
            <Download size={15} />
            <div className="vsc-popover-item-text">
              <span>Export Game (.zip)</span>
              <small>Download project files archive</small>
            </div>
          </button>
        )}

        <button
          type="button"
          className="vsc-popover-item"
          onClick={() => {
            onClose()
            onNotify('Shortcuts: Ctrl/Cmd+S saves • Enter sends in chat • Shift+Enter adds new line')
          }}
        >
          <CircleHelp size={15} />
          <div className="vsc-popover-item-text">
            <span>Help & Shortcuts</span>
            <small>Editor hotkeys and quick reference</small>
          </div>
        </button>
      </div>

      <div className="vsc-popover-divider" />

      <button
        type="button"
        className="vsc-popover-item vsc-popover-exit"
        onClick={() => {
          onClose()
          onGoProfile()
        }}
      >
        <LogOut size={15} />
        <div className="vsc-popover-item-text">
          <span>Exit Studio</span>
          <small>Leave editor and return to profile</small>
        </div>
      </button>
    </div>
  )
}
