import { useEffect, useState } from 'react'
import {
  ArrowLeft, ArrowUpRight, Check, Gamepad2, Home, KeyRound, Laptop, Layers,
  Lock, LogOut, Mail, Menu, ShieldAlert, ShieldCheck, Trash2, X,
} from 'lucide-react'
import { changePassword, deleteAccount, fetchActiveSessions, logoutAllOtherSessions } from '../api'
import { formatConnectedProvidersList, getConnectedProviderIds } from '../lib/aiProviders'
import type { ActiveSession, Page, User } from '../types'

type SettingsPageProps = {
  user: User | null
  hasKey: boolean
  setPage: (page: Page) => void
  onOpenKeyModal: () => void
  onAccountDeleted: () => void
  notify: (msg: string) => void
}

export default function SettingsPage({ user, hasKey, setPage, onOpenKeyModal, onAccountDeleted, notify }: SettingsPageProps) {
  const [sessions, setSessions] = useState<ActiveSession[]>([])
  const [sessionsLoading, setSessionsLoading] = useState(true)
  const [sessionsError, setSessionsError] = useState<string | null>(null)
  const [curPw, setCurPw] = useState('')
  const [newPw, setNewPw] = useState('')
  const [revokeOthers, setRevokeOthers] = useState(true)
  const [savingPw, setSavingPw] = useState(false)
  const [revoking, setRevoking] = useState(false)
  const [deleteConfirm, setDeleteConfirm] = useState('')
  const [deleting, setDeleting] = useState(false)
  const [mobileMenuOpen, setMobileMenuOpen] = useState(false)

  useEffect(() => {
    if (!mobileMenuOpen) return
    const onEsc = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setMobileMenuOpen(false)
    }
    window.addEventListener('keydown', onEsc)
    return () => window.removeEventListener('keydown', onEsc)
  }, [mobileMenuOpen])

  useEffect(() => {
    if (!user) return
    let active = true
    setSessionsLoading(true)
    setSessionsError(null)
    fetchActiveSessions()
      .then((res) => { if (active) setSessions(res.sessions || []) })
      .catch((err) => { if (active) setSessionsError(err instanceof Error ? err.message : 'Could not load active sessions') })
      .finally(() => { if (active) setSessionsLoading(false) })
    return () => { active = false }
  }, [user])

  if (!user) {
    return (
      <main className="st-shell">
        <div className="pf-state-center">
          <div className="ar-empty-icon"><Lock size={26} /></div>
          <h1>Sign in required</h1>
          <p>Sign in to manage your Gemini, Claude &amp; OpenAI BYOK encryption, active devices, and account security.</p>
          <button type="button" className="lp-btn lp-btn-amber lp-btn-lg" onClick={() => setPage('login')}>
            Sign In
          </button>
        </div>
      </main>
    )
  }

  const isGoogle = user.auth_provider === 'google'

  const handlePasswordChange = async (e: React.FormEvent) => {
    e.preventDefault()
    if (newPw.length < 10) {
      notify('New password must be at least 10 characters')
      return
    }
    setSavingPw(true)
    try {
      const res = await changePassword(curPw, newPw, revokeOthers)
      notify(res.message || 'Password updated!')
      setCurPw('')
      setNewPw('')
      const refreshed = await fetchActiveSessions().catch(() => ({ sessions }))
      setSessions(refreshed.sessions || [])
    } catch (err) {
      notify(err instanceof Error ? err.message : 'Could not change password')
    } finally {
      setSavingPw(false)
    }
  }

  const handleLogoutOthers = async () => {
    setRevoking(true)
    try {
      const res = await logoutAllOtherSessions()
      notify(`Signed out ${res.revoked} other session(s)`)
      const refreshed = await fetchActiveSessions().catch(() => ({ sessions: [] }))
      setSessions(refreshed.sessions || [])
    } catch (err) {
      notify(err instanceof Error ? err.message : 'Could not revoke sessions')
    } finally {
      setRevoking(false)
    }
  }

  const handleDeleteAccount = async (e: React.FormEvent) => {
    e.preventDefault()
    setDeleting(true)
    try {
      await deleteAccount(isGoogle ? { confirm_username: deleteConfirm } : { password: deleteConfirm })
      notify('Your account and all associated projects have been permanently deleted.')
      onAccountDeleted()
    } catch (err) {
      notify(err instanceof Error ? err.message : 'Could not delete account')
    } finally {
      setDeleting(false)
    }
  }

  return (
    <div className="st-shell">
      <header className="pf-topbar">
        <div className="pf-topbar-inner">
          <div className="pf-topbar-left">
            <button type="button" className="lp-brand ar-brand-btn" onClick={() => setPage('home')}>
              <span className="lp-brand-mark">✳</span>
              <span>yulya<span className="lp-brand-light">security</span></span>
            </button>

            <nav className="pf-nav" aria-label="Account navigation">
              <button type="button" className="ar-nav-link" onClick={() => setPage('profile')}>
                <ArrowLeft size={14} /><span>Profile</span>
              </button>
              <button type="button" className="ar-nav-link" onClick={() => setPage('home')}>
                <Home size={14} /><span>Home</span>
              </button>
              <button type="button" className="ar-nav-link" onClick={() => setPage('arcade')}>
                <Gamepad2 size={14} /><span>Arcade</span>
              </button>
              <button type="button" className="ar-nav-link" onClick={() => setPage('templates')}>
                <Layers size={14} /><span>Templates</span>
              </button>
            </nav>
          </div>

          <div className="pf-topbar-right">
            <button type="button" className="lp-btn lp-btn-ghost lp-btn-sm" onClick={() => setPage('profile')}>
              <ArrowLeft size={14} /> <span>Back to Profile</span>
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
          <div className="lp-mobile-drawer" role="dialog" aria-label="Settings mobile navigation">
            <a href="/profile" onClick={(e) => { e.preventDefault(); setMobileMenuOpen(false); setPage('profile') }}>Creator Profile</a>
            <a href="/" onClick={(e) => { e.preventDefault(); setMobileMenuOpen(false); setPage('home') }}>Studio Home</a>
            <a href="/arcade" onClick={(e) => { e.preventDefault(); setMobileMenuOpen(false); setPage('arcade') }}>Community Arcade</a>
            <a href="/templates" onClick={(e) => { e.preventDefault(); setMobileMenuOpen(false); setPage('templates') }}>Starter Templates</a>
          </div>
        )}
      </header>

      <main className="st-main">
        <div className="st-intro">
          <div className="lp-hero-pill">
            <ShieldCheck size={12} />
            <span>Account &amp; Security</span>
          </div>
          <h1 className="ar-h1">Keep your studio secure.</h1>
          <p className="ar-sub">
            Manage your encrypted AI provider keys (Google Gemini, Anthropic Claude &amp; OpenAI), password credentials, active browser sessions, and GDPR data controls.
          </p>
        </div>

        {/* BYOK AI Provider Keys */}
        <section className="st-card">
          <div className="st-card-row">
            <div>
              <h2 className="st-card-title">
                <span className="st-icon st-icon-amber"><KeyRound size={16} /></span>
                <span>AI Provider Keys — Gemini, Claude &amp; OpenAI (AES-256-GCM Encrypted)</span>
              </h2>
              <p className="st-card-desc">
                {(() => {
                  const ids = getConnectedProviderIds(user?.connected_providers)
                  if (ids.length >= 2) {
                    return `${formatConnectedProvidersList(user?.connected_providers)} connected (${ids.length} providers)! Cross-AI delegation, shared image/audio/web-search tools, and multi-provider Waterfall failover are active.`
                  }
                  if (ids.length === 1) {
                    return `${formatConnectedProvidersList(user?.connected_providers)} connected and encrypted with AES-256-GCM. Optionally connect additional providers (Gemini, Claude, or OpenAI) anytime for cross-AI teamwork and failover.`
                  }
                  return hasKey
                    ? 'AI provider key connected and encrypted with AES-256-GCM.'
                    : 'No AI provider key connected yet. Bring Google Gemini, Anthropic Claude, OpenAI, or any combination!'
                })()}
              </p>
            </div>
            <button type="button" className="lp-btn lp-btn-amber lp-btn-sm" onClick={onOpenKeyModal}>
              {hasKey ? 'Manage Keys' : 'Connect AI Key'}
            </button>
          </div>
        </section>

        {/* Password Security */}
        <section className="st-card">
          <h2 className="st-card-title">
            <span className="st-icon st-icon-sky"><Lock size={16} /></span>
            <span>Password &amp; Sign-In</span>
          </h2>
          {isGoogle ? (
            <p className="st-card-desc">
              Your account signs in with Google OAuth. Manage your password and 2FA directly inside your Google Account security settings.
            </p>
          ) : (
            <form onSubmit={handlePasswordChange} className="st-pw-form">
              <input
                id="settings-current-password"
                name="current-password"
                type="password"
                autoComplete="current-password"
                value={curPw}
                onChange={(e) => setCurPw(e.target.value)}
                placeholder="Current password"
                aria-label="Current password"
                required
                className="st-input"
              />
              <input
                id="settings-new-password"
                name="new-password"
                type="password"
                autoComplete="new-password"
                value={newPw}
                onChange={(e) => setNewPw(e.target.value)}
                placeholder="New password (min 10 characters)"
                aria-label="New password"
                minLength={10}
                required
                className="st-input"
              />
              <label className="st-check-row">
                <input id="settings-revoke-others" name="revoke-others" type="checkbox" checked={revokeOthers} onChange={(e) => setRevokeOthers(e.target.checked)} />
                <span>Sign out all other active devices after updating password</span>
              </label>
              <button type="submit" className="lp-btn lp-btn-amber lp-btn-sm" disabled={savingPw} style={{ alignSelf: 'flex-start' }}>
                <Check size={14} /> {savingPw ? 'Updating…' : 'Update Password'}
              </button>
            </form>
          )}
        </section>

        {/* Active Sessions */}
        <section className="st-card">
          <div className="st-card-row st-sessions-head">
            <h2 className="st-card-title">
              <span className="st-icon st-icon-emerald"><Laptop size={16} /></span>
              <span>Active Sessions ({sessions.length})</span>
            </h2>
            <button
              type="button"
              className="lp-btn lp-btn-ghost lp-btn-sm"
              disabled={revoking || sessions.length <= 1}
              onClick={handleLogoutOthers}
            >
              <LogOut size={14} /> {revoking ? 'Signing out…' : 'Sign Out Other Devices'}
            </button>
          </div>
          <div className="st-session-list">
            {sessionsLoading ? (
              <div className="st-session-meta">Loading active sessions…</div>
            ) : sessionsError ? (
              <div className="st-session-meta" role="alert">{sessionsError}</div>
            ) : sessions.length === 0 ? (
              <div className="st-session-meta">No active sessions reported.</div>
            ) : sessions.map((s) => (
              <div key={s.id} className={`st-session-item ${s.current ? 'is-current' : ''}`}>
                <div className="st-session-info">
                  <div className="st-session-ua">{s.user_agent || 'Browser session'}</div>
                  <div className="st-session-meta">
                    {s.ip_hint ? `IP ${s.ip_hint} · ` : ''}Started {s.created_at ? new Date(s.created_at * 1000).toLocaleString() : 'recently'}
                  </div>
                </div>
                {s.current && <span className="pf-key-pill is-on">Current</span>}
              </div>
            ))}
          </div>
        </section>

        {/* GDPR Permanent Account Deletion */}
        <section className="st-card st-danger-card">
          <h2 className="st-card-title st-danger-title">
            <ShieldAlert size={17} />
            <span>Danger Zone — Delete Account (GDPR Art. 17)</span>
          </h2>
          <p className="st-danger-desc">
            Permanently deletes your account, encrypted AI provider keys (Gemini, Claude &amp; OpenAI), all projects, files, AI conversations, comments, and sessions. This cannot be undone.
          </p>
          <form onSubmit={handleDeleteAccount} className="st-delete-form">
            <input
              id="settings-delete-confirm"
              name="delete-confirm"
              type={isGoogle ? 'text' : 'password'}
              autoComplete={isGoogle ? 'username' : 'current-password'}
              value={deleteConfirm}
              onChange={(e) => setDeleteConfirm(e.target.value)}
              placeholder={isGoogle ? `Type "${user.username || user.email}" to confirm` : 'Enter current password to confirm'}
              aria-label={isGoogle ? 'Confirm username or email to delete account' : 'Current password to confirm account deletion'}
              required
              className="st-input st-input-danger"
            />
            <button type="submit" className="st-danger-btn" disabled={deleting || !deleteConfirm.trim()}>
              <Trash2 size={14} /> {deleting ? 'Deleting…' : 'Delete Permanently'}
            </button>
          </form>
        </section>
      </main>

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
    </div>
  )
}
