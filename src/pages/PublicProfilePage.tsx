import { useEffect, useState, useMemo } from 'react'
import {
  ArrowLeft, ArrowUpRight, Award, Calendar, Check, Gamepad2, GitFork,
  Globe, Heart, Home, Mail, Menu, Play, Share2, Sparkles, X,
} from 'lucide-react'
import type { Game, Page } from '../types'
import { api, resolveApiUrl } from '../api'

type PublicCreator = {
  username: string
  display_name?: string
  bio?: string
  avatar?: string
  created_at?: number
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

function formatJoinDate(timestamp?: number): string {
  if (!timestamp) return 'Yulya Creator'
  try {
    const date = new Date(timestamp * 1000)
    return `Joined ${date.toLocaleDateString('en-US', { month: 'short', year: 'numeric' })}`
  } catch {
    return 'Yulya Creator'
  }
}

export default function PublicProfilePage({
  username,
  onHome,
  onArcade,
  setPage,
}: {
  username: string
  onHome: () => void
  onArcade?: () => void
  setPage?: (page: Page, pathOverride?: string) => void
}) {
  const [creator, setCreator] = useState<PublicCreator | null>(null)
  const [games, setGames] = useState<Game[]>([])
  const [loading, setLoading] = useState(true)
  const [missing, setMissing] = useState(false)
  const [copied, setCopied] = useState(false)
  const [selectedGenre, setSelectedGenre] = useState('ALL')
  const [mobileMenuOpen, setMobileMenuOpen] = useState(false)
  const [avatarBroken, setAvatarBroken] = useState(false)
  const [brokenThumbs, setBrokenThumbs] = useState<Set<string>>(() => new Set())

  useEffect(() => {
    setAvatarBroken(false)
    setBrokenThumbs(new Set())
  }, [username])

  useEffect(() => {
    if (!mobileMenuOpen) return
    const onEsc = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setMobileMenuOpen(false)
    }
    window.addEventListener('keydown', onEsc)
    return () => window.removeEventListener('keydown', onEsc)
  }, [mobileMenuOpen])

  useEffect(() => {
    let active = true
    setLoading(true)
    setMissing(false)
    setSelectedGenre('ALL')
    api<{ profile: PublicCreator; projects: Array<Record<string, unknown>> }>(
      `/api/profiles/${encodeURIComponent(username)}`
    )
      .then((data) => {
        if (!active) return
        setCreator(data.profile)
        setGames(
          data.projects.map((project) => {
            const slug = String(project.slug ?? project.id ?? '')
            return {
              id: slug,
              projectId: String(project.id ?? ''),
              title: String(project.title ?? slug),
              creator: data.profile.username,
              genre: String(project.genre ?? 'ARCADE').toUpperCase(),
              color: (project.color as string) || '#f59e42',
              art: (project.art as string) || '✦',
              plays: String(project.plays ?? 0),
              likes_count: Number(project.likes_count ?? 0),
              allow_remix: Boolean(project.allow_remix),
              description: String(project.description ?? 'Playable experience built in Yulya Studio.'),
              visibility: 'public',
              thumbnail: (project.thumbnail_url || project.thumbnail)
                ? resolveApiUrl(String(project.thumbnail_url ?? project.thumbnail))
                : undefined,
            }
          })
        )
      })
      .catch(() => {
        if (active) setMissing(true)
      })
      .finally(() => {
        if (active) setLoading(false)
      })
    return () => {
      active = false
    }
  }, [username])

  const totalPlays = useMemo(() => games.reduce((acc, g) => acc + (Number(g.plays) || 0), 0), [games])
  const totalLikes = useMemo(() => games.reduce((acc, g) => acc + (Number(g.likes_count) || 0), 0), [games])
  const hasRemixable = useMemo(() => games.some((g) => g.allow_remix), [games])
  const genres = useMemo(() => {
    const uniq = Array.from(new Set(games.map((g) => g.genre.toUpperCase())))
    return ['ALL', ...uniq]
  }, [games])

  const filteredGames = useMemo(() => {
    if (selectedGenre === 'ALL') return games
    return games.filter((g) => g.genre.toUpperCase() === selectedGenre)
  }, [games, selectedGenre])

  const topGame = useMemo(() => {
    if (games.length === 0) return null
    return [...games].sort((a, b) => (Number(b.plays) || 0) - (Number(a.plays) || 0))[0]
  }, [games])

  const sharePortfolio = () => {
    navigator.clipboard?.writeText(window.location.href).catch(() => {})
    setCopied(true)
    window.setTimeout(() => setCopied(false), 1600)
  }

  if (loading) {
    return (
      <main className="pf-shell">
        <div className="pf-state-center">
          <span className="key-spinner" />
          <span>Loading creator profile…</span>
        </div>
      </main>
    )
  }

  if (missing || !creator) {
    return (
      <main className="pf-shell">
        <div className="pf-state-center">
          <span className="pf-404">404</span>
          <h1>Creator not found</h1>
          <p>The handle <code>@{username}</code> doesn’t exist or hasn’t set up a public profile yet.</p>
          <button type="button" className="lp-btn lp-btn-amber lp-btn-lg" onClick={onHome}>
            <ArrowLeft size={15} /> Back to Yulya Studio
          </button>
        </div>
      </main>
    )
  }

  const displayName = creator.display_name || creator.username

  return (
    <div className="pf-shell">
      <header className="pf-topbar">
        <div className="pf-topbar-inner">
          <div className="pf-topbar-left">
            <button type="button" className="lp-brand ar-brand-btn" onClick={onHome}>
              <span className="lp-brand-mark">✳</span>
              <span>yulya<span className="lp-brand-light">studio</span></span>
            </button>
            <nav className="pf-nav" aria-label="Creator portfolio navigation">
              <button type="button" className="ar-nav-link" onClick={onHome}>
                <Home size={14} /><span>Home</span>
              </button>
              {onArcade && (
                <button type="button" className="ar-nav-link" onClick={onArcade}>
                  <Gamepad2 size={14} /><span>Arcade</span>
                </button>
              )}
            </nav>
          </div>

          <div className="pf-topbar-right">
            <button type="button" className="lp-btn lp-btn-ghost lp-btn-sm pf-share-top-btn" onClick={sharePortfolio}>
              {copied ? <Check size={13} /> : <Share2 size={13} />}
              <span>{copied ? 'Copied' : 'Share'}</span>
            </button>
            <button type="button" className="lp-btn lp-btn-amber lp-btn-sm pf-new-btn" onClick={onHome}>
              <span>Build a Game</span>
              <ArrowUpRight size={13} />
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
          <div className="lp-mobile-drawer" role="dialog" aria-label="Mobile navigation">
            <a href="/" onClick={(e) => { e.preventDefault(); setMobileMenuOpen(false); onHome() }}>Studio Home</a>
            {onArcade && (
              <a href="/arcade" onClick={(e) => { e.preventDefault(); setMobileMenuOpen(false); onArcade() }}>Community Arcade</a>
            )}
            <a href="#share" onClick={(e) => { e.preventDefault(); setMobileMenuOpen(false); sharePortfolio() }}>Copy Profile Link</a>
          </div>
        )}
      </header>

      <main className="pf-main">
        {/* Creator Cover Banner + Overlapping Avatar */}
        <section className="pf-hero-card" aria-label="Public Creator Profile">
          <div className={`pf-cover-banner ${coverVariant(creator.username)}`}>
            <div className="pf-cover-dots" aria-hidden="true" />
            <div className="pf-cover-actions">
              <button type="button" className="pf-cover-pill" onClick={sharePortfolio}>
                {copied ? <Check size={12} /> : <Share2 size={12} />}
                <span>{copied ? 'Copied URL' : `/@${creator.username}`}</span>
              </button>
            </div>
          </div>

          <div className="pf-identity-bar">
            <div className="pf-avatar-wrap">
              <div className="pf-avatar">
                {creator.avatar && !avatarBroken ? (
                  <img src={creator.avatar} alt={displayName} referrerPolicy="no-referrer" onError={() => setAvatarBroken(true)} />
                ) : (
                  <span>{(displayName[0] || 'C').toUpperCase()}</span>
                )}
              </div>
              <span className="pf-status-dot is-active" title="Verified Yulya Creator" />
            </div>

            <div className="pf-identity-main">
              <div className="pf-title-line">
                <h1>{displayName}</h1>
                <span className="pf-handle-chip">@{creator.username}</span>
                {games.length > 0 && (
                  <span className="pf-ai-chip"><Globe size={11} /> Published Creator</span>
                )}
              </div>
              <p className="pf-bio">
                {creator.bio || `Indie game creator building playable web worlds on Yulya Studio.`}
              </p>
              <div className="pf-meta-row">
                <span><Calendar size={12} /> {formatJoinDate(creator.created_at)}</span>
                <span className="tabular-count"><Gamepad2 size={12} /> {games.length} {games.length === 1 ? 'game' : 'games'}</span>
                <span className="tabular-count"><Play size={11} fill="currentColor" /> {totalPlays.toLocaleString()} plays</span>
                <span className="tabular-count"><Heart size={11} /> {totalLikes.toLocaleString()} likes</span>
              </div>
            </div>

            <div className="pf-header-btns">
              <button type="button" className="lp-btn lp-btn-ghost lp-btn-sm" onClick={sharePortfolio}>
                {copied ? <Check size={13} /> : <Share2 size={13} />}
                <span>{copied ? 'Link Copied' : 'Share Profile'}</span>
              </button>
              {topGame && (
                <a
                  className="lp-btn lp-btn-amber lp-btn-sm"
                  href={`/${encodeURIComponent(creator.username)}/${encodeURIComponent(topGame.id)}`}
                  onClick={(e) => {
                    if (setPage) {
                      e.preventDefault()
                      setPage('play', `/${encodeURIComponent(creator.username)}/${encodeURIComponent(topGame.id)}`)
                    }
                  }}
                >
                  <Play size={13} fill="currentColor" /> Play Top Game
                </a>
              )}
            </div>
          </div>
        </section>

        {/* 2-Column Creator Profile Layout */}
        <div className="pf-layout">
          <aside className="pf-sidebar" aria-label="Creator Highlights">
            <div className="pf-side-card">
              <div className="pf-side-heading">Portfolio Stats</div>
              <div className="pf-stats-grid tabular-count">
                <div className="pf-stat-tile">
                  <strong>{games.length}</strong>
                  <span>Games</span>
                </div>
                <div className="pf-stat-tile">
                  <strong>{totalPlays.toLocaleString()}</strong>
                  <span>Plays</span>
                </div>
                <div className="pf-stat-tile">
                  <strong>{totalLikes.toLocaleString()}</strong>
                  <span>Likes</span>
                </div>
                <div className="pf-stat-tile">
                  <strong>{Math.max(0, genres.length - 1)}</strong>
                  <span>Genres</span>
                </div>
              </div>
            </div>

            <div className="pf-side-card">
              <div className="pf-side-heading"><Award size={13} /> <span>Badges</span></div>
              <div className="pf-badges-list">
                <div className="pf-badge-item is-earned">
                  <span className="pf-badge-icon"><Sparkles size={13} /></span>
                  <div>
                    <strong>Yulya Creator</strong>
                    <small>{formatJoinDate(creator.created_at)}</small>
                  </div>
                </div>
                {games.length > 0 && (
                  <div className="pf-badge-item is-earned">
                    <span className="pf-badge-icon"><Globe size={13} /></span>
                    <div>
                      <strong>Arcade Publisher</strong>
                      <small>{games.length} playable {games.length === 1 ? 'release' : 'releases'}</small>
                    </div>
                  </div>
                )}
                {hasRemixable && (
                  <div className="pf-badge-item is-earned">
                    <span className="pf-badge-icon"><GitFork size={13} /></span>
                    <div>
                      <strong>Open Remixer</strong>
                      <small>Shares remixable source</small>
                    </div>
                  </div>
                )}
              </div>
            </div>
          </aside>

          <section className="pf-content" aria-label="Published Games">
            {topGame && selectedGenre === 'ALL' && games.length > 1 && (
              <div className="pf-spotlight-strip">
                <a
                  className="pf-spotlight-thumb"
                  href={`/${encodeURIComponent(creator.username)}/${encodeURIComponent(topGame.id)}`}
                  onClick={(e) => {
                    if (setPage) {
                      e.preventDefault()
                      setPage('play', `/${encodeURIComponent(creator.username)}/${encodeURIComponent(topGame.id)}`)
                    }
                  }}
                >
                  {topGame.thumbnail && !brokenThumbs.has(topGame.projectId || topGame.id) ? (
                    <img
                      src={topGame.thumbnail}
                      alt={topGame.title}
                      onError={() => {
                        const key = topGame.projectId || topGame.id
                        setBrokenThumbs((prev) => new Set(prev).add(key))
                      }}
                    />
                  ) : (
                    <div className={`ar-art-fallback ${genreArtClass(topGame.genre)}`}>
                      <div className="ar-art-grid-pattern" aria-hidden="true" />
                      <span className="ar-art-monogram">{topGame.title.slice(0, 2).toUpperCase()}</span>
                    </div>
                  )}
                  <span className="pf-pin-badge"><Sparkles size={11} /> Most Played</span>
                </a>
                <div className="pf-spotlight-info">
                  <div className="pf-spotlight-meta">
                    <span className="ar-genre-badge">{topGame.genre}</span>
                    <span className="ar-meta-chip tabular-count"><Play size={11} fill="currentColor" /> {topGame.plays} plays</span>
                    {typeof topGame.likes_count === 'number' && topGame.likes_count > 0 && (
                      <span className="ar-meta-chip tabular-count"><Heart size={11} /> {topGame.likes_count}</span>
                    )}
                  </div>
                  <h3>{topGame.title}</h3>
                  <p>{topGame.description}</p>
                  <div className="pf-spotlight-actions">
                    <a
                      className="lp-btn lp-btn-amber lp-btn-sm"
                      href={`/${encodeURIComponent(creator.username)}/${encodeURIComponent(topGame.id)}`}
                      onClick={(e) => {
                        if (setPage) {
                          e.preventDefault()
                          setPage('play', `/${encodeURIComponent(creator.username)}/${encodeURIComponent(topGame.id)}`)
                        }
                      }}
                    >
                      <Play size={13} fill="currentColor" /> Play Now
                    </a>
                  </div>
                </div>
              </div>
            )}

            <div className="pf-tabs-header">
              <div className="pf-pub-heading">
                <h2>Published Games</h2>
                <span className="pf-tab-count tabular-count">{filteredGames.length}</span>
              </div>

              {genres.length > 2 && (
                <div className="ar-genre-rail">
                  {genres.map((g) => (
                    <button
                      key={g}
                      type="button"
                      className={`ar-genre-pill ${selectedGenre === g ? 'active' : ''}`}
                      onClick={() => setSelectedGenre(g)}
                    >
                      {g}
                    </button>
                  ))}
                </div>
              )}
            </div>

            {filteredGames.length > 0 ? (
              <div className="pf-project-grid">
                {filteredGames.map((game) => (
                  <a
                    className="ar-card arc-card-link"
                    key={game.projectId || game.id}
                    href={`/${encodeURIComponent(creator.username)}/${encodeURIComponent(game.id)}`}
                    onClick={(e) => {
                      if (setPage) {
                        e.preventDefault()
                        setPage('play', `/${encodeURIComponent(creator.username)}/${encodeURIComponent(game.id)}`)
                      }
                    }}
                  >
                    <div className="ar-card-media">
                      {game.thumbnail && !brokenThumbs.has(game.projectId || game.id) ? (
                        <img
                          src={game.thumbnail}
                          alt={game.title}
                          className="ar-card-img"
                          loading="lazy"
                          onError={() => {
                            const key = game.projectId || game.id
                            setBrokenThumbs((prev) => new Set(prev).add(key))
                          }}
                        />
                      ) : (
                        <div className={`ar-art-fallback ${genreArtClass(game.genre)}`}>
                          <div className="ar-art-grid-pattern" aria-hidden="true" />
                          <span className="ar-art-monogram">{game.title.slice(0, 2).toUpperCase()}</span>
                          <span className="ar-art-slug">/{game.id}</span>
                        </div>
                      )}
                      <span className="ar-card-genre">{game.genre}</span>
                      {game.allow_remix && (
                        <span className="ar-card-remix"><GitFork size={10} /> Remix</span>
                      )}
                      <div className="ar-card-hover">
                        <span className="ar-play-pill"><Play size={13} fill="currentColor" /> Play</span>
                      </div>
                    </div>
                    <div className="ar-card-body">
                      <h3 className="ar-card-title">{game.title}</h3>
                      <p className="ar-card-desc">{game.description}</p>
                      <div className="ar-card-footer">
                        <span className="ar-card-creator">Play on play.yulya.me</span>
                        <div className="ar-card-stats tabular-count">
                          <span><Play size={10} fill="currentColor" /> {game.plays}</span>
                          {typeof game.likes_count === 'number' && game.likes_count > 0 && (
                            <span><Heart size={10} /> {game.likes_count}</span>
                          )}
                        </div>
                      </div>
                    </div>
                  </a>
                ))}
              </div>
            ) : (
              <div className="ar-empty">
                <div className="ar-empty-icon"><Gamepad2 size={28} /></div>
                <h3>No published games yet</h3>
                <p>@{creator.username} hasn’t published any public games to Yulya Arcade yet.</p>
              </div>
            )}
          </section>
        </div>
      </main>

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
              {onArcade && <a href="/arcade" onClick={(e) => { e.preventDefault(); onArcade() }}>Community Arcade</a>}
              {setPage && <a href="/templates" onClick={(e) => { e.preventDefault(); setPage('templates') }}>Starter Templates</a>}
              {setPage && <a href="/docs" onClick={(e) => { e.preventDefault(); setPage('docs') }}>Documentation</a>}
            </div>

            <div className="lp-footer-col">
              <h4>Legal &amp; Support</h4>
              {setPage && <a href="/terms" onClick={(e) => { e.preventDefault(); setPage('terms') }}>Terms of Service</a>}
              {setPage && <a href="/privacy" onClick={(e) => { e.preventDefault(); setPage('privacy') }}>Privacy Policy</a>}
              <a href="mailto:support@yulya.me">support@yulya.me</a>
              <a href="https://moheith.tech" target="_blank" rel="noreferrer">moheith.tech</a>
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
    </div>
  )
}
