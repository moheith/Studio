import { useState, useMemo, useEffect } from 'react'
import type * as React from 'react'
import {
  AlertTriangle, ArrowUpRight, Award, Calendar, Check, Code2, Copy, Download, Edit3,
  ExternalLink, Gamepad2, GitFork, Globe, Grid, Heart, Home, KeyRound, Layers, List,
  Lock, LogOut, Mail, Menu, MoreVertical, Pencil, Play, Plus, Search, Settings,
  Share2, ShieldCheck, Sparkles, Trash2, X,
} from 'lucide-react'
import type { Game, User } from '../types'
import { api } from '../api'
import { formatConnectedProvidersList, getConnectedProviderIds, getProviderShortLabel } from '../lib/aiProviders'

type ProfilePageProps = {
  user: User | null
  hasKey: boolean
  projects: Game[]
  onHome: () => void
  onArcade: () => void
  onTemplates?: () => void
  onSettings?: () => void
  onDocs?: () => void
  onTerms?: () => void
  onPrivacy?: () => void
  onCreate: () => void
  onOpen: (game: Game) => void
  onKey: () => void
  onLogout: () => void
  onUsername: (name: string) => Promise<void>
  onUpdateUser?: (updated: User) => void
  onToggleVisibility?: (game: Game) => Promise<void>
  onDeleteProject?: (projectId: string) => Promise<void>
  onUpdateProjectDetails?: (projectId: string, details: { title: string; description: string; genre: string; allow_remix?: boolean }) => Promise<void>
  onDownloadZip?: (project: Game) => Promise<void> | void
  notify: (msg: string) => void
}

function formatCompactTokens(num: number | null | undefined): { compact: string; full: string } {
  const n = Math.max(0, Number(num) || 0)
  const full = `${n.toLocaleString()} tokens`
  if (n >= 1e9) return { compact: `${(n / 1e9).toFixed(2).replace(/\.?0+$/, '')}B`, full }
  if (n >= 1e6) return { compact: `${(n / 1e6).toFixed(2).replace(/\.?0+$/, '')}M`, full }
  if (n >= 1e3) return { compact: `${(n / 1e3).toFixed(1).replace(/\.?0+$/, '')}K`, full }
  return { compact: `${n}`, full }
}

function formatJoinDate(timestamp?: number): string {
  if (!timestamp) return 'Joined 2026'
  try {
    const date = new Date(timestamp * 1000)
    return `Joined ${date.toLocaleDateString('en-US', { month: 'short', year: 'numeric' })}`
  } catch {
    return 'Joined 2026'
  }
}

function genreArtClass(genre: string): string {
  const g = (genre || 'ARCADE').toUpperCase()
  if (g.includes('3D') || g.includes('WEBGL') || g.includes('SHADER')) return 'ar-art-ocean'
  if (g.includes('ADVENTURE') || g.includes('PLATFORM') || g.includes('RPG')) return 'ar-art-emerald'
  if (g.includes('PUZZLE') || g.includes('TOOL') || g.includes('SIM')) return 'ar-art-slate'
  return 'ar-art-sunset'
}

function coverVariant(seed: string): string {
  let hash = 0
  for (let i = 0; i < seed.length; i++) hash = (hash * 31 + seed.charCodeAt(i)) | 0
  const variants = ['pf-cover-sunset', 'pf-cover-ocean', 'pf-cover-emerald']
  return variants[Math.abs(hash) % variants.length]
}

export default function ProfilePage({
  user,
  hasKey,
  projects,
  onHome,
  onArcade,
  onTemplates,
  onSettings,
  onDocs,
  onTerms,
  onPrivacy,
  onCreate,
  onOpen,
  onKey,
  onLogout,
  onUsername,
  onUpdateUser,
  onToggleVisibility,
  onDeleteProject,
  onUpdateProjectDetails,
  onDownloadZip,
  notify,
}: ProfilePageProps) {
  const [usernameInput, setUsernameInput] = useState('')
  const [usernameError, setUsernameError] = useState('')
  const [savingUsername, setSavingUsername] = useState(false)

  const [isEditing, setIsEditing] = useState(false)
  const [editDisplayName, setEditDisplayName] = useState(user?.display_name || user?.username || '')
  const [editBio, setEditBio] = useState(user?.bio || '')
  const [savingProfile, setSavingProfile] = useState(false)

  const [editingProject, setEditingProject] = useState<Game | null>(null)
  const [editTitle, setEditTitle] = useState('')
  const [editDesc, setEditDesc] = useState('')
  const [editGenre, setEditGenre] = useState('ARCADE')
  const [editAllowRemix, setEditAllowRemix] = useState(false)
  const [savingDetails, setSavingDetails] = useState(false)

  const [projectFilter, setProjectFilter] = useState<'all' | 'public' | 'private'>('all')
  const [sortBy, setSortBy] = useState<'recent' | 'plays' | 'title'>('recent')
  const [viewMode, setViewMode] = useState<'grid' | 'list'>('grid')
  const [searchQuery, setSearchQuery] = useState('')
  const [mobileMenuOpen, setMobileMenuOpen] = useState(false)
  const [copiedPortfolio, setCopiedPortfolio] = useState(false)

  const [openMenuId, setOpenMenuId] = useState<string | null>(null)
  const [projectToDelete, setProjectToDelete] = useState<Game | null>(null)
  const [deleting, setDeleting] = useState(false)
  const [togglingId, setTogglingId] = useState<string | null>(null)
  const [avatarBroken, setAvatarBroken] = useState(false)
  const [brokenThumbs, setBrokenThumbs] = useState<Set<string>>(() => new Set())

  useEffect(() => {
    setAvatarBroken(false)
  }, [user?.avatar])

  useEffect(() => {
    if (!openMenuId) return
    const handleClose = () => setOpenMenuId(null)
    window.addEventListener('click', handleClose)
    return () => window.removeEventListener('click', handleClose)
  }, [openMenuId])

  useEffect(() => {
    const onEsc = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setMobileMenuOpen(false)
        setOpenMenuId(null)
        if (!savingProfile) setIsEditing(false)
        if (!deleting) setProjectToDelete(null)
        if (!savingDetails) setEditingProject(null)
      }
    }
    window.addEventListener('keydown', onEsc)
    return () => window.removeEventListener('keydown', onEsc)
  }, [savingProfile, deleting, savingDetails])

  const displayName = user?.display_name || user?.username || (user?.email ? user.email.split('@')[0] : 'Creator')
  const bio = user?.bio || 'Building interactive browser games and tools in Yulya Studio.'

  const publicProjects = useMemo(() => projects.filter((p) => p.visibility === 'public'), [projects])
  const publicCount = publicProjects.length
  const privateCount = projects.length - publicCount
  const totalPlays = useMemo(() => projects.reduce((acc, p) => acc + (Number(p.plays) || 0), 0), [projects])
  const totalLikes = useMemo(() => projects.reduce((acc, p) => acc + (Number(p.likes_count) || 0), 0), [projects])
  const hasRemixable = useMemo(() => publicProjects.some((p) => p.allow_remix), [publicProjects])

  const topPublicGame = useMemo(() => {
    if (publicProjects.length === 0) return null
    return [...publicProjects].sort((a, b) => (Number(b.plays) || 0) - (Number(a.plays) || 0))[0]
  }, [publicProjects])

  const filteredProjects = useMemo(() => {
    const q = searchQuery.trim().toLowerCase()
    const list = projects.filter((p) => {
      const matchesFilter =
        projectFilter === 'all' ? true : projectFilter === 'public' ? p.visibility === 'public' : p.visibility !== 'public'
      const matchesSearch =
        !q ||
        p.title.toLowerCase().includes(q) ||
        p.description.toLowerCase().includes(q) ||
        p.genre.toLowerCase().includes(q)
      return matchesFilter && matchesSearch
    })
    if (sortBy === 'plays') return [...list].sort((a, b) => (Number(b.plays) || 0) - (Number(a.plays) || 0))
    if (sortBy === 'title') return [...list].sort((a, b) => a.title.localeCompare(b.title))
    return list
  }, [projects, projectFilter, searchQuery, sortBy])

  const totalTokens = user?.tokens?.total_tokens ?? 0
  const inputTokens = user?.tokens?.input_tokens ?? 0
  const outputTokens = user?.tokens?.output_tokens ?? 0
  const peakTokens = user?.tokens?.max_single_turn_tokens ?? 0
  const turnsCount = user?.tokens?.turns_count ?? 0

  const totalFormatted = formatCompactTokens(totalTokens)
  const peakFormatted = formatCompactTokens(peakTokens)
  const inputFormatted = formatCompactTokens(inputTokens)
  const outputFormatted = formatCompactTokens(outputTokens)
  const inputPct = totalTokens > 0 ? Math.round((inputTokens / totalTokens) * 100) : 0
  const outputPct = totalTokens > 0 ? 100 - inputPct : 0

  const copyProfileLink = () => {
    if (!user?.username) {
      notify('Claim your username first to get a shareable portfolio URL')
      return
    }
    const url = `${window.location.origin}/@${user.username}`
    navigator.clipboard?.writeText(url).catch(() => {})
    setCopiedPortfolio(true)
    window.setTimeout(() => setCopiedPortfolio(false), 1800)
    notify(`Copied ${url}`)
  }

  const copyGameLink = (game: Game) => {
    const username = user?.username || game.creator
    const url = `${window.location.origin}/${encodeURIComponent(username)}/${encodeURIComponent(game.id)}`
    navigator.clipboard?.writeText(url).catch(() => {})
    notify(`Link copied for "${game.title}"`)
  }

  const handleSaveProfile = async (e: React.FormEvent) => {
    e.preventDefault()
    setSavingProfile(true)
    try {
      const res = await api<{ user: User }>('/api/profile', {
        method: 'PUT',
        body: JSON.stringify({ display_name: editDisplayName.trim(), bio: editBio.trim() }),
      })
      if (onUpdateUser) onUpdateUser(res.user)
      setIsEditing(false)
      notify('Profile updated')
    } catch (err) {
      notify(err instanceof Error ? err.message : 'Could not save profile')
    } finally {
      setSavingProfile(false)
    }
  }

  const handleToggle = async (game: Game) => {
    const id = game.projectId || game.id
    if (!id || togglingId) return
    setTogglingId(id)
    try {
      if (onToggleVisibility) {
        await onToggleVisibility(game)
      } else {
        const next = game.visibility === 'public' ? 'private' : 'public'
        await api(`/api/projects/${id}/visibility`, { method: 'PATCH', body: JSON.stringify({ visibility: next }) })
        notify(next === 'public' ? `"${game.title}" published to Arcade` : `"${game.title}" set to private`)
      }
    } catch (err) {
      notify(err instanceof Error ? err.message : 'Could not update visibility')
    } finally {
      setTogglingId(null)
    }
  }

  const openDetailsEditor = (project: Game) => {
    setEditingProject(project)
    setEditTitle(project.title)
    setEditDesc(project.description || '')
    setEditGenre(project.genre || 'ARCADE')
    setEditAllowRemix(Boolean(project.allow_remix))
  }

  return (
    <div className="pf-shell">
      {/* Unified Sticky Frosted Header */}
      <header className="pf-topbar">
        <div className="pf-topbar-inner">
          <div className="pf-topbar-left">
            <button type="button" className="lp-brand ar-brand-btn" onClick={onHome} aria-label="Yulya Studio home">
              <span className="lp-brand-mark">✳</span>
              <span>yulya<span className="lp-brand-light">studio</span></span>
            </button>

            <nav className="pf-nav" aria-label="Studio navigation">
              <button type="button" className="ar-nav-link" onClick={onHome}>
                <Home size={14} /><span>Home</span>
              </button>
              <button type="button" className="ar-nav-link" onClick={onArcade}>
                <Gamepad2 size={14} /><span>Arcade</span>
              </button>
              {onTemplates && (
                <button type="button" className="ar-nav-link" onClick={onTemplates}>
                  <Layers size={14} /><span>Templates</span>
                </button>
              )}
              {onSettings && (
                <button type="button" className="ar-nav-link" onClick={onSettings}>
                  <Settings size={14} /><span>Security</span>
                </button>
              )}
            </nav>
          </div>

          <div className="pf-topbar-right">
            <button
              type="button"
              className="lp-btn lp-btn-amber lp-btn-sm pf-new-btn"
              onClick={onCreate}
              title={!user?.username ? 'Claim a handle first to create a project' : 'Create a new project'}
            >
              <Plus size={14} />
              <span>New Game</span>
            </button>
            <button type="button" className="pf-signout-btn" onClick={onLogout} title="Sign out">
              <LogOut size={14} />
              <span>Sign out</span>
            </button>
            <button
              type="button"
              className="ar-mobile-toggle"
              aria-label={mobileMenuOpen ? 'Close menu' : 'Open menu'}
              aria-expanded={mobileMenuOpen}
              onClick={() => setMobileMenuOpen((v) => !v)}
            >
              {mobileMenuOpen ? <X size={19} /> : <Menu size={19} />}
            </button>
          </div>
        </div>

        {mobileMenuOpen && (
          <div className="lp-mobile-drawer" role="dialog" aria-label="Profile mobile navigation">
            <a href="/" onClick={(e) => { e.preventDefault(); setMobileMenuOpen(false); onHome() }}>Studio Home</a>
            <a href="/arcade" onClick={(e) => { e.preventDefault(); setMobileMenuOpen(false); onArcade() }}>Community Arcade</a>
            {onTemplates && (
              <a href="/templates" onClick={(e) => { e.preventDefault(); setMobileMenuOpen(false); onTemplates() }}>Starter Templates</a>
            )}
            {onSettings && (
              <a href="/settings" onClick={(e) => { e.preventDefault(); setMobileMenuOpen(false); onSettings() }}>Account Security</a>
            )}
            <a href="#signout" onClick={(e) => { e.preventDefault(); setMobileMenuOpen(false); onLogout() }}>Sign Out</a>
            <div className="lp-mobile-drawer-cta">
              <button
                type="button"
                className="lp-btn lp-btn-amber lp-btn-full"
                onClick={() => { setMobileMenuOpen(false); onCreate() }}
              >
                <Plus size={15} /> Create New Game
              </button>
            </div>
          </div>
        )}
      </header>

      <main className="pf-main">
        {/* Authentic Creator Profile Hero Card with Cover Banner + Overlapping Avatar */}
        <section className="pf-hero-card" aria-label="Creator Identity">
          <div className={`pf-cover-banner ${coverVariant(user?.username || displayName)}`}>
            <div className="pf-cover-dots" aria-hidden="true" />
            <div className="pf-cover-actions">
              {user?.username && (
                <button type="button" className="pf-cover-pill" onClick={copyProfileLink} title="Copy your public portfolio URL">
                  {copiedPortfolio ? <Check size={12} /> : <Share2 size={12} />}
                  <span>{copiedPortfolio ? 'Copied link' : `/@${user.username}`}</span>
                </button>
              )}
              {user?.username && (
                <a
                  className="pf-cover-pill"
                  href={`/@${encodeURIComponent(user.username)}`}
                  target="_blank"
                  rel="noreferrer"
                  title="Preview your public profile page"
                >
                  <ExternalLink size={12} />
                  <span>Public View</span>
                </a>
              )}
            </div>
          </div>

          <div className="pf-identity-bar">
            <div className="pf-avatar-wrap">
              <div className="pf-avatar">
                {user?.avatar && !avatarBroken ? (
                  <img src={user.avatar} alt={displayName} referrerPolicy="no-referrer" onError={() => setAvatarBroken(true)} />
                ) : (
                  <span>{(displayName[0] || 'C').toUpperCase()}</span>
                )}
              </div>
              <span className={`pf-status-dot ${hasKey ? 'is-active' : ''}`} title={hasKey ? 'AI Providers Connected' : 'No AI Key Connected'} />
            </div>

            <div className="pf-identity-main">
              <div className="pf-title-line">
                <h1>{displayName}</h1>
                <span className="pf-handle-chip">@{user?.username || 'claim-handle'}</span>
                {hasKey && (
                  <span className="pf-ai-chip">
                    <Sparkles size={11} />{' '}
                    {(() => {
                      const ids = getConnectedProviderIds(user?.connected_providers)
                      if (ids.length === 0) return 'AI Ready'
                      if (ids.length === 1) return `${getProviderShortLabel(ids[0])} Ready`
                      return ids.map((id) => getProviderShortLabel(id)).join(' + ')
                    })()}
                  </span>
                )}
              </div>
              <p className="pf-bio">{bio}</p>
              <div className="pf-meta-row">
                <span><Calendar size={12} /> {formatJoinDate(user?.created_at)}</span>
                {user?.email && <span><Mail size={12} /> {user.email}</span>}
                <span className="tabular-count"><Play size={11} fill="currentColor" /> {totalPlays.toLocaleString()} plays</span>
                <span className="tabular-count"><Heart size={11} /> {totalLikes.toLocaleString()} likes</span>
              </div>
            </div>

            <div className="pf-header-btns">
              <button
                type="button"
                className="lp-btn lp-btn-ghost lp-btn-sm"
                onClick={() => {
                  setEditDisplayName(user?.display_name || user?.username || '')
                  setEditBio(user?.bio || '')
                  setIsEditing(true)
                }}
              >
                <Edit3 size={13} /> <span>Edit Profile</span>
              </button>
              <button
                type="button"
                className={`lp-btn lp-btn-ghost lp-btn-sm pf-key-action ${hasKey ? 'is-connected' : ''}`}
                onClick={onKey}
              >
                <KeyRound size={13} />
                <span>{hasKey ? 'AI Keys' : 'Connect AI Key'}</span>
              </button>
            </div>
          </div>

          {/* Handle Setup Banner if missing */}
          {!user?.username && (
            <form
              id="username-setup"
              className="pf-handle-banner"
              onSubmit={async (e) => {
                e.preventDefault()
                const value = usernameInput.trim().toLowerCase()
                if (!/^[a-z0-9_]{3,24}$/.test(value)) {
                  setUsernameError('Use 3–24 lowercase letters, numbers, or underscores.')
                  return
                }
                setSavingUsername(true)
                setUsernameError('')
                try {
                  await onUsername(value)
                } catch (err) {
                  setUsernameError(err instanceof Error ? err.message : 'Could not save handle.')
                } finally {
                  setSavingUsername(false)
                }
              }}
            >
              <div>
                <strong>Claim your unique creator handle</strong>
                <span>Unlock project creation and activate your public <code>/@handle</code> portfolio URL.</span>
              </div>
              <div className="pf-handle-form-row">
                <span className="pf-at">@</span>
                <input
                  id="profile-claim-handle"
                  name="username"
                  value={usernameInput}
                  maxLength={24}
                  placeholder="yourname"
                  autoComplete="username"
                  onChange={(e) => {
                    setUsernameInput(e.target.value.toLowerCase().replace(/\s/g, ''))
                    setUsernameError('')
                  }}
                />
                <button
                  type="submit"
                  className="lp-btn lp-btn-amber lp-btn-sm"
                  disabled={savingUsername || !/^[a-z0-9_]{3,24}$/.test(usernameInput)}
                >
                  {savingUsername ? 'Saving…' : 'Claim Handle'}
                </button>
              </div>
              {usernameError && <p className="pf-handle-error" role="alert">{usernameError}</p>}
            </form>
          )}
        </section>

        {/* Authentic 2-Column Creator Profile Body */}
        <div className="pf-layout">
          {/* Left Sticky Profile Sidebar */}
          <aside className="pf-sidebar" aria-label="Creator Stats & Achievements">
            {/* 2x2 Stats Grid */}
            <div className="pf-side-card">
              <div className="pf-side-heading">Creator Overview</div>
              <div className="pf-stats-grid tabular-count">
                <div className="pf-stat-tile">
                  <strong>{publicCount}</strong>
                  <span>Published</span>
                </div>
                <div className="pf-stat-tile">
                  <strong>{privateCount}</strong>
                  <span>Drafts</span>
                </div>
                <div className="pf-stat-tile">
                  <strong>{totalPlays.toLocaleString()}</strong>
                  <span>Total Plays</span>
                </div>
                <div className="pf-stat-tile">
                  <strong>{totalLikes.toLocaleString()}</strong>
                  <span>Likes</span>
                </div>
              </div>
            </div>

            {/* Real Computed Creator Milestones */}
            <div className="pf-side-card">
              <div className="pf-side-heading">
                <Award size={13} /> <span>Creator Badges</span>
              </div>
              <div className="pf-badges-list">
                <div className="pf-badge-item is-earned">
                  <span className="pf-badge-icon"><Sparkles size={13} /></span>
                  <div>
                    <strong>Studio Creator</strong>
                    <small>{formatJoinDate(user?.created_at)}</small>
                  </div>
                </div>
                <div className={`pf-badge-item ${publicCount > 0 ? 'is-earned' : ''}`}>
                  <span className="pf-badge-icon"><Globe size={13} /></span>
                  <div>
                    <strong>Arcade Publisher</strong>
                    <small>{publicCount > 0 ? `${publicCount} live on Arcade` : 'Publish your first game'}</small>
                  </div>
                </div>
                <button
                  type="button"
                  className={`pf-badge-item pf-badge-clickable ${hasKey ? 'is-earned' : ''}`}
                  onClick={onKey}
                >
                  <span className="pf-badge-icon"><KeyRound size={13} /></span>
                  <div>
                    <strong>Multi-AI Copilot</strong>
                    <small>
                      {(() => {
                        const ids = getConnectedProviderIds(user?.connected_providers)
                        if (ids.length === 0) return hasKey ? 'AI provider active' : 'Click to connect BYOK key'
                        return `${ids.map((id) => getProviderShortLabel(id)).join(' + ')} active`
                      })()}
                    </small>
                  </div>
                </button>
                <div className={`pf-badge-item ${hasRemixable ? 'is-earned' : ''}`}>
                  <span className="pf-badge-icon"><GitFork size={13} /></span>
                  <div>
                    <strong>Open Remixer</strong>
                    <small>{hasRemixable ? 'Sharing remixable games' : 'Enable remix on a public game'}</small>
                  </div>
                </div>
              </div>
            </div>

            {/* AI Provider Compute Card */}
            <div className="pf-side-card">
              <div className="pf-side-heading-row">
                <span className="pf-side-heading"><ShieldCheck size={13} /> <span>AI BYOK Keys</span></span>
                <span className={`pf-key-pill ${hasKey ? 'is-on' : ''}`}>
                  {(() => {
                    const ids = getConnectedProviderIds(user?.connected_providers)
                    if (ids.length === 0) return hasKey ? 'Connected' : 'Unset'
                    return ids.map((id) => getProviderShortLabel(id)).join(' + ')
                  })()}
                </span>
              </div>
              {totalTokens > 0 ? (
                <div className="pf-token-summary">
                  <div className="pf-token-big tabular-count" title={totalFormatted.full}>
                    <strong>{totalFormatted.compact}</strong>
                    <span>tokens · {turnsCount.toLocaleString()} turns</span>
                  </div>
                  <div
                    className="pf-token-track"
                    role="progressbar"
                    aria-label="Input vs output token ratio"
                    aria-valuenow={inputPct}
                    aria-valuemin={0}
                    aria-valuemax={100}
                  >
                    <div className="pf-token-in" style={{ width: `${inputPct}%` }} />
                    <div className="pf-token-out" style={{ width: `${outputPct}%` }} />
                  </div>
                  <div className="pf-token-legend tabular-count">
                    <span>In {inputFormatted.compact} ({inputPct}%)</span>
                    <span>Out {outputFormatted.compact} · Peak {peakFormatted.compact}</span>
                  </div>
                </div>
              ) : (
                <p className="pf-side-muted">
                  {(() => {
                    const ids = getConnectedProviderIds(user?.connected_providers)
                    if (ids.length >= 2) {
                      return `${formatConnectedProvidersList(user?.connected_providers)} are encrypted and ready for cross-AI teamwork, shared media/search tools, Waterfall failover, and headless playtesting.`
                    }
                    if (ids.length === 1) {
                      return `Your encrypted ${formatConnectedProvidersList(user?.connected_providers)} key is ready for Antigravity coding, live reasoning, and headless playtesting. Add any other provider anytime for multi-AI teamwork.`
                    }
                    return hasKey
                      ? 'Your encrypted AI provider key is ready in Studio.'
                      : 'Connect Google Gemini, Anthropic Claude, OpenAI, or any combination to unlock Antigravity AI in Studio.'
                  })()}
                </p>
              )}
              <button type="button" className="lp-btn lp-btn-ghost lp-btn-sm pf-side-full-btn" onClick={onKey}>
                <KeyRound size={13} /> {hasKey ? 'Manage AI Keys' : 'Connect AI Key'}
              </button>
            </div>
          </aside>

          {/* Right Main Projects & Showcase Column */}
          <section className="pf-content" aria-labelledby="workspace-title">
            {/* Pinned / Top Published Showcase Highlight */}
            {topPublicGame && projectFilter !== 'private' && !searchQuery && (
              <div className="pf-spotlight-strip">
                <div className="pf-spotlight-thumb" onClick={() => onOpen(topPublicGame)}>
                  {topPublicGame.thumbnail && !brokenThumbs.has(`${topPublicGame.projectId || topPublicGame.id}:${topPublicGame.thumbnail}`) ? (
                    <img
                      src={topPublicGame.thumbnail}
                      alt={topPublicGame.title}
                      onError={() => {
                        const key = `${topPublicGame.projectId || topPublicGame.id}:${topPublicGame.thumbnail}`
                        setBrokenThumbs((prev) => new Set(prev).add(key))
                      }}
                    />
                  ) : (
                    <div className={`ar-art-fallback ${genreArtClass(topPublicGame.genre)}`}>
                      <div className="ar-art-grid-pattern" aria-hidden="true" />
                      <span className="ar-art-monogram">{topPublicGame.title.slice(0, 2).toUpperCase()}</span>
                    </div>
                  )}
                  <span className="pf-pin-badge"><Sparkles size={11} /> Top Release</span>
                </div>
                <div className="pf-spotlight-info">
                  <div className="pf-spotlight-meta">
                    <span className="ar-genre-badge">{topPublicGame.genre}</span>
                    <span className="ar-meta-chip tabular-count"><Play size={11} fill="currentColor" /> {topPublicGame.plays} plays</span>
                    {typeof topPublicGame.likes_count === 'number' && topPublicGame.likes_count > 0 && (
                      <span className="ar-meta-chip tabular-count"><Heart size={11} /> {topPublicGame.likes_count}</span>
                    )}
                  </div>
                  <h3>{topPublicGame.title}</h3>
                  <p>{topPublicGame.description || 'Your top published experience on Yulya Arcade.'}</p>
                  <div className="pf-spotlight-actions">
                    <button type="button" className="lp-btn lp-btn-amber lp-btn-sm" onClick={() => onOpen(topPublicGame)}>
                      <Code2 size={13} /> Open Studio
                    </button>
                    <a
                      className="lp-btn lp-btn-ghost lp-btn-sm"
                      href={`/${encodeURIComponent(user?.username || topPublicGame.creator)}/${encodeURIComponent(topPublicGame.id)}`}
                      target="_blank"
                      rel="noopener noreferrer"
                    >
                      Play Live <ArrowUpRight size={13} />
                    </a>
                  </div>
                </div>
              </div>
            )}

            {/* Profile Tabs + Filter & View Bar */}
            <div className="pf-tabs-header">
              <div className="pf-tabs" role="tablist" aria-label="Project visibility tabs">
                <button
                  type="button"
                  role="tab"
                  aria-selected={projectFilter === 'all'}
                  className={`pf-tab ${projectFilter === 'all' ? 'active' : ''}`}
                  onClick={() => setProjectFilter('all')}
                >
                  <span id="workspace-title">All Projects</span>
                  <span className="pf-tab-count tabular-count">{projects.length}</span>
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={projectFilter === 'public'}
                  className={`pf-tab ${projectFilter === 'public' ? 'active' : ''}`}
                  onClick={() => setProjectFilter('public')}
                >
                  <span>Published</span>
                  <span className="pf-tab-count tabular-count">{publicCount}</span>
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={projectFilter === 'private'}
                  className={`pf-tab ${projectFilter === 'private' ? 'active' : ''}`}
                  onClick={() => setProjectFilter('private')}
                >
                  <span>Private Drafts</span>
                  <span className="pf-tab-count tabular-count">{privateCount}</span>
                </button>
              </div>

              <div className="pf-controls-right">
                <div className="pf-search-box">
                  <Search size={13} />
                  <input
                    id="profile-project-search"
                    name="project-search"
                    type="text"
                    placeholder="Filter projects…"
                    value={searchQuery}
                    onChange={(e) => setSearchQuery(e.target.value)}
                    aria-label="Filter your projects"
                  />
                  {searchQuery && (
                    <button type="button" onClick={() => setSearchQuery('')} aria-label="Clear filter">
                      <X size={12} />
                    </button>
                  )}
                </div>

                <select
                  id="profile-project-sort"
                  name="project-sort"
                  className="pf-sort-select"
                  value={sortBy}
                  onChange={(e) => setSortBy(e.target.value as 'recent' | 'plays' | 'title')}
                  aria-label="Sort projects"
                >
                  <option value="recent">Recent</option>
                  <option value="plays">Most Plays</option>
                  <option value="title">Title (A–Z)</option>
                </select>

                <div className="pf-view-toggle" role="group" aria-label="Layout view">
                  <button type="button" className={viewMode === 'grid' ? 'active' : ''} onClick={() => setViewMode('grid')} aria-label="Grid view">
                    <Grid size={14} />
                  </button>
                  <button type="button" className={viewMode === 'list' ? 'active' : ''} onClick={() => setViewMode('list')} aria-label="List view">
                    <List size={14} />
                  </button>
                </div>
              </div>
            </div>

            {/* Projects Grid / List */}
            {filteredProjects.length > 0 ? (
              <div className={viewMode === 'grid' ? 'pf-project-grid' : 'pf-project-list'}>
                {filteredProjects.map((project) => {
                  const projectId = project.projectId || project.id || ''
                  const isPublic = project.visibility === 'public'
                  const plays = Number(project.plays) || 0
                  const isToggling = togglingId === projectId
                  const isMenuOpen = openMenuId === projectId

                  return (
                    <article className={`pf-card ${viewMode === 'list' ? 'is-list' : ''} ${isMenuOpen ? 'menu-active' : ''}`} key={projectId}>
                      <div className="pf-card-media" onClick={() => onOpen(project)}>
                        {project.thumbnail && !brokenThumbs.has(`${projectId}:${project.thumbnail}`) ? (
                          <img
                            src={project.thumbnail}
                            alt={project.title}
                            className="pf-card-img"
                            loading="lazy"
                            onError={() => setBrokenThumbs((prev) => new Set(prev).add(`${projectId}:${project.thumbnail}`))}
                          />
                        ) : (
                          <div className={`ar-art-fallback ${genreArtClass(project.genre)}`}>
                            <div className="ar-art-grid-pattern" aria-hidden="true" />
                            <span className="ar-art-monogram">{(project.title || 'YS').slice(0, 2).toUpperCase()}</span>
                            <span className="ar-art-slug">{project.genre || 'STUDIO'}</span>
                          </div>
                        )}
                        <span className={`pf-vis-badge ${isPublic ? 'is-public' : 'is-private'}`}>
                          {isPublic ? <Globe size={10} /> : <Lock size={10} />}
                          {isPublic ? 'Public' : 'Private'}
                        </span>
                        {isPublic && (
                          <span className="pf-plays-badge tabular-count">
                            <Play size={9} fill="currentColor" /> {plays}
                          </span>
                        )}
                        <div className="pf-card-hover">
                          <span className="ar-play-pill"><Code2 size={13} /> Open Studio</span>
                        </div>
                      </div>

                      <div className="pf-card-body">
                        <div className="pf-card-head">
                          <div className="pf-card-titles">
                            <h3 onClick={() => onOpen(project)}>{project.title}</h3>
                            <span className="pf-card-slug">/{user?.username || project.creator}/{project.id}</span>
                          </div>

                          <div className="pro-card-menu-anchor" onClick={(e) => e.stopPropagation()}>
                            <button
                              type="button"
                              className={`pf-more-btn ${isMenuOpen ? 'active' : ''}`}
                              onClick={() => setOpenMenuId(isMenuOpen ? null : projectId)}
                              aria-label="Project options"
                            >
                              <MoreVertical size={15} />
                            </button>

                            {isMenuOpen && (
                              <div className="pro-card-dropdown animate-menu-scale">
                                <button type="button" className="pro-dropdown-item" onClick={() => { setOpenMenuId(null); openDetailsEditor(project) }}>
                                  <Pencil size={13} /> <span>Edit Details</span>
                                </button>
                                <button type="button" className="pro-dropdown-item" onClick={() => { setOpenMenuId(null); onOpen(project) }}>
                                  <Code2 size={13} /> <span>Open in Studio</span>
                                </button>
                                {isPublic && (
                                  <>
                                    <a
                                      className="pro-dropdown-item"
                                      href={`/${encodeURIComponent(user?.username || project.creator)}/${encodeURIComponent(project.id)}`}
                                      target="_blank"
                                      rel="noopener noreferrer"
                                      onClick={() => setOpenMenuId(null)}
                                    >
                                      <Play size={13} /> <span>Play Live</span>
                                    </a>
                                    <button type="button" className="pro-dropdown-item" onClick={() => { setOpenMenuId(null); copyGameLink(project) }}>
                                      <Copy size={13} /> <span>Copy Link</span>
                                    </button>
                                  </>
                                )}
                                <button type="button" className="pro-dropdown-item" onClick={() => { setOpenMenuId(null); void handleToggle(project) }}>
                                  {isPublic ? <Lock size={13} /> : <Globe size={13} />}
                                  <span>{isPublic ? 'Set Private' : 'Publish to Arcade'}</span>
                                </button>
                                {onDownloadZip && (
                                  <button type="button" className="pro-dropdown-item" onClick={() => { setOpenMenuId(null); void onDownloadZip(project) }}>
                                    <Download size={13} /> <span>Export ZIP</span>
                                  </button>
                                )}
                                <div className="pro-dropdown-divider" />
                                <button type="button" className="pro-dropdown-item pro-dropdown-danger" onClick={() => { setOpenMenuId(null); setProjectToDelete(project) }}>
                                  <Trash2 size={13} /> <span>Delete Project</span>
                                </button>
                              </div>
                            )}
                          </div>
                        </div>

                        <p className="pf-card-desc" onClick={() => onOpen(project)}>
                          {project.description || 'Interactive browser project in Yulya Studio.'}
                        </p>

                        <div className="pf-card-actions">
                          <button type="button" className="lp-btn lp-btn-amber lp-btn-sm pf-open-btn" onClick={() => onOpen(project)}>
                            <Code2 size={13} /> Open Studio
                          </button>
                          {isPublic && (
                            <>
                              <a
                                className="lp-btn lp-btn-ghost lp-btn-sm"
                                href={`/${encodeURIComponent(user?.username || project.creator)}/${encodeURIComponent(project.id)}`}
                                target="_blank"
                                rel="noopener noreferrer"
                              >
                                Play <ArrowUpRight size={12} />
                              </a>
                              <button type="button" className="pf-icon-btn" onClick={() => copyGameLink(project)} title="Copy public link" aria-label="Copy public link">
                                <Copy size={13} />
                              </button>
                            </>
                          )}
                          <button
                            type="button"
                            className="pf-vis-btn"
                            onClick={() => void handleToggle(project)}
                            disabled={isToggling}
                          >
                            {isToggling ? '…' : isPublic ? 'Make Private' : 'Publish'}
                          </button>
                        </div>
                      </div>
                    </article>
                  )
                })}
              </div>
            ) : (
              <div className="ar-empty">
                <div className="ar-empty-icon"><Gamepad2 size={28} /></div>
                <h3>{searchQuery || projectFilter !== 'all' ? 'No matching projects' : 'Start building your game portfolio'}</h3>
                <p>
                  {searchQuery || projectFilter !== 'all'
                    ? 'Clear your search or switch tabs to see all your studio builds.'
                    : 'Create your first game from Canvas 2D, Three.js, Phaser 3, GLSL Shaders, or React + TypeScript.'}
                </p>
                {!(searchQuery || projectFilter !== 'all') ? (
                  <button type="button" className="lp-btn lp-btn-amber lp-btn-lg" onClick={onCreate}>
                    <Plus size={15} /> Create First Game
                  </button>
                ) : (
                  <button type="button" className="lp-btn lp-btn-ghost lp-btn-sm" onClick={() => { setSearchQuery(''); setProjectFilter('all') }}>
                    Show All Projects
                  </button>
                )}
              </div>
            )}
          </section>
        </div>
      </main>

      {/* Unified 3-Column Footer */}
      <footer className="lp-footer">
        <div className="lp-footer-inner">
          <div className="lp-footer-grid">
            <div className="lp-footer-brand">
              <a className="lp-brand" href="/" onClick={(e) => { e.preventDefault(); onHome() }}>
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
              <a href="/" onClick={(e) => { e.preventDefault(); onHome() }}>Studio Home</a>
              <a href="/arcade" onClick={(e) => { e.preventDefault(); onArcade() }}>Community Arcade</a>
              {onTemplates && <a href="/templates" onClick={(e) => { e.preventDefault(); onTemplates() }}>Starter Templates</a>}
              {onDocs && <a href="/docs" onClick={(e) => { e.preventDefault(); onDocs() }}>Documentation</a>}
            </div>

            <div className="lp-footer-col">
              <h4>Account &amp; Legal</h4>
              {onSettings && <a href="/settings" onClick={(e) => { e.preventDefault(); onSettings() }}>Security Settings</a>}
              {onTerms && <a href="/terms" onClick={(e) => { e.preventDefault(); onTerms() }}>Terms of Service</a>}
              {onPrivacy && <a href="/privacy" onClick={(e) => { e.preventDefault(); onPrivacy() }}>Privacy Policy</a>}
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

      {/* Edit Profile Modal */}
      {isEditing && (
        <div
          className="modal-backdrop"
          role="dialog"
          aria-modal="true"
          aria-label="Edit Creator Profile"
          onMouseDown={(e) => e.target === e.currentTarget && !savingProfile && setIsEditing(false)}
        >
          <div className="modal-card pro-edit-modal">
            <button className="modal-close" onClick={() => setIsEditing(false)} aria-label="Close modal">
              <X size={16} />
            </button>
            <div className="modal-icon"><Edit3 size={18} /></div>
            <h2>Edit Creator Profile</h2>
            <p>Update the display name and bio shown on your public portfolio and Arcade cards.</p>
            <form onSubmit={handleSaveProfile} className="auth-form">
              <label>
                Display Name
                <input required type="text" maxLength={50} value={editDisplayName} onChange={(e) => setEditDisplayName(e.target.value)} placeholder="Your display name" />
              </label>
              <label>
                Bio
                <textarea className="pro-bio-textarea" maxLength={200} rows={3} value={editBio} onChange={(e) => setEditBio(e.target.value)} placeholder="What do you build in Yulya Studio?" />
                <small className="setup-field-hint">{editBio.length}/200</small>
              </label>
              <button className="lp-btn lp-btn-amber lp-btn-full modal-submit" disabled={savingProfile || !editDisplayName.trim()}>
                {savingProfile ? 'Saving…' : 'Save Profile'} <Check size={15} />
              </button>
            </form>
          </div>
        </div>
      )}

      {/* Delete Project Confirmation Modal */}
      {projectToDelete && (
        <div
          className="modal-backdrop"
          role="dialog"
          aria-modal="true"
          aria-label="Delete project confirmation"
          onMouseDown={(e) => e.target === e.currentTarget && !deleting && setProjectToDelete(null)}
        >
          <div className="modal-card pro-delete-modal">
            <button className="modal-close" onClick={() => !deleting && setProjectToDelete(null)} aria-label="Close modal" disabled={deleting}>
              <X size={16} />
            </button>
            <div className="modal-icon danger-icon"><Trash2 size={20} /></div>
            <h2>Delete &ldquo;{projectToDelete.title}&rdquo;?</h2>
            <p>This permanently deletes all project files, assets, and AI chat history. This cannot be undone.</p>
            <div className="pro-delete-warning-box">
              <AlertTriangle size={16} className="pro-delete-warning-icon" />
              <div className="pro-delete-warning-text">
                <b>Permanent deletion</b>
                <span>Export a ZIP backup first if you want to keep a copy of your code.</span>
              </div>
            </div>
            <div className="pro-delete-modal-actions">
              <button type="button" className="button button-outline" disabled={deleting} onClick={() => setProjectToDelete(null)}>Cancel</button>
              <button
                type="button"
                className="button button-danger"
                disabled={deleting}
                onClick={async () => {
                  const id = projectToDelete.projectId || projectToDelete.id
                  if (!id) return
                  setDeleting(true)
                  try {
                    if (onDeleteProject) await onDeleteProject(id)
                    else {
                      await api(`/api/projects/${encodeURIComponent(id)}`, { method: 'DELETE' })
                      notify(`Deleted "${projectToDelete.title}"`)
                    }
                    setProjectToDelete(null)
                  } catch (err) {
                    notify(err instanceof Error ? err.message : 'Could not delete project')
                  } finally {
                    setDeleting(false)
                  }
                }}
              >
                <Trash2 size={14} /> <span>{deleting ? 'Deleting…' : 'Delete Permanently'}</span>
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Edit Project Details Modal */}
      {editingProject && (
        <div
          className="modal-backdrop pro-modal-backdrop"
          role="dialog"
          aria-modal="true"
          aria-label="Edit Project Details"
          onMouseDown={(e) => e.target === e.currentTarget && !savingDetails && setEditingProject(null)}
        >
          <div className="pro-details-modal-card animate-menu-scale">
            <div className="pro-details-modal-header">
              <div className="pro-details-modal-badge">
                <Pencil size={14} />
                <span>EDIT PROJECT DETAILS</span>
              </div>
              <button type="button" className="pro-details-modal-close" disabled={savingDetails} onClick={() => setEditingProject(null)} aria-label="Close">
                <X size={15} />
              </button>
            </div>
            <form
              onSubmit={async (e) => {
                e.preventDefault()
                if (!editTitle.trim()) return
                const id = editingProject.projectId || editingProject.id
                if (!id) return
                setSavingDetails(true)
                try {
                  if (onUpdateProjectDetails) {
                    await onUpdateProjectDetails(id, { title: editTitle.trim(), description: editDesc.trim(), genre: editGenre, allow_remix: editAllowRemix })
                  }
                  setEditingProject(null)
                } catch {
                  // Parent handler already notifies the error; keep modal open so edits aren't lost
                } finally {
                  setSavingDetails(false)
                }
              }}
              className="pro-details-modal-form"
            >
              <label className="pro-field-label">
                <span>Project Title</span>
                <input type="text" className="pro-input" value={editTitle} onChange={(e) => setEditTitle(e.target.value)} maxLength={100} required />
              </label>
              <label className="pro-field-label">
                <div className="pro-field-header">
                  <span>Description</span>
                  <small className="pro-field-counter">{editDesc.length}/500</small>
                </div>
                <textarea className="pro-textarea" value={editDesc} onChange={(e) => setEditDesc(e.target.value)} maxLength={500} rows={3} />
              </label>
              <div className="pro-field-label">
                <span>Category</span>
                <div className="pro-genre-pills">
                  {['ARCADE', 'ACTION', 'PUZZLE', 'PLATFORMER', 'SHOOTER', 'RACING', 'RPG', 'CASUAL', 'STRATEGY', 'RETRO', 'WEB APP', 'TOOL', '3D'].map((g) => (
                    <button type="button" key={g} className={`pro-genre-pill ${editGenre.toUpperCase() === g ? 'active' : ''}`} onClick={() => setEditGenre(g)}>
                      {g}
                    </button>
                  ))}
                </div>
              </div>
              <label style={{ display: 'flex', alignItems: 'center', gap: 10, fontSize: 13, color: '#cbd5e1', cursor: 'pointer', padding: '6px 2px' }}>
                <input type="checkbox" checked={editAllowRemix} onChange={(e) => setEditAllowRemix(e.target.checked)} />
                <span>Allow others to Remix / Fork this public project into their Studio</span>
              </label>
              <div className="pro-delete-modal-actions">
                <button type="button" className="button button-outline" disabled={savingDetails} onClick={() => setEditingProject(null)}>Cancel</button>
                <button type="submit" className="lp-btn lp-btn-amber lp-btn-sm" disabled={savingDetails || !editTitle.trim()}>
                  <Check size={14} /> <span>{savingDetails ? 'Saving…' : 'Save Details'}</span>
                </button>
              </div>
            </form>
          </div>
        </div>
      )}
    </div>
  )
}
