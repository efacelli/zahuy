/**
 * Al llegar con Tab (o Shift+Tab) a un desplegable, se abre solo su lista de opciones, para usar toda la app con el
 * teclado: flechas para moverse, Enter para elegir y Tab para seguir. Con el mouse los desplegables funcionan como
 * siempre. Si el navegador no permite abrir la lista (`showPicker`), no pasa nada: se abre con Alt+↓ o la barra.
 */
const TAB_WINDOW_MS = 500

export function installOpenSelectOnTab(doc: Document = document): () => void {
  let tabAt = -Infinity
  const onKeyDown = (e: KeyboardEvent) => {
    if (e.key === 'Tab' && !e.altKey && !e.ctrlKey && !e.metaKey) tabAt = performance.now()
  }
  const onFocusIn = (e: FocusEvent) => {
    const el = e.target
    if (!(el instanceof HTMLSelectElement)) return
    if (performance.now() - tabAt > TAB_WINDOW_MS) return
    tabAt = -Infinity
    if (el.disabled || el.multiple || el.size > 1 || typeof el.showPicker !== 'function') return
    try {
      el.showPicker()
    } catch {
      // Sin permiso del navegador para abrirla: queda enfocada y se abre con Alt+↓ o la barra espaciadora.
    }
  }
  doc.addEventListener('keydown', onKeyDown, true)
  doc.addEventListener('focusin', onFocusIn)
  return () => {
    doc.removeEventListener('keydown', onKeyDown, true)
    doc.removeEventListener('focusin', onFocusIn)
  }
}
