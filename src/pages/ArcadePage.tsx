import React, { useState, useMemo, useRef, useEffect } from 'react'
import {
  Play, Search, Plus, Layers, Heart,
  Gamepad2, X, Compass, BookOpen, ChevronLeft, ChevronRight,
  ArrowUpRight, Mail, Flame, Clock, SortAsc, Shuffle, Menu,
  ArrowRight, GitFork, Sparkles, Home,
} from 'lucide-react'
import type { Game, User, Page } from '../types'
import ProfileMenu from '../components/ProfileMenu'

interface ArcadePageProps {
  user: User | null
  games: Game[]
  onSelectGame: (game: Game) => void
  onOpenStudio: (game?: Game) => void
  onLogout: () => void
  setPage: (page: Page, customPath?: string) => void
  notify: (msg: string) => void
  onLogin?: (user: User, csrf: string) => void
}

function genreAccentClass(genre: string): string {
  const g = (genre || 'ARCADE').toUpperCase()
  if (g.includes('3D') || g.includes('WEBGL') || g.includes('SHADER')) return 'ar-art-ocean'
  if (g.includes('ADVENTURE') || g.includes('PLATFORM') || g.includes('RPG')) return 'ar-art-emerald'
  if (g.includes('PUZZLE') || g.includes('TOOL') || g.includes('SIM')) return 'ar-art-slate'
  return 'ar-art-sunset'
}

function parsePlayCount(val: string | number): number {
  return parseFloat(String(val ?? 0).replace(/[^0-9.]/g, '')) || 0
}

export default function ArcadePage({
  user,
  games,
  onSelectGame,
  onOpenStudio,
  onLogout,
  setPage,
  onLogin,
  notify,
}: ArcadePageProps) {
  const [searchQuery, setSearchQuery] = useState('')
  const [selectedGenre, setSelectedGenre] = useState('ALL')
  const [selectedSort, setSelectedSort] = useState<'PLAYS' | 'LIKES' | 'NEWEST' | 'TITLE'>('PLAYS')
  const [featuredIndex, setFeaturedIndex] = useState(0)
  const [mobileMenuOpen, setMobileMenuOpen] = useState(false)
  const [brokenThumbs, setBrokenThumbs] = useState<Set<string>>(() => new Set())
  const searchRef = useRef<HTMLInputElement | null>(null)

  // Keyboard "/" focuses search cleanly; Escape closes mobile drawer
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const active = document.activeElement as HTMLElement | null
      const tag = active?.tagName
      const isEditable = tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || Boolean(active?.isContentEditable)
      if (e.key === '/' && !isEditable) {
        e.preventDefault()
        searchRef.current?.focus()
      }
      if (e.key === 'Escape') setMobileMenuOpen(false)
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [])

  const genreCounts = useMemo(() => {
    const counts = new Map<string, number>()
    for (const g of games) {
      const key = (g.genre || 'ARCADE').toUpperCase()
      counts.set(key, (counts.get(key) ?? 0) + 1)
    }
    return counts
  }, [games])

  const availableGenres = useMemo(() => {
    const sorted = Array.from(genreCounts.entries())
      .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
      .map(([k]) => k)
    return ['ALL', ...sorted]
  }, [genreCounts])

  const totalPlays = useMemo(() => games.reduce((sum, g) => sum + parsePlayCount(g.plays), 0), [games])
  const uniqueCreators = useMemo(() => new Set(games.map((g) => g.creator.toLowerCase())).size, [games])

  const filteredGames = useMemo(() => {
    const query = searchQuery.trim().toLowerCase()
    return games
      .filter((g) => {
        const matchSearch =
          !query ||
          g.title.toLowerCase().includes(query) ||
          g.creator.toLowerCase().includes(query) ||
          g.description.toLowerCase().includes(query) ||
          g.genre.toLowerCase().includes(query)
        const matchGenre =
          selectedGenre === 'ALL' || (g.genre || 'ARCADE').toUpperCase() === selectedGenre.toUpperCase()
        return matchSearch && matchGenre
      })
      .sort((a, b) => {
        if (selectedSort === 'PLAYS') return parsePlayCount(b.plays) - parsePlayCount(a.plays)
        if (selectedSort === 'LIKES') return (b.likes_count || 0) - (a.likes_count || 0)
        if (selectedSort === 'NEWEST') return (b.created_at || b.updated_at || 0) - (a.created_at || a.updated_at || 0)
        return a.title.localeCompare(b.title)
      })
  }, [games, searchQuery, selectedGenre, selectedSort])

  const spotlightList = useMemo(() => {
    return [...games]
      .sort((a, b) => parsePlayCount(b.plays) - parsePlayCount(a.plays))
      .slice(0, 5)
  }, [games])

  const featuredGame = spotlightList.length > 0 ? spotlightList[featuredIndex % spotlightList.length] : null

  const openCreator = (e: React.MouseEvent, creator: string) => {
    e.stopPropagation()
    setPage('profile', `/@${encodeURIComponent(creator)}`)
  }

  const playRandomGame = () => {
    const pool = filteredGames.length > 0 ? filteredGames : games
    if (pool.length === 0) {
      notify('No public games available yet — build the first one in Studio!')
      return
    }
    const pick = pool[Math.floor(Math.random() * pool.length)]
    onSelectGame(pick)
  }

  return (
    <div className="ar-shell">
      {/* Unified Sticky Frosted Header */}
      <header className="ar-topbar">
        <div className="ar-topbar-inner">
          <div className="ar-topbar-left">
            <button type="button" className="lp-brand ar-brand-btn" onClick={() => setPage('home')}>
              <span className="lp-brand-mark">✳</span>
              <span>yulya<span className="lp-brand-light">arcade</span></span>
            </button>

            <nav className="ar-nav" aria-label="Arcade navigation">
              <button type="button" className="ar-nav-link active" aria-current="page">
                <Compass size={14} /><span>Discover</span>
              </button>
              <button type="button" className="ar-nav-link" onClick={() => setPage('home')}>
                <Home size={14} /><span>Home</span>
              </button>
              <button type="button" className="ar-nav-link" onClick={() => setPage('templates')}>
                <Layers size={14} /><span>Templates</span>
              </button>
              <button type="button" className="ar-nav-link" onClick={() => setPage('docs')}>
                <BookOpen size={14} /><span>Docs</span>
              </button>
            </nav>
          </div>

          {/* Desktop Command Search */}
          <div className="ar-search-desktop">
            <Search size={14} className="ar-search-icon" />
            <input
              ref={searchRef}
              id="arcade-search-desktop"
              name="arcade-search"
              type="text"
              placeholder="Search games, genres, or @creators…"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              aria-label="Search Arcade"
            />
            {searchQuery ? (
              <button type="button" className="ar-search-clear" onClick={() => setSearchQuery('')} aria-label="Clear search">
                <X size={13} />
              </button>
            ) : (
              <kbd className="ar-search-kbd">/</kbd>
            )}
          </div>

          <div className="ar-topbar-right">
            <button type="button" className="lp-btn lp-btn-amber lp-btn-sm ar-create-btn" onClick={() => onOpenStudio()}>
              <Plus size={14} />
              <span>Create Game</span>
            </button>
            <ProfileMenu
              user={user}
              setPage={setPage as any}
              onLogin={onLogin}
              notify={notify}
              onLogout={onLogout}
              onOpenStudio={() => onOpenStudio()}
            />
            <button
              type="button"
              className="ar-mobile-toggle"
              aria-label={mobileMenuOpen ? 'Close navigation menu' : 'Open navigation menu'}
              aria-expanded={mobileMenuOpen}
              onClick={() => setMobileMenuOpen((v) => !v)}
            >
              {mobileMenuOpen ? <X size={19} /> : <Menu size={19} />}
            </button>
          </div>
        </div>

        {mobileMenuOpen && (
          <div className="lp-mobile-drawer" role="dialog" aria-label="Arcade mobile navigation">
            <a href="/arcade" onClick={(e) => { e.preventDefault(); setMobileMenuOpen(false) }}>Discover Arcade</a>
            <a href="/" onClick={(e) => { e.preventDefault(); setMobileMenuOpen(false); setPage('home') }}>Studio Home</a>
            <a href="/templates" onClick={(e) => { e.preventDefault(); setMobileMenuOpen(false); setPage('templates') }}>Starter Templates</a>
            <a href="/docs" onClick={(e) => { e.preventDefault(); setMobileMenuOpen(false); setPage('docs') }}>Documentation</a>
            <div className="lp-mobile-drawer-cta">
              <button
                type="button"
                className="lp-btn lp-btn-amber lp-btn-full"
                onClick={() => { setMobileMenuOpen(false); onOpenStudio() }}
              >
                <Plus size={15} /> Create &amp; Publish a Game
              </button>
            </div>
          </div>
        )}
      </header>

      <main className="ar-main">
        {/* Arcade Hero Intro & Live Stats */}
        <section className="ar-hero-header">
          <div className="ar-hero-glow" aria-hidden="true" />
          <div className="ar-hero-row">
            <div className="ar-hero-copy">
              <div className="lp-hero-pill">
                <span className="lp-live-dot" />
                <span>Community Arcade · Isolated play.yulya.me</span>
              </div>
              <h1 className="ar-h1">
                Play browser games built by the{' '}
                <span className="lp-hero-accent">Yulya community.</span>
              </h1>
              <p className="ar-sub">
                Every title launches instantly in your browser—no installs, strict sandbox isolation, and full creator attribution.
              </p>
            </div>

            <div className="ar-hero-side">
              <div className="ar-stats-strip">
                <div className="ar-stat-box">
                  <strong className="tabular-count">{games.length}</strong>
                  <span>Live Games</span>
                </div>
                <div className="ar-stat-box">
                  <strong className="tabular-count">{totalPlays.toLocaleString()}</strong>
                  <span>Total Plays</span>
                </div>
                <div className="ar-stat-box">
                  <strong className="tabular-count">{uniqueCreators}</strong>
                  <span>Creators</span>
                </div>
              </div>
              <div className="ar-hero-actions">
                <button
                  type="button"
                  className="lp-btn lp-btn-ghost lp-btn-sm"
                  onClick={playRandomGame}
                  disabled={games.length === 0}
                >
                  <Shuffle size={14} />
                  <span>Surprise Me</span>
                </button>
                <button
                  type="button"
                  className="lp-btn lp-btn-amber lp-btn-sm"
                  onClick={() => onOpenStudio()}
                >
                  <Sparkles size={14} />
                  <span>Publish Yours</span>
                </button>
              </div>
            </div>
          </div>
        </section>

        {/* Mobile / Tablet Full-Width Search Bar */}
        <div className="ar-search-mobile-wrap">
          <Search size={15} className="ar-search-icon" />
          <input
            id="arcade-search-mobile"
            name="arcade-search-mobile"
            type="text"
            placeholder="Search games, genres, or @creators…"
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
            aria-label="Search Arcade games"
          />
          {searchQuery && (
            <button type="button" className="ar-search-clear" onClick={() => setSearchQuery('')} aria-label="Clear search">
              <X size={14} />
            </button>
          )}
        </div>

        {/* Cinematic Featured Spotlight Carousel */}
        {!searchQuery && selectedGenre === 'ALL' && featuredGame && (
          <section className="ar-spotlight" aria-label="Featured Community Game">
            <div className="ar-spotlight-media" onClick={() => onSelectGame(featuredGame)}>
              {featuredGame.thumbnail && !brokenThumbs.has(featuredGame.projectId ?? featuredGame.id) ? (
                <img
                  src={featuredGame.thumbnail}
                  alt={featuredGame.title}
                  className="ar-spotlight-img"
                  onError={() => {
                    const key = featuredGame.projectId ?? featuredGame.id
                    setBrokenThumbs((prev) => new Set(prev).add(key))
                  }}
                />
              ) : (
                <div className={`ar-art-fallback ${genreAccentClass(featuredGame.genre)}`}>
                  <div className="ar-art-grid-pattern" aria-hidden="true" />
                  <span className="ar-art-monogram">{(featuredGame.title || 'YS').slice(0, 2).toUpperCase()}</span>
                  <span className="ar-art-sub">{featuredGame.genre} · Playable in Browser</span>
                </div>
              )}
              <span className="ar-spotlight-badge">
                <Flame size={12} /> Featured Spotlight
              </span>
              <div className="ar-spotlight-play-overlay">
                <span className="ar-play-pill">
                  <Play size={14} fill="currentColor" /> Play Now
                </span>
              </div>
            </div>

            <div className="ar-spotlight-body">
              <div className="ar-spotlight-meta">
                <span className="ar-genre-badge">{featuredGame.genre}</span>
                <span className="ar-meta-chip tabular-count">
                  <Play size={11} fill="currentColor" /> {featuredGame.plays} plays
                </span>
                {typeof featuredGame.likes_count === 'number' && featuredGame.likes_count > 0 && (
                  <span className="ar-meta-chip tabular-count">
                    <Heart size={11} /> {featuredGame.likes_count}
                  </span>
                )}
                {featuredGame.allow_remix && (
                  <span className="ar-remix-chip">
                    <GitFork size={11} /> Remixable
                  </span>
                )}
              </div>

              <h2 className="ar-spotlight-title">{featuredGame.title}</h2>
              <p className="ar-spotlight-desc">
                {featuredGame.description || 'Playable browser game crafted and published directly in Yulya Studio.'}
              </p>

              <div className="ar-spotlight-creator">
                <span className="ar-creator-avatar">{(featuredGame.creator || 'Y')[0].toUpperCase()}</span>
                <span>Built by</span>
                <button
                  type="button"
                  className="ar-creator-btn"
                  onClick={(e) => openCreator(e, featuredGame.creator)}
                >
                  @{featuredGame.creator}
                </button>
              </div>

              <div className="ar-spotlight-footer">
                <button
                  type="button"
                  className="lp-btn lp-btn-amber lp-btn-lg ar-launch-btn"
                  onClick={() => onSelectGame(featuredGame)}
                >
                  <Play size={15} fill="currentColor" />
                  <span>Play Game</span>
                </button>

                {spotlightList.length > 1 && (
                  <div className="ar-carousel-nav">
                    <button
                      type="button"
                      className="ar-carousel-btn"
                      onClick={() => setFeaturedIndex((i) => (i - 1 + spotlightList.length) % spotlightList.length)}
                      aria-label="Previous featured game"
                    >
                      <ChevronLeft size={16} />
                    </button>
                    <div className="ar-carousel-dots" role="tablist" aria-label="Featured games">
                      {spotlightList.map((item, idx) => {
                        const isActiveDot = idx === featuredIndex % spotlightList.length
                        return (
                          <button
                            key={item.projectId ?? item.id}
                            type="button"
                            role="tab"
                            aria-selected={isActiveDot}
                            aria-label={`Show featured game ${idx + 1}: ${item.title}`}
                            className={`ar-carousel-dot ${isActiveDot ? 'active' : ''}`}
                            onClick={() => setFeaturedIndex(idx)}
                          />
                        )
                      })}
                    </div>
                    <button
                      type="button"
                      className="ar-carousel-btn"
                      onClick={() => setFeaturedIndex((i) => (i + 1) % spotlightList.length)}
                      aria-label="Next featured game"
                    >
                      <ChevronRight size={16} />
                    </button>
                  </div>
                )}
              </div>
            </div>
          </section>
        )}

        {/* Genre Filter Bar + Sort Dock */}
        <section className="ar-controls" aria-label="Filter and sort games">
          <div className="ar-genre-rail">
            {availableGenres.map((genre) => {
              const count = genre === 'ALL' ? games.length : (genreCounts.get(genre) ?? 0)
              return (
                <button
                  key={genre}
                  type="button"
                  className={`ar-genre-pill ${selectedGenre === genre ? 'active' : ''}`}
                  onClick={() => setSelectedGenre(genre)}
                >
                  <span>{genre}</span>
                  <span className="ar-genre-count tabular-count">{count}</span>
                </button>
              )
            })}
          </div>

          <div className="ar-sort-bar">
            <span className="ar-results-count tabular-count">
              {filteredGames.length} {filteredGames.length === 1 ? 'game' : 'games'}
            </span>
            <div className="ar-sort-group" role="group" aria-label="Sort games">
              <button type="button" className={`ar-sort-btn ${selectedSort === 'PLAYS' ? 'active' : ''}`} onClick={() => setSelectedSort('PLAYS')}>
                <Flame size={12} /><span>Popular</span>
              </button>
              <button type="button" className={`ar-sort-btn ${selectedSort === 'LIKES' ? 'active' : ''}`} onClick={() => setSelectedSort('LIKES')}>
                <Heart size={12} /><span>Liked</span>
              </button>
              <button type="button" className={`ar-sort-btn ${selectedSort === 'NEWEST' ? 'active' : ''}`} onClick={() => setSelectedSort('NEWEST')}>
                <Clock size={12} /><span>New</span>
              </button>
              <button type="button" className={`ar-sort-btn ${selectedSort === 'TITLE' ? 'active' : ''}`} onClick={() => setSelectedSort('TITLE')}>
                <SortAsc size={12} /><span>A–Z</span>
              </button>
            </div>
          </div>
        </section>

        {/* Main 16:9 Games Grid */}
        <section className="ar-grid-section" aria-label="Community Games">
          {filteredGames.length > 0 ? (
            <div className="ar-grid">
              {filteredGames.map((game) => (
                <article
                  key={game.projectId ?? game.id}
                  className="ar-card"
                  onClick={() => onSelectGame(game)}
                  tabIndex={0}
                  onKeyDown={(e) => {
                    if (e.target === e.currentTarget && (e.key === 'Enter' || e.key === ' ')) {
                      e.preventDefault()
                      onSelectGame(game)
                    }
                  }}
                >
                  <div className="ar-card-media">
                    {game.thumbnail && !brokenThumbs.has(game.projectId ?? game.id) ? (
                      <img
                        src={game.thumbnail}
                        alt={game.title}
                        className="ar-card-img"
                        loading="lazy"
                        onError={() => {
                          const key = game.projectId ?? game.id
                          setBrokenThumbs((prev) => new Set(prev).add(key))
                        }}
                      />
                    ) : (
                      <div className={`ar-art-fallback ${genreAccentClass(game.genre)}`}>
                        <div className="ar-art-grid-pattern" aria-hidden="true" />
                        <span className="ar-art-monogram">{(game.title || 'YS').slice(0, 2).toUpperCase()}</span>
                        <span className="ar-art-slug">/{game.id}</span>
                      </div>
                    )}
                    <span className="ar-card-genre">{game.genre}</span>
                    {game.allow_remix && (
                      <span className="ar-card-remix" title="Open to remix">
                        <GitFork size={10} /> Remix
                      </span>
                    )}
                    <div className="ar-card-hover">
                      <span className="ar-play-pill">
                        <Play size={13} fill="currentColor" /> Play
                      </span>
                    </div>
                  </div>

                  <div className="ar-card-body">
                    <h3 className="ar-card-title">{game.title}</h3>
                    <p className="ar-card-desc">
                      {game.description || 'Playable browser game built with Yulya Studio.'}
                    </p>
                    <div className="ar-card-footer">
                      <button
                        type="button"
                        className="ar-card-creator"
                        onClick={(e) => openCreator(e, game.creator)}
                      >
                        <span className="ar-mini-avatar">{(game.creator || 'Y')[0].toUpperCase()}</span>
                        <span>@{game.creator}</span>
                      </button>
                      <div className="ar-card-stats tabular-count">
                        <span><Play size={10} fill="currentColor" /> {game.plays}</span>
                        {typeof game.likes_count === 'number' && game.likes_count > 0 && (
                          <span><Heart size={10} /> {game.likes_count}</span>
                        )}
                      </div>
                    </div>
                  </div>
                </article>
              ))}
            </div>
          ) : (
            <div className="ar-empty">
              <div className="ar-empty-icon"><Gamepad2 size={28} /></div>
              <h3>{games.length === 0 ? 'The arcade shelf is ready for its first hit' : 'No matching games found'}</h3>
              <p>
                {games.length === 0
                  ? 'Build a 2D arcade game, Three.js 3D world, or interactive tool in Yulya Studio and publish it live in one click.'
                  : 'Try another search keyword or switch back to ALL genres.'}
              </p>
              {games.length === 0 ? (
                <button type="button" className="lp-btn lp-btn-amber lp-btn-lg" onClick={() => onOpenStudio()}>
                  <Plus size={15} /> Open Studio &amp; Build
                </button>
              ) : (
                <button
                  type="button"
                  className="lp-btn lp-btn-ghost lp-btn-sm"
                  onClick={() => { setSearchQuery(''); setSelectedGenre('ALL') }}
                >
                  Reset Filters
                </button>
              )}
            </div>
          )}
        </section>

        {/* Creator Invitation Band */}
        <section className="ar-publish-band">
          <div className="lp-cta-card">
            <div className="lp-cta-copy">
              <div className="lp-eyebrow">BUILD &amp; PUBLISH FREE</div>
              <h2>Put your next game on this shelf.</h2>
              <p>Start from Canvas 2D, Three.js, Phaser 3, or React + TypeScript—and ship directly to <code>play.yulya.me</code> in minutes.</p>
            </div>
            <div className="lp-cta-actions">
              <button type="button" className="lp-btn lp-btn-amber lp-btn-lg" onClick={() => onOpenStudio()}>
                Open Yulya Studio <ArrowRight size={16} />
              </button>
              <button type="button" className="lp-btn lp-btn-ghost lp-btn-lg" onClick={() => setPage('templates')}>
                Starter Templates
              </button>
            </div>
          </div>
        </section>
      </main>

      {/* Unified 3-Column Footer matching Landing Page */}
      <footer className="lp-footer">
        <div className="lp-footer-inner">
          <div className="lp-footer-grid">
            <div className="lp-footer-brand">
              <a className="lp-brand" href="/" onClick={(e) => { e.preventDefault(); setPage('home') }}>
                <span className="lp-brand-mark">✳</span>
                <span>yulya<span className="lp-brand-light">studio</span></span>
              </a>
              <p className="lp-footer-tagline">
                Browser-native game IDE, multi-AI Gemini, Claude &amp; OpenAI copilot, and isolated online arcade on <code>play.yulya.me</code>.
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
              <a href="/" onClick={(e) => { e.preventDefault(); setPage('home') }}>Studio Home</a>
              <a href="/arcade" onClick={(e) => { e.preventDefault(); window.scrollTo({ top: 0, behavior: 'smooth' }) }}>Community Arcade</a>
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
    </div>
  )
}
