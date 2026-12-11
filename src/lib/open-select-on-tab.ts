/**
 * Al llegar con Tab (o Shift+Tab) a un desplegable se abre una lista de sus opciones para manejarla con el teclado:
 * ↑ ↓ (y RePág, AvPág, Inicio, Fin) se mueven y la lista se desplaza con la opción marcada; escribir salta a la opción
 * que empieza así; Enter o Tab eligen la marcada; Escape cierra sin cambiar. Con el mouse se puede tocar una opción.
 *
 * La lista es propia (no la del navegador, que con el teclado no se desplaza ni elige bien) y cambia el valor del
 * `<select>` como si lo eligiera el usuario, así los formularios se enteran igual. Con el mouse sobre el desplegable
 * se usa la lista del navegador, como siempre.
 */
const TAB_WINDOW_MS = 500
const TYPEAHEAD_MS = 700
const PAGE = 8

interface OpenList {
  select: HTMLSelectElement
  list: HTMLDivElement
  active: number
  close: () => void
}

let current: OpenList | null = null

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
    if (el.disabled || el.multiple || el.size > 1 || el.options.length === 0) return
    openList(el)
  }
  doc.addEventListener('keydown', onKeyDown, true)
  doc.addEventListener('focusin', onFocusIn)
  return () => {
    current?.close()
    doc.removeEventListener('keydown', onKeyDown, true)
    doc.removeEventListener('focusin', onFocusIn)
  }
}

/** Elige una opción como si la tocara el usuario: React y los formularios reciben el cambio. */
function commit(select: HTMLSelectElement, index: number) {
  const option = select.options[index]
  if (!option || option.disabled || index === select.selectedIndex) return
  const setter = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value')?.set
  if (setter) setter.call(select, option.value)
  else select.value = option.value
  select.dispatchEvent(new Event('input', { bubbles: true }))
  select.dispatchEvent(new Event('change', { bubbles: true }))
}

function openList(select: HTMLSelectElement) {
  current?.close()
  const doc = select.ownerDocument
  const list = doc.createElement('div')
  const listId = `select-list-${Math.random().toString(36).slice(2)}`
  list.id = listId
  list.className = 'select-keyboard-list'
  list.setAttribute('role', 'listbox')
  const label = select.labels?.[0]?.textContent?.trim() || select.getAttribute('aria-label') || 'Opciones'
  list.setAttribute('aria-label', label)

  const items = Array.from(select.options).map((option, i) => {
    const item = doc.createElement('div')
    item.id = `${listId}-${i}`
    item.className = 'select-keyboard-option'
    item.setAttribute('role', 'option')
    item.textContent = option.text
    if (option.disabled) item.setAttribute('aria-disabled', 'true')
    // Tocar una opción con el mouse: el foco queda en el desplegable.
    item.addEventListener('mousedown', (e) => {
      e.preventDefault()
      if (option.disabled) return
      commit(select, i)
      state.close()
    })
    list.appendChild(item)
    return item
  })

  let typed = ''
  let typedAt = 0

  const state: OpenList = {
    select,
    list,
    active: Math.max(0, select.selectedIndex),
    close: () => {
      if (current !== state) return
      current = null
      list.remove()
      select.removeAttribute('aria-activedescendant')
      select.removeAttribute('aria-controls')
      select.removeAttribute('aria-expanded')
      select.removeEventListener('keydown', onKey, true)
      select.removeEventListener('blur', onBlur)
      select.removeEventListener('mousedown', onMouseDown)
      doc.removeEventListener('scroll', onScroll, true)
      doc.defaultView?.removeEventListener('resize', onScroll)
    },
  }

  const mark = (index: number) => {
    state.active = index
    items.forEach((item, i) => {
      item.classList.toggle('is-active', i === index)
      item.setAttribute('aria-selected', String(i === select.selectedIndex))
    })
    select.setAttribute('aria-activedescendant', items[index]?.id ?? '')
    // La lista se desplaza para que la opción marcada siempre se vea.
    items[index]?.scrollIntoView?.({ block: 'nearest' })
  }

  /** Próxima opción habilitada en esa dirección; si no hay, se queda donde está. */
  const step = (from: number, delta: number) => {
    const dir = delta >= 0 ? 1 : -1
    let target = from
    let i = from
    let moved = 0
    while (moved < Math.abs(delta)) {
      i += dir
      if (i < 0 || i >= items.length) break
      if (!select.options[i]?.disabled) {
        target = i
        moved++
      }
    }
    return target
  }

  function onKey(e: KeyboardEvent) {
    const handled = () => {
      e.preventDefault()
      e.stopPropagation()
    }
    // Una tecla de movimiento empieza una búsqueda nueva al escribir.
    if (e.key.length > 1) typed = ''
    switch (e.key) {
      case 'ArrowDown':
        handled()
        return mark(step(state.active, 1))
      case 'ArrowUp':
        handled()
        return mark(step(state.active, -1))
      case 'PageDown':
        handled()
        return mark(step(state.active, PAGE))
      case 'PageUp':
        handled()
        return mark(step(state.active, -PAGE))
      case 'Home':
        handled()
        return mark(step(-1, 1))
      case 'End':
        handled()
        return mark(step(items.length, -1))
      case 'Enter':
        handled()
        commit(select, state.active)
        return state.close()
      case 'Escape':
        handled()
        return state.close()
      case 'Tab':
        // Elige la marcada y sigue al próximo campo (el navegador mueve el foco).
        commit(select, state.active)
        return state.close()
    }
    if (e.key.length === 1 && !e.ctrlKey && !e.metaKey && !e.altKey) {
      handled()
      const now = performance.now()
      typed = now - typedAt > TYPEAHEAD_MS ? e.key : typed + e.key
      typedAt = now
      const text = normalize(typed)
      const order = [...items.keys()].map((k) => (state.active + (typed.length === 1 ? 1 : 0) + k) % items.length)
      const found = order.find((i) => !select.options[i]?.disabled && normalize(select.options[i]?.text ?? '').startsWith(text))
      if (found !== undefined) mark(found)
    }
  }
  function onBlur() {
    state.close()
  }
  function onMouseDown() {
    // Con el mouse se usa la lista del navegador.
    state.close()
  }
  function onScroll(e: Event) {
    if (e.target === list) return
    place()
  }

  function place() {
    const rect = select.getBoundingClientRect()
    const viewport = doc.defaultView?.innerHeight ?? 800
    const below = viewport - rect.bottom
    const height = Math.min(list.scrollHeight || 280, 280)
    list.style.minWidth = `${Math.max(rect.width, 160)}px`
    list.style.left = `${rect.left}px`
    if (below < height + 8 && rect.top > below) {
      list.style.top = ''
      list.style.bottom = `${viewport - rect.top + 2}px`
    } else {
      list.style.bottom = ''
      list.style.top = `${rect.bottom + 2}px`
    }
  }

  current = state
  doc.body.appendChild(list)
  select.setAttribute('aria-controls', listId)
  select.setAttribute('aria-expanded', 'true')
  select.addEventListener('keydown', onKey, true)
  select.addEventListener('blur', onBlur)
  select.addEventListener('mousedown', onMouseDown)
  doc.addEventListener('scroll', onScroll, true)
  doc.defaultView?.addEventListener('resize', onScroll)
  place()
  mark(state.active)
}

const normalize = (s: string) =>
  s
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
