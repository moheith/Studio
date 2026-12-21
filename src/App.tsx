import { lazy, Suspense, useEffect, useMemo, useRef, useState } from 'react'
import type * as React from 'react'
import {
  ArrowDown, ArrowRight, ArrowUpRight, Box, Check, Code2, Cpu, Eye, Gamepad2,
  Globe2, Layers, LockKeyhole, Mail, Menu,
  Play, ShieldCheck, Sparkles, Wand2,
  X, Zap,
} from 'lucide-react'
import {
  api, clearProjectEtags, deleteFile, deleteFileEtag, downloadProjectZip, getFile,
  renameProjectFileApi, resolveApiUrl, saveFile, saveProjectThumbnail, seedFileEtag,
  setCsrfToken, streamSse, updateProjectDetails, uploadAsset
} from './api'
import { projectNeedsTranspile } from './lib/esbuildBundler'
import {
  AI_PROVIDERS,
  AI_PROVIDER_BY_ID,
  EMPTY_CONNECTED_PROVIDERS,
  formatConnectedProvidersList,
  getConnectedProviderIds,
  getProviderShortLabel,
  hasAnyConnectedProvider,
  normalizeConnectedProviders,
  type AiProviderId,
} from './lib/aiProviders'
import LoginPage from './pages/LoginPage'
import RegisterPage from './pages/RegisterPage'
import VerifyEmailPage from './pages/VerifyEmailPage'
import ProfilePage from './pages/ProfilePage'
import PublicProfilePage from './pages/PublicProfilePage'
import StudioPage from './pages/StudioPage'
import ArcadePage from './pages/ArcadePage'
import PlayGamePage from './pages/PlayGamePage'
import TemplatesPage from './pages/TemplatesPage'
import SettingsPage from './pages/SettingsPage'
import DocsPage from './pages/DocsPage'
import TermsPage from './pages/TermsPage'
import PrivacyPolicyPage from './pages/PrivacyPolicyPage'
import SetupProfilePage from './pages/SetupProfilePage'
import StudioBootLoader from './components/StudioBootLoader'
import StudioShowcase from './components/StudioShowcase'
import ProfileMenu from './components/ProfileMenu'
import type { AiModelOption, ChatMessage, ChatToolAction, ConnectedProviders, FileEntry, Game, Page, User } from './types'

const Hero3DCanvas = lazy(() => import('./components/Hero3DCanvas'))
function safeDecodeURIComponent(value: string): string {
  try {
    return decodeURIComponent(value)
  } catch {
    return value
  }
}

function projectToGame(value: Record<string, unknown>): Game {
  const id = String(value.slug ?? value.id ?? 'project')
  const username = String(value.username ?? 'creator')
  const rawThumb = value.thumbnail_url ?? value.thumbnail
  return {
    id,
    projectId: String(value.id ?? ''),
    title: String(value.title ?? id),
    creator: username,
    genre: String(value.genre ?? 'ARCADE'),
    color: '#c7a6ff',
    art: String(value.art ?? '✦'),
    plays: String(value.plays ?? 0),
    description: String(value.description ?? 'A game made in Yulya Studio.'),
    visibility: value.visibility === 'public' ? 'public' : 'private',
    thumbnail: rawThumb ? resolveApiUrl(String(rawThumb)) : undefined,
    allow_remix: Boolean(value.allow_remix),
    likes_count: Number(value.likes_count ?? 0),
    play_url: value.play_url ? String(value.play_url) : undefined,
    share_url: value.share_url ? String(value.share_url) : undefined,
    created_at: typeof value.created_at === 'number' ? value.created_at : undefined,
    updated_at: typeof value.updated_at === 'number' ? value.updated_at : undefined,
  }
}
function publicGameUrl(username: string, slug: string) {
  const origin = window.location.origin.replace(/\/$/, '')
  return `${origin}/${encodeURIComponent(username)}/${encodeURIComponent(slug)}`
}

const TEXT_FILE_EXT_RE = /\.(html|htm|css|js|mjs|cjs|ts|tsx|jsx|json|md|glsl|vert|frag|svg|txt|csv|tsv|atlas|fnt|obj|mtl)$/i
const SUPPORTED_FILE_EXT_RE = /\.(html|htm|css|js|mjs|cjs|ts|tsx|jsx|json|md|glsl|vert|frag|svg|txt|csv|tsv|atlas|fnt|obj|mtl|png|jpe?g|webp|gif|ico|mp3|wav|ogg|m4a|mp4|webm|woff2?|ttf|otf|glb|gltf)$/i

function inferMonacoLanguage(path: string): string {
  const low = path.toLowerCase()
  if (low.endsWith('.html') || low.endsWith('.htm')) return 'html'
  if (low.endsWith('.svg') || low.endsWith('.xml')) return 'xml'
  if (low.endsWith('.css')) return 'css'
  if (low.endsWith('.json')) return 'json'
  if (low.endsWith('.ts') || low.endsWith('.tsx')) return 'typescript'
  if (low.endsWith('.md')) return 'markdown'
  if (low.endsWith('.txt') || low.endsWith('.csv') || low.endsWith('.tsv') || low.endsWith('.atlas') || low.endsWith('.fnt') || low.endsWith('.obj') || low.endsWith('.mtl')) return 'plaintext'
  if (low.endsWith('.glsl') || low.endsWith('.vert') || low.endsWith('.frag')) return 'c'
  return 'javascript'
}

const RESERVED_TOP_ROUTES = new Set([
  'api', 'arcade', 'templates', 'settings', 'docs', 'terms', 'privacy',
  'login', 'register', 'verify-email', 'reset-password', 'setup-profile',
  'profile', 'studio', 'not-found', 'auth', 'assets', 'static', 'play',
  'og', 'admin', 'health', 'legal',
])

function editorPath(username: string, slug: string) {
  return `/${encodeURIComponent(username)}/${encodeURIComponent(slug)}/edit`
}

const SAFE_RETURN_TO_RE = /^\/[a-z0-9_]{3,24}\/[a-z0-9-]{1,48}\/edit$/i

function safeLocalGet(key: string): string | null {
  try { return window.localStorage.getItem(key) } catch { return null }
}
function safeLocalSet(key: string, val: string) {
  try { window.localStorage.setItem(key, val) } catch {}
}
function safeLocalRemove(key: string) {
  try { window.localStorage.removeItem(key) } catch {}
}
function safeSessionGet(key: string): string | null {
  try { return window.sessionStorage.getItem(key) } catch { return null }
}
function safeSessionSet(key: string, val: string) {
  try { window.sessionStorage.setItem(key, val) } catch {}
}
function safeSessionRemove(key: string) {
  try { window.sessionStorage.removeItem(key) } catch {}
}
function readValidReturnTo(): string | null {
  const val = safeSessionGet('yulya:return-to')
  safeSessionRemove('yulya:return-to')
  if (!val || val.startsWith('//') || !SAFE_RETURN_TO_RE.test(val)) return null
  return val
}

function editorRoute() {
  const parts = window.location.pathname.split('/').filter(Boolean).map(safeDecodeURIComponent)
  return parts.length === 3 && parts[2] === 'edit' ? { username: parts[0].toLowerCase(), slug: parts[1].toLowerCase() } : null
}

const starterFiles: Record<string, string> = {
  'index.html': `<!doctype html>\n<html lang="en">\n<head>\n  <meta charset="UTF-8" />\n  <meta name="viewport" content="width=device-width, initial-scale=1.0" />\n  <title>Little Star Game</title>\n  <link rel="stylesheet" href="style.css" />\n</head>\n<body>\n  <main class="game">\n    <div class="eyebrow">A LITTLE GAME BY YOU</div>\n    <h1>Little Star</h1>\n    <p>Make something wonderful.</p>\n    <button id="play">Start playing <span>→</span></button>\n    <div class="stars" aria-hidden="true">✦　·　✧　·　✦</div>\n  </main>\n  <script src="app.js"></script>\n</body>\n</html>`,
  'style.css': `* { box-sizing: border-box; }\nbody { margin: 0; min-height: 100vh; display: grid; place-items: center; background: #101114; color: #f7f5f1; font-family: system-ui, sans-serif; }\n.game { width: min(92vw, 440px); padding: 56px 34px; text-align: center; border: 1px solid #292a30; border-radius: 24px; background: radial-gradient(ellipse at 50% 0%, #272136, #17171c 60%); }\n.eyebrow { color: #b5a3ed; font-size: 10px; letter-spacing: .2em; font-weight: 700; }\nh1 { margin: 20px 0 8px; font-size: clamp(42px, 9vw, 64px); letter-spacing: -.06em; }\np { margin: 0; color: #a5a4ad; }\nbutton { margin: 30px 0 10px; padding: 13px 19px; border: 0; border-radius: 10px; background: #c8a9ff; color: #1c1528; font-weight: 700; cursor: pointer; }\nbutton span { margin-left: 14px; }\n.stars { margin-top: 35px; color: #e8d8ff; font-size: 22px; }`,
  'app.js': `const button = document.querySelector('#play');\nbutton.addEventListener('click', () => {\n  button.innerHTML = 'You are the star ✦';\n  document.querySelector('h1').textContent = 'Let’s go!';\n});`,
}

// Start with an empty explorer while the requested project is being loaded.
// Hard-coded placeholder folders used to flash before the server data arrived.
const initialTree: FileEntry[] = []



export default function App() {
  const pageFromPath = (): Page => {
    const raw = window.location.pathname
    const route = raw === '/' ? '/' : raw.replace(/\/+$/, '')
    const fixed = ({
      '/': 'home',
      '/arcade': 'arcade',
      '/templates': 'templates',
      '/settings': 'settings',
      '/docs': 'docs',
      '/terms': 'terms',
      '/privacy': 'privacy',
      '/login': 'login',
      '/reset-password': 'login',
      '/register': 'register',
      '/verify-email': 'verify-email',
      '/setup-profile': 'setup-profile',
      '/profile': 'profile',
      '/studio': 'studio',
      '/not-found': 'not-found',
    }[route] as Page | undefined)
    if (fixed) return fixed
    const parts = route.split('/').filter(Boolean)
    if (parts.length === 3 && parts[2] === 'edit') return 'studio'
    if (parts.length === 2 && !RESERVED_TOP_ROUTES.has(parts[0].toLowerCase())) return 'play'
    if (parts.length === 1) {
      const seg = safeDecodeURIComponent(parts[0]).replace(/^@/, '').toLowerCase()
      if (seg && !RESERVED_TOP_ROUTES.has(seg)) return 'profile'
      return 'not-found'
    }
    return 'not-found'
  }
  const [page, setPageState] = useState<Page>(pageFromPath)
  const setPage = (next: Page, pathOverride?: string) => {
    if (next !== 'studio' && aiAbortController.current) {
      aiAbortController.current.abort()
      aiAbortController.current = null
      setIsAiGenerating(false)
      setAiStatusText('')
    }
    if (next !== 'studio' && dirtyFilesRef.current.size > 0 && currentProjectIdRef.current) {
      void flushDirtyFiles(currentProjectIdRef.current)
    }
    const route: Record<Page, string> = {
      home: '/',
      arcade: '/arcade',
      templates: '/templates',
      play: '/arcade',
      settings: '/settings',
      docs: '/docs',
      terms: '/terms',
      privacy: '/privacy',
      login: '/login',
      register: '/register',
      'verify-email': '/verify-email',
      'setup-profile': '/setup-profile',
      profile: '/profile',
      studio: '/studio',
      'not-found': '/not-found',
    }
    const path = pathOverride ?? (next === 'profile' && user?.username ? `/${encodeURIComponent(user.username)}` : next === 'studio' && currentGame && user?.username ? editorPath(user.username, currentGame.id) : route[next])
    setModal(null)
    if (`${window.location.pathname}${window.location.hash}` !== path) window.history.pushState({}, '', path)
    setPageState(next)
    window.scrollTo({ top: 0, behavior: 'smooth' })
  }
  const [verificationEmail, setVerificationEmail] = useState(() => safeSessionGet('yulya-verification-email') ?? '')
  const [user, setUser] = useState<User | null>(null)
  const [sessionReady, setSessionReady] = useState(false)
  const [games, setGames] = useState<Game[]>([])
  const [projects, setProjects] = useState<Game[]>([])
  const [currentGame, setCurrentGame] = useState<Game | null>(null)
  const [previewModalGame, setPreviewModalGame] = useState<Game | null>(null)
  const [bootError, setBootError] = useState<string | null>(null)
  const [bootRetryTick, setBootRetryTick] = useState(0)
  const [brokenHomeThumbs, setBrokenHomeThumbs] = useState<Set<string>>(() => new Set())
  const [currentProjectId, setCurrentProjectId] = useState('')
  const [code, setCode] = useState<Record<string, string>>(starterFiles)
  const [activeFile, setActiveFile] = useState('app.js')
  const [openFiles, setOpenFiles] = useState<string[]>(['index.html', 'style.css', 'app.js'])
  const [tree, setTree] = useState(initialTree)
  const [terminalOpen, setTerminalOpen] = useState(true)
  const [sidebarOpen, setSidebarOpen] = useState(() => (typeof window !== 'undefined' ? window.innerWidth >= 1200 : true))
  const [chat, setChat] = useState('')
  const [chatMessages, setChatMessages] = useState<ChatMessage[]>([])
  const [modal, setModal] = useState<'new-project' | 'api-key' | 'new-file' | 'game' | null>(null)
  const [toast, setToast] = useState('')
  const [hasKey, setHasKey] = useState(false)
  const [connectedProviders, setConnectedProviders] = useState<ConnectedProviders>(EMPTY_CONNECTED_PROVIDERS)
  const [models, setModels] = useState<AiModelOption[]>([])
  const [selectedModel, setSelectedModel] = useState<string>('')
  const [isAntigravityMode, setIsAntigravityMode] = useState<boolean>(true)
  const [aiMode, setAiMode] = useState<'build' | 'plan'>('build')
  const [playOrigin, setPlayOrigin] = useState<string>('')
  const [useWaterfall, setUseWaterfall] = useState<boolean>(() => {
    const saved = safeLocalGet('yulya:use-waterfall')
    return saved !== null ? saved === 'true' : true
  })
  const [projectName, setProjectName] = useState('little-star')
  const [projectTemplate, setProjectTemplate] = useState('blank')
  const [visibility, setVisibility] = useState<'private' | 'public'>('private')
  const [saveState, setSaveState] = useState('Saved')
  const [dirtyFiles, setDirtyFiles] = useState<Set<string>>(new Set())
  const [previewKey, setPreviewKey] = useState(0)
  const [newFileName, setNewFileName] = useState('')
  const [mobileNav, setMobileNav] = useState(false)
  const [selectedGenre, setSelectedGenre] = useState('ALL')
  const [previewUrl, setPreviewUrl] = useState('')
  const [isAiGenerating, setIsAiGenerating] = useState(false)
  const [aiStatusText, setAiStatusText] = useState('')
  const aiAbortController = useRef<AbortController | null>(null)
  const saveTimersRef = useRef<Map<string, number>>(new Map())
  const fileEditRevRef = useRef<Map<string, number>>(new Map())
  const failedLazyPathsRef = useRef<Set<string>>(new Set())
  const loadProjectSeqRef = useRef(0)
  const loadingProjectRef = useRef(false)
  const refreshModelsSeqRef = useRef(0)
  const modelsLoadedOnceRef = useRef(false)
  const codeRef = useRef(code)
  codeRef.current = code
  const openFilesRef = useRef(openFiles)
  openFilesRef.current = openFiles
  const dirtyFilesRef = useRef(dirtyFiles)
  dirtyFilesRef.current = dirtyFiles
  const currentProjectIdRef = useRef(currentProjectId)
  currentProjectIdRef.current = currentProjectId

  const clearAllSaveTimers = () => {
    for (const tid of saveTimersRef.current.values()) {
      window.clearTimeout(tid)
    }
    saveTimersRef.current.clear()
  }

  const flushDirtyFiles = async (projectIdOverride?: string): Promise<boolean> => {
    const pid = projectIdOverride || currentProjectIdRef.current
    if (!pid) return true
    const pendingPaths = Array.from(dirtyFilesRef.current)
    clearAllSaveTimers()
    if (pendingPaths.length === 0) return true
    setSaveState('Saving…')
    let hadError = false
    for (const filePath of pendingPaths) {
      const content = codeRef.current[filePath]
      if (content === undefined) continue
      const revKey = `${pid}:${filePath}`
      const revAtStart = fileEditRevRef.current.get(revKey) ?? 0
      try {
        await saveFile(pid, filePath, content)
        if ((fileEditRevRef.current.get(revKey) ?? 0) === revAtStart) {
          setDirtyFiles((prev) => {
            const next = new Set(prev)
            next.delete(filePath)
            return next
          })
        }
      } catch (err) {
        hadError = true
        notify(err instanceof Error ? err.message : `Could not save ${filePath}`)
      }
    }
    setSaveState(hadError ? 'Save failed' : 'Saved')
    return !hadError
  }

  const stopAiGeneration = () => {
    if (aiAbortController.current) {
      aiAbortController.current.abort()
      aiAbortController.current = null
      setIsAiGenerating(false)
    }
  }

  useEffect(() => {
    const onRouteChange = () => {
      const next = pageFromPath()
      if (next !== 'studio' && aiAbortController.current) {
        aiAbortController.current.abort()
        aiAbortController.current = null
        setIsAiGenerating(false)
        setAiStatusText('')
      }
      setPageState(next)
    }
    window.addEventListener('popstate', onRouteChange)
    window.addEventListener('hashchange', onRouteChange)
    return () => { window.removeEventListener('popstate', onRouteChange); window.removeEventListener('hashchange', onRouteChange) }
  }, [])

  useEffect(() => {
    const timer = window.setTimeout(() => setToast(''), 2600)
    return () => window.clearTimeout(timer)
  }, [toast])

  useEffect(() => {
    if (page === 'arcade') {
      document.title = 'Community Arcade — Play Free Online Web Games | Yulya Studio'
    } else if (page === 'studio') {
      document.title = currentGame?.title
        ? `${currentGame.title} — Yulya Studio IDE & Game Engine`
        : 'Studio IDE — Next-Gen Web Game Engine'
    } else if (page === 'profile') {
      const routeU = safeDecodeURIComponent(window.location.pathname.split('/').filter(Boolean)[0] ?? '').replace(/^@/, '')
      const displayHandle = (routeU && routeU !== 'profile') ? routeU : user?.username
      document.title = displayHandle
        ? `@${displayHandle} — Creator Profile | Yulya Studio`
        : 'My Studio Profile — Yulya Studio'
    } else if (page === 'templates') {
      document.title = 'Starter Game Templates — Yulya Studio'
    } else if (page === 'settings') {
      document.title = 'Account & Security — Yulya Studio'
    } else if (page === 'docs') {
      document.title = 'Documentation & Guides — Yulya Studio'
    } else if (page === 'terms') {
      document.title = 'Terms of Service & Conditions — Yulya Studio'
    } else if (page === 'privacy') {
      document.title = 'Privacy Policy & Data Transparency — Yulya Studio'
    } else if (page === 'login') {
      document.title = 'Sign In — Yulya Studio Game Maker'
    } else if (page === 'register') {
      document.title = 'Create Account — Yulya Studio Game Maker'
    } else if (page === 'not-found') {
      document.title = 'Page Not Found — Yulya Studio'
    } else {
      document.title = 'Yulya Studio — Next-Gen Game Maker, Browser IDE & Online Arcade'
    }
  }, [page, currentGame?.title, user?.username])

  const selectModelPersisted = (nextId: string) => {
    setSelectedModel(nextId)
    if (nextId && nextId !== 'connect-key') {
      safeLocalSet('yulya:selected-model', nextId)
    } else {
      safeLocalRemove('yulya:selected-model')
    }
  }

  const syncConnectedProvidersState = (nextMap: ConnectedProviders) => {
    const normalized = normalizeConnectedProviders(nextMap)
    const anyOn = hasAnyConnectedProvider(normalized)
    setConnectedProviders(normalized)
    setHasKey(anyOn)
    setUser((curr) => (curr ? { ...curr, has_api_key: anyOn, connected_providers: normalized } : curr))
  }

  const refreshModels = async (silent = true, preferredModel?: string) => {
    const reqSeq = ++refreshModelsSeqRef.current
    try {
      const result = await api<{
        models: AiModelOption[]
        connected?: boolean
        total_chat_models?: number
        connected_providers?: ConnectedProviders
      }>('/api/models')
      if (reqSeq !== refreshModelsSeqRef.current) return
      modelsLoadedOnceRef.current = true
      if (result.connected_providers) {
        syncConnectedProvidersState(result.connected_providers)
      }
      setModels(result.models)
      setSelectedModel((curr) => {
        const saved = preferredModel || curr || safeLocalGet('yulya:selected-model') || ''
        const resolved = (saved && result.models.some((m) => m.id === saved)) ? saved : (result.models[0]?.id ?? '')
        if (resolved) safeLocalSet('yulya:selected-model', resolved)
        else safeLocalRemove('yulya:selected-model')
        return resolved
      })
      if (!silent) {
        if (!result.connected || result.models.length === 0) {
          notify('Connect a Gemini, Claude, or OpenAI API key first to sync live models')
        } else {
          const provIds = getConnectedProviderIds(result.connected_providers)
          const provLabel = provIds.length ? provIds.map((id) => getProviderShortLabel(id)).join(' + ') : 'connected AI'
          notify(`Synced ${result.total_chat_models ?? Math.max(0, result.models.length - 1)} live chat models from ${provLabel}`)
        }
      }
    } catch (err) {
      if (reqSeq !== refreshModelsSeqRef.current) return
      if (!silent) notify(err instanceof Error ? err.message : 'Could not refresh AI models')
    }
  }

  useEffect(() => {
    api<{ play_origin?: string }>('/api/health').then((h) => { if (h.play_origin) setPlayOrigin(h.play_origin) }).catch(() => {})
    api<{ user: User; csrf_token: string; needs_username: boolean; play_origin?: string }>('/api/auth/me').then(async (session) => {
      if (session.play_origin) setPlayOrigin(session.play_origin)
      setCsrfToken(session.csrf_token); setUser(session.user)
      const cp = normalizeConnectedProviders(session.user?.connected_providers, Boolean(session.user?.has_api_key))
      setConnectedProviders(cp)
      const anyKey = hasAnyConnectedProvider(cp, Boolean(session.user?.has_api_key))
      setHasKey(anyKey)
      if (anyKey) void refreshModels(true)
      if (session.needs_username || !session.user?.username) setPage('setup-profile')
      else { const data = await api<{ projects: Array<Record<string, unknown>> }>('/api/projects').catch(() => ({ projects: [] })); setProjects(data.projects.map(projectToGame)) }
    }).catch(() => {}).finally(() => setSessionReady(true))
    api<{ projects: Array<Record<string, unknown>> }>('/api/gallery').then((data) => setGames(data.projects.map(projectToGame))).catch(() => {})
  }, [])

  useEffect(() => {
    if (page === 'studio' && hasKey && !modelsLoadedOnceRef.current) {
      void refreshModels(true)
    }
  }, [page, hasKey])

  useEffect(() => {
    const onBeforeUnload = (event: BeforeUnloadEvent) => {
      if (dirtyFilesRef.current.size > 0) {
        event.preventDefault()
        event.returnValue = ''
      }
    }
    window.addEventListener('beforeunload', onBeforeUnload)
    return () => window.removeEventListener('beforeunload', onBeforeUnload)
  }, [])

  useEffect(() => {
    if (sessionReady && page === 'setup-profile' && !user) {
      setPage('login')
    }
  }, [sessionReady, page, user])

  useEffect(() => {
    // Keep the old profile route as a compatible entry point, but expose the
    // creator's username as the single canonical profile URL.
    if (sessionReady && page === 'profile' && window.location.pathname === '/profile' && user?.username) {
      window.history.replaceState({}, '', `/${encodeURIComponent(user.username)}`)
    }
  }, [sessionReady, page, user?.username])

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (page === 'studio' && (event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 's') {
        event.preventDefault()
        if (!currentProjectId || !activeFile) { setToast('Open a project file before saving'); return }
        // Never overwrite binary assets (PNG/WAV/GLB/fonts) with an empty string!
        if (!TEXT_FILE_EXT_RE.test(activeFile) || codeRef.current[activeFile] === undefined) {
          if (dirtyFilesRef.current.size > 0) {
            void flushDirtyFiles(currentProjectId).then(() => { setPreviewKey(value => value + 1); setToast('Project saved') })
          } else {
            setToast('Binary assets are already saved')
          }
          return
        }
        const existingTimer = saveTimersRef.current.get(activeFile)
        if (existingTimer) {
          window.clearTimeout(existingTimer)
          saveTimersRef.current.delete(activeFile)
        }
        const savingPid = currentProjectId
        const savingFile = activeFile
        const revKey = `${savingPid}:${savingFile}`
        const revAtStart = fileEditRevRef.current.get(revKey) ?? 0
        setSaveState('Saving…')
        saveFile(savingPid, savingFile, codeRef.current[savingFile]).then(() => {
          if (currentProjectIdRef.current !== savingPid) return
          if ((fileEditRevRef.current.get(revKey) ?? 0) === revAtStart) {
            setDirtyFiles((prev) => {
              const next = new Set(prev)
              next.delete(savingFile)
              setSaveState(next.size === 0 ? 'Saved' : 'Unsaved')
              return next
            })
          }
          if (!projectNeedsTranspile(codeRef.current)) setPreviewKey((value) => value + 1)
          setToast('Project saved')
        }).catch(error => { setSaveState('Save failed'); setToast(error instanceof Error ? error.message : 'Could not save project') })
      }
      if (event.key === 'Escape') { setModal(null); setMobileNav(false) }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [page, currentProjectId, activeFile])

  useEffect(() => {
    if (!currentProjectId || !activeFile) return
    const key = `${currentProjectId}:${activeFile}`
    if (codeRef.current[activeFile] !== undefined || !TEXT_FILE_EXT_RE.test(activeFile) || failedLazyPathsRef.current.has(key)) return
    let cancelled = false
    const pid = currentProjectId
    const path = activeFile
    getFile(pid, path)
      .then((res) => {
        if (cancelled || currentProjectIdRef.current !== pid) return
        setCode((prev) => ({ ...prev, [path]: res.content }))
      })
      .catch(() => {
        failedLazyPathsRef.current.add(key)
      })
    return () => { cancelled = true }
  }, [currentProjectId, activeFile])

  const language = useMemo(() => inferMonacoLanguage(activeFile), [activeFile])
  const openStudio = async (game?: Game) => {
    if (!user) { setPage('login'); setModal(null); return }
    if (!user.username) { setPage('setup-profile'); setModal(null); return }
    setBootError(null)
    if (game) { setCurrentGame(game); setCurrentProjectId('') }
    const ownedCurrent = currentGame && currentGame.creator?.toLowerCase() === user.username.toLowerCase() ? currentGame : null
    const project = game ?? ownedCurrent
    if (project) {
      if (game?.projectId) loadingProjectRef.current = true
      setPage('studio', editorPath(user.username, project.id))
      setModal(null)
      if (game?.projectId) await loadProject(game.projectId, game)
      return
    }
    setModal(null)
    setPage('profile', `/${encodeURIComponent(user.username)}`)
    setModal('new-project')
  }
  const notify = (message: string) => setToast(message)
  const handleEditor = (value?: string) => {
    const content = value ?? ''
    const fileToSave = activeFile
    const projectToSave = currentProjectId
    if (!fileToSave) return
    const revKey = `${projectToSave}:${fileToSave}`
    const nextRev = (fileEditRevRef.current.get(revKey) ?? 0) + 1
    fileEditRevRef.current.set(revKey, nextRev)
    setCode((previous) => ({ ...previous, [fileToSave]: content }))
    setDirtyFiles((prev) => new Set(prev).add(fileToSave))
    setSaveState('Unsaved')
    const prevTid = saveTimersRef.current.get(fileToSave)
    if (prevTid) window.clearTimeout(prevTid)
    const tid = window.setTimeout(() => {
      saveTimersRef.current.delete(fileToSave)
      if (projectToSave && currentProjectIdRef.current === projectToSave) {
        saveFile(projectToSave, fileToSave, content).then(() => {
          if (currentProjectIdRef.current !== projectToSave) return
          if ((fileEditRevRef.current.get(revKey) ?? 0) === nextRev) {
            setDirtyFiles((prev) => {
              const next = new Set(prev)
              next.delete(fileToSave)
              if (next.size === 0) setSaveState('Saved')
              return next
            })
          }
          // Skip redundant iframe reload when esbuild-wasm already hot-compiles on code change
          if (!projectNeedsTranspile(codeRef.current)) {
            setPreviewKey((v) => v + 1)
          }
        }).catch((error) => {
          if (currentProjectIdRef.current === projectToSave) {
            setSaveState('Save failed')
            notify(error.message)
          }
        })
      } else if (!projectToSave) {
        setSaveState('Local preview')
      }
    }, 600)
    saveTimersRef.current.set(fileToSave, tid)
  }
  const createProjectWithTemplate = async (title: string, vis: 'private' | 'public', tplId = 'blank') => {
    if (!user) { setPage('login'); setModal(null); return }
    if (!user.username) { setPage('setup-profile'); setModal(null); return }
    stopAiGeneration()
    if (dirtyFilesRef.current.size > 0 && currentProjectIdRef.current) {
      await flushDirtyFiles(currentProjectIdRef.current)
    }
    setBootError(null)
    const result = await api<{ project: Record<string, unknown> }>('/api/projects', {
      method: 'POST',
      body: JSON.stringify({ title, visibility: vis, template_id: tplId }),
    })
    const project = projectToGame(result.project)
    setProjects((items) => [project, ...items])
    if (project.visibility === 'public') {
      setGames((items) => [project, ...items.filter((g) => g.projectId !== project.projectId)])
    }
    setCurrentGame(project)
    setCurrentProjectId('')
    setCode(starterFiles)
    setTree(initialTree)
    setPage('studio', editorPath(user.username, project.id))
    setModal(null)
    if (project.projectId) await loadProject(project.projectId, project)
  }

  const handleNewProject = async () => {
    try {
      await createProjectWithTemplate(projectName, visibility, projectTemplate)
    } catch (error) {
      notify(error instanceof Error ? error.message : 'Could not create project')
    }
  }
  const submitPrompt = async (attachedImages?: string[]): Promise<boolean> => {
    const cleanImgs = (attachedImages || []).filter((u) => typeof u === 'string' && u.startsWith('data:image/')).slice(0, 4)
    if (!chat.trim() && cleanImgs.length === 0) return false
    if (!hasKey) { setModal('api-key'); notify('Connect a Google Gemini, Anthropic Claude, or OpenAI API key to use AI Copilot'); return false }
    if (!selectedModel) { notify('Choose an available AI model first'); return false }
    const activePid = currentProjectId
    const prompt = chat.trim() || 'Inspect the attached image(s) and help me with this.'
    setChat('')
    const userMsgId = Date.now().toString()
    const aiMsgId = (Date.now() + 1).toString()
    const modelTag = isAntigravityMode
      ? (selectedModel.toLowerCase().includes('antigravity') ? selectedModel : `✦ Antigravity (${selectedModel})`)
      : selectedModel
    setChatMessages(prev => [
      ...prev,
      { id: userMsgId, role: 'user', text: prompt, images: cleanImgs.length ? cleanImgs : undefined, time: Date.now() },
      { id: aiMsgId, role: 'ai', text: 'Thinking…', time: Date.now(), tools: [], media: [], model: modelTag }
    ])
    if (!activePid) {
      setChatMessages(prev => prev.map(m => m.id === aiMsgId ? { ...m, text: 'Studio AI: Open a project to start an AI coding session.' } : m))
      return true
    }
    // Flush any pending unsaved edits before starting AI turn so debounced saves never race with AI tools
    if (dirtyFilesRef.current.size > 0) {
      await flushDirtyFiles(activePid)
    }
    if (currentProjectIdRef.current !== activePid) return true
    const controller = new AbortController()
    aiAbortController.current = controller
    setIsAiGenerating(true)
    setAiStatusText('')

    // Inactivity timeout (300s / 5m) — resets on every chunk including server 15s keepalives
    let activityTimer: number | undefined
    const resetActivityTimer = () => {
      if (activityTimer) window.clearTimeout(activityTimer)
      activityTimer = window.setTimeout(() => {
        controller.abort()
        if (currentProjectIdRef.current === activePid) {
          setChatMessages(prev => prev.map(m => m.id === aiMsgId ? { ...m, text: 'Studio AI: Request timed out after 5 minutes with no response from the model.' } : m))
        }
        notify('AI request timed out')
      }, 300 * 1000)
    }
    resetActivityTimer()

    try {
      let answer = ''
      let anyFileMutated = false
      const aiMutatedPaths = new Set<string>()
      const toolsUsed: Array<{ name: string; path: string }> = []
      const syncChangedFiles = async (paths: string[], deleted: string[]) => {
        if (!activePid || currentProjectIdRef.current !== activePid) return
        for (const pth of paths) aiMutatedPaths.add(pth)
        for (const dp of deleted) aiMutatedPaths.add(dp)
        if (deleted.length > 0) {
          const delSet = new Set(deleted)
          for (const dp of delSet) {
            deleteFileEtag(activePid, dp)
            const tid = saveTimersRef.current.get(dp)
            if (tid) {
              window.clearTimeout(tid)
              saveTimersRef.current.delete(dp)
            }
          }
          setDirtyFiles(prev => {
            const next = new Set(prev)
            for (const dp of delSet) next.delete(dp)
            return next
          })
          setCode(prev => {
            const copy = { ...prev }
            for (const dp of delSet) delete copy[dp]
            return copy
          })
          setTree(prev => prev.filter(f => !delSet.has(f.name)))
          setOpenFiles(prev => {
            const next = prev.filter(t => !delSet.has(t))
            return next.length > 0 ? next : ['index.html']
          })
          setActiveFile(curr => delSet.has(curr) ? 'index.html' : curr)
        }
        if (paths.length > 0) {
          for (const pth of paths) {
            const tid = saveTimersRef.current.get(pth)
            if (tid) {
              window.clearTimeout(tid)
              saveTimersRef.current.delete(pth)
            }
          }
          setDirtyFiles(prev => {
            if (prev.size === 0) return prev
            let changed = false
            const next = new Set(prev)
            for (const pth of paths) {
              if (next.delete(pth)) changed = true
            }
            if (changed && next.size === 0) setSaveState('Saved')
            return changed ? next : prev
          })
          const fetchedUpdates: Record<string, string> = {}
          for (const pth of paths) {
            if (TEXT_FILE_EXT_RE.test(pth)) {
              try {
                fetchedUpdates[pth] = (await getFile(activePid, pth)).content
              } catch {}
            }
          }
          if (currentProjectIdRef.current !== activePid) return
          if (Object.keys(fetchedUpdates).length > 0) {
            setCode(prev => ({ ...prev, ...fetchedUpdates }))
          }
          setTree(prev => {
            const existing = new Set(prev.map(f => f.name))
            const added = paths
              .filter(pth => !existing.has(pth))
              .map(pth => ({ name: pth, kind: 'file' as const, language: inferMonacoLanguage(pth) }))
            return added.length ? [...prev, ...added] : prev
          })
        }
      }
      for await (const event of streamSse(
        `/api/projects/${encodeURIComponent(activePid)}/ai/stream`,
        { prompt, model: selectedModel, antigravity: isAntigravityMode, waterfall: useWaterfall, mode: aiMode, images: cleanImgs },
        controller.signal,
        resetActivityTimer,
      )) {
        if (currentProjectIdRef.current !== activePid) break
        resetActivityTimer()
        if (event.type === 'status' && event.data?.message) {
          setAiStatusText(String(event.data.message))
        }
        if (event.type === 'thought') {
          const chunk = event.data.text || ''
          setChatMessages(prev => prev.map(m => m.id === aiMsgId ? {
            ...m,
            thought: (m.thought || '') + chunk
          } : m))
        }
        if (event.type === 'token') {
          setAiStatusText('')
          answer += event.data.text
          setChatMessages(prev => prev.map(m => m.id === aiMsgId ? { ...m, text: answer, tools: [...toolsUsed] } : m))
        }
        if (event.type === 'media' && event.data?.url) {
          const mediaItem = event.data
          setChatMessages(prev => prev.map(m => m.id === aiMsgId ? {
            ...m,
            media: [...(m.media || []), mediaItem]
          } : m))
        }
        if (event.type === 'files_changed') {
          anyFileMutated = true
          const changedPaths: string[] = Array.isArray(event.data?.paths) ? event.data.paths : []
          const deletedPaths: string[] = Array.isArray(event.data?.deleted) ? event.data.deleted : []
          await syncChangedFiles(changedPaths, deletedPaths)
        }
        if (event.type === 'tool') {
          const actionName = event.data.name || 'write_file'
          const actionPath = String(event.data.path || '')
          if (actionName === 'update_project_metadata' && event.data?.metadata) {
            const metaPatch = event.data.metadata
            setCurrentGame(prev => prev ? { ...prev, ...metaPatch } : prev)
            setProjects(prev => prev.map(p => (p.projectId === activePid ? { ...p, ...metaPatch } : p)))
            setGames(prev => prev.map(g => (g.projectId === activePid ? { ...g, ...metaPatch } : g)))
          }
          if (actionName === 'capture_cover_snapshot' && event.data?.thumbnail_url) {
            const thumbResolved = resolveApiUrl(String(event.data.thumbnail_url))
            setCurrentGame(prev => prev ? { ...prev, thumbnail: thumbResolved } : prev)
            setProjects(prev => prev.map(p => (p.projectId === activePid ? { ...p, thumbnail: thumbResolved } : p)))
            setGames(prev => prev.map(g => (g.projectId === activePid ? { ...g, thumbnail: thumbResolved } : g)))
          }
          const label = actionName === 'create_folder'
            ? `Created folder ${actionPath}`
            : actionName === 'create_file'
            ? `Created ${actionPath}`
            : actionName === 'delete_file'
            ? `Deleted ${actionPath}`
            : actionName === 'rename_file'
            ? `Renamed ${event.data.old_path || ''} → ${actionPath}`
            : actionName === 'generate_image_asset'
            ? `Generated image ${actionPath}`
            : actionName === 'generate_audio_asset'
            ? `Generated voice audio ${actionPath}`
            : actionName === 'capture_cover_snapshot'
            ? `Updated Arcade cover snapshot`
            : actionName === 'update_project_metadata'
            ? `Updated project details`
            : actionName === 'delegate_agent_task'
            ? `Consulted ${actionPath}`
            : actionName === 'url_fetch'
            ? `Fetched ${actionPath}`
            : actionName === 'search_grounding'
            ? `Grounded with Web Search: "${event.data.query || actionPath}"`
            : `Updated ${actionPath}`
          if (actionName !== 'search_grounding' && actionName !== 'url_fetch') {
            toolsUsed.push({ name: actionName, path: actionPath })
            setChatMessages(prev => prev.map(m => m.id === aiMsgId ? { ...m, tools: [...toolsUsed] } : m))
          }
          notify(label)
        }
        if (event.type === 'grounding') {
          const gData = event.data
          setChatMessages(prev => prev.map(m => {
            if (m.id !== aiMsgId) return m
            const existingQueries = m.grounding?.queries || []
            const existingSources = m.grounding?.sources || []
            const newQueries: string[] = gData.queries ? gData.queries : (gData.query ? [gData.query] : [])
            const mergedQueries = Array.from(new Set([...existingQueries, ...newQueries]))

            const seenUrls = new Set(existingSources.map(s => s.url))
            const mergedSources = [...existingSources]
            for (const s of (gData.sources || [])) {
              if (s && s.url && !seenUrls.has(s.url)) {
                seenUrls.add(s.url)
                mergedSources.push(s)
              }
            }
            const existingProv = m.grounding?.provider || ''
            const incomingProv = typeof gData.provider === 'string' ? gData.provider : ''
            const mergedProvider = !existingProv
              ? incomingProv
              : (!incomingProv || existingProv === incomingProv ? existingProv : 'mixed')
            return {
              ...m,
              grounding: {
                queries: mergedQueries,
                sources: mergedSources,
                ...(mergedProvider ? { provider: mergedProvider } : {}),
              }
            }
          }))
        }
        if (event.type === 'waterfall_transition') {
          const trans = event.data
          setChatMessages(prev => prev.map(m => m.id === aiMsgId ? {
            ...m,
            waterfallTransitions: [...(m.waterfallTransitions || []), trans]
          } : m))
          notify(`⚡ Cascaded from ${trans.from_alias} to ${trans.to_alias} (${trans.to_model})`)
        }
        if (event.type === 'telemetry') {
          const telem = event.data
          setChatMessages(prev => prev.map(m => m.id === aiMsgId ? {
            ...m,
            telemetry: telem
          } : m))
          setUser(curr => {
            if (!curr) return curr
            const prevTok = curr.tokens || { total_tokens: 0, input_tokens: 0, output_tokens: 0, max_single_turn_tokens: 0, turns_count: 0 }
            const inTok = telem.models?.reduce((acc: number, m: any) => acc + (m.input_tokens || 0), 0) || 0
            const outTok = telem.models?.reduce((acc: number, m: any) => acc + (m.output_tokens || 0), 0) || 0
            const totTok = telem.total_tokens || (inTok + outTok)
            return {
              ...curr,
              tokens: {
                total_tokens: prevTok.total_tokens + totTok,
                input_tokens: prevTok.input_tokens + inTok,
                output_tokens: prevTok.output_tokens + outTok,
                max_single_turn_tokens: Math.max(prevTok.max_single_turn_tokens || 0, totTok),
                turns_count: (prevTok.turns_count || 0) + 1
              }
            }
          })
        }
        if (event.type === 'reload_preview') setPreviewKey(v => v + 1)
        if (
          event.type === 'inspect_game_screen' ||
          event.type === 'get_preview_state' ||
          event.type === 'evaluate_in_preview' ||
          event.type === 'send_game_input' ||
          event.type === 'set_game_device' ||
          event.type === 'stop_game_playtest'
        ) {
          window.dispatchEvent(new CustomEvent('yulya:ai-game-action', { detail: event }))
        }
        if (event.type === 'error') {
          const errMsg = event.data.message || event.data.text || (typeof event.data === 'string' ? event.data : JSON.stringify(event.data))
          setChatMessages(prev => prev.map(m => m.id === aiMsgId ? { ...m, text: `Error: ${errMsg}` } : m))
          notify(`AI Error: ${errMsg}`)
          return false
        }
      }
      if (currentProjectIdRef.current === activePid && !answer.trim()) {
        const fallbackReply = toolsUsed.length > 0 ? 'Completed requested actions.' : 'No response returned.'
        setChatMessages(prev => prev.map(m => (m.id === aiMsgId && m.text === 'Thinking…') ? { ...m, text: fallbackReply, tools: [...toolsUsed] } : m))
      }
      if (anyFileMutated && currentProjectIdRef.current === activePid) {
        // Only cancel autosave timers and overwrite files the AI actually mutated, preserving concurrent manual edits to other files
        for (const pth of aiMutatedPaths) {
          const tid = saveTimersRef.current.get(pth)
          if (tid) {
            window.clearTimeout(tid)
            saveTimersRef.current.delete(pth)
          }
        }
        const preservedDirty = new Set(
          Array.from(dirtyFilesRef.current).filter((pth) => !aiMutatedPaths.has(pth))
        )
        try {
          const bundle = await api<{
            files: Array<{ path: string; etag?: string; content?: string | null }>
          }>(`/api/projects/${encodeURIComponent(activePid)}/bundle`)
          if (currentProjectIdRef.current !== activePid) return true
          const nextCode: Record<string, string> = {}
          for (const f of bundle.files) {
            if (f.etag) seedFileEtag(activePid, f.path, f.etag)
            if (preservedDirty.has(f.path) && codeRef.current[f.path] !== undefined) {
              nextCode[f.path] = codeRef.current[f.path]
            } else if (typeof f.content === 'string') {
              nextCode[f.path] = f.content
            } else if (TEXT_FILE_EXT_RE.test(f.path) && codeRef.current[f.path] !== undefined) {
              nextCode[f.path] = codeRef.current[f.path]
            }
          }
          for (const pth of preservedDirty) {
            if (!(pth in nextCode) && codeRef.current[pth] !== undefined) nextCode[pth] = codeRef.current[pth]
          }
          setCode(nextCode)
          setDirtyFiles(preservedDirty)
          setSaveState(preservedDirty.size === 0 ? 'Saved' : 'Unsaved')
          setTree(bundle.files.map(file => ({
            name: file.path,
            kind: 'file',
            language: inferMonacoLanguage(file.path)
          })))
          setPreviewKey(v => v + 1)
        } catch {
          const current = await api<{ files: Array<{ path: string }> }>(`/api/projects/${encodeURIComponent(activePid)}/files`)
          if (currentProjectIdRef.current !== activePid) return true
          const textFiles = current.files.filter(f => TEXT_FILE_EXT_RE.test(f.path))
          const fetched = await Promise.all(
            textFiles.map(f => getFile(activePid, f.path).then(res => ({ path: f.path, content: res.content })).catch(() => null))
          )
          if (currentProjectIdRef.current !== activePid) return true
          const nextCode: Record<string, string> = {}
          for (const f of textFiles) {
            if (codeRef.current[f.path] !== undefined) nextCode[f.path] = codeRef.current[f.path]
          }
          for (const item of fetched) {
            if (item && !(preservedDirty.has(item.path) && codeRef.current[item.path] !== undefined)) {
              nextCode[item.path] = item.content
            }
          }
          setCode(nextCode)
          setDirtyFiles(preservedDirty)
          setSaveState(preservedDirty.size === 0 ? 'Saved' : 'Unsaved')
          setTree(current.files.map(file => ({
            name: file.path,
            kind: 'file',
            language: inferMonacoLanguage(file.path)
          })))
          setPreviewKey(v => v + 1)
        }
      }
      return true
    } catch (error: any) {
      if (error?.name === 'AbortError') {
        if (currentProjectIdRef.current === activePid) {
          setChatMessages(prev => prev.map(m => m.id === aiMsgId && m.text === 'Thinking…' ? { ...m, text: 'Generation stopped.' } : m))
          notify('AI generation stopped')
        }
      } else {
        const errorMsg = error instanceof Error ? error.message : String(error)
        if (currentProjectIdRef.current === activePid) {
          setChatMessages(prev => prev.map(m => m.id === aiMsgId ? { ...m, text: `Error: ${errorMsg}` } : m))
        }
        notify(`Error: ${errorMsg}`)
      }
      return true
    } finally {
      if (activityTimer) window.clearTimeout(activityTimer)
      if (aiAbortController.current === controller) {
        aiAbortController.current = null
        setIsAiGenerating(false)
        setAiStatusText('')
      }
    }
  }
  const shareLink = async () => {
    if (!currentGame) return
    if (currentGame.visibility === 'public') {
      navigator.clipboard?.writeText(publicGameUrl(user?.username ?? currentGame.creator, currentGame.id)).catch(() => {})
      notify('Public game link copied!')
      return
    }
    // For private WIP projects, copy the exact isolated 24h live preview URL so others can view the live game preview safely (read-only, zero IDE access)
    let liveUrl = previewUrl
    if (!liveUrl && currentProjectId) {
      try {
        const token = await api<{ url: string; play_origin?: string }>(`/api/projects/${encodeURIComponent(currentProjectId)}/preview-token`, { method: 'POST', body: '{}' })
        if (token.play_origin) setPlayOrigin(token.play_origin)
        liveUrl = token.url
        setPreviewUrl(token.url)
      } catch {}
    }
    if (liveUrl) {
      navigator.clipboard?.writeText(liveUrl).catch(() => {})
      notify('Copied 24h isolated live preview link (read-only)')
    } else {
      notify('Save or publish the project to copy a live preview link')
    }
  }
  const resolveSafePlayOrigin = () => {
    if (playOrigin) return playOrigin.replace(/\/$/, '')
    const host = window.location.hostname.toLowerCase()
    if (host === 'studio.yulya.me') return 'https://play.yulya.me'
    if (host.startsWith('studio.')) return `${window.location.protocol}//play.${host.slice('studio.'.length)}`
    return window.location.origin.replace(/\/$/, '')
  }

  const refreshPreviewToken = async () => {
    if (!currentProjectId || !currentGame) return
    if (currentGame.visibility === 'public') {
      const origin = resolveSafePlayOrigin()
      setPreviewUrl(`${origin}/api/games/${encodeURIComponent(user?.username ?? currentGame.creator)}/${encodeURIComponent(currentGame.id)}/index.html`)
      setPreviewKey((v) => v + 1)
      return
    }
    try {
      const token = await api<{ url: string; play_origin?: string }>(`/api/projects/${encodeURIComponent(currentProjectId)}/preview-token`, { method: 'POST', body: '{}' })
      if (token.play_origin) setPlayOrigin(token.play_origin)
      if (token.url) setPreviewUrl(token.url)
      setPreviewKey((v) => v + 1)
    } catch {}
  }
  const toggleVisibility = async () => {
    if (!currentProjectId || !currentGame) return
    const next = currentGame.visibility === 'public' ? 'private' : 'public'
    try {
      const visRes = await api<{ visibility: string; url?: string | null; play_url?: string | null }>(`/api/projects/${encodeURIComponent(currentProjectId)}/visibility`, { method: 'PATCH', body: JSON.stringify({ visibility: next }) })
      const updated = { ...currentGame, visibility: next as 'public' | 'private', play_url: visRes.play_url || undefined }
      setCurrentGame(updated)
      setProjects(items => items.map(item => item.projectId === currentProjectId ? updated : item))
      setGames(items => {
        const filtered = items.filter(item => item.projectId !== currentProjectId)
        return next === 'public' ? [updated, ...filtered] : filtered
      })
      if (next === 'public') {
        setPreviewUrl(visRes.play_url || `${resolveSafePlayOrigin()}/api/games/${encodeURIComponent(user?.username ?? currentGame.creator)}/${encodeURIComponent(updated.id)}/index.html`)
      } else {
        try {
          const token = await api<{url:string; play_origin?: string}>(`/api/projects/${encodeURIComponent(currentProjectId)}/preview-token`, { method: 'POST', body: '{}' })
          if (token.play_origin) setPlayOrigin(token.play_origin)
          setPreviewUrl(token.url)
        } catch {
          setPreviewUrl('')
        }
      }
      setPreviewKey(v => v + 1); notify(next === 'public' ? 'Project is now public in the Arcade' : 'Project is now private')
    }
    catch (error) { notify(error instanceof Error ? error.message : 'Could not change visibility') }
  }
  const toggleProjectVisibility = async (project: Game) => {
    const id = project.projectId || project.id
    if (!id) return
    const next = project.visibility === 'public' ? 'private' : 'public'
    try {
      const visRes = await api<{ visibility: string; play_url?: string | null }>(`/api/projects/${id}/visibility`, { method: 'PATCH', body: JSON.stringify({ visibility: next }) })
      const updated = { ...project, visibility: next as 'public' | 'private', play_url: visRes.play_url || undefined }
      setProjects(items => items.map(item => (item.projectId === id || item.id === id) ? updated : item))
      setGames(items => {
        const filtered = items.filter(item => item.projectId !== id && item.id !== id)
        return next === 'public' ? [updated, ...filtered] : filtered
      })
      if (currentGame && (currentGame.projectId === id || currentGame.id === id)) {
        setCurrentGame(updated)
      }
      notify(next === 'public' ? `"${project.title}" is now public in the arcade` : `"${project.title}" is now private`)
    } catch (err) {
      notify(err instanceof Error ? err.message : 'Could not change visibility')
    }
  }

  const handleUpdateProjectDetails = async (projectId: string, details: { title: string; description: string; genre: string; allow_remix?: boolean }) => {
    try {
      const res = await updateProjectDetails(projectId, details)
      const updated = projectToGame(res.project)
      setProjects(prev => prev.map(p => (p.projectId === projectId || p.id === projectId) ? updated : p))
      setGames(prev => prev.map(g => (g.projectId === projectId || g.id === projectId) ? updated : g))
      if (currentGame && (currentGame.projectId === projectId || currentGame.id === projectId)) {
        setCurrentGame(updated)
      }
      notify('Game details updated')
    } catch (err) {
      notify(err instanceof Error ? err.message : 'Could not update project details')
      throw err
    }
  }

  const handleUpdateThumbnail = async (projectId: string, thumbnailDataUrl: string) => {
    try {
      const saved = await saveProjectThumbnail(projectId, thumbnailDataUrl)
      const resolvedThumb = saved?.thumbnail ? resolveApiUrl(saved.thumbnail) : thumbnailDataUrl
      const pIdLow = projectId.toLowerCase()
      setProjects(prev => prev.map(p => (p.projectId === projectId || p.id === projectId || p.id.toLowerCase() === pIdLow || (p.projectId && p.projectId.toLowerCase() === pIdLow)) ? { ...p, thumbnail: resolvedThumb } : p))
      setGames(prev => prev.map(g => (g.projectId === projectId || g.id === projectId || g.id.toLowerCase() === pIdLow || (g.projectId && g.projectId.toLowerCase() === pIdLow)) ? { ...g, thumbnail: resolvedThumb } : g))
      if (currentGame && (currentGame.projectId === projectId || currentGame.id === projectId || currentGame.id.toLowerCase() === pIdLow || (currentGame.projectId && currentGame.projectId.toLowerCase() === pIdLow))) {
        setCurrentGame(prev => prev ? { ...prev, thumbnail: resolvedThumb } : prev)
      }
      notify('📸 Cover snapshot saved')
    } catch (err) {
      notify(err instanceof Error ? err.message : 'Could not save cover snapshot')
      throw err
    }
  }

  const handleDownloadZip = async (project: Game) => {
    const id = project.projectId || project.id
    if (!id) return
    try {
      notify('Packaging project into .zip…')
      await downloadProjectZip(id, project.title || project.id)
      notify('Game .zip downloaded')
    } catch (err) {
      notify(err instanceof Error ? err.message : 'Could not download ZIP archive')
    }
  }
  const deleteProject = async (projectId: string) => {
    try {
      await api(`/api/projects/${encodeURIComponent(projectId)}`, { method: 'DELETE' })
      setProjects((current) => current.filter((p) => p.projectId !== projectId && p.id !== projectId))
      setGames((current) => current.filter((g) => g.projectId !== projectId && g.id !== projectId))
      if (currentProjectId === projectId || currentGame?.projectId === projectId) {
        stopAiGeneration()
        clearAllSaveTimers()
        clearProjectEtags(projectId)
        setCurrentProjectId('')
        setCurrentGame(null)
        setCode(starterFiles)
        setTree(initialTree)
        setOpenFiles(['index.html', 'style.css', 'app.js'])
        setActiveFile('app.js')
        setChatMessages([])
        setPreviewUrl('')
        setDirtyFiles(new Set())
        setSaveState('Saved')
      }
      notify('Project and all associated code & AI chat history were permanently deleted')
    } catch (err) {
      notify(err instanceof Error ? err.message : 'Could not delete project')
      throw err
    }
  }
  const resetSessionState = () => {
    if (aiAbortController.current) {
      aiAbortController.current.abort()
      aiAbortController.current = null
    }
    clearAllSaveTimers()
    if (currentProjectIdRef.current) clearProjectEtags(currentProjectIdRef.current)
    fileEditRevRef.current.clear()
    loadProjectSeqRef.current += 1
    refreshModelsSeqRef.current += 1
    modelsLoadedOnceRef.current = false
    setIsAiGenerating(false)
    setAiStatusText('')
    setCsrfToken('')
    setUser(null)
    setProjects([])
    setCurrentGame(null)
    setCurrentProjectId('')
    setCode(starterFiles)
    setTree(initialTree)
    setOpenFiles(['index.html', 'style.css', 'app.js'])
    setActiveFile('app.js')
    setChat('')
    setChatMessages([])
    setPreviewUrl('')
    setDirtyFiles(new Set())
    setSaveState('Saved')
    setHasKey(false)
    setConnectedProviders(EMPTY_CONNECTED_PROVIDERS)
    setModels([])
    setSelectedModel('')
    setModal(null)
    safeLocalRemove('yulya:selected-model')
  }

  const saveProviderKey = async (provider: AiProviderId, rawKey: string) => {
    const clean = rawKey.trim()
    const meta = AI_PROVIDER_BY_ID[provider]
    if (!meta || clean.length < meta.minKeyLength) {
      throw new Error(`Enter a valid ${meta ? meta.displayName : provider} API key`)
    }
    const verified = await api<{
      verified_model?: string
      total_models?: number
      fallback_used?: boolean
      connected_providers?: ConnectedProviders
      waterfall?: string[]
    }>(
      `/api/keys/${provider}`,
      { method: 'POST', body: JSON.stringify({ api_key: clean }) },
    )
    const nextMap = normalizeConnectedProviders(
      verified.connected_providers || { ...connectedProviders, [provider]: true },
    )
    modelsLoadedOnceRef.current = true
    syncConnectedProvidersState(nextMap)
    if (Array.isArray(verified.waterfall) && verified.waterfall.length > 0) {
      setUser((curr) => (curr ? { ...curr, waterfall: verified.waterfall } : curr))
    }
    if (provider === 'gemini' && verified.fallback_used) {
      notify(`Gemini key connected with ${verified.verified_model ?? 'Gemma'} fallback`)
    } else if (verified.total_models) {
      notify(`${meta.displayName} connected (${verified.total_models} live models verified via ${verified.verified_model ?? meta.shortName})`)
    } else {
      notify(`${meta.displayName} key verified and connected`)
    }
    try {
      const preferred =
        selectedModel ||
        (verified.fallback_used ? verified.verified_model : 'antigravity-auto') ||
        'antigravity-auto'
      await refreshModels(true, preferred)
    } catch {
      notify(`${meta.shortName} key connected. Models could not be loaded yet; try again shortly.`)
    }
  }
  const removeProviderKey = async (provider: AiProviderId) => {
    const meta = AI_PROVIDER_BY_ID[provider]
    try {
      const res = await api<{ connected_providers?: ConnectedProviders; waterfall?: string[] }>(`/api/keys/${provider}`, { method: 'DELETE' })
      const nextMap = normalizeConnectedProviders(
        res.connected_providers || { ...connectedProviders, [provider]: false },
      )
      syncConnectedProvidersState(nextMap)
      if (Array.isArray(res.waterfall) && res.waterfall.length > 0) {
        setUser((curr) => (curr ? { ...curr, waterfall: res.waterfall } : curr))
      }
      if (hasAnyConnectedProvider(nextMap)) {
        // Keep the user's current model if it belongs to a still-connected provider; auto-fallback otherwise
        await refreshModels(true)
      } else {
        modelsLoadedOnceRef.current = false
        setModels([])
        setSelectedModel('')
        safeLocalRemove('yulya:selected-model')
      }
      notify(`${meta ? meta.displayName : provider} key removed`)
    } catch (error) {
      notify(error instanceof Error ? error.message : 'Could not remove key')
    }
  }
  const logout = async () => {
    if (dirtyFilesRef.current.size > 0 && currentProjectIdRef.current) {
      try { await flushDirtyFiles(currentProjectIdRef.current) } catch {}
    }
    try { await api('/api/auth/logout', { method: 'POST', body: '{}' }) } catch { /* clear the local view even if the API is offline */ }
    resetSessionState()
    setPage('home')
    notify('Signed out')
  }
  const completeLogin = (nextUser: User, csrf: string, needsUsername?: boolean) => {
    setCsrfToken(csrf)
    setUser(nextUser)
    const cp = normalizeConnectedProviders(nextUser?.connected_providers, Boolean(nextUser?.has_api_key))
    setConnectedProviders(cp)
    const anyKey = hasAnyConnectedProvider(cp, Boolean(nextUser?.has_api_key))
    setHasKey(anyKey)
    api<{ projects: Array<Record<string, unknown>> }>('/api/projects').then(result => setProjects(result.projects.map(projectToGame))).catch(() => {})
    if (anyKey) void refreshModels(true)
    if (needsUsername || !nextUser.username) { setPage('setup-profile'); return }
    const returnTo = readValidReturnTo()
    if (returnTo) { setPage('studio', returnTo) }
    else setPage('profile', nextUser.username ? `/${encodeURIComponent(nextUser.username)}` : '/profile')
  }
  const addFile = (explicitName?: string) => {
    const raw = typeof explicitName === 'string' ? explicitName : newFileName
    const name = raw.replace(/\\/g, '/').replace(/^\/+|\/+$/g, '').trim()
    if (!name || name.includes('..') || !SUPPORTED_FILE_EXT_RE.test(name)) { notify('Use a supported browser file name'); return }
    if (!TEXT_FILE_EXT_RE.test(name)) {
      notify('Use Upload Asset for binary images, audio, fonts, or 3D models')
      return
    }
    if (tree.some((file) => file.name === name) || codeRef.current[name] !== undefined) {
      notify(`File "${name}" already exists`)
      setActiveFile(name)
      setOpenFiles((tabs) => tabs.includes(name) ? tabs : [...tabs, name])
      setNewFileName('')
      setModal(null)
      return
    }
    const prevActive = activeFile
    setTree((items) => [...items, { name, kind: 'file', language: inferMonacoLanguage(name) }])
    setCode((files) => ({ ...files, [name]: '' }))
    setActiveFile(name)
    setOpenFiles((tabs) => tabs.includes(name) ? tabs : [...tabs, name])
    setNewFileName('')
    setModal(null)
    const pid = currentProjectId
    if (pid) {
      saveFile(pid, name, '').catch((error) => {
        notify(error instanceof Error ? error.message : `Could not create ${name}`)
        if (currentProjectIdRef.current !== pid) return
        setTree((items) => items.filter((f) => f.name !== name))
        setCode((files) => { const c = { ...files }; delete c[name]; return c })
        setOpenFiles((tabs) => { const n = tabs.filter((t) => t !== name); return n.length ? n : ['index.html'] })
        setActiveFile((curr) => (curr === name ? (prevActive || 'index.html') : curr))
      })
    }
  }
  const renameProjectFile = async (oldPath: string, newPath: string, isFolder = false) => {
    if (!currentProjectId || oldPath === newPath) return
    if (!isFolder && oldPath === 'index.html') {
      notify('index.html is required and cannot be renamed')
      return
    }
    const clean = newPath.replace(/\\/g, '/').replace(/^\/+|\/+$/g, '').trim()
    if (!clean || clean.includes('..')) {
      notify('Please enter a valid path')
      return
    }
    if (!isFolder) {
      if (!SUPPORTED_FILE_EXT_RE.test(clean)) {
        notify('Please enter a valid file name with supported extension')
        return
      }
      if (tree.some((f) => f.name === clean)) {
        notify(`File "${clean}" already exists`)
        return
      }
    }
    try {
      // Flush any unsaved text edits before server-side atomic rename so latest content is preserved
      if (dirtyFilesRef.current.size > 0) {
        const flushedOk = await flushDirtyFiles(currentProjectId)
        if (!flushedOk) {
          throw new Error('Could not save pending changes before renaming')
        }
      }
      const res = await renameProjectFileApi(currentProjectId, oldPath, clean, isFolder)
      const movedMap = new Map<string, string>()
      for (const item of res.renamed || []) {
        movedMap.set(item.old_path, item.new_path)
      }
      if (movedMap.size === 0 && !isFolder) {
        movedMap.set(oldPath, clean)
      }
      setDirtyFiles((prev) => {
        if (prev.size === 0) return prev
        const next = new Set<string>()
        for (const pth of prev) next.add(movedMap.get(pth) ?? pth)
        return next
      })
      setCode((files) => {
        const copy = { ...files }
        for (const [src, dst] of movedMap.entries()) {
          if (copy[src] !== undefined) {
            copy[dst] = copy[src]
            delete copy[src]
          }
        }
        return copy
      })
      setTree((items) => items.map(f => {
        const mapped = movedMap.get(f.name)
        if (!mapped) return f
        return {
          ...f,
          name: mapped,
          language: inferMonacoLanguage(mapped),
        }
      }))
      setOpenFiles((tabs) => tabs.map(t => movedMap.get(t) ?? t))
      setActiveFile((curr) => movedMap.get(curr) ?? curr)
      setPreviewKey((v) => v + 1)
      if (!isFolder) notify(`Renamed to ${clean}`)
    } catch (error) {
      notify(error instanceof Error ? error.message : 'Could not rename file')
      throw error
    }
  }
  const deleteProjectFile = async (filePath: string) => {
    if (!currentProjectId) return
    if (filePath === 'index.html') {
      notify('index.html is required for every game project and cannot be deleted')
      return
    }
    // Cancel any pending debounced autosave so deleting never resurrects the file 600ms later
    const pendingTid = saveTimersRef.current.get(filePath)
    if (pendingTid) {
      window.clearTimeout(pendingTid)
      saveTimersRef.current.delete(filePath)
    }
    try {
      await deleteFile(currentProjectId, filePath)
      setDirtyFiles((prev) => {
        if (!prev.has(filePath)) return prev
        const next = new Set(prev)
        next.delete(filePath)
        if (next.size === 0) setSaveState('Saved')
        return next
      })
      setTree((items) => items.filter((f) => f.name !== filePath))
      setCode((files) => {
        const copy = { ...files }
        delete copy[filePath]
        return copy
      })
      const remainingOpen = openFilesRef.current.filter((t) => t !== filePath)
      const nextOpen = remainingOpen.length > 0 ? remainingOpen : ['index.html']
      openFilesRef.current = nextOpen
      setOpenFiles(nextOpen)
      setActiveFile((curr) => (curr === filePath ? nextOpen[nextOpen.length - 1] : curr))
      setPreviewKey((v) => v + 1)
      notify(`Deleted ${filePath}`)
    } catch (error) {
      notify(error instanceof Error ? error.message : 'Could not delete file')
    }
  }
  const uploadProjectAsset = async (file: File) => {
    if (!currentProjectId) { notify('Open a saved project before uploading assets'); return }
    try {
      const result = await uploadAsset(currentProjectId, file)
      if (result.etag) seedFileEtag(currentProjectId, result.path, result.etag)
      setTree(items => items.some(item => item.name === result.path) ? items : [...items, { name: result.path, kind: 'file', language: inferMonacoLanguage(result.path) }])
      // If uploading a text-editable asset like .svg, refresh code cache so Edit SVG never shows stale content
      if (TEXT_FILE_EXT_RE.test(result.path)) {
        try {
          const textRes = await getFile(currentProjectId, result.path)
          setCode(prev => ({ ...prev, [result.path]: textRes.content }))
        } catch {}
      }
      setPreviewKey(value => value + 1); notify(`Uploaded ${result.path}`)
    } catch (error) { notify(error instanceof Error ? error.message : 'Could not upload asset') }
  }

  const loadProject = async (id: string, meta: Game) => {
    const loadSeq = ++loadProjectSeqRef.current
    loadingProjectRef.current = true
    setBootError(null)
    failedLazyPathsRef.current.clear()
    try {
      // Abort any in-flight AI stream when switching projects so events from Project A never corrupt Project B
      if (currentProjectIdRef.current && currentProjectIdRef.current !== id) {
        if (aiAbortController.current) {
          aiAbortController.current.abort()
          aiAbortController.current = null
          setIsAiGenerating(false)
          setAiStatusText('')
        }
        setChatMessages([])
        if (dirtyFilesRef.current.size > 0) {
          await flushDirtyFiles(currentProjectIdRef.current)
        }
      }
      if (loadProjectSeqRef.current !== loadSeq) return
      clearAllSaveTimers()
      setDirtyFiles(new Set())
      setSaveState('Saved')

      // 1. Concurrently fetch AI chat history in the background so it never stalls editor booting
      const historyPromise = api<{ conversations: Array<{ id: string; prompt: string; response: string; error?: string; status?: string; thought?: string; model?: string; created_at: number; telemetry?: any; grounding?: any; media?: any[]; tools?: ChatToolAction[] }> }>(`/api/projects/${id}/ai/history`).catch(() => ({ conversations: [] }))

      let loaded: Record<string, string> = {}
      let treeList: FileEntry[] = []
      let precomputedPreview = ''

      // 2. Try fetching the entire project bundle in one fast database query
      try {
        const bundle = await api<{
          project: Record<string, unknown>
          files: Array<{ path: string; size: number; etag: string; content: string | null }>
          preview_url: string
          play_origin?: string
        }>(`/api/projects/${id}/bundle`)

        if (loadProjectSeqRef.current !== loadSeq) return
        if (bundle.play_origin) setPlayOrigin(bundle.play_origin)
        precomputedPreview = bundle.preview_url || ''
        for (const file of bundle.files) {
          if (file.etag) seedFileEtag(id, file.path, file.etag)
          if (file.content !== null && file.content !== undefined) {
            loaded[file.path] = file.content
          }
          treeList.push({
            name: file.path,
            kind: 'file',
            language: inferMonacoLanguage(file.path)
          })
        }
      } catch {
        // Fallback: parallel fetch if bundle endpoint is unavailable
        const result = await api<{ files: Array<{ path: string }> }>(`/api/projects/${id}/files`)
        if (loadProjectSeqRef.current !== loadSeq) return
        treeList = result.files.map(file => ({
          name: file.path,
          kind: 'file',
          language: inferMonacoLanguage(file.path)
        }))
        const textFiles = result.files.filter(f => TEXT_FILE_EXT_RE.test(f.path))
        const fetched = await Promise.all(textFiles.map(f => getFile(id, f.path).then(res => ({ path: f.path, content: res.content })).catch(() => ({ path: f.path, content: '' }))))
        if (loadProjectSeqRef.current !== loadSeq) return
        for (const f of fetched) {
          loaded[f.path] = f.content
        }
      }

      if (loadProjectSeqRef.current !== loadSeq) return
      // Immediately activate project state
      const isSameProject = currentProjectIdRef.current === id
      const treePathSet = new Set(treeList.map(f => f.name))
      setCurrentProjectId(id)
      setCurrentGame(meta)
      setCode(loaded)
      setTree(treeList)
      const firstFile = Object.keys(loaded)[0] || treeList[0]?.name || 'index.html'
      setActiveFile(prev => (isSameProject && treePathSet.has(prev)) ? prev : firstFile)
      setOpenFiles(prev => {
        if (!isSameProject) return Object.keys(loaded).slice(0, 5)
        const valid = prev.filter(f => treePathSet.has(f))
        return valid.length ? valid : Object.keys(loaded).slice(0, 5)
      })

      // Resolve isolated sandbox preview URL (NEVER point preview iframe at studio APP_ORIGIN which sets X-Frame-Options: DENY!)
      if (precomputedPreview) {
        setPreviewUrl(precomputedPreview)
      } else if (meta.visibility === 'public') {
        const origin = resolveSafePlayOrigin()
        setPreviewUrl(`${origin}/api/games/${encodeURIComponent(meta.creator)}/${encodeURIComponent(meta.id)}/index.html`)
      } else {
        api<{ url: string; play_origin?: string }>(`/api/projects/${encodeURIComponent(id)}/preview-token`, { method: 'POST', body: '{}' })
          .then(res => {
            if (loadProjectSeqRef.current !== loadSeq) return
            if (res.play_origin) setPlayOrigin(res.play_origin)
            setPreviewUrl(res.url)
          })
          .catch(() => {})
      }

      // Populate AI history when the concurrent request finishes
      historyPromise.then(historyData => {
        if (loadProjectSeqRef.current !== loadSeq) return
        if (historyData?.conversations) {
          const msgs: ChatMessage[] = []
          for (const conv of historyData.conversations) {
            if (conv.prompt) {
              msgs.push({ id: `${conv.id}-user`, role: 'user', text: conv.prompt, time: conv.created_at })
            }
            const aiText = conv.response || (conv.error ? (conv.error.startsWith('Error:') ? conv.error : `Error: ${conv.error}`) : (conv.status === 'error' ? 'Error: AI generation failed.' : ''))
            if (aiText || conv.thought || conv.telemetry || conv.status === 'error') {
              msgs.push({
                id: `${conv.id}-ai`,
                role: 'ai',
                text: aiText || 'Error: Generation failed',
                thought: conv.thought,
                time: conv.created_at,
                model: conv.model,
                telemetry: conv.telemetry,
                grounding: conv.grounding,
                media: conv.media || [],
                tools: Array.isArray(conv.tools) ? conv.tools : [],
                waterfallTransitions: conv.telemetry?.waterfallTransitions || []
              })
            }
          }
          setChatMessages(msgs)
        }
      }).catch(() => {})
    } catch (error) {
      const msg = error instanceof Error ? error.message : 'Could not open project'
      setBootError(msg)
      notify(msg)
    } finally {
      if (loadProjectSeqRef.current === loadSeq) {
        loadingProjectRef.current = false
      }
    }
  }

  const clearChatHistory = async () => {
    if (!currentProjectId) return
    try {
      await api(`/api/projects/${encodeURIComponent(currentProjectId)}/ai/history`, { method: 'DELETE', body: '{}' })
      setChatMessages([])
      notify('This project’s AI chat history was cleared')
    } catch (error) { notify(error instanceof Error ? error.message : 'Could not clear chat history') }
  }

  const reloadProjectFiles = async () => {
    if (!currentProjectId || !currentGame) return
    await loadProject(currentProjectId, currentGame)
    notify('Project files refreshed')
  }

  const updateWaterfall = async (models: string[]) => {
    try {
      const res = await api<{ waterfall: string[] }>('/api/profile/waterfall', {
        method: 'PUT',
        body: JSON.stringify({ models })
      })
      setUser(curr => curr ? { ...curr, waterfall: res.waterfall } : curr)
      notify('Waterfall cascade models saved to your profile')
    } catch (err) {
      notify(err instanceof Error ? err.message : 'Could not save waterfall')
      throw err
    }
  }

  useEffect(() => {
    if (page !== 'studio' || !sessionReady) return
    if (!user) {
      if (editorRoute() && SAFE_RETURN_TO_RE.test(window.location.pathname)) {
        safeSessionSet('yulya:return-to', window.location.pathname)
      }
      setPage('login')
      return
    }
    if (!user.username) { setPage('setup-profile'); return }
    if (currentProjectId || loadingProjectRef.current) return
    const route = editorRoute()
    if (!route) { setPage('profile'); return }
    if (user.username.toLowerCase() !== route.username) { setPageState('not-found'); return }
    let active = true
    api<{ projects: Array<Record<string, unknown>> }>('/api/projects')
      .then((result) => {
        if (!active || loadingProjectRef.current) return
        const match = result.projects.find((project) => String(project.slug ?? '').toLowerCase() === route.slug)
        if (!match) { setPageState('not-found'); return }
        const game = projectToGame(match)
        setProjects(result.projects.map(projectToGame))
        return loadProject(game.projectId ?? '', game)
      })
      .catch((err) => {
        if (active) setBootError(err instanceof Error ? err.message : 'Could not load project workspace')
      })
    return () => { active = false }
  }, [page, sessionReady, user, currentProjectId, bootRetryTick])

  useEffect(() => {
    if (!sessionReady || user) return
    if (page === 'settings') {
      setPage('login')
      return
    }
    if (page === 'profile' && window.location.pathname.replace(/\/+$/, '') === '/profile') {
      setPage('login')
    }
  }, [sessionReady, page, user])

  if (page === 'studio' && (!user || !currentProjectId)) {
    return (
      <StudioBootLoader
        game={currentGame}
        error={bootError}
        onRetry={currentGame?.projectId ? () => void loadProject(currentGame.projectId!, currentGame) : () => { setBootError(null); setBootRetryTick((v) => v + 1) }}
        onCancel={() => { setBootError(null); setPage(user ? 'profile' : 'home') }}
      />
    )
  }
  if (page === 'setup-profile' && user) return <>
    <SetupProfilePage
      user={user}
      onComplete={(updatedUser) => {
        setUser(updatedUser)
        const returnTo = readValidReturnTo()
        if (returnTo) setPage('studio', returnTo)
        else setPage('profile', updatedUser.username ? `/${encodeURIComponent(updatedUser.username)}` : '/profile')
      }}
      onLogout={logout}
      notify={notify}
    />
    {toast && <div className="toast" role="status" aria-live="polite"><Check size={15}/>{toast}</div>}
  </>
  if (page === 'login') return <>
    <LoginPage onBack={() => setPage('home')} onRegister={() => setPage('register')} onLogin={completeLogin} notify={notify} />
    {toast && <div className="toast" role="status" aria-live="polite"><Check size={15}/>{toast}</div>}
  </>
  if (page === 'register') return <>
    <RegisterPage onBack={() => setPage('home')} onLogin={() => setPage('login')} onGoogleSuccess={completeLogin} onRegistered={(email) => { setVerificationEmail(email); safeSessionSet('yulya-verification-email', email); setPage('verify-email') }} notify={notify} />
    {toast && <div className="toast" role="status" aria-live="polite"><Check size={15}/>{toast}</div>}
  </>
  if (page === 'verify-email') return <>
    <VerifyEmailPage email={verificationEmail} onBack={() => setPage('register')} onLogin={(nextUser, csrf) => { safeSessionRemove('yulya-verification-email'); completeLogin(nextUser, csrf) }} notify={notify} />
    {toast && <div className="toast" role="status" aria-live="polite"><Check size={15}/>{toast}</div>}
  </>
  if (page === 'play') {
    const parts = window.location.pathname.split('/').filter(Boolean).map(safeDecodeURIComponent)
    const targetUser = (parts[0] || currentGame?.creator || '').replace(/^@/, '')
    const targetSlug = parts[1] || currentGame?.id || ''
    return (
      <>
        <PlayGamePage
          username={targetUser}
          slug={targetSlug}
          user={user}
          hasKey={hasKey}
          playOrigin={playOrigin}
          setPage={setPage}
          onOpenKeyModal={() => setModal('api-key')}
          onOpenCreatorProfile={(u) => setPage('profile', `/@${encodeURIComponent(u)}`)}
          onOpenRemixedProject={async (proj) => {
            const game = projectToGame(proj)
            setProjects((items) => [game, ...items])
            await openStudio(game)
          }}
          notify={notify}
        />
        {modal === 'api-key' && <KeyModal close={() => setModal(null)} saveProviderKey={saveProviderKey} removeProviderKey={removeProviderKey} connectedProviders={connectedProviders} />}
        {toast && <div className="toast" role="status" aria-live="polite"><Check size={15}/>{toast}</div>}
      </>
    )
  }
  if (page === 'templates') {
    return (
      <>
        <TemplatesPage
          user={user}
          setPage={setPage}
          onCreateFromTemplate={async (tplId, title) => {
            await createProjectWithTemplate(title, 'private', tplId)
          }}
          notify={notify}
        />
        {modal === 'api-key' && <KeyModal close={() => setModal(null)} saveProviderKey={saveProviderKey} removeProviderKey={removeProviderKey} connectedProviders={connectedProviders} />}
        {toast && <div className="toast" role="status" aria-live="polite"><Check size={15}/>{toast}</div>}
      </>
    )
  }
  if (page === 'settings') {
    if (!sessionReady) return <main className="public-profile-shell"><div className="public-profile-loading">Loading account settings…</div></main>
    return (
      <>
        <SettingsPage
          user={user}
          hasKey={hasKey}
          setPage={setPage}
          onOpenKeyModal={() => setModal('api-key')}
          onAccountDeleted={() => {
            resetSessionState()
            setPage('home')
          }}
          notify={notify}
        />
        {modal === 'api-key' && <KeyModal close={() => setModal(null)} saveProviderKey={saveProviderKey} removeProviderKey={removeProviderKey} connectedProviders={connectedProviders} />}
        {toast && <div className="toast" role="status" aria-live="polite"><Check size={15}/>{toast}</div>}
      </>
    )
  }
  if (page === 'profile') {
    // Strip leading '@' so /@username links resolve cleanly (BUG-02)
    const routeUsername = safeDecodeURIComponent(window.location.pathname.split('/').filter(Boolean)[0] ?? '').replace(/^@/, '')
    const isOwnProfile = window.location.pathname.replace(/\/+$/, '') === '/profile' || Boolean(user?.username && routeUsername.toLowerCase() === user.username.toLowerCase())
    if (!sessionReady) return <main className="public-profile-shell"><div className="public-profile-loading">Loading creator profile…</div></main>
    if (!isOwnProfile && routeUsername) {
      return <PublicProfilePage username={routeUsername} onHome={() => setPage('home')} onArcade={() => setPage('arcade')} setPage={setPage}/>
    }
    if (!user) return <main className="public-profile-shell"><div className="public-profile-loading">Redirecting to sign in…</div></main>
    return <>
    <ProfilePage
    user={user} hasKey={hasKey} projects={projects}
    onHome={() => setPage('home')} onArcade={() => setPage('arcade')}
    onTemplates={() => setPage('templates')}
    onSettings={() => setPage('settings')}
    onDocs={() => setPage('docs')}
    onTerms={() => setPage('terms')}
    onPrivacy={() => setPage('privacy')}
    onCreate={() => {
      if (!user?.username) {
        notify('Claim your unique username before creating a project')
        document.getElementById('username-setup')?.scrollIntoView({ behavior: 'smooth', block: 'center' })
        return
      }
      setModal('new-project')
    }} onOpen={(game) => openStudio(game)} onKey={() => setModal('api-key')} onLogout={logout}
    onUsername={async (name) => {
      try {
        const saved = await api<{ username: string }>('/api/profile/username', { method: 'PUT', body: JSON.stringify({ username: name }) })
        setUser((current) => current ? { ...current, username: saved.username } : current)
        const result = await api<{projects: Array<Record<string, unknown>>}>('/api/projects')
        setProjects(result.projects.map(projectToGame))
        notify('Username saved')
      } catch (error) {
        notify(error instanceof Error ? error.message : 'Could not save username')
        throw error
      }
    }}
    onUpdateUser={(updated) => setUser(updated)}
    onToggleVisibility={toggleProjectVisibility}
    onDeleteProject={deleteProject}
    onUpdateProjectDetails={handleUpdateProjectDetails}
    onDownloadZip={handleDownloadZip}
    notify={notify}
    />
    {modal === 'new-project' && <NewProjectModal name={projectName} setName={setProjectName} visibility={visibility} setVisibility={setVisibility} templateId={projectTemplate} setTemplateId={setProjectTemplate} close={() => setModal(null)} create={handleNewProject}/>}
    {modal === 'api-key' && <KeyModal close={() => setModal(null)} saveProviderKey={saveProviderKey} removeProviderKey={removeProviderKey} connectedProviders={connectedProviders} />}
    {toast && <div className="toast" role="status" aria-live="polite"><Check size={15}/>{toast}</div>}
    </>
  }
  if (page === 'not-found') return <main className="route-not-found"><span>404</span><h1>This page isn’t available</h1><p>The editor is private to its owner, or this link is incorrect.</p><button className="button button-primary" onClick={() => setPage(user ? 'profile' : 'home')}>Return to Yulya Studio</button></main>
  if (page === 'terms') {
    return (
      <>
        <TermsPage
          user={user}
          setPage={setPage}
          onOpenStudio={() => openStudio()}
          onLogin={completeLogin}
          onLogout={logout}
          notify={notify}
        />
        {toast && <div className="toast" role="status" aria-live="polite"><Check size={15}/>{toast}</div>}
      </>
    )
  }
  if (page === 'privacy') {
    return (
      <>
        <PrivacyPolicyPage
          user={user}
          setPage={setPage}
          onOpenStudio={() => openStudio()}
          onLogin={completeLogin}
          onLogout={logout}
          notify={notify}
        />
        {toast && <div className="toast" role="status" aria-live="polite"><Check size={15}/>{toast}</div>}
      </>
    )
  }
  if (page === 'docs') {
    return (
      <>
        <DocsPage
          user={user}
          setPage={setPage}
          onOpenStudio={() => openStudio()}
          onLogin={completeLogin}
          onLogout={logout}
          notify={notify}
        />
        {toast && <div className="toast" role="status" aria-live="polite"><Check size={15}/>{toast}</div>}
      </>
    )
  }
  if (page === 'arcade') {
    return (
      <>
        <ArcadePage
          user={user}
          games={games}
          onSelectGame={(game) => {
            setPreviewModalGame(game)
            setPage('play', `/${encodeURIComponent(game.creator)}/${encodeURIComponent(game.id)}`)
          }}
          onOpenStudio={(game) => {
            if (game) { void openStudio(game); return }
            if (!user) { setPage('login'); return }
            if (!user.username) { setPage('setup-profile'); return }
            setModal('new-project')
          }}
          onLogout={logout}
          setPage={setPage}
          onLogin={completeLogin}
          notify={notify}
        />
        {modal === 'game' && previewModalGame && (
          <GameModal
            game={previewModalGame}
            close={() => setModal(null)}
            play={() => {
              if (previewModalGame.visibility === 'public') {
                setPage('play', `/${encodeURIComponent(previewModalGame.creator)}/${encodeURIComponent(previewModalGame.id)}`)
              } else notify('This project is private')
              setModal(null)
            }}
          />
        )}
        {modal === 'new-project' && <NewProjectModal name={projectName} setName={setProjectName} visibility={visibility} setVisibility={setVisibility} templateId={projectTemplate} setTemplateId={setProjectTemplate} close={() => setModal(null)} create={handleNewProject}/>}
        {modal === 'api-key' && <KeyModal close={() => setModal(null)} saveProviderKey={saveProviderKey} removeProviderKey={removeProviderKey} connectedProviders={connectedProviders} />}
        {toast && <div className="toast" role="status" aria-live="polite"><Check size={15}/>{toast}</div>}
      </>
    )
  }
  if (page === 'studio') return <><StudioPage {...{
    user, currentGame, activeFile, openFiles, setOpenFiles, code, language, tree, sidebarOpen, terminalOpen, chat, chatMessages, saveState, previewKey, currentProjectId, previewUrl, newFileName, modal, models, selectedModel, dirtyFiles, setDirtyFiles,
    isAntigravityMode, setIsAntigravityMode, playOrigin, aiMode, setAiMode,
    useWaterfall, setUseWaterfall: (v: boolean) => {
      setUseWaterfall(v)
      safeLocalSet('yulya:use-waterfall', String(v))
    },
    setPage, setModal, setActiveFile, setSidebarOpen, setTerminalOpen, setChat, handleEditor, submitPrompt, shareLink,
    notify, setPreviewKey, setMobileNav, mobileNav, setTree, setNewFileName, addFile, deleteProjectFile, renameProjectFile, toggleVisibility, setSelectedModel: selectModelPersisted, onRefreshModels: () => refreshModels(false), uploadProjectAsset,
    isAiGenerating, aiStatusText, stopAiGeneration, onClearChat: clearChatHistory, onReloadFiles: reloadProjectFiles, updateWaterfall,
    onUpdateThumbnail: handleUpdateThumbnail,
    onDownloadZip: () => { if (currentGame) void handleDownloadZip(currentGame) },
    onUpdateProjectDetails: handleUpdateProjectDetails,
    onRefreshPreviewToken: refreshPreviewToken,
    onFlushDirtyFiles: () => flushDirtyFiles(),
  }} />{modal === 'new-file' && <Modal close={() => setModal(null)}><form onSubmit={(e) => { e.preventDefault(); addFile() }}><div className="eyebrow">PROJECT FILE</div><h2>Create a browser asset</h2><label>File path<input autoFocus value={newFileName} onChange={e => setNewFileName(e.target.value)} placeholder="assets/scene.js" /></label><button type="submit" className="button button-primary modal-submit">Create file</button></form></Modal>}{modal === 'api-key' && <KeyModal close={() => setModal(null)} saveProviderKey={saveProviderKey} removeProviderKey={removeProviderKey} connectedProviders={connectedProviders} />} {toast && <div className="toast" role="status" aria-live="polite"><Check size={15}/>{toast}</div>}</>

  const filteredGames = selectedGenre === 'ALL' ? games : games.filter(g => g.genre.toUpperCase() === selectedGenre.toUpperCase())
  const engineStarters = [
    { id: 'canvas-arcade', name: 'Canvas 2D', tag: '60 FPS ARCADE', desc: 'Crisp pixel & vector game loop with keyboard, mouse, and touch controls.', icon: Gamepad2 },
    { id: 'threejs-3d', name: 'Three.js 3D', tag: 'WEBGL2 WORLDS', desc: 'Interactive 3D worlds, custom shaders, lighting, and physics in one tab.', icon: Box },
    { id: 'phaser-platformer', name: 'Phaser 3', tag: '2D PLATFORMER', desc: 'Sprites, tilemaps, arcade physics, and camera follow ready out of the box.', icon: Layers },
    { id: 'glsl-shader', name: 'GLSL Shaders', tag: 'GPU FRAGMENTS', desc: 'Real-time procedural visuals, raymarching, water, and post-FX.', icon: Cpu },
    { id: 'react-ts-tailwind', name: 'React + TS', tag: 'ESBUILD-WASM', desc: 'Interactive UI games, editors, and browser tools bundled in milliseconds.', icon: Code2 },
  ]

  const launchStarter = (tplId: string) => {
    setProjectTemplate(tplId)
    if (user) {
      if (!user.username) { setPage('setup-profile'); return }
      setModal('new-project')
    } else {
      setPage('templates')
    }
  }

  return <div className="lp-shell">
    <header className="lp-topbar">
      <div className="lp-topbar-inner">
        <a className="lp-brand" href="#home" onClick={(e) => { e.preventDefault(); setMobileNav(false); window.scrollTo({ top: 0, behavior: 'smooth' }) }}>
          <span className="lp-brand-mark">✳</span>
          <span>yulya<span className="lp-brand-light">studio</span></span>
        </a>

        <nav className="lp-nav" aria-label="Primary navigation">
          <a href="#showcase" onClick={(e) => { e.preventDefault(); document.getElementById('showcase')?.scrollIntoView({ behavior: 'smooth' }) }}>Play Demo</a>
          <a href="#engines" onClick={(e) => { e.preventDefault(); document.getElementById('engines')?.scrollIntoView({ behavior: 'smooth' }) }}>Engines</a>
          <a href="/arcade" onClick={(e) => { e.preventDefault(); setPage('arcade') }}>Arcade</a>
          <a href="/templates" onClick={(e) => { e.preventDefault(); setPage('templates') }}>Templates</a>
          <a href="/docs" onClick={(e) => { e.preventDefault(); setPage('docs') }}>Docs</a>
        </nav>

        <div className="lp-top-actions">
          {user ? (
            <button className="lp-btn lp-btn-amber lp-btn-sm" onClick={() => setPage('profile')}>
              My Studio
            </button>
          ) : (
            <button className="lp-btn lp-btn-amber lp-btn-sm" onClick={() => setPage('login')}>
              Start Building
            </button>
          )}
          <ProfileMenu user={user} setPage={setPage} onLogout={logout} onOpenStudio={() => openStudio()} onLogin={completeLogin} notify={notify} />
          <button
            type="button"
            className="lp-mobile-toggle"
            aria-label={mobileNav ? 'Close menu' : 'Open menu'}
            aria-expanded={mobileNav}
            onClick={() => setMobileNav((v) => !v)}
          >
            {mobileNav ? <X size={19} /> : <Menu size={19} />}
          </button>
        </div>
      </div>

      {mobileNav && (
        <div className="lp-mobile-drawer" role="dialog" aria-label="Mobile navigation">
          <a href="#showcase" onClick={(e) => { e.preventDefault(); setMobileNav(false); document.getElementById('showcase')?.scrollIntoView({ behavior: 'smooth' }) }}>Play Live Demo</a>
          <a href="#engines" onClick={(e) => { e.preventDefault(); setMobileNav(false); document.getElementById('engines')?.scrollIntoView({ behavior: 'smooth' }) }}>Game Engines</a>
          <a href="/arcade" onClick={(e) => { e.preventDefault(); setMobileNav(false); setPage('arcade') }}>Community Arcade</a>
          <a href="/templates" onClick={(e) => { e.preventDefault(); setMobileNav(false); setPage('templates') }}>Starter Templates</a>
          <a href="/docs" onClick={(e) => { e.preventDefault(); setMobileNav(false); setPage('docs') }}>Documentation</a>
          <div className="lp-mobile-drawer-cta">
            <button className="lp-btn lp-btn-amber lp-btn-full" onClick={() => { setMobileNav(false); setPage(user ? 'profile' : 'login') }}>
              {user ? 'Open My Studio' : 'Start Making a Game — Free'} <ArrowRight size={15} />
            </button>
          </div>
        </div>
      )}
    </header>

    <main className="lp-main">
      {/* HERO SECTION */}
      <section className="lp-hero" id="home">
        <div className="lp-hero-glow" aria-hidden="true" />
        <div className="lp-hero-inner">
          <div className="lp-hero-copy">
            <div className="lp-hero-pill">
              <span className="lp-live-dot" />
              <span>Browser Game Studio · Zero Install</span>
            </div>

            <h1 className="lp-hero-h1">
              Make real games.{' '}
              <span className="lp-hero-accent">Play them live</span>{' '}
              in seconds.
            </h1>

            <p className="lp-hero-desc">
              Build 2D arcade hits, Three.js 3D worlds, or interactive web apps directly in your browser.
              Code with Monaco, build with Google Gemini, Anthropic Claude &amp; OpenAI multi-AI teamwork, let the AI headlessly playtest your game—and ship one link on isolated <code>play.yulya.me</code>.
            </p>

            <div className="lp-hero-ctas">
              <button className="lp-btn lp-btn-amber lp-btn-lg" onClick={() => user ? setPage('profile') : setPage('login')}>
                {user ? 'Open My Studio' : 'Start Making a Game'}
                <ArrowRight size={16} />
              </button>
              <button className="lp-btn lp-btn-ghost lp-btn-lg" onClick={() => setPage('arcade')}>
                <Gamepad2 size={16} />
                <span>Play Arcade</span>
              </button>
            </div>

            <div className="lp-hero-meta-row">
              <button
                type="button"
                className="lp-jump-demo"
                onClick={() => document.getElementById('showcase')?.scrollIntoView({ behavior: 'smooth' })}
              >
                <ArrowDown size={14} />
                <span>Try the live playable mini-game below</span>
              </button>
            </div>

            <div className="lp-hero-specs">
              <span>Monaco + esbuild-wasm</span>
              <span>Canvas 2D · Three.js · Phaser</span>
              <span>BYOK AES-256-GCM</span>
              <span>Instant ZIP Export</span>
            </div>
          </div>

          <div className="lp-hero-stage">
            <Suspense fallback={<div className="lp-3d-frame lp-3d-loading">Initializing 3D archipelago…</div>}>
              <Hero3DCanvas />
            </Suspense>
          </div>
        </div>
      </section>

      {/* PLAYABLE GAME + LIVE CODE LAB */}
      <StudioShowcase onLaunchStudio={() => { if (!user) { setPage('login'); return } if (!user.username) { setPage('setup-profile'); return } setModal('new-project') }} />

      {/* STARTER GAME ENGINES STRIP */}
      <section className="lp-section lp-engines-section" id="engines">
        <div className="lp-section-head lp-section-head-row">
          <div>
            <div className="lp-eyebrow">PICK YOUR ENGINE · LAUNCH IN ONE CLICK</div>
            <h2 className="lp-h2">Every web game stack, ready to run.</h2>
          </div>
          <button className="lp-btn lp-btn-ghost lp-btn-sm" onClick={() => setPage('templates')}>
            Explore All Templates <ArrowRight size={14} />
          </button>
        </div>

        <div className="lp-engines-grid">
          {engineStarters.map((eng) => {
            const Icon = eng.icon
            return (
              <button
                key={eng.id}
                type="button"
                className="lp-engine-card"
                onClick={() => launchStarter(eng.id)}
              >
                <div className="lp-engine-top">
                  <div className="lp-engine-icon"><Icon size={18} /></div>
                  <span className="lp-engine-tag">{eng.tag}</span>
                </div>
                <h3>{eng.name}</h3>
                <p>{eng.desc}</p>
                <span className="lp-engine-cta">
                  Start with {eng.name} <ArrowUpRight size={13} />
                </span>
              </button>
            )
          })}
        </div>
      </section>

      {/* BUILT FOR GAME CREATORS — 4 CORE SUPERPOWERS */}
      <section className="lp-section lp-features-section" id="features">
        <div className="lp-section-head">
          <div className="lp-eyebrow">STUDIO ARCHITECTURE</div>
          <h2 className="lp-h2">Everything you need from first prototype to playable launch.</h2>
          <p className="lp-lead">
            No downloads, local bundlers, or server config. Just open a tab, build with real code and multimodal AI, and share a link anyone can play on desktop or phone.
          </p>
        </div>

        <div className="lp-features-grid">
          <article className="lp-feature-card">
            <div className="lp-feature-icon"><Code2 size={18} /></div>
            <h3>Monaco IDE + esbuild-wasm</h3>
            <p>Full multi-file code editor with TypeScript &amp; JSX bundled inside your browser in milliseconds—instant hot preview with zero build servers to wait on.</p>
          </article>
          <article className="lp-feature-card">
            <div className="lp-feature-icon"><Wand2 size={18} /></div>
            <h3>Multi-AI Gemini, Claude &amp; OpenAI Chat</h3>
            <p>Connect Google Gemini, Anthropic Claude, OpenAI GPT, or any combo for cross-AI delegation, inline Nano Banana / GPT Image transparent sprites, AI voice audio, and cross-provider Waterfall failover.</p>
          </article>
          <article className="lp-feature-card">
            <div className="lp-feature-icon"><Eye size={18} /></div>
            <h3>Headless Game Playtester</h3>
            <p>Stream only your game canvas headlessly to Gemini, Claude, or OpenAI so the AI can press keys, click menus, inspect runtime state, and squash visual bugs without leaving the IDE.</p>
          </article>
          <article className="lp-feature-card">
            <div className="lp-feature-icon"><ShieldCheck size={18} /></div>
            <h3>Isolated play.yulya.me Sandbox</h3>
            <p>Every game runs on its own isolated play origin with strict CSP and zero studio cookies, while your API keys stay AES-256-GCM encrypted at rest.</p>
          </article>
        </div>
      </section>

      {/* COMMUNITY ARCADE PREVIEW */}
      <section className="lp-section lp-arcade-section" id="discover">
        <div className="lp-section-head lp-section-head-row">
          <div>
            <div className="lp-eyebrow">COMMUNITY ARCADE · PLAY IN BROWSER</div>
            <h2 className="lp-h2">Made by creators on Yulya Studio.</h2>
            <p className="lp-lead">Jump straight into playable community games running on isolated <code>play.yulya.me</code>, or publish your own build to the shelf.</p>
          </div>
          <div className="lp-arcade-head-actions">
            <button
              type="button"
              className="lp-btn lp-btn-ghost lp-btn-sm"
              onClick={() => api<{projects: Array<Record<string, unknown>>}>('/api/gallery').then(data => { setGames(data.projects.map(projectToGame)); notify('Arcade refreshed') }).catch(() => notify('Could not refresh games'))}
            >
              Refresh
            </button>
            <button type="button" className="lp-btn lp-btn-amber lp-btn-sm" onClick={() => setPage('arcade')}>
              Full Arcade <ArrowRight size={14} />
            </button>
          </div>
        </div>

        {games.length > 0 && (
          <div className="lp-genre-row">
            {['ALL', ...Array.from(new Set(games.map(g => g.genre.toUpperCase())))].map(g => (
              <button
                key={g}
                type="button"
                className={`lp-genre-pill ${selectedGenre === g ? 'active' : ''}`}
                onClick={() => setSelectedGenre(g)}
              >
                {g}
              </button>
            ))}
          </div>
        )}

        {filteredGames.length ? (
          <div className="lp-arcade-grid">
            {filteredGames.slice(0, 6).map((game, index) => (
              <article
                key={game.projectId ?? game.id}
                className="lp-game-card"
                onClick={() => { setPreviewModalGame(game); setModal('game') }}
                tabIndex={0}
                onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); setPreviewModalGame(game); setModal('game') } }}
              >
                <div className="lp-game-thumb">
                  {game.thumbnail && !brokenHomeThumbs.has(game.projectId ?? game.id) ? (
                    <img
                      src={game.thumbnail}
                      alt={game.title}
                      className="lp-game-img"
                      onError={() => {
                        const key = game.projectId ?? game.id
                        setBrokenHomeThumbs((prev) => new Set(prev).add(key))
                      }}
                    />
                  ) : (
                    <div className="lp-game-fallback">
                      <span className="lp-game-monogram">{(game.title || 'YS').slice(0, 2).toUpperCase()}</span>
                      <span className="lp-game-slug">/{game.id}</span>
                    </div>
                  )}
                  <span className="lp-game-genre-chip">{game.genre}</span>
                  <span className="lp-game-index">0{index + 1}</span>
                  <div className="lp-game-play-hover">
                    <span className="lp-game-play-badge"><Play size={13} fill="currentColor" /> Play</span>
                  </div>
                </div>
                <div className="lp-game-body">
                  <h3>{game.title}</h3>
                  <p>{game.description}</p>
                  <div className="lp-game-meta">
                    <span className="lp-game-creator">@{game.creator}</span>
                    <span className="lp-game-plays"><Play size={11} fill="currentColor" /> {game.plays}</span>
                  </div>
                </div>
              </article>
            ))}
          </div>
        ) : (
          <div className="lp-arcade-empty">
            {games.length === 0
              ? 'No public projects published yet. Start a project in Studio to claim the first spotlight.'
              : 'No games found in this genre yet.'}
          </div>
        )}

        <div className="lp-arcade-foot">
          <span className="tabular-count">{games.length} live community {games.length === 1 ? 'game' : 'games'}</span>
          <button type="button" className="lp-text-link" onClick={() => setPage('arcade')}>
            Explore all games in Arcade <ArrowRight size={14} />
          </button>
        </div>
      </section>

      {/* 3-STEP LAUNCH PATH */}
      <section className="lp-section lp-steps-section" id="how">
        <div className="lp-section-head">
          <div className="lp-eyebrow">HOW IT WORKS</div>
          <h2 className="lp-h2">From blank tab to playable link in three steps.</h2>
        </div>

        <div className="lp-steps-grid">
          <div className="lp-step-card">
            <span className="lp-step-num">01</span>
            <h3>Start from a game engine or prompt</h3>
            <p>Launch Canvas 2D, Three.js, Phaser 3, GLSL, or React + TypeScript—or describe your game idea to Gemini, Claude, or OpenAI with reference art.</p>
          </div>
          <div className="lp-step-card">
            <span className="lp-step-num">02</span>
            <h3>Edit code &amp; playtest side-by-side</h3>
            <p>Tweak mechanics in Monaco with live hot reload, generate sprites &amp; voice lines inline, and let headless playtest verify controls.</p>
          </div>
          <div className="lp-step-card">
            <span className="lp-step-num">03</span>
            <h3>Publish to Arcade or share one URL</h3>
            <p>Go live on isolated <code>play.yulya.me</code> with leaderboards and comments, share private 24h WIP links, or export a full ZIP anytime.</p>
          </div>
        </div>
      </section>

      {/* FINAL CREATOR CTA BAND */}
      <section className="lp-cta-section" id="community">
        <div className="lp-cta-card">
          <div className="lp-cta-copy">
            <div className="lp-eyebrow">FREE TO START · ZERO VENDOR LOCK-IN</div>
            <h2>Ready to build your first playable world?</h2>
            <p>Open the browser IDE in seconds, bring your own Gemini, Claude, and/or OpenAI API keys, and export your full source code whenever you want.</p>
          </div>
          <div className="lp-cta-actions">
            <button className="lp-btn lp-btn-amber lp-btn-lg" onClick={() => setPage(user ? 'profile' : 'login')}>
              {user ? 'Open Your Studio' : 'Create Free Account'} <ArrowRight size={16} />
            </button>
            <button className="lp-btn lp-btn-ghost lp-btn-lg" onClick={() => setPage('templates')}>
              Browse Templates
            </button>
          </div>
        </div>
      </section>
    </main>

    <footer className="lp-footer">
      <div className="lp-footer-inner">
        <div className="lp-footer-grid">
          <div className="lp-footer-brand">
            <a className="lp-brand" href="#home" onClick={(e) => { e.preventDefault(); window.scrollTo({ top: 0, behavior: 'smooth' }) }}>
              <span className="lp-brand-mark">✳</span>
              <span>yulya<span className="lp-brand-light">studio</span></span>
            </a>
            <p className="lp-footer-tagline">
              Browser-native game IDE, multi-AI Gemini, Claude &amp; OpenAI copilot, and isolated online arcade.
            </p>
            <div className="lp-footer-pills">
              <a href="mailto:support@yulya.me" className="lp-footer-pill">
                <Mail size={13} /> support@yulya.me
              </a>
              <a href="https://moheith.tech" target="_blank" rel="noreferrer" className="lp-footer-pill">
                Creator Portfolio · moheith.tech <ArrowUpRight size={12} />
              </a>
            </div>
          </div>

          <div className="lp-footer-col">
            <h4>Platform</h4>
            <a href="/arcade" onClick={(e) => { e.preventDefault(); setPage('arcade') }}>Community Arcade</a>
            <a href="/templates" onClick={(e) => { e.preventDefault(); setPage('templates') }}>Starter Templates</a>
            <a href="/docs" onClick={(e) => { e.preventDefault(); setPage('docs') }}>Documentation</a>
          </div>

          <div className="lp-footer-col">
            <h4>Legal &amp; Support</h4>
            <a href="/terms" onClick={(e) => { e.preventDefault(); setPage('terms') }}>Terms of Service</a>
            <a href="/privacy" onClick={(e) => { e.preventDefault(); setPage('privacy') }}>Privacy Policy</a>
            <a href="mailto:support@yulya.me">support@yulya.me</a>
          </div>
        </div>

        <div className="lp-footer-bottom">
          <span>&copy; {new Date().getFullYear()} Yulya Studio. All rights reserved.</span>
          <span>
            Crafted by{' '}
            <a href="https://moheith.tech" target="_blank" rel="noreferrer" className="lp-portfolio-link">
              moheith.tech
            </a>
          </span>
        </div>
      </div>
    </footer>
    {modal === 'game' && previewModalGame && (
      <GameModal
        game={previewModalGame}
        close={() => setModal(null)}
        play={() => {
          if (previewModalGame.visibility === 'public') {
            setPage('play', `/${encodeURIComponent(previewModalGame.creator)}/${encodeURIComponent(previewModalGame.id)}`)
          } else notify('This project is private')
          setModal(null)
        }}
      />
    )}
    {modal === 'new-project' && <NewProjectModal name={projectName} setName={setProjectName} visibility={visibility} setVisibility={setVisibility} templateId={projectTemplate} setTemplateId={setProjectTemplate} close={() => setModal(null)} create={handleNewProject}/>}
    {modal === 'api-key' && <KeyModal close={() => setModal(null)} saveProviderKey={saveProviderKey} removeProviderKey={removeProviderKey} connectedProviders={connectedProviders} />}
    {toast && <div className="toast" role="status" aria-live="polite"><Check size={15}/>{toast}</div>}
  </div>
}

function NewProjectModal({ name, setName, visibility, setVisibility, templateId, setTemplateId, close, create }: { name: string; setName: (s: string) => void; visibility: 'private' | 'public'; setVisibility: (v: 'private' | 'public') => void; templateId: string; setTemplateId: (t: string) => void; close: () => void; create: () => Promise<void> | void }) {
  const [creating, setCreating] = useState(false)
  const templates = [
    { id: 'blank', label: 'Blank HTML/CSS/JS' },
    { id: 'canvas-arcade', label: 'Canvas 2D Arcade' },
    { id: 'react-ts-tailwind', label: 'React + TypeScript (esbuild)' },
    { id: 'threejs-3d', label: 'Three.js 3D Scene' },
    { id: 'glsl-shader', label: 'WebGL2 GLSL Shader' },
    { id: 'phaser-platformer', label: 'Phaser 3 Platformer' },
    { id: 'landing-page', label: 'Landing Page' },
    { id: 'interactive-tool', label: 'Interactive Web Tool' },
  ]
  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault()
    if (creating || !name.trim()) return
    setCreating(true)
    try {
      await create()
    } finally {
      setCreating(false)
    }
  }
  return (
    <Modal close={close}>
      <form onSubmit={handleSubmit}>
        <div className="modal-icon"><Sparkles size={18}/></div>
        <div className="eyebrow">NEW PROJECT</div>
        <h2>Give your project a name.</h2>
        <p>Pick a starter runtime and start coding immediately with live sandbox preview.</p>
        <label>Project name<input autoFocus disabled={creating} value={name} onChange={(e) => setName(e.target.value.toLowerCase().replace(/[^a-z0-9 -]/g, '').replace(/\s+/g, '-'))}/></label>
        <label style={{ marginTop: 10 }}>
          Starter template
          <select disabled={creating} value={templateId} onChange={(e) => setTemplateId(e.target.value)} style={{ width: '100%', padding: '10px 12px', borderRadius: 10, background: '#0e1017', border: '1px solid rgba(148,163,184,0.22)', color: '#f8fafc', marginTop: 6 }}>
            {templates.map((t) => <option key={t.id} value={t.id}>{t.label}</option>)}
          </select>
        </label>
        <div className="visibility-choice"><button type="button" disabled={creating} className={visibility === 'private' ? 'visibility-selected' : ''} onClick={() => setVisibility('private')}><LockKeyhole size={15}/><span><b>Private</b><small>Only you can see it</small></span>{visibility === 'private' && <Check size={14}/>}</button><button type="button" disabled={creating} className={visibility === 'public' ? 'visibility-selected' : ''} onClick={() => setVisibility('public')}><Globe2 size={15}/><span><b>Public</b><small>Show it in the arcade</small></span>{visibility === 'public' && <Check size={14}/>}</button></div>
        <button type="submit" disabled={creating || !name.trim()} className="button button-primary modal-submit">{creating ? 'Creating project…' : <>Create project <ArrowRight size={15}/></>}</button>
      </form>
    </Modal>
  )
}
function KeyModal({
  close,
  saveProviderKey,
  removeProviderKey,
  connectedProviders,
}: {
  close: () => void
  saveProviderKey: (provider: AiProviderId, key: string) => Promise<void>
  removeProviderKey: (provider: AiProviderId) => Promise<void>
  connectedProviders: ConnectedProviders
}) {
  const connectedIds = getConnectedProviderIds(connectedProviders)
  const [activeTab, setActiveTab] = useState<AiProviderId>(
    connectedIds[0] || AI_PROVIDERS[0].id,
  )
  // Keep plaintext API keys strictly scoped inside KeyModal so they never linger in App state across close/logout (S0-2)
  const [draftKeys, setDraftKeys] = useState<Record<string, string>>({})
  const [checking, setChecking] = useState(false)
  const [removing, setRemoving] = useState(false)
  const [error, setError] = useState('')

  const activeMeta = AI_PROVIDER_BY_ID[activeTab] || AI_PROVIDERS[0]
  const currentValue = draftKeys[activeTab] || ''
  const isConnected = Boolean(connectedProviders[activeTab])
  const multiConnected = connectedIds.length >= 2
  const busy = checking || removing

  const handleClose = () => {
    setDraftKeys({})
    close()
  }

  const verify = async () => {
    if (busy) return
    setChecking(true)
    setError('')
    try {
      await saveProviderKey(activeTab, currentValue)
      setDraftKeys({})
      close()
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'Could not verify this key. Please try again.')
    } finally {
      setChecking(false)
    }
  }

  const handleRemove = async () => {
    if (busy) return
    setRemoving(true)
    setError('')
    try {
      await removeProviderKey(activeTab)
    } finally {
      setRemoving(false)
    }
  }

  return (
    <Modal close={handleClose} cardClassName="modal-key">
      <div className="modal-icon key-modal-icon"><Zap size={18} /></div>
      <div className="eyebrow">MULTI-AI BYOK (AES-256-GCM ENCRYPTED)</div>
      <h2>Connect Gemini, Claude, OpenAI — any one or any combo.</h2>
      <p>
        Every provider works standalone out of the box. Connect any 2 or all {AI_PROVIDERS.length} so Antigravity unlocks cross-AI delegation, shared sprite/audio/search tools, and multi-provider Waterfall failover.
      </p>

      {/* Extensible N-Provider Switcher Tabs */}
      <div
        role="tablist"
        aria-label="AI Providers"
        className="key-provider-tabs"
        style={{
          display: 'grid',
          gridTemplateColumns: `repeat(${Math.min(AI_PROVIDERS.length, 3)}, minmax(0, 1fr))`,
          gap: 8,
          marginTop: 12,
          marginBottom: 14,
        }}
      >
        {AI_PROVIDERS.map((prov) => {
          const isSelected = activeTab === prov.id
          const provConnected = Boolean(connectedProviders[prov.id])
          return (
            <button
              key={prov.id}
              type="button"
              role="tab"
              aria-selected={isSelected}
              onClick={() => { setActiveTab(prov.id); setError('') }}
              disabled={busy}
              style={{
                display: 'flex',
                flexDirection: 'column',
                alignItems: 'stretch',
                gap: 4,
                padding: '9px 10px',
                borderRadius: 10,
                border: isSelected ? `1px solid ${prov.accentBorder}` : '1px solid rgba(148,163,184,0.2)',
                background: isSelected ? prov.accentBg : 'rgba(15,23,42,0.55)',
                color: '#f8fafc',
                cursor: busy ? 'not-allowed' : 'pointer',
                textAlign: 'left',
                minWidth: 0,
              }}
            >
              <span style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 6, minWidth: 0 }}>
                <span style={{ fontSize: 13, fontWeight: 700, lineHeight: 1.2, whiteSpace: 'nowrap' }}>{prov.shortName}</span>
                <span
                  style={{
                    fontSize: 9.5,
                    fontWeight: 600,
                    padding: '2px 6px',
                    borderRadius: 999,
                    flexShrink: 0,
                    whiteSpace: 'nowrap',
                    background: provConnected ? 'rgba(16,185,129,0.2)' : 'rgba(148,163,184,0.14)',
                    color: provConnected ? '#34d399' : '#94a3b8',
                  }}
                >
                  {provConnected ? 'Connected' : 'Unset'}
                </span>
              </span>
              <span
                style={{
                  fontSize: 10.5,
                  color: '#94a3b8',
                  lineHeight: 1.2,
                  whiteSpace: 'nowrap',
                  overflow: 'hidden',
                  textOverflow: 'ellipsis',
                }}
              >
                {prov.vendor}
              </span>
            </button>
          )
        })}
      </div>

      {/* Live Cross-AI Capability Banner */}
      <div
        style={{
          fontSize: 12,
          lineHeight: 1.5,
          padding: '10px 12px',
          borderRadius: 10,
          marginBottom: 14,
          background: multiConnected ? 'rgba(16,185,129,0.1)' : 'rgba(148,163,184,0.08)',
          border: multiConnected ? '1px solid rgba(16,185,129,0.3)' : '1px solid rgba(148,163,184,0.16)',
          color: '#cbd5e1',
        }}
      >
        {multiConnected ? (
          <span>
            <strong style={{ color: '#34d399' }}>Multi-AI Teamwork Active ({connectedIds.length} Providers):</strong>{' '}
            {formatConnectedProvidersList(connectedProviders)} can discover &amp; delegate tasks to each other, share transparent sprites, AI voice audio &amp; live web search, and failover across providers in Waterfall.
          </span>
        ) : (
          <span>{activeMeta.standaloneSummary}</span>
        )}
      </div>

      <form
        onSubmit={(e) => {
          e.preventDefault()
          void verify()
        }}
      >
        <label htmlFor="byok-provider-api-key">
          {activeMeta.keyLabel}
          <input
            id="byok-provider-api-key"
            name="api_key"
            autoFocus
            type="password"
            value={currentValue}
            onChange={(e) => {
              const val = e.target.value
              setDraftKeys((prev) => ({ ...prev, [activeTab]: val }))
              setError('')
            }}
            placeholder={activeMeta.placeholder}
            autoComplete="off"
            disabled={busy}
          />
        </label>

        <a
          className="key-help"
          href={activeMeta.helpUrl}
          target="_blank"
          rel="noreferrer"
        >
          {activeMeta.helpLabel} <ArrowUpRight size={12} />
        </a>

        {checking && (
          <div className="key-status" role="status" aria-live="polite">
            <span className="key-spinner" />
            {activeMeta.verifyingLabel}
          </div>
        )}
        {error && <div className="key-error" role="alert">{error}</div>}

        <button
          type="submit"
          className="button button-primary modal-submit"
          disabled={busy || !currentValue.trim()}
        >
          {checking
            ? 'Verifying key…'
            : isConnected
            ? `Replace ${activeMeta.shortName} key`
            : `Verify and connect ${activeMeta.shortName}`}{' '}
          {!checking && <ArrowRight size={15} />}
        </button>
      </form>

      {isConnected && (
        <button
          type="button"
          className="quiet-button"
          onClick={handleRemove}
          disabled={busy}
        >
          {removing ? 'Removing key…' : `Remove connected ${activeMeta.shortName} key`}
        </button>
      )}
    </Modal>
  )
}
function GameModal({ game, close, play }: { game: Game; close: () => void; play: () => void }) {
  const [thumbBroken, setThumbBroken] = useState(false)
  useEffect(() => { setThumbBroken(false) }, [game.thumbnail])
  const showThumb = Boolean(game.thumbnail && !thumbBroken)
  return (
    <Modal close={close} wide>
      <div className="game-modal-art" style={{ '--game-color': game.color } as React.CSSProperties}>
        {showThumb ? (
          <img src={game.thumbnail} alt={game.title} className="game-modal-cover-img" onError={() => setThumbBroken(true)} />
        ) : (
          <>
            <span>{game.art}</span>
            <div className="game-art-stars">✦　·　✧</div>
          </>
        )}
      </div>
      <div className="game-modal-content">
        <div className="game-genre">{game.genre}</div>
        <h2>{game.title}</h2>
        <p>{game.description}</p>
        <div className="game-modal-meta">
          <span className="creator-avatar" style={{ background: game.color }}>{(game.creator || 'Y')[0]?.toUpperCase()}</span>
          <span>by <b>{game.creator || 'creator'}</b></span>
          <span className="play-count"><Play size={11} fill="currentColor"/> {game.plays} plays</span>
        </div>
        <div className="modal-game-preview">
          <div className="preview-placeholder">
            {showThumb ? (
              <img src={game.thumbnail} alt={game.title} className="modal-preview-thumb" onError={() => setThumbBroken(true)} />
            ) : (
              <>
                <span>{game.art}</span>
                <p>Open the game on its isolated play origin.</p>
              </>
            )}
          </div>
          <button className="button button-primary" onClick={play}>
            <Play size={15} fill="currentColor"/> Play game
          </button>
        </div>
      </div>
    </Modal>
  )
}
function Modal({ children, close, wide = false, cardClassName = '' }: { children: React.ReactNode; close: () => void; wide?: boolean; cardClassName?: string }) {
  useEffect(() => {
    const onEsc = (e: KeyboardEvent) => { if (e.key === 'Escape') close() }
    document.addEventListener('keydown', onEsc)
    return () => document.removeEventListener('keydown', onEsc)
  }, [close])
  return (
    <div
      className="modal-backdrop"
      role="dialog"
      aria-modal="true"
      onMouseDown={(e) => e.target === e.currentTarget && close()}
    >
      <div className={`modal-card ${wide ? 'modal-wide' : ''} ${cardClassName}`.trim()}>
        <button type="button" className="modal-close" onClick={close} aria-label="Close">
          <X size={17}/>
        </button>
        {children}
      </div>
    </div>
  )
}
