import { useEffect, useRef, useState, type KeyboardEvent } from 'react'

/**
 * Flechas sobre una lista de resultados desde el campo de búsqueda: ↑ ↓ marcan una opción (la lista se desplaza para
 * que se vea) y Enter la elige. Mientras no se marca nada, Enter hace lo de siempre (código de barras o único
 * resultado). Al escribir se desmarca.
 */
export function useListKeyboard(count: number) {
  const [marked, setMarked] = useState(-1)
  const listRef = useRef<HTMLUListElement>(null)
  const active = marked < count ? marked : -1

  useEffect(() => {
    if (active < 0) return
    listRef.current?.querySelectorAll('[data-list-item]')[active]?.scrollIntoView?.({ block: 'nearest' })
  }, [active])

  /** Maneja ↑ ↓ y devuelve si la tecla ya se usó. */
  function onKeyDown(e: KeyboardEvent<HTMLInputElement>): boolean {
    if (count === 0) return false
    if (e.key === 'ArrowDown') {
      e.preventDefault()
      setMarked(Math.min(active + 1, count - 1))
      return true
    }
    if (e.key === 'ArrowUp') {
      e.preventDefault()
      setMarked(Math.max(active - 1, 0))
      return true
    }
    return false
  }

  return { active, listRef, onKeyDown, reset: () => setMarked(-1) }
}
