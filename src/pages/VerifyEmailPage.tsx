import { useState } from 'react'
import type { FormEvent } from 'react'
import { ArrowRight } from 'lucide-react'
import AuthLayout from '../components/AuthLayout'
import { api } from '../api'
import type { User } from '../types'

type VerifyEmailPageProps = {
  email: string
  onBack: () => void
  onLogin: (user: User, csrf: string) => void
  notify: (message: string) => void
}

export default function VerifyEmailPage({ email, onBack, onLogin, notify }: VerifyEmailPageProps) {
  const [targetEmail, setTargetEmail] = useState(email)
  const [code, setCode] = useState('')
  const [busy, setBusy] = useState(false)

  const effectiveEmail = (email || targetEmail).trim().toLowerCase()

  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    if (!effectiveEmail) {
      notify('Please enter the email address you registered with')
      return
    }
    setBusy(true)
    try {
      const result = await api<{ user: User; csrf_token: string }>('/api/auth/verify-email', {
        method: 'POST', body: JSON.stringify({ email: effectiveEmail, code }),
      })
      onLogin(result.user, result.csrf_token)
    } catch (error) {
      notify(error instanceof Error ? error.message : 'Could not verify your email')
    } finally {
      setBusy(false)
    }
  }

  return <AuthLayout eyebrow="ONE QUICK CHECK" title="Check your email." description={effectiveEmail ? `Enter the six-digit verification code sent to ${effectiveEmail}.` : 'Enter your email address and the six-digit verification code we sent you.'} onBack={onBack}>
    <form className="auth-form" onSubmit={submit}>
      {!email && (
        <label>Email address<input id="verify-email-address" name="email" required type="email" autoComplete="email" value={targetEmail} onChange={(event) => setTargetEmail(event.target.value)} placeholder="you@example.com" /></label>
      )}
      <label>Verification code<input id="verify-email-code" name="code" required inputMode="numeric" pattern="[0-9]{6}" maxLength={6} autoComplete="one-time-code" value={code} onChange={(event) => setCode(event.target.value.replace(/\D/g, ''))} placeholder="000000" /></label>
      <button className="lp-btn lp-btn-amber lp-btn-full auth-submit" disabled={busy}>{busy ? 'Verifying…' : 'Verify email'} <ArrowRight size={15} /></button>
      <p className="auth-switch">Wrong email? <button type="button" onClick={onBack}>Go back</button></p>
    </form>
  </AuthLayout>
}
