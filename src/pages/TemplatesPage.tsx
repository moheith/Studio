import { useEffect, useMemo, useState } from 'react'
import {
  ArrowRight, ArrowUpRight, BookOpen, Code2, Gamepad2, Home, Layers,
  Mail, Menu, Rocket, Search, Sparkles, X,
} from 'lucide-react'
import { fetchTemplates } from '../api'
import type { Page, TemplateItem, User } from '../types'

type TemplatesPageProps = {
  user: User | null
  setPage: (page: Page) => void
  onCreateFromTemplate: (templateId: string, title: string) => Promise<void>
  notify: (msg: string) => void
}

export default function TemplatesPage({ user, setPage, onCreateFromTemplate, notify }: TemplatesPageProps) {
  const [templates, setTemplates] = useState<TemplateItem[]>([])
  const [loading, setLoading] = useState(true)
  const [loadError, setLoadError] = useState<string | null>(null)
  const [category, setCategory] = useState('ALL')
  const [searchQuery, setSearchQuery] = useState('')
  const [creatingId, setCreatingId] = useState<string | null>(null)
  const [customTitles, setCustomTitles] = useState<Record<string, string>>({})
  const [mobileMenuOpen, setMobileMenuOpen] = useState(false)

  const loadTemplateCatalog = () => {
    setLoading(true)
    setLoadError(null)
    fetchTemplates()
      .then((res) => setTemplates(res.templates || []))
      .catch((err) => setLoadError(err instanceof Error ? err.message : 'Could not load starter templates'))
      .finally(() => setLoading(false))
  }

  useEffect(() => {
    loadTemplateCatalog()
  }, [])

  useEffect(() => {
    const onEsc = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setMobileMenuOpen(false)
    }
    window.addEventListener('keydown', onEsc)
    return () => window.removeEventListener('keydown', onEsc)
  }, [])

  const categoryCounts = useMemo(() => {
    const map = new Map<string, number>()
    for (const t of templates) {
      map.set(t.category, (map.get(t.category) ?? 0) + 1)
    }
    return map
  }, [templates])

  const categories = useMemo(() => ['ALL', ...Array.from(categoryCounts.keys())], [categoryCounts])

  const filtered = useMemo(() => {
    const q = searchQuery.trim().toLowerCase()
    return templates.filter((t) => {
      const catMatch = category === 'ALL' || t.category === category
      const qMatch =
        !q ||
        t.title.toLowerCase().includes(q) ||
        t.description.toLowerCase().includes(q) ||
        t.stack.some((s) => s.toLowerCase().includes(q))
      return catMatch && qMatch
    })
  }, [templates, category, searchQuery])

  const launch = async (tpl: TemplateItem) => {
    if (!user) {
      notify('Sign in to launch a project from a template')
      setPage('login')
      return
    }
    const title = (customTitles[tpl.id] || `${tpl.title.split('(')[0].trim()} ${Math.floor(Math.random() * 90 + 10)}`).slice(0, 58)
    setCreatingId(tpl.id)
    try {
      await onCreateFromTemplate(tpl.id, title)
    } catch (err) {
      notify(err instanceof Error ? err.message : 'Could not create project from template')
    } finally {
      setCreatingId(null)
    }
  }

  return (
    <div className="tp-shell">
      {/* Unified Sticky Frosted Header */}
      <header className="pf-topbar">
        <div className="pf-topbar-inner">
          <div className="pf-topbar-left">
            <button type="button" className="lp-brand ar-brand-btn" onClick={() => setPage('home')}>
              <span className="lp-brand-mark">✳</span>
              <span>yulya<span className="lp-brand-light">templates</span></span>
            </button>

            <nav className="pf-nav" aria-label="Templates navigation">
              <button type="button" className="ar-nav-link" onClick={() => setPage('home')}>
                <Home size={14} /><span>Home</span>
              </button>
              <button type="button" className="ar-nav-link" onClick={() => setPage('arcade')}>
                <Gamepad2 size={14} /><span>Arcade</span>
              </button>
              <button type="button" className="ar-nav-link active">
                <Layers size={14} /><span>Templates</span>
              </button>
              <button type="button" className="ar-nav-link" onClick={() => setPage('docs')}>
                <BookOpen size={14} /><span>Docs</span>
              </button>
            </nav>
          </div>

          <div className="pf-topbar-right">
            <button type="button" className="lp-btn lp-btn-amber lp-btn-sm" onClick={() => setPage(user ? 'profile' : 'login')}>
              <span>{user ? 'My Studio' : 'Sign In'}</span>
              <ArrowRight size={13} />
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
          <div className="lp-mobile-drawer" role="dialog" aria-label="Templates mobile navigation">
            <a href="/" onClick={(e) => { e.preventDefault(); setMobileMenuOpen(false); setPage('home') }}>Studio Home</a>
            <a href="/arcade" onClick={(e) => { e.preventDefault(); setMobileMenuOpen(false); setPage('arcade') }}>Community Arcade</a>
            <a href="/templates" onClick={(e) => { e.preventDefault(); setMobileMenuOpen(false) }}>Starter Templates</a>
            <a href="/docs" onClick={(e) => { e.preventDefault(); setMobileMenuOpen(false); setPage('docs') }}>Documentation</a>
            <div className="lp-mobile-drawer-cta">
              <button
                type="button"
                className="lp-btn lp-btn-amber lp-btn-full"
                onClick={() => { setMobileMenuOpen(false); setPage(user ? 'profile' : 'login') }}
              >
                {user ? 'Open My Studio' : 'Sign In to Build'} <ArrowRight size={15} />
              </button>
            </div>
          </div>
        )}
      </header>

      <main className="tp-main">
        <section className="tp-hero">
          <div className="lp-hero-pill">
            <Sparkles size={12} />
            <span>Zero-Config Browser Runtimes</span>
          </div>
          <h1 className="ar-h1">
            Pick a starter engine.{' '}
            <span className="lp-hero-accent">Launch in one click.</span>
          </h1>
          <p className="ar-sub">
            Start from React + TypeScript compiled live via <code>esbuild-wasm</code>, 60 FPS Canvas 2D arcade loops,
            Three.js 3D scenes, Phaser 3 platformers, or WebGL2 GLSL shaders.
          </p>
        </section>

        {/* Category Filter Bar + Search */}
        <section className="ar-controls" aria-label="Filter starter templates">
          <div className="ar-genre-rail">
            {categories.map((cat) => (
              <button
                key={cat}
                type="button"
                className={`ar-genre-pill ${category === cat ? 'active' : ''}`}
                onClick={() => setCategory(cat)}
              >
                <span>{cat}</span>
                <span className="ar-genre-count tabular-count">
                  {cat === 'ALL' ? templates.length : (categoryCounts.get(cat) ?? 0)}
                </span>
              </button>
            ))}
          </div>

          <div className="pf-search-box tp-search-box">
            <Search size={13} />
            <input
              id="templates-search"
              name="templates-search"
              type="text"
              placeholder="Search stacks or engines…"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              aria-label="Search templates"
            />
            {searchQuery && (
              <button type="button" onClick={() => setSearchQuery('')} aria-label="Clear search">
                <X size={12} />
              </button>
            )}
          </div>
        </section>

        {/* Template Cards Grid */}
        {loading ? (
          <div className="ar-empty">
            <span className="key-spinner" />
            <p>Loading starter templates…</p>
          </div>
        ) : loadError ? (
          <div className="ar-empty">
            <h3>Could not load templates</h3>
            <p>{loadError}</p>
            <button type="button" className="lp-btn lp-btn-amber lp-btn-sm" onClick={loadTemplateCatalog}>
              Retry
            </button>
          </div>
        ) : filtered.length === 0 ? (
          <div className="ar-empty">
            <h3>No matching templates</h3>
            <p>Try clearing your search or switching back to ALL categories.</p>
          </div>
        ) : (
        <section className="tp-grid" aria-label="Starter Templates">
          {filtered.map((tpl) => (
            <article key={tpl.id} className="tp-card">
              <div className="tp-card-head">
                <span
                  className="tp-card-icon"
                  style={{ '--tpl-accent': tpl.accent || '#f59e42' } as React.CSSProperties}
                >
                  <Code2 size={18} />
                </span>
                <span className="tp-card-badge">{tpl.badge}</span>
              </div>

              <div className="tp-card-copy">
                <h2>{tpl.title}</h2>
                <p>{tpl.description}</p>
              </div>

              <div className="tp-stack-row">
                {tpl.stack.map((tech) => (
                  <span key={tech} className="tp-stack-chip">{tech}</span>
                ))}
              </div>

              <div className="tp-card-footer">
                <input
                  id={`tpl-name-${tpl.id}`}
                  name={`tpl-name-${tpl.id}`}
                  className="tp-name-input"
                  value={customTitles[tpl.id] || ''}
                  onChange={(e) => setCustomTitles((prev) => ({ ...prev, [tpl.id]: e.target.value }))}
                  placeholder="Optional project name…"
                  maxLength={58}
                  aria-label={`Custom project name for ${tpl.title}`}
                />
                <button
                  type="button"
                  className="lp-btn lp-btn-amber lp-btn-full"
                  disabled={creatingId !== null}
                  onClick={() => launch(tpl)}
                >
                  <Rocket size={15} />
                  <span>{creatingId === tpl.id ? 'Creating Workspace…' : 'Use Template'}</span>
                </button>
              </div>
            </article>
          ))}
        </section>
        )}
      </main>

      {/* Unified 3-Column Footer */}
      <footer className="lp-footer">
        <div className="lp-footer-inner">
          <div className="lp-footer-grid">
            <div className="lp-footer-brand">
              <a className="lp-brand" href="/" onClick={(e) => { e.preventDefault(); setPage('home') }}>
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
              <a href="/" onClick={(e) => { e.preventDefault(); setPage('home') }}>Studio Home</a>
              <a href="/arcade" onClick={(e) => { e.preventDefault(); setPage('arcade') }}>Community Arcade</a>
              <a href="/templates" onClick={(e) => { e.preventDefault(); window.scrollTo({ top: 0, behavior: 'smooth' }) }}>Starter Templates</a>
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
