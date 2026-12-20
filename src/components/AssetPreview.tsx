import { useEffect, useId, useState } from 'react'
import { Box, Check, Code2, Copy, Download, FileAudio, FileImage, FileVideo, Type, ZoomIn, ZoomOut } from 'lucide-react'
import { getFileRawUrl } from '../api'

const IMAGE_EXTS = ['.png', '.jpg', '.jpeg', '.webp', '.gif', '.svg', '.ico']
const AUDIO_EXTS = ['.mp3', '.wav', '.ogg', '.m4a']
const VIDEO_EXTS = ['.mp4', '.webm']
const FONT_EXTS = ['.woff', '.woff2', '.ttf', '.otf']
const MODEL_EXTS = ['.glb', '.gltf']

export function isPreviewableBinaryAsset(path: string): boolean {
  const lower = path.toLowerCase()
  return [...IMAGE_EXTS, ...AUDIO_EXTS, ...VIDEO_EXTS, ...FONT_EXTS, ...MODEL_EXTS].some((e) => lower.endsWith(e))
}

type AssetPreviewProps = {
  projectId: string
  path: string
  cacheKey?: number | string
  onEditCode?: () => void
  onNotify: (msg: string) => void
}

export default function AssetPreview({ projectId, path, cacheKey, onEditCode, onNotify }: AssetPreviewProps) {
  const [zoom, setZoom] = useState(1)
  const [copied, setCopied] = useState(false)

  useEffect(() => {
    setZoom(1)
  }, [path])
  const fontId = useId().replace(/[^a-zA-Z0-9]/g, '')
  const lower = path.toLowerCase()
  const baseUrl = getFileRawUrl(projectId, path)
  const rawUrl = cacheKey !== undefined ? `${baseUrl}?v=${encodeURIComponent(String(cacheKey))}` : baseUrl
  const isImage = IMAGE_EXTS.some((e) => lower.endsWith(e))
  const isAudio = AUDIO_EXTS.some((e) => lower.endsWith(e))
  const isVideo = VIDEO_EXTS.some((e) => lower.endsWith(e))
  const isFont = FONT_EXTS.some((e) => lower.endsWith(e))
  const isModel = MODEL_EXTS.some((e) => lower.endsWith(e))
  const isSvg = lower.endsWith('.svg')
  const fontFamilyName = `YulyaPreviewFont_${fontId}`

  useEffect(() => {
    if (!isFont) return
    let active = true
    let face: FontFace | null = null
    try {
      face = new FontFace(fontFamilyName, `url(${JSON.stringify(rawUrl)})`)
      face.load().then((loaded) => {
        if (active) document.fonts.add(loaded)
      }).catch(() => {})
    } catch {}
    return () => {
      active = false
      if (face) {
        try { document.fonts.delete(face) } catch {}
      }
    }
  }, [isFont, fontFamilyName, rawUrl])

  const copyPath = () => {
    const p = navigator.clipboard?.writeText ? navigator.clipboard.writeText(path) : Promise.reject()
    p.then(() => {
      setCopied(true)
      onNotify(`Copied relative path "${path}"`)
      window.setTimeout(() => setCopied(false), 1400)
    }).catch(() => {
      onNotify(`Path: ${path}`)
    })
  }

  return (
    <div style={{ flex: 1, display: 'flex', flexDirection: 'column', height: '100%', background: '#0b0d14', color: '#e2e8f0' }}>
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: 8, padding: '10px 16px', borderBottom: '1px solid rgba(148,163,184,0.14)', background: '#11131b' }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 13, fontWeight: 600, minWidth: 0 }}>
          {isImage ? <FileImage size={15} color="#38bdf8" /> : isAudio ? <FileAudio size={15} color="#a78bfa" /> : isVideo ? <FileVideo size={15} color="#f472b6" /> : isFont ? <Type size={15} color="#fbbf24" /> : <Box size={15} color="#34d399" />}
          <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{path}</span>
        </div>
        <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
          {isSvg && onEditCode && (
            <button type="button" className="button button-outline button-small" onClick={onEditCode} title="Edit SVG XML in Monaco">
              <Code2 size={13} /> <span>Edit SVG</span>
            </button>
          )}
          {isImage && (
            <>
              <button type="button" className="button button-outline button-small" onClick={() => setZoom((z) => Math.max(0.25, +(z - 0.25).toFixed(2)))} title="Zoom Out"><ZoomOut size={13} /></button>
              <span style={{ fontSize: 12, color: '#94a3b8', minWidth: 42, textAlign: 'center' }}>{Math.round(zoom * 100)}%</span>
              <button type="button" className="button button-outline button-small" onClick={() => setZoom((z) => Math.min(4, +(z + 0.25).toFixed(2)))} title="Zoom In"><ZoomIn size={13} /></button>
            </>
          )}
          <a
            href={rawUrl}
            download={path.split('/').pop() || 'asset'}
            className="button button-outline button-small"
            style={{ textDecoration: 'none' }}
            title="Download asset"
          >
            <Download size={13} /> <span>Download</span>
          </a>
          <button type="button" className="button button-outline button-small" onClick={copyPath}>
            {copied ? <Check size={13} /> : <Copy size={13} />} <span>Copy path</span>
          </button>
        </div>
      </div>

      <div style={{ flex: 1, display: 'grid', placeItems: 'center', overflow: 'auto', padding: 28, backgroundImage: isImage ? 'radial-gradient(rgba(148,163,184,0.15) 1px, transparent 1px)' : undefined, backgroundSize: '18px 18px' }}>
        {isImage && (
          <img
            src={rawUrl}
            alt={path}
            style={{
              maxWidth: '90%',
              maxHeight: '75vh',
              transform: `scale(${zoom})`,
              transformOrigin: 'center',
              transition: 'transform 120ms ease',
              borderRadius: 10,
              boxShadow: '0 16px 48px rgba(0,0,0,0.45)',
              imageRendering: zoom >= 2 ? 'pixelated' : 'auto',
            }}
          />
        )}
        {isAudio && (
          <div style={{ background: '#111522', border: '1px solid rgba(148,163,184,0.2)', borderRadius: 16, padding: 28, textAlign: 'center', width: 'min(420px, 90%)' }}>
            <FileAudio size={40} color="#a78bfa" style={{ marginBottom: 12 }} />
            <p style={{ marginBottom: 16, fontSize: 14, color: '#cbd5e1' }}>{path}</p>
            <audio controls src={rawUrl} style={{ width: '100%' }} />
          </div>
        )}
        {isVideo && (
          <video controls src={rawUrl} style={{ maxWidth: '90%', maxHeight: '75vh', borderRadius: 12, boxShadow: '0 16px 48px rgba(0,0,0,0.5)' }} />
        )}
        {isFont && (
          <div style={{ background: '#111522', border: '1px solid rgba(148,163,184,0.2)', borderRadius: 16, padding: 28, width: 'min(560px, 92%)' }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 10, marginBottom: 16, color: '#fbbf24', fontSize: 12, fontWeight: 600, letterSpacing: '0.06em', textTransform: 'uppercase' }}>
              <Type size={16} /> Web Font Specimen ({lower.split('.').pop()?.toUpperCase()})
            </div>
            <div style={{ fontFamily: `"${fontFamilyName}", system-ui, sans-serif`, fontSize: 32, lineHeight: 1.25, color: '#f8fafc', marginBottom: 14 }}>
              The quick brown fox jumps over 0123456789!
            </div>
            <div style={{ fontFamily: `"${fontFamilyName}", system-ui, sans-serif`, fontSize: 16, lineHeight: 1.6, color: '#94a3b8' }}>
              ABCDEFGHIJKLMNOPQRSTUVWXYZ · abcdefghijklmnopqrstuvwxyz · SCORE 99,450 · PRESS START
            </div>
          </div>
        )}
        {isModel && (
          <div style={{ background: '#111522', border: '1px solid rgba(148,163,184,0.2)', borderRadius: 16, padding: 28, textAlign: 'center', width: 'min(440px, 90%)' }}>
            <Box size={42} color="#34d399" style={{ marginBottom: 12 }} />
            <p style={{ marginBottom: 8, fontSize: 15, fontWeight: 600, color: '#f8fafc' }}>{path}</p>
            <p style={{ marginBottom: 18, fontSize: 13, color: '#94a3b8', lineHeight: 1.5 }}>
              Binary 3D model ({lower.split('.').pop()?.toUpperCase()}). Load it inside your Three.js or Babylon.js scene via relative path <code style={{ color: '#38bdf8' }}>"{path}"</code>.
            </p>
            <button type="button" className="button button-primary button-small" onClick={copyPath}>
              {copied ? <Check size={13} /> : <Copy size={13} />} <span>Copy Relative Path</span>
            </button>
          </div>
        )}
      </div>
    </div>
  )
}
