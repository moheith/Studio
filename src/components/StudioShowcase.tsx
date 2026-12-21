import { useEffect, useRef, useState } from 'react'
import {
  ArrowRight, Code2, Play, RotateCcw, Sliders, Volume2, VolumeX, Zap, Trophy,
} from 'lucide-react'

type GameTheme = 'sunset' | 'alpine' | 'midnight'

interface ThemePalette {
  label: string
  skyTop: string
  skyBottom: string
  sun: string
  hillBack: string
  hillMid: string
  groundTop: string
  groundFill: string
  hero: string
  heroAccent: string
  coin: string
  hazard: string
  particle: string
}

const THEMES: Record<GameTheme, ThemePalette> = {
  sunset: {
    label: 'Sunset',
    skyTop: '#161b33',
    skyBottom: '#d97745',
    sun: '#ffe0a3',
    hillBack: '#392a4d',
    hillMid: '#26213b',
    groundTop: '#f59e42',
    groundFill: '#141724',
    hero: '#fff7eb',
    heroAccent: '#f97316',
    coin: '#ffd166',
    hazard: '#ef4444',
    particle: '#ffbe6b',
  },
  alpine: {
    label: 'Alpine',
    skyTop: '#164e7a',
    skyBottom: '#7dd3fc',
    sun: '#fffbeb',
    hillBack: '#2d6a88',
    hillMid: '#1f4e5f',
    groundTop: '#34d399',
    groundFill: '#122633',
    hero: '#ffffff',
    heroAccent: '#0ea5e9',
    coin: '#fbbf24',
    hazard: '#f43f5e',
    particle: '#6ee7b7',
  },
  midnight: {
    label: 'Midnight',
    skyTop: '#070b18',
    skyBottom: '#1c2541',
    sun: '#93c5fd',
    hillBack: '#151d38',
    hillMid: '#10162b',
    groundTop: '#38bdf8',
    groundFill: '#090d1a',
    hero: '#f8fafc',
    heroAccent: '#38bdf8',
    coin: '#facc15',
    hazard: '#fb7185',
    particle: '#7dd3fc',
  },
}

interface StudioShowcaseProps {
  onLaunchStudio?: () => void
}

export default function StudioShowcase({ onLaunchStudio }: StudioShowcaseProps) {
  const canvasRef = useRef<HTMLCanvasElement | null>(null)
  const [gravity, setGravity] = useState(0.52)
  const [speed, setSpeed] = useState(5.4)
  const [jumpPower, setJumpPower] = useState(9.6)
  const [theme, setTheme] = useState<GameTheme>('sunset')
  const [mode, setMode] = useState<'demo' | 'playing' | 'gameover'>('demo')
  const [score, setScore] = useState(0)
  const [combo, setCombo] = useState(1)
  const [bestScore, setBestScore] = useState<number>(() => {
    try { return Number(localStorage.getItem('yulya:skydash-best') || 0) } catch { return 0 }
  })
  const [soundOn, setSoundOn] = useState(false)

  const configRef = useRef({ gravity, speed, jumpPower, theme, soundOn })
  configRef.current = { gravity, speed, jumpPower, theme, soundOn }
  const modeRef = useRef(mode)
  modeRef.current = mode

  const audioCtxRef = useRef<AudioContext | null>(null)
  const controlsRef = useRef<{
    jump: () => void
    dash: () => void
    startPlay: () => void
  }>({ jump: () => {}, dash: () => {}, startPlay: () => {} })

  const playTone = (freq: number, dur = 0.09, type: OscillatorType = 'triangle', gainVal = 0.08) => {
    if (!configRef.current.soundOn) return
    try {
      const AudioCtx = window.AudioContext || (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext
      if (!AudioCtx) return
      if (!audioCtxRef.current) audioCtxRef.current = new AudioCtx()
      const ctx = audioCtxRef.current
      if (ctx.state === 'suspended') void ctx.resume()
      const osc = ctx.createOscillator()
      const gain = ctx.createGain()
      osc.type = type
      osc.frequency.setValueAtTime(freq, ctx.currentTime)
      osc.frequency.exponentialRampToValueAtTime(freq * 1.35, ctx.currentTime + dur)
      gain.gain.setValueAtTime(gainVal, ctx.currentTime)
      gain.gain.exponentialRampToValueAtTime(0.001, ctx.currentTime + dur)
      osc.connect(gain)
      gain.connect(ctx.destination)
      osc.start()
      osc.stop(ctx.currentTime + dur)
    } catch { /* ignore audio errors */ }
  }

  useEffect(() => {
    const canvas = canvasRef.current
    if (!canvas) return
    const ctx = canvas.getContext('2d')
    if (!ctx) return

    const W = 580
    const H = 310
    const GROUND_Y = 258
    const dpr = Math.min(window.devicePixelRatio || 1, 2)
    canvas.width = W * dpr
    canvas.height = H * dpr
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0)

    const player = {
      x: 108,
      y: GROUND_Y - 26,
      vy: 0,
      jumpsLeft: 2,
      dashTimer: 0,
      dashCooldown: 0,
      squash: 1,
      rot: 0,
    }

    let scroll = 0
    let runScore = 0
    let runCombo = 1
    let comboTimer = 0
    let shake = 0
    let spawnTimer = 0
    let coinTimer = 0
    let animId = 0
    let lastTime = performance.now()
    let isVisible = true

    const coins: Array<{ x: number; y: number; r: number; phase: number; collected: boolean }> = []
    const hazards: Array<{ x: number; y: number; w: number; h: number; smashed: boolean }> = []
    const particles: Array<{ x: number; y: number; vx: number; vy: number; life: number; color: string; size: number }> = []
    const popups: Array<{ x: number; y: number; text: string; life: number; color: string }> = []
    const ghosts: Array<{ x: number; y: number; life: number }> = []

    const spawnBurst = (x: number, y: number, color: string, count = 12) => {
      for (let i = 0; i < count; i++) {
        const a = (i / count) * Math.PI * 2 + Math.random() * 0.4
        const sp = 1.5 + Math.random() * 3.8
        particles.push({
          x,
          y,
          vx: Math.cos(a) * sp,
          vy: Math.sin(a) * sp - 1.1,
          life: 1,
          color,
          size: 2.2 + Math.random() * 2.8,
        })
      }
    }

    const resetRun = (nextMode: 'demo' | 'playing') => {
      player.y = GROUND_Y - 26
      player.vy = 0
      player.jumpsLeft = 2
      player.dashTimer = 0
      player.dashCooldown = 0
      player.squash = 1
      coins.length = 0
      hazards.length = 0
      particles.length = 0
      popups.length = 0
      ghosts.length = 0
      runScore = 0
      runCombo = 1
      comboTimer = 0
      shake = 0
      spawnTimer = 0.7
      coinTimer = 0.3
      setScore(0)
      setCombo(1)
      modeRef.current = nextMode
      setMode(nextMode)
    }

    const doJump = () => {
      if (modeRef.current !== 'playing') {
        resetRun('playing')
      }
      if (player.jumpsLeft > 0) {
        player.vy = -configRef.current.jumpPower * (player.jumpsLeft === 2 ? 1 : 0.88)
        player.jumpsLeft -= 1
        player.squash = 1.32
        spawnBurst(player.x - 4, player.y + 14, THEMES[configRef.current.theme].particle, 8)
        playTone(player.jumpsLeft === 1 ? 390 : 540, 0.09, 'triangle', 0.08)
      }
    }

    const doDash = () => {
      if (modeRef.current !== 'playing') {
        resetRun('playing')
      }
      if (player.dashCooldown <= 0) {
        player.dashTimer = 0.24
        player.dashCooldown = 0.85
        player.vy = Math.min(player.vy, 0.6)
        shake = Math.max(shake, 4.5)
        spawnBurst(player.x - 10, player.y, THEMES[configRef.current.theme].heroAccent, 14)
        playTone(680, 0.12, 'sawtooth', 0.06)
      }
    }

    controlsRef.current = {
      jump: doJump,
      dash: doDash,
      startPlay: () => resetRun('playing'),
    }

    const onKeyDown = (e: KeyboardEvent) => {
      const tag = (e.target as HTMLElement | null)?.tagName
      if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return
      if (modeRef.current !== 'playing') return
      if (e.code === 'Space' || e.code === 'ArrowUp' || e.code === 'KeyW') {
        e.preventDefault()
        doJump()
      } else if (e.code === 'ShiftLeft' || e.code === 'ShiftRight' || e.code === 'ArrowRight' || e.code === 'KeyD') {
        e.preventDefault()
        doDash()
      }
    }
    window.addEventListener('keydown', onKeyDown)

    const interObs = new IntersectionObserver(
      (entries) => { isVisible = entries[0]?.isIntersecting ?? true },
      { threshold: 0.05 }
    )
    interObs.observe(canvas)

    const tick = (now: number) => {
      animId = requestAnimationFrame(tick)
      if (!isVisible || document.hidden) {
        lastTime = now
        return
      }
      const dt = Math.min(0.035, Math.max(0.004, (now - lastTime) / 1000))
      const step = dt * 60
      lastTime = now

      const cfg = configRef.current
      const pal = THEMES[cfg.theme]
      const activeMode = modeRef.current
      const isLive = activeMode === 'playing' || activeMode === 'demo'

      if (isLive) {
        const dashBoost = player.dashTimer > 0 ? 1.85 : 1.0
        const vx = cfg.speed * dashBoost * step
        scroll += vx

        // Spawn coins in graceful arcs
        coinTimer -= dt
        if (coinTimer <= 0) {
          coinTimer = 0.7 + Math.random() * 0.65
          const baseY = GROUND_Y - 58 - Math.random() * 105
          const count = 3 + Math.floor(Math.random() * 2)
          for (let i = 0; i < count; i++) {
            coins.push({
              x: W + 24 + i * 32,
              y: baseY - Math.sin((i / (count - 1)) * Math.PI) * 26,
              r: 8.5,
              phase: i * 0.6,
              collected: false,
            })
          }
        }

        // Spawn obsidian hazard spires
        spawnTimer -= dt
        if (spawnTimer <= 0) {
          spawnTimer = Math.max(0.75, 1.85 - cfg.speed * 0.09) + Math.random() * 0.6
          const h = 30 + Math.random() * 28
          hazards.push({
            x: W + 36,
            y: GROUND_Y - h,
            w: 22,
            h,
            smashed: false,
          })
        }

        // Smooth Demo Auto-Pilot so the showcase looks thrilling immediately
        if (activeMode === 'demo') {
          const nextHaz = hazards.find((hz) => !hz.smashed && hz.x > player.x - 10 && hz.x < player.x + 115)
          if (nextHaz && player.y >= GROUND_Y - 30) {
            player.vy = -cfg.jumpPower * 0.96
            player.jumpsLeft = 1
            player.squash = 1.25
            spawnBurst(player.x - 4, player.y + 12, pal.particle, 6)
          }
          const highCoin = coins.find((c) => !c.collected && c.x > player.x && c.x < player.x + 70 && c.y < player.y - 34)
          if (highCoin && player.jumpsLeft > 0 && player.vy > -1) {
            player.vy = -cfg.jumpPower * 0.82
            player.jumpsLeft -= 1
          }
        }

        // Player physics
        if (player.dashTimer > 0) {
          player.dashTimer = Math.max(0, player.dashTimer - dt)
          ghosts.push({ x: player.x, y: player.y, life: 1 })
        } else {
          player.vy += cfg.gravity * step
        }
        if (player.dashCooldown > 0) player.dashCooldown = Math.max(0, player.dashCooldown - dt)
        player.y += player.vy * step
        player.squash += (1 - player.squash) * Math.min(1, dt * 12)

        if (player.y >= GROUND_Y - 16) {
          if (player.vy > 3.5) player.squash = 0.76
          player.y = GROUND_Y - 16
          player.vy = 0
          player.jumpsLeft = 2
        }
        if (player.y < 24) {
          player.y = 24
          player.vy = Math.max(0, player.vy)
        }
        player.rot = Math.max(-0.42, Math.min(0.45, player.vy * 0.045))

        // Combo decay
        if (comboTimer > 0) {
          comboTimer -= dt
          if (comboTimer <= 0 && runCombo > 1) {
            runCombo = 1
            setCombo(1)
          }
        }

        // Update coins
        for (let i = coins.length - 1; i >= 0; i--) {
          const c = coins[i]
          c.x -= vx
          c.phase += dt * 5
          if (!c.collected && Math.hypot(c.x - player.x, c.y - player.y) < 25) {
            c.collected = true
            spawnBurst(c.x, c.y, pal.coin, 10)
            if (activeMode === 'playing') {
              const pts = 10 * runCombo
              runScore += pts
              runCombo = Math.min(8, runCombo + 1)
              comboTimer = 2.6
              setScore(runScore)
              setCombo(runCombo)
              popups.push({ x: c.x, y: c.y - 8, text: `+${pts}`, life: 1, color: pal.coin })
              playTone(580 + runCombo * 65, 0.08, 'sine', 0.07)
            }
          }
          if (c.x < -30 || c.collected) coins.splice(i, 1)
        }

        // Update hazards
        for (let i = hazards.length - 1; i >= 0; i--) {
          const hz = hazards[i]
          hz.x -= vx
          const overlapX = player.x + 11 > hz.x && player.x - 11 < hz.x + hz.w
          const overlapY = player.y + 13 > hz.y && player.y - 13 < GROUND_Y
          if (!hz.smashed && overlapX && overlapY) {
            if (player.dashTimer > 0 || activeMode === 'demo') {
              hz.smashed = true
              shake = 6
              spawnBurst(hz.x + hz.w / 2, hz.y + hz.h / 2, pal.hazard, 16)
              if (activeMode === 'playing') {
                runScore += 35
                setScore(runScore)
                popups.push({ x: hz.x, y: hz.y - 8, text: 'SMASH +35', life: 1, color: '#ffffff' })
                playTone(260, 0.14, 'square', 0.06)
              }
            } else {
              // Game over!
              shake = 9
              spawnBurst(player.x, player.y, pal.hazard, 24)
              playTone(150, 0.24, 'sawtooth', 0.08)
              modeRef.current = 'gameover'
              setMode('gameover')
              setBestScore((prev) => {
                const next = Math.max(prev, runScore)
                try { localStorage.setItem('yulya:skydash-best', String(next)) } catch { /* ignore */ }
                return next
              })
            }
          }
          if (hz.x < -50 || hz.smashed) hazards.splice(i, 1)
        }

        // Engine thruster trail
        if (Math.random() < 0.65) {
          particles.push({
            x: player.x - 14,
            y: player.y + (Math.random() - 0.5) * 6,
            vx: -1.8 - Math.random() * 1.4,
            vy: (Math.random() - 0.5) * 0.7,
            life: 0.7,
            color: player.dashTimer > 0 ? pal.heroAccent : pal.particle,
            size: player.dashTimer > 0 ? 3.8 : 2.3,
          })
        }
      }

      // Decay particles, ghosts, popups, shake
      if (shake > 0) shake = Math.max(0, shake - dt * 28)
      for (let i = particles.length - 1; i >= 0; i--) {
        const pt = particles[i]
        pt.x += pt.vx * step
        pt.y += pt.vy * step
        pt.life -= dt * 2.1
        if (pt.life <= 0) particles.splice(i, 1)
      }
      for (let i = ghosts.length - 1; i >= 0; i--) {
        ghosts[i].x -= 3.2 * step
        ghosts[i].life -= dt * 4.5
        if (ghosts[i].life <= 0) ghosts.splice(i, 1)
      }
      for (let i = popups.length - 1; i >= 0; i--) {
        popups[i].y -= 0.9 * step
        popups[i].life -= dt * 1.5
        if (popups[i].life <= 0) popups.splice(i, 1)
      }

      // --- RENDER ---
      ctx.save()
      if (shake > 0.2) {
        ctx.translate((Math.random() - 0.5) * shake, (Math.random() - 0.5) * shake)
      }

      // Sky gradient
      const skyGrad = ctx.createLinearGradient(0, 0, 0, GROUND_Y)
      skyGrad.addColorStop(0, pal.skyTop)
      skyGrad.addColorStop(1, pal.skyBottom)
      ctx.fillStyle = skyGrad
      ctx.fillRect(0, 0, W, H)

      // Glowing Sun / Moon + halo
      const sunX = W * 0.76
      const sunY = 82
      const halo = ctx.createRadialGradient(sunX, sunY, 10, sunX, sunY, 92)
      halo.addColorStop(0, pal.sun)
      halo.addColorStop(0.35, 'rgba(255, 224, 163, 0.22)')
      halo.addColorStop(1, 'rgba(255, 224, 163, 0)')
      ctx.fillStyle = halo
      ctx.beginPath()
      ctx.arc(sunX, sunY, 92, 0, Math.PI * 2)
      ctx.fill()
      ctx.fillStyle = pal.sun
      ctx.beginPath()
      ctx.arc(sunX, sunY, 22, 0, Math.PI * 2)
      ctx.fill()

      // Parallax distant mountains
      ctx.fillStyle = pal.hillBack
      ctx.beginPath()
      ctx.moveTo(0, GROUND_Y)
      for (let x = 0; x <= W + 40; x += 40) {
        const y = GROUND_Y - 58 - Math.sin((x + scroll * 0.14) * 0.012) * 32 - Math.cos((x + scroll * 0.14) * 0.025) * 14
        ctx.lineTo(x, y)
      }
      ctx.lineTo(W, GROUND_Y)
      ctx.closePath()
      ctx.fill()

      // Parallax mid ridges
      ctx.fillStyle = pal.hillMid
      ctx.beginPath()
      ctx.moveTo(0, GROUND_Y)
      for (let x = 0; x <= W + 30; x += 30) {
        const y = GROUND_Y - 28 - Math.sin((x + scroll * 0.34) * 0.018 + 2.2) * 18
        ctx.lineTo(x, y)
      }
      ctx.lineTo(W, GROUND_Y)
      ctx.closePath()
      ctx.fill()

      // Ground deck + scrolling speed markers
      ctx.fillStyle = pal.groundFill
      ctx.fillRect(0, GROUND_Y, W, H - GROUND_Y)
      ctx.fillStyle = pal.groundTop
      ctx.fillRect(0, GROUND_Y, W, 3.5)
      ctx.fillStyle = 'rgba(255,255,255,0.08)'
      const tickStep = 44
      const offset = scroll % tickStep
      for (let x = -offset; x < W + tickStep; x += tickStep) {
        ctx.fillRect(x, GROUND_Y + 14, 16, 3)
      }

      // Hazards (geometric crystal spires)
      hazards.forEach((hz) => {
        ctx.fillStyle = pal.hazard
        ctx.beginPath()
        ctx.moveTo(hz.x, GROUND_Y)
        ctx.lineTo(hz.x + hz.w * 0.5, hz.y)
        ctx.lineTo(hz.x + hz.w, GROUND_Y)
        ctx.closePath()
        ctx.fill()
        ctx.fillStyle = 'rgba(255,255,255,0.35)'
        ctx.beginPath()
        ctx.moveTo(hz.x + hz.w * 0.5, hz.y)
        ctx.lineTo(hz.x + hz.w * 0.65, GROUND_Y)
        ctx.lineTo(hz.x + hz.w * 0.42, GROUND_Y)
        ctx.closePath()
        ctx.fill()
      })

      // Golden Star Coins
      coins.forEach((c) => {
        const bob = Math.sin(c.phase) * 3
        ctx.save()
        ctx.translate(c.x, c.y + bob)
        ctx.fillStyle = pal.coin
        ctx.beginPath()
        ctx.arc(0, 0, c.r, 0, Math.PI * 2)
        ctx.fill()
        ctx.fillStyle = '#fff9db'
        ctx.beginPath()
        ctx.arc(-2.5, -2.5, c.r * 0.34, 0, Math.PI * 2)
        ctx.fill()
        ctx.restore()
      })

      // Dash afterimage ghosts
      ghosts.forEach((g) => {
        ctx.save()
        ctx.globalAlpha = g.life * 0.4
        ctx.fillStyle = pal.heroAccent
        ctx.beginPath()
        ctx.moveTo(g.x + 16, g.y)
        ctx.lineTo(g.x - 13, g.y - 11)
        ctx.lineTo(g.x - 7, g.y)
        ctx.lineTo(g.x - 13, g.y + 11)
        ctx.closePath()
        ctx.fill()
        ctx.restore()
      })

      // Particles
      particles.forEach((pt) => {
        ctx.globalAlpha = Math.max(0, pt.life)
        ctx.fillStyle = pt.color
        ctx.beginPath()
        ctx.arc(pt.x, pt.y, pt.size * pt.life, 0, Math.PI * 2)
        ctx.fill()
      })
      ctx.globalAlpha = 1

      // Hero Sky-Craft with squash-and-stretch
      ctx.save()
      ctx.translate(player.x, player.y)
      ctx.rotate(player.rot)
      ctx.scale(2 - player.squash, player.squash)
      // Wing glow during dash
      if (player.dashTimer > 0) {
        ctx.shadowColor = pal.heroAccent
        ctx.shadowBlur = 18
      }
      ctx.fillStyle = pal.hero
      ctx.beginPath()
      ctx.moveTo(18, 0)
      ctx.lineTo(-13, -12)
      ctx.lineTo(-7, 0)
      ctx.lineTo(-13, 12)
      ctx.closePath()
      ctx.fill()
      ctx.fillStyle = pal.heroAccent
      ctx.beginPath()
      ctx.moveTo(18, 0)
      ctx.lineTo(-2, -5.5)
      ctx.lineTo(-6, 0)
      ctx.lineTo(-2, 5.5)
      ctx.closePath()
      ctx.fill()
      ctx.restore()

      // Score Popups
      ctx.font = '700 12px "DM Mono", monospace'
      ctx.textAlign = 'center'
      popups.forEach((p) => {
        ctx.globalAlpha = Math.max(0, p.life)
        ctx.fillStyle = p.color
        ctx.fillText(p.text, p.x, p.y)
      })
      ctx.globalAlpha = 1

      ctx.restore()
    }

    animId = requestAnimationFrame(tick)
    return () => {
      cancelAnimationFrame(animId)
      window.removeEventListener('keydown', onKeyDown)
      interObs.disconnect()
      if (audioCtxRef.current && audioCtxRef.current.state !== 'closed') {
        audioCtxRef.current.close().catch(() => {})
        audioCtxRef.current = null
      }
    }
  }, [])

  return (
    <section className="lp-section lp-lab-section" id="showcase">
      <div className="lp-section-head">
        <div className="lp-eyebrow">INTERACTIVE GAME LAB · PLAY &amp; TWEAK LIVE</div>
        <h2 className="lp-h2">Don’t just read about it. Play it—and edit the physics live.</h2>
        <p className="lp-lead">
          Inside Yulya Studio, every edit compiles in milliseconds with <code>esbuild-wasm</code> and updates your
          isolated live preview instantly. Try playing <b>Sky Dash</b> right here and tweak the sliders to feel the loop.
        </p>
      </div>

      <div className="lp-lab-frame">
        {/* IDE Window Header */}
        <div className="lp-lab-topbar">
          <div className="lp-lab-dots" aria-hidden="true">
            <span />
            <span />
            <span />
          </div>
          <div className="lp-lab-crumb">
            <Code2 size={14} />
            <span>sky-dash</span>
            <span className="lp-crumb-sep">/</span>
            <span className="lp-crumb-file">src/game.ts</span>
          </div>
          <div className="lp-lab-top-right">
            <button
              type="button"
              className="lp-sound-btn"
              onClick={() => setSoundOn((s) => !s)}
              aria-label={soundOn ? 'Mute game sound' : 'Enable synth sound effects'}
              title={soundOn ? 'Mute synth SFX' : 'Enable synth SFX'}
            >
              {soundOn ? <Volume2 size={14} /> : <VolumeX size={14} />}
              <span>{soundOn ? 'SFX On' : 'SFX Off'}</span>
            </button>
            {onLaunchStudio && (
              <button type="button" className="lp-lab-remix-btn" onClick={onLaunchStudio}>
                <span>Build Your Own</span>
                <ArrowRight size={13} />
              </button>
            )}
          </div>
        </div>

        <div className="lp-lab-grid">
          {/* Left: Playable Game Stage */}
          <div className="lp-game-stage-col">
            <div className="lp-game-hud-bar">
              <div className="lp-game-stat">
                <span className="lp-stat-label">MODE</span>
                <span className={`lp-stat-val ${mode === 'playing' ? 'is-live' : ''}`}>
                  {mode === 'playing' ? 'LIVE PLAY' : mode === 'gameover' ? 'GAME OVER' : 'AUTO-DEMO'}
                </span>
              </div>
              <div className="lp-game-stat">
                <span className="lp-stat-label">SCORE</span>
                <span className="lp-stat-val tabular-count">{score}</span>
              </div>
              <div className="lp-game-stat">
                <span className="lp-stat-label">COMBO</span>
                <span className="lp-stat-val lp-combo-val">x{combo}</span>
              </div>
              <div className="lp-game-stat">
                <span className="lp-stat-label"><Trophy size={11} /> BEST</span>
                <span className="lp-stat-val tabular-count">{bestScore}</span>
              </div>
            </div>

            <div className="lp-canvas-wrap">
              <canvas
                ref={canvasRef}
                className="lp-game-canvas"
                aria-label="Playable Sky Dash mini-game canvas"
                onPointerDown={(e) => {
                  e.preventDefault()
                  controlsRef.current.jump()
                }}
              />
              {mode === 'demo' && (
                <div className="lp-canvas-cta-overlay">
                  <button
                    type="button"
                    className="lp-play-pill-btn"
                    onClick={() => controlsRef.current.startPlay()}
                  >
                    <Play size={15} fill="currentColor" />
                    <span>Take Control &amp; Play</span>
                  </button>
                  <span className="lp-canvas-key-hint">Space / Tap to Double-Jump · Shift to Smash Dash</span>
                </div>
              )}
              {mode === 'gameover' && (
                <div className="lp-canvas-cta-overlay is-gameover">
                  <div className="lp-gameover-score">Score {score} · Best {bestScore}</div>
                  <button
                    type="button"
                    className="lp-play-pill-btn"
                    onClick={() => controlsRef.current.startPlay()}
                  >
                    <RotateCcw size={15} />
                    <span>Play Again</span>
                  </button>
                </div>
              )}
            </div>

            {/* Tactile Arcade Touch & Desktop Action Controls */}
            <div className="lp-touch-pad">
              <button
                type="button"
                className="lp-arcade-btn lp-arcade-btn-jump"
                onPointerDown={(e) => { e.preventDefault(); controlsRef.current.jump() }}
                onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); e.stopPropagation(); controlsRef.current.jump() } }}
              >
                <Play size={14} fill="currentColor" />
                <span>Jump (2x)</span>
                <kbd>Space</kbd>
              </button>
              <button
                type="button"
                className="lp-arcade-btn lp-arcade-btn-dash"
                onPointerDown={(e) => { e.preventDefault(); controlsRef.current.dash() }}
                onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); e.stopPropagation(); controlsRef.current.dash() } }}
              >
                <Zap size={14} />
                <span>Smash Dash</span>
                <kbd>Shift</kbd>
              </button>
            </div>
          </div>

          {/* Right: Live Physics Sliders + Live TypeScript Code */}
          <div className="lp-code-stage-col">
            <div className="lp-sliders-panel">
              <div className="lp-sliders-header">
                <Sliders size={14} />
                <span>Live Game Engine Parameters</span>
              </div>

              <div className="lp-theme-pills" role="group" aria-label="Mini-game world theme">
                {(Object.keys(THEMES) as GameTheme[]).map((tKey) => (
                  <button
                    key={tKey}
                    type="button"
                    className={`lp-theme-pill ${theme === tKey ? 'active' : ''}`}
                    onClick={() => setTheme(tKey)}
                  >
                    {THEMES[tKey].label}
                  </button>
                ))}
              </div>

              <div className="lp-slider-list">
                <label className="lp-slider-row">
                  <div className="lp-slider-meta">
                    <span>Gravity</span>
                    <code>{gravity.toFixed(2)}</code>
                  </div>
                  <input
                    type="range"
                    min={0.28}
                    max={0.82}
                    step={0.02}
                    value={gravity}
                    onChange={(e) => setGravity(parseFloat(e.target.value))}
                  />
                </label>

                <label className="lp-slider-row">
                  <div className="lp-slider-meta">
                    <span>World Speed</span>
                    <code>{speed.toFixed(1)}x</code>
                  </div>
                  <input
                    type="range"
                    min={3.4}
                    max={8.6}
                    step={0.2}
                    value={speed}
                    onChange={(e) => setSpeed(parseFloat(e.target.value))}
                  />
                </label>

                <label className="lp-slider-row">
                  <div className="lp-slider-meta">
                    <span>Jump Power</span>
                    <code>{jumpPower.toFixed(1)}</code>
                  </div>
                  <input
                    type="range"
                    min={7.4}
                    max={12.0}
                    step={0.2}
                    value={jumpPower}
                    onChange={(e) => setJumpPower(parseFloat(e.target.value))}
                  />
                </label>
              </div>
            </div>

            <div className="lp-live-code-box">
              <div className="lp-live-code-bar">
                <span>game.ts</span>
                <span className="lp-hot-badge">Hot Reload · 0ms</span>
              </div>
              <pre className="lp-live-pre">
                <code>
                  <span className="tok-cmt">{'// Live game.ts — updates Sky Dash in real time\n'}</span>
                  <span className="tok-kw">{'export const '}</span>
                  <span className="tok-fn">{'CONFIG'}</span>
                  {' = {\n  '}
                  <span className="tok-prop">{'theme'}</span>
                  {': '}
                  <span className="tok-str">{`'${theme}'`}</span>
                  {',\n  '}
                  <span className="tok-prop">{'gravity'}</span>
                  {': '}
                  <span className="tok-num">{gravity.toFixed(2)}</span>
                  {',\n  '}
                  <span className="tok-prop">{'scrollSpeed'}</span>
                  {': '}
                  <span className="tok-num">{speed.toFixed(1)}</span>
                  {',\n  '}
                  <span className="tok-prop">{'jumpForce'}</span>
                  {': '}
                  <span className="tok-num">{jumpPower.toFixed(1)}</span>
                  {',\n  '}
                  <span className="tok-prop">{'dashSmash'}</span>
                  {': '}
                  <span className="tok-kw">{'true'}</span>
                  {',\n};\n\n'}
                  <span className="tok-kw">{'export function '}</span>
                  <span className="tok-fn">{'step'}</span>
                  {'(craft: Craft, dt: number) {\n  craft.vy += CONFIG.gravity * dt * '}
                  <span className="tok-num">{'60'}</span>
                  {';\n  '}
                  <span className="tok-kw">{'if '}</span>
                  {'(input.pressed('}
                  <span className="tok-str">{`'Space'`}</span>
                  {')) craft.vy = -CONFIG.jumpForce;\n  '}
                  <span className="tok-kw">{'if '}</span>
                  {'(input.pressed('}
                  <span className="tok-str">{`'Shift'`}</span>
                  {')) craft.dash('}
                  <span className="tok-num">{'0.24'}</span>
                  {');\n}'}
                </code>
              </pre>
            </div>
          </div>
        </div>
      </div>
    </section>
  )
}
