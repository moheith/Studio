import { useEffect, useMemo, useRef, useState } from 'react'
import {
  ArrowLeft, ArrowUpRight, Check, Code2, Copy, ExternalLink, Flag, GitFork, Heart,
  Mail, Maximize2, MessageSquare, Monitor, Play, RotateCw, ShieldCheck, Trash2, Trophy, X,
} from 'lucide-react'
import {
  deleteGameComment, fetchGameComments, fetchGameScores, fetchPublicGameMeta,
  postGameComment, remixPublicGame, reportPublicGame, submitGameScore, toggleGameLike, trackGamePlay,
} from '../api'
import type { GameComment, GameScore, Page, PublicGameMeta, User } from '../types'

type PlayGamePageProps = {
  username: string
  slug: string
  user: User | null
  hasKey: boolean
  playOrigin: string
  setPage: (page: Page) => void
  onOpenKeyModal: () => void
  onOpenCreatorProfile: (username: string) => void
  onOpenRemixedProject: (project: Record<string, unknown>) => void
  notify: (msg: string) => void
}

export default function PlayGamePage({
  username,
  slug,
  user,
  hasKey,
  playOrigin,
  setPage,
  onOpenKeyModal,
  onOpenCreatorProfile,
  onOpenRemixedProject,
  notify,
}: PlayGamePageProps) {
  const [meta, setMeta] = useState<PublicGameMeta | null>(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  const [theater, setTheater] = useState(false)
  const [frameKey, setFrameKey] = useState(0)
  const [liked, setLiked] = useState(false)
  const [liking, setLiking] = useState(false)
  const [likesCount, setLikesCount] = useState(0)
  const [playsCount, setPlaysCount] = useState(0)
  const [comments, setComments] = useState<GameComment[]>([])
  const [scores, setScores] = useState<GameScore[]>([])
  const [activeTab, setActiveTab] = useState<'comments' | 'leaderboard'>('comments')
  const [commentDraft, setCommentDraft] = useState('')
  const [postingComment, setPostingComment] = useState(false)
  const [remixing, setRemixing] = useState(false)
  const [showEmbed, setShowEmbed] = useState(false)
  const [copiedEmbed, setCopiedEmbed] = useState(false)
  const [copiedLink, setCopiedLink] = useState(false)
  const [showReport, setShowReport] = useState(false)
  const [reportReason, setReportReason] = useState('phishing')
  const [reportDetails, setReportDetails] = useState('')
  const [reporting, setReporting] = useState(false)
  const frameWrapRef = useRef<HTMLDivElement>(null)
  const iframeRef = useRef<HTMLIFrameElement>(null)
  const trackedRef = useRef('')

  const resolvedPlayOrigin = useMemo(() => {
    const raw = (meta?.play_origin || playOrigin || '').replace(/\/$/, '')
    return raw || window.location.origin
  }, [meta?.play_origin, playOrigin])

  const iframeSrc = useMemo(() => {
    if (meta?.play_url) return meta.play_url
    return `${resolvedPlayOrigin}/${encodeURIComponent(username)}/${encodeURIComponent(slug)}/`
  }, [meta?.play_url, resolvedPlayOrigin, username, slug])

  useEffect(() => {
    let alive = true
    setLoading(true)
    setError('')
    Promise.all([
      fetchPublicGameMeta(username, slug),
      fetchGameComments(username, slug).catch(() => ({ comments: [] })),
      fetchGameScores(username, slug).catch(() => ({ scores: [] })),
    ])
      .then(([m, c, s]) => {
        if (!alive) return
        setMeta(m)
        setLiked(Boolean(m.user_liked))
        setLikesCount(m.likes_count || 0)
        setPlaysCount(m.plays || 0)
        setComments(c.comments || [])
        setScores(s.scores || [])
        document.title = `${m.title} by @${m.username} — Yulya Studio`
        const key = `${m.username}/${m.slug}`
        if (trackedRef.current !== key) {
          trackedRef.current = key
          trackGamePlay(m.username, m.slug).then((nextPlays) => {
            if (alive && nextPlays > 0) setPlaysCount(nextPlays)
          })
        }
      })
      .catch((err) => {
        if (!alive) return
        setError(err instanceof Error ? err.message : 'Project not found or private')
      })
      .finally(() => {
        if (alive) setLoading(false)
      })
    return () => { alive = false }
  }, [username, slug])

  // Listen strictly to verified PLAY_ORIGIN iframe for YulyaSDK.submitScore (throttled per player, rollback on network failure)
  const lastScoreSubmitRef = useRef<Map<string, { at: number; score: number }>>(new Map())
  useEffect(() => {
    lastScoreSubmitRef.current.clear()
  }, [username, slug])

  useEffect(() => {
    const onMessage = (event: MessageEvent) => {
      if (event.origin !== resolvedPlayOrigin) return
      const win = iframeRef.current?.contentWindow
      if (!win || event.source !== win) return
      const data = event.data
      if (!data || typeof data !== 'object') return
      if (data.type === 'yulya:submit-score' && typeof data.score === 'number' && Number.isFinite(data.score)) {
        const rawMeta = data.meta
        const metaPlayer =
          typeof rawMeta === 'string'
            ? rawMeta.trim().slice(0, 24)
            : rawMeta && typeof rawMeta === 'object'
              ? String((rawMeta as Record<string, unknown>).player_name || (rawMeta as Record<string, unknown>).playerName || '').trim().slice(0, 24)
              : ''
        const playerLabel = user?.username || metaPlayer || undefined
        const playerKey = (playerLabel || '__guest__').toLowerCase()
        const now = Date.now()
        const prev = lastScoreSubmitRef.current.get(playerKey)
        if (prev) {
          if (now - prev.at < 2000 && data.score <= prev.score) return
          if (user && data.score <= prev.score) return
        }
        const attempt = { at: now, score: data.score }
        lastScoreSubmitRef.current.set(playerKey, attempt)
        submitGameScore(username, slug, data.score, playerLabel)
          .then((res) => {
            if (res.entry) {
              if (res.saved !== false) {
                setScores((curr) => {
                  const entry = res.entry!
                  const next = [...curr.filter((r) => r.id !== entry.id), entry]
                  return next.sort((a, b) => b.score - a.score).slice(0, 20)
                })
                notify(`Score ${res.entry.score} posted to leaderboard!`)
              }
            }
          })
          .catch(() => {
            if (lastScoreSubmitRef.current.get(playerKey) === attempt) {
              if (prev) lastScoreSubmitRef.current.set(playerKey, prev)
              else lastScoreSubmitRef.current.delete(playerKey)
            }
          })
      }
    }
    window.addEventListener('message', onMessage)
    return () => window.removeEventListener('message', onMessage)
  }, [resolvedPlayOrigin, username, slug, user?.username])

  const handleLike = async () => {
    if (!user) {
      notify('Sign in to like projects')
      return
    }
    if (liking) return
    setLiking(true)
    try {
      const res = await toggleGameLike(username, slug)
      setLiked(res.liked)
      setLikesCount(res.likes_count)
    } catch (err) {
      notify(err instanceof Error ? err.message : 'Could not update like')
    } finally {
      setLiking(false)
    }
  }

  const handleComment = async (e: React.FormEvent) => {
    e.preventDefault()
    if (!user) {
      notify('Sign in to post a comment')
      return
    }
    if (!commentDraft.trim()) return
    setPostingComment(true)
    try {
      const res = await postGameComment(username, slug, commentDraft.trim())
      setComments((prev) => [res.comment, ...prev])
      setCommentDraft('')
    } catch (err) {
      notify(err instanceof Error ? err.message : 'Could not post comment')
    } finally {
      setPostingComment(false)
    }
  }

  const handleDeleteComment = async (commentId: string) => {
    try {
      await deleteGameComment(username, slug, commentId)
      setComments((prev) => prev.filter((c) => c.id !== commentId))
    } catch (err) {
      notify(err instanceof Error ? err.message : 'Could not delete comment')
    }
  }

  const handleRemix = async () => {
    if (!user) {
      notify('Sign in to remix this project into your Studio')
      setPage('login')
      return
    }
    if (!hasKey) {
      notify('Connect a Gemini, Claude, or OpenAI API key to remix projects')
      onOpenKeyModal()
      return
    }
    setRemixing(true)
    try {
      const res = await remixPublicGame(username, slug)
      notify('Remixed into your Studio workspace!')
      onOpenRemixedProject(res.project)
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Could not remix project'
      notify(msg)
      if (/api key|428|connect/i.test(msg)) onOpenKeyModal()
    } finally {
      setRemixing(false)
    }
  }

  const handleReport = async (e: React.FormEvent) => {
    e.preventDefault()
    setReporting(true)
    try {
      await reportPublicGame(username, slug, reportReason, reportDetails)
      notify('Report submitted. Thank you for helping keep Yulya Studio safe.')
      setShowReport(false)
      setReportDetails('')
    } catch (err) {
      notify(err instanceof Error ? err.message : 'Could not submit report')
    } finally {
      setReporting(false)
    }
  }

  const enterFullscreen = () => {
    const el = frameWrapRef.current as (HTMLDivElement & { webkitRequestFullscreen?: () => Promise<void> | void }) | null
    const req = el?.requestFullscreen || el?.webkitRequestFullscreen
    if (typeof req === 'function') {
      Promise.resolve(req.call(el)).catch(() => notify('Fullscreen unavailable'))
    } else {
      notify('Fullscreen is not supported on this browser')
    }
  }

  useEffect(() => {
    if (!showEmbed && !showReport) return
    const onEsc = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setShowEmbed(false)
        setShowReport(false)
      }
    }
    window.addEventListener('keydown', onEsc)
    return () => window.removeEventListener('keydown', onEsc)
  }, [showEmbed, showReport])

  const embedSrc = `${iframeSrc}${iframeSrc.includes('?') ? '&' : '?'}embed=1`
  const embedCode = `<iframe src="${embedSrc}" width="960" height="540" style="border:0;border-radius:12px;" sandbox="allow-scripts allow-same-origin allow-pointer-lock allow-forms" allowfullscreen></iframe>`

  if (loading) {
    return (
      <main className="pg-shell">
        <div className="pf-state-center">
          <span className="key-spinner" />
          <span>Booting isolated game sandbox…</span>
        </div>
      </main>
    )
  }

  if (error || !meta) {
    return (
      <main className="pg-shell">
        <div className="pf-state-center">
          <span className="pf-404">404</span>
          <h1>Project Unavailable</h1>
          <p>{error || 'This project is private or does not exist on Yulya Arcade.'}</p>
          <button type="button" className="lp-btn lp-btn-amber lp-btn-lg" onClick={() => setPage('arcade')}>
            <ArrowLeft size={15} /> Back to Arcade
          </button>
        </div>
      </main>
    )
  }

  return (
    <div className="pg-shell">
      {/* Unified Sticky Frosted Game Stage Topbar */}
      <header className="pg-topbar">
        <div className="pg-topbar-inner">
          <div className="pg-topbar-left">
            <button type="button" className="lp-btn lp-btn-ghost lp-btn-sm pg-back-btn" onClick={() => setPage('arcade')}>
              <ArrowLeft size={14} /> <span>Arcade</span>
            </button>
            <div className="pg-title-block">
              <div className="pg-title-row">
                <h1>{meta.title}</h1>
                <span className="ar-genre-badge">{meta.genre}</span>
              </div>
              <div className="pg-sub-row">
                <button
                  type="button"
                  className="pg-creator-link"
                  onClick={() => onOpenCreatorProfile(meta.username)}
                >
                  @{meta.username}
                </button>
                <span className="pg-dot">·</span>
                <span className="pg-sandbox-pill">
                  <ShieldCheck size={12} /> Isolated Sandbox
                </span>
              </div>
            </div>
          </div>

          <div className="pg-topbar-actions">
            <button
              type="button"
              className={`lp-btn lp-btn-sm ${liked ? 'lp-btn-amber' : 'lp-btn-ghost'}`}
              onClick={handleLike}
              disabled={liking}
              aria-label={liked ? 'Unlike project' : 'Like project'}
            >
              <Heart size={14} fill={liked ? 'currentColor' : 'none'} />
              <span className="tabular-count">{likesCount}</span>
            </button>
            {meta.allow_remix && (
              <button type="button" className="lp-btn lp-btn-amber lp-btn-sm" disabled={remixing} onClick={handleRemix}>
                <GitFork size={14} />
                <span>{remixing ? 'Remixing…' : 'Remix'}</span>
              </button>
            )}
            <button
              type="button"
              className="lp-btn lp-btn-ghost lp-btn-sm"
              onClick={() => {
                navigator.clipboard?.writeText(window.location.href).catch(() => {})
                setCopiedLink(true)
                notify('Share link copied!')
                window.setTimeout(() => setCopiedLink(false), 1400)
              }}
            >
              {copiedLink ? <Check size={14} /> : <Copy size={14} />}
              <span className="pg-hide-xs">Share</span>
            </button>
            <button type="button" className="lp-btn lp-btn-ghost lp-btn-sm" onClick={() => setShowEmbed(true)}>
              <Code2 size={14} />
              <span className="pg-hide-xs">Embed</span>
            </button>
            <button
              type="button"
              className="pf-icon-btn"
              onClick={() => setFrameKey((k) => k + 1)}
              title="Restart game"
              aria-label="Restart game"
            >
              <RotateCw size={14} />
            </button>
            <button
              type="button"
              className={`pf-icon-btn pg-hide-mobile ${theater ? 'is-on' : ''}`}
              onClick={() => setTheater((t) => !t)}
              title="Toggle Theater Mode"
              aria-label="Toggle Theater Mode"
            >
              <Monitor size={14} />
            </button>
            <button
              type="button"
              className="pf-icon-btn"
              onClick={enterFullscreen}
              title="Fullscreen"
              aria-label="Fullscreen"
            >
              <Maximize2 size={14} />
            </button>
            <button
              type="button"
              className="pf-icon-btn"
              onClick={() => setShowReport(true)}
              title="Report Abuse or Phishing"
              aria-label="Report project"
            >
              <Flag size={14} />
            </button>
          </div>
        </div>
      </header>

      <main className={`pg-main ${theater ? 'is-theater' : ''}`}>
        {/* Cinematic Game Stage */}
        <section className="pg-stage-wrap" aria-label="Playable Game Sandbox">
          <div ref={frameWrapRef} className={`pg-stage-frame ${theater ? 'is-theater' : ''}`}>
            <iframe
              key={frameKey}
              ref={iframeRef}
              title={`${meta.title} sandbox`}
              src={iframeSrc}
              sandbox="allow-scripts allow-same-origin allow-pointer-lock allow-forms"
              allow="fullscreen; gamepad"
              referrerPolicy="no-referrer"
              className="pg-iframe"
            />
          </div>
          <div className="pg-stage-bar">
            <span className="pg-stage-origin">
              <span className="lp-live-dot" />
              Running on isolated <code>{resolvedPlayOrigin.replace(/^https?:\/\//, '')}</code>
            </span>
            <div className="pg-stage-bar-right">
              <button type="button" className="pg-stage-mini-btn" onClick={() => setFrameKey((k) => k + 1)}>
                <RotateCw size={12} /> Restart
              </button>
              <button
                type="button"
                className="pg-stage-mini-btn"
                onClick={enterFullscreen}
              >
                <Maximize2 size={12} /> Fullscreen
              </button>
            </div>
          </div>
        </section>

        {/* Below-Stage Community & Project Info Grid */}
        <div className="pg-content-grid">
          <section className="pg-panel" aria-label="Comments and Leaderboard">
            <div className="pg-tabs-row" role="tablist">
              <button
                type="button"
                role="tab"
                aria-selected={activeTab === 'comments'}
                className={`pf-tab ${activeTab === 'comments' ? 'active' : ''}`}
                onClick={() => setActiveTab('comments')}
              >
                <MessageSquare size={14} />
                <span>Comments</span>
                <span className="pf-tab-count tabular-count">{comments.length}</span>
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={activeTab === 'leaderboard'}
                className={`pf-tab ${activeTab === 'leaderboard' ? 'active' : ''}`}
                onClick={() => setActiveTab('leaderboard')}
              >
                <Trophy size={14} />
                <span>Leaderboard</span>
                <span className="pf-tab-count tabular-count">{scores.length}</span>
              </button>
            </div>

            {activeTab === 'comments' ? (
              <div className="pg-comments-wrap">
                <form onSubmit={handleComment} className="pg-comment-form">
                  <input
                    id="play-comment-input"
                    name="comment"
                    value={commentDraft}
                    onChange={(e) => setCommentDraft(e.target.value)}
                    placeholder={user ? 'Leave feedback for the creator…' : 'Sign in to leave a comment…'}
                    maxLength={600}
                    aria-label="Write a comment"
                  />
                  <button
                    type="submit"
                    className="lp-btn lp-btn-amber lp-btn-sm"
                    disabled={postingComment || !commentDraft.trim()}
                  >
                    {postingComment ? 'Posting…' : 'Post'}
                  </button>
                </form>

                {comments.length === 0 ? (
                  <p className="pg-empty-note">No comments yet. Be the first player to share feedback!</p>
                ) : (
                  <div className="pg-comment-list">
                    {comments.map((c) => (
                      <div key={c.id} className="pg-comment-card">
                        <div className="pg-comment-head">
                          <span className="pg-comment-author">
                            {c.display_name} <small>@{c.username}</small>
                          </span>
                          <div className="pg-comment-meta">
                            <span>{new Date(c.created_at * 1000).toLocaleDateString()}</span>
                            {user && (user.id === c.user_id || user.username === meta.username) && (
                              <button
                                type="button"
                                className="pg-del-btn"
                                onClick={() => handleDeleteComment(c.id)}
                                title="Delete comment"
                                aria-label="Delete comment"
                              >
                                <Trash2 size={13} />
                              </button>
                            )}
                          </div>
                        </div>
                        <p className="pg-comment-body">{c.body}</p>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            ) : (
              <div className="pg-scores-wrap">
                {scores.length === 0 ? (
                  <p className="pg-empty-note">
                    No scores recorded yet. Creators can post live high scores using{' '}
                    <code>window.YulyaSDK.submitScore(score)</code>.
                  </p>
                ) : (
                  <div className="pg-score-list">
                    {scores.map((s, idx) => (
                      <div key={s.id} className={`pg-score-row ${idx < 3 ? `pg-rank-${idx + 1}` : ''}`}>
                        <span className="pg-score-player">
                          <span className="pg-rank-badge tabular-count">#{idx + 1}</span>
                          <span>{s.player}</span>
                        </span>
                        <strong className="pg-score-val tabular-count">{s.score.toLocaleString()}</strong>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            )}
          </section>

          <aside className="pg-sidebar" aria-label="About this game">
            <div className="pg-panel pg-about-card">
              <div className="pf-side-heading">About this Game</div>
              <p className="pg-about-desc">
                {meta.description || 'Interactive web experience built and published live in Yulya Studio.'}
              </p>

              <button
                type="button"
                className="pg-creator-card"
                onClick={() => onOpenCreatorProfile(meta.username)}
              >
                <span className="ar-creator-avatar">{(meta.username || 'Y')[0].toUpperCase()}</span>
                <div>
                  <strong>@{meta.username}</strong>
                  <small>View creator portfolio</small>
                </div>
                <ArrowUpRight size={14} className="pg-creator-arrow" />
              </button>

              <div className="pf-stats-grid tabular-count">
                <div className="pf-stat-tile">
                  <strong>{playsCount.toLocaleString()}</strong>
                  <span><Play size={10} fill="currentColor" /> Plays</span>
                </div>
                <div className="pf-stat-tile">
                  <strong>{likesCount.toLocaleString()}</strong>
                  <span><Heart size={10} /> Likes</span>
                </div>
              </div>

              <div className="pg-about-actions">
                {meta.allow_remix && (
                  <button
                    type="button"
                    className="lp-btn lp-btn-amber lp-btn-sm pf-side-full-btn"
                    disabled={remixing}
                    onClick={handleRemix}
                  >
                    <GitFork size={14} /> {remixing ? 'Remixing…' : 'Remix in Yulya Studio'}
                  </button>
                )}
                <a
                  href={iframeSrc}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="lp-btn lp-btn-ghost lp-btn-sm pf-side-full-btn"
                >
                  <ExternalLink size={14} /> Open Sandbox Tab
                </a>
              </div>
            </div>
          </aside>
        </div>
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

      {showEmbed && (
        <div
          className="modal-backdrop"
          role="dialog"
          aria-modal="true"
          aria-label="Embed on Your Website"
          onMouseDown={(e) => e.target === e.currentTarget && setShowEmbed(false)}
        >
          <div className="modal-card pg-modal-card">
            <button type="button" className="modal-close" onClick={() => setShowEmbed(false)} aria-label="Close embed modal">
              <X size={16} />
            </button>
            <div className="modal-icon"><Code2 size={18} /></div>
            <h2>Embed on Your Website</h2>
            <p>Drop this isolated sandbox iframe into any blog, portfolio, or itch page.</p>
            <textarea
              id="play-embed-code"
              name="embed-code"
              readOnly
              rows={4}
              value={embedCode}
              className="pg-embed-textarea"
              aria-label="Embed HTML code"
            />
            <button
              type="button"
              className="lp-btn lp-btn-amber lp-btn-full modal-submit"
              onClick={() => {
                navigator.clipboard?.writeText(embedCode).catch(() => {})
                setCopiedEmbed(true)
                notify('Embed snippet copied!')
                window.setTimeout(() => setCopiedEmbed(false), 1500)
              }}
            >
              {copiedEmbed ? <Check size={14} /> : <Copy size={14} />} <span>Copy Embed HTML</span>
            </button>
          </div>
        </div>
      )}

      {showReport && (
        <div
          className="modal-backdrop"
          role="dialog"
          aria-modal="true"
          aria-label="Report Project"
          onMouseDown={(e) => e.target === e.currentTarget && setShowReport(false)}
        >
          <div className="modal-card pg-modal-card">
            <button type="button" className="modal-close" onClick={() => setShowReport(false)} aria-label="Close report modal">
              <X size={16} />
            </button>
            <div className="modal-icon danger-icon"><Flag size={18} /></div>
            <h2>Report Project</h2>
            <p>Help keep Yulya Arcade safe for every player and creator.</p>
            <form onSubmit={handleReport} className="pg-report-form">
              <label>
                Reason
                <select
                  id="play-report-reason"
                  name="report-reason"
                  value={reportReason}
                  onChange={(e) => setReportReason(e.target.value)}
                  className="pf-sort-select pg-report-select"
                >
                  <option value="phishing">Phishing or fake login screen</option>
                  <option value="malware">Malicious redirect or script</option>
                  <option value="copyright">Copyright or trademark infringement</option>
                  <option value="harassment">Harassment or abusive content</option>
                  <option value="other">Other safety concern</option>
                </select>
              </label>
              <label>
                Details (optional)
                <textarea
                  id="play-report-details"
                  name="report-details"
                  rows={3}
                  value={reportDetails}
                  onChange={(e) => setReportDetails(e.target.value)}
                  placeholder="Share any context that helps our review…"
                  maxLength={500}
                  className="pro-bio-textarea"
                />
              </label>
              <button type="submit" className="lp-btn lp-btn-amber lp-btn-full" disabled={reporting}>
                {reporting ? 'Submitting…' : 'Submit Report'}
              </button>
            </form>
          </div>
        </div>
      )}
    </div>
  )
}
