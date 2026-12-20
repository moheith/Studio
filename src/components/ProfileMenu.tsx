import { useState, useRef, useEffect } from 'react'
import {
  User as UserIcon, LogIn, UserPlus, LogOut, Settings, Layers,
  Sparkles, Gamepad2, ArrowRight, Code2, BookOpen, Scale, Shield
} from 'lucide-react'
import GoogleSignInButton from './GoogleSignInButton'
import type { User, Page } from '../types'

interface ProfileMenuProps {
  user: User | null
  setPage: (page: Page) => void
  onLogout: () => void
  onOpenStudio?: () => void
  onLogin?: (user: User, csrf: string, needsUsername?: boolean) => void
  notify?: (msg: string) => void
}

export default function ProfileMenu({
  user,
  setPage,
  onLogout,
  onOpenStudio,
  onLogin,
  notify
}: ProfileMenuProps) {
  const [isOpen, setIsOpen] = useState(false)
  const [avatarFailed, setAvatarFailed] = useState(false)
  const menuRef = useRef<HTMLDivElement | null>(null)

  useEffect(() => {
    setAvatarFailed(false)
  }, [user?.avatar])

  const safeHandle = (user?.username || '').trim()
  const displayLabel = safeHandle ? `@${safeHandle}` : (user?.display_name || user?.email || 'Account')
  const avatarInitial = (safeHandle || user?.display_name || user?.email || 'Y')[0]?.toUpperCase() || 'Y'

  // Close when clicking outside
  useEffect(() => {
    const handleClickOutside = (e: MouseEvent) => {
      if (menuRef.current && !menuRef.current.contains(e.target as Node)) {
        setIsOpen(false)
      }
    }

    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setIsOpen(false)
    }

    if (isOpen) {
      document.addEventListener('mousedown', handleClickOutside)
      document.addEventListener('keydown', handleKeyDown)
    }

    return () => {
      document.removeEventListener('mousedown', handleClickOutside)
      document.removeEventListener('keydown', handleKeyDown)
    }
  }, [isOpen])

  const navigateTo = (page: Page) => {
    setIsOpen(false)
    setPage(page)
  }

  return (
    <div className="profile-menu-container" ref={menuRef}>
      {/* 1. The Circular Profile Trigger Button */}
      {user ? (
        <button
          type="button"
          className={`profile-round-avatar ${isOpen ? 'active-ring' : ''}`}
          onClick={() => setIsOpen(!isOpen)}
          aria-expanded={isOpen}
          aria-haspopup="dialog"
          aria-label={`Open profile menu for ${displayLabel}`}
          title={`${displayLabel} (Click to open profile)`}
        >
          {user.avatar && !avatarFailed ? (
            <img
              src={user.avatar}
              alt={displayLabel}
              className="avatar-img-circle"
              referrerPolicy="no-referrer"
              onError={() => setAvatarFailed(true)}
            />
          ) : (
            <span className="avatar-text-circle">
              {avatarInitial}
            </span>
          )}
          <span className="avatar-online-dot" />
        </button>
      ) : (
        <button
          type="button"
          className={`profile-round-guest ${isOpen ? 'active-ring' : ''}`}
          onClick={() => setIsOpen(!isOpen)}
          aria-expanded={isOpen}
          aria-haspopup="dialog"
          aria-label="Account menu"
          title="Sign in or create account"
        >
          <UserIcon size={17} className="guest-icon" />
        </button>
      )}

      {/* 2. Zoom-in Profile Popover Menu */}
      {isOpen && (
        <div className="profile-popover-menu animate-zoom-in" role="dialog" aria-modal="true" aria-label="Account menu">
          {user ? (
            /* --- LOGGED IN VIEW --- */
            <div className="popover-logged-in">
              <button
                type="button"
                className="popover-user-card"
                onClick={() => navigateTo(safeHandle ? 'profile' : 'setup-profile')}
                style={{ width: '100%', textAlign: 'left', border: 'none' }}
              >
                <div className="popover-avatar-large">
                  {user.avatar && !avatarFailed ? (
                    <img
                      src={user.avatar}
                      alt={displayLabel}
                      referrerPolicy="no-referrer"
                      onError={() => setAvatarFailed(true)}
                    />
                  ) : (
                    <span>{avatarInitial}</span>
                  )}
                </div>
                <div className="popover-user-meta">
                  <span className="popover-username">{safeHandle ? `@${safeHandle}` : 'Finish Setup'}</span>
                  <span className="popover-email">{user.email}</span>
                  <span className="popover-badge">{safeHandle ? 'CREATOR' : 'SETUP REQUIRED'}</span>
                </div>
              </button>

              <div className="popover-divider" />

              <div className="popover-actions-list">
                <button className="popover-item" onClick={() => navigateTo('profile')}>
                  <UserIcon size={15} className="text-lilac" />
                  <span>My Profile & Projects</span>
                  <ArrowRight size={13} className="item-arrow" />
                </button>

                <button
                  className="popover-item"
                  onClick={() => {
                    setIsOpen(false)
                    if (onOpenStudio) onOpenStudio()
                    else setPage('studio')
                  }}
                >
                  <Code2 size={15} className="text-mint" />
                  <span>Open Studio IDE</span>
                  <ArrowRight size={13} className="item-arrow" />
                </button>

                <button className="popover-item" onClick={() => navigateTo('arcade')}>
                  <Gamepad2 size={15} className="text-peach" />
                  <span>Yulya Arcade</span>
                  <ArrowRight size={13} className="item-arrow" />
                </button>

                <button className="popover-item" onClick={() => navigateTo('templates')}>
                  <Layers size={15} className="text-lilac" />
                  <span>Starter Templates</span>
                  <ArrowRight size={13} className="item-arrow" />
                </button>

                <button className="popover-item" onClick={() => navigateTo('settings')}>
                  <Settings size={15} className="text-mint" />
                  <span>Account &amp; Security</span>
                  <ArrowRight size={13} className="item-arrow" />
                </button>

                <button className="popover-item" onClick={() => navigateTo('docs')}>
                  <BookOpen size={15} className="text-cyan" />
                  <span>Documentation & Guides</span>
                  <ArrowRight size={13} className="item-arrow" />
                </button>

                <button className="popover-item" onClick={() => navigateTo('terms')}>
                  <Scale size={15} className="text-peach" />
                  <span>Terms of Service</span>
                  <ArrowRight size={13} className="item-arrow" />
                </button>

                <button className="popover-item" onClick={() => navigateTo('privacy')}>
                  <Shield size={15} className="text-mint" />
                  <span>Privacy Policy</span>
                  <ArrowRight size={13} className="item-arrow" />
                </button>
              </div>

              <div className="popover-divider" />

              <button
                className="popover-item popover-logout"
                onClick={() => {
                  setIsOpen(false)
                  onLogout()
                }}
              >
                <LogOut size={15} />
                <span>Log Out</span>
              </button>
            </div>
          ) : (
            /* --- NOT LOGGED IN VIEW --- */
            <div className="popover-guest">
              <div className="guest-header">
                <div className="guest-header-icon">
                  <Sparkles size={18} />
                </div>
                <h4>Welcome to Yulya</h4>
                <p>Sign in to create, save, and publish your browser games.</p>
              </div>

              <div className="guest-actions">
                <button
                  className="button button-primary guest-btn"
                  onClick={() => navigateTo('login')}
                >
                  <LogIn size={15} />
                  <span>Log In</span>
                </button>

                <button
                  className="button button-outline guest-btn"
                  onClick={() => navigateTo('register')}
                >
                  <UserPlus size={15} />
                  <span>Create Account</span>
                </button>
              </div>

              <button className="popover-item docs-guest-link" onClick={() => navigateTo('docs')}>
                <BookOpen size={15} className="text-cyan" />
                <span>Documentation & Guides</span>
                <ArrowRight size={13} className="item-arrow" />
              </button>

              {onLogin && (
                <div className="popover-google-btn-wrap">
                  <GoogleSignInButton
                    text="continue"
                    width={258}
                    onLogin={(u, csrf, needsUsername) => {
                      setIsOpen(false)
                      onLogin(u, csrf, needsUsername)
                    }}
                    notify={notify || (() => {})}
                  />
                </div>
              )}

              <div className="popover-divider" />

              <button
                className="popover-item quiet-link"
                onClick={() => navigateTo('arcade')}
              >
                <Gamepad2 size={14} className="text-mint" />
                <span>Play games as guest in Arcade</span>
                <ArrowRight size={12} className="item-arrow" />
              </button>

              <div className="popover-legal-row">
                <button type="button" onClick={() => navigateTo('terms')}>Terms of Service</button>
                <span>&bull;</span>
                <button type="button" onClick={() => navigateTo('privacy')}>Privacy Policy</button>
              </div>
            </div>
          )}
        </div>
      )}
    </div>
  )
}
