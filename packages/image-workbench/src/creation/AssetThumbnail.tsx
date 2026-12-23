import type { ImageCanvasBridge } from '@shared/config/imageCanvas'
import { useEffect, useRef, useState } from 'react'

export function readPreview(bridge: ImageCanvasBridge, id: string, edge = 512) {
  return bridge.assetPreview ? bridge.assetPreview(id, edge).catch(() => bridge.asset(id)) : bridge.asset(id)
}

export function AssetThumbnail({ bridge, id, edge = 512 }: { bridge: ImageCanvasBridge; id: string; edge?: number }) {
  const [src, setSrc] = useState('')
  const element = useRef<HTMLSpanElement>(null)
  useEffect(() => {
    let live = true
    let generation = 0
    function show(visible: boolean) {
      const token = ++generation
      if (!visible) {
        setSrc('')
        return
      }
      void readPreview(bridge, id, edge)
        .then((value) => {
          if (live && token === generation) setSrc(value)
        })
        .catch(() => {})
    }
    const observer =
      typeof IntersectionObserver === 'undefined'
        ? undefined
        : new IntersectionObserver(([entry]) => show(entry.isIntersecting), { rootMargin: '128px' })
    if (observer && element.current) observer.observe(element.current)
    else show(true)
    return () => {
      live = false
      observer?.disconnect()
    }
  }, [bridge, id, edge])
  return (
    <span ref={element} className="asset-thumbnail">
      {src && <img src={src} alt="" />}
    </span>
  )
}
