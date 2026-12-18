import type { ReactNode } from 'react'
import { ArrowLeft } from 'lucide-react'

type AuthLayoutProps = {
  eyebrow: string
  title: string
  description: string
  onBack: () => void
  children: ReactNode
}

export default function AuthLayout({ eyebrow, title, description, onBack, children }: AuthLayoutProps) {
  return (
    <main className="auth-screen au-screen">
      <div className="au-glow" aria-hidden="true" />
      <button type="button" className="auth-back au-back" onClick={onBack}>
        <ArrowLeft size={15} /> <span>Back to Yulya Studio</span>
      </button>
      <section className="auth-card au-card" aria-labelledby="auth-title">
        <a className="lp-brand auth-brand" href="/" onClick={(event) => { event.preventDefault(); onBack() }}>
          <span className="lp-brand-mark">✳</span>
          <span>yulya<span className="lp-brand-light">studio</span></span>
        </a>
        <div className="auth-kicker au-kicker">{eyebrow}</div>
        <h1 id="auth-title">{title}</h1>
        <p>{description}</p>
        {children}
      </section>
    </main>
  )
}
