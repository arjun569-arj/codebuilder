import { useEffect, useRef } from 'react'

/** Aurora blobs + perspective grid + drifting particles linked by faint lines. */
export function Background() {
  const ref = useRef<HTMLCanvasElement>(null)

  useEffect(() => {
    const canvas = ref.current!
    const ctx = canvas.getContext('2d')!
    let raf = 0
    const dpr = Math.min(window.devicePixelRatio || 1, 2)
    const colors = ['167,139,250', '34,211,238', '52,211,153']
    let pts: { x: number; y: number; vx: number; vy: number; r: number; c: string }[] = []

    const resize = () => {
      canvas.width = innerWidth * dpr
      canvas.height = innerHeight * dpr
      canvas.style.width = innerWidth + 'px'
      canvas.style.height = innerHeight + 'px'
      const n = Math.round((innerWidth * innerHeight) / 26000)
      pts = Array.from({ length: n }, () => ({
        x: Math.random() * innerWidth, y: Math.random() * innerHeight,
        vx: (Math.random() - 0.5) * 0.18, vy: (Math.random() - 0.5) * 0.18,
        r: Math.random() * 1.4 + 0.3, c: colors[Math.floor(Math.random() * 3)],
      }))
    }
    const reduce = matchMedia('(prefers-reduced-motion: reduce)').matches
    const tick = () => {
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
      ctx.clearRect(0, 0, innerWidth, innerHeight)
      for (const p of pts) {
        p.x = (p.x + p.vx + innerWidth) % innerWidth
        p.y = (p.y + p.vy + innerHeight) % innerHeight
        ctx.beginPath()
        ctx.arc(p.x, p.y, p.r, 0, Math.PI * 2)
        ctx.fillStyle = `rgba(${p.c},0.55)`
        ctx.fill()
      }
      for (let i = 0; i < pts.length; i++) {
        for (let j = i + 1; j < pts.length; j++) {
          const a = pts[i], b = pts[j]
          const d = Math.hypot(a.x - b.x, a.y - b.y)
          if (d < 110) {
            ctx.strokeStyle = `rgba(${a.c},${0.07 * (1 - d / 110)})`
            ctx.beginPath()
            ctx.moveTo(a.x, a.y)
            ctx.lineTo(b.x, b.y)
            ctx.stroke()
          }
        }
      }
      if (!reduce) raf = requestAnimationFrame(tick)
    }
    resize()
    tick()
    addEventListener('resize', resize)
    return () => {
      cancelAnimationFrame(raf)
      removeEventListener('resize', resize)
    }
  }, [])

  return (
    <div className="bg" aria-hidden>
      <div className="grid" />
      <div className="blob b1" />
      <div className="blob b2" />
      <div className="blob b3" />
      <canvas ref={ref} />
    </div>
  )
}
