import { afterEach, describe, expect, it, vi } from 'vitest'
import { installOpenSelectOnTab } from './open-select-on-tab'

describe('desplegables con el teclado', () => {
  let uninstall = () => {}
  afterEach(() => {
    uninstall()
    document.body.innerHTML = ''
  })

  function setup() {
    const options = Array.from({ length: 30 }, (_, i) => `<option value="v${i}">Opción ${i}</option>`).join('')
    document.body.innerHTML = `
      <label for="s">Categoría</label>
      <select id="s"><option value="">Todas</option><option value="x" disabled>Bloqueada</option>${options}<option value="z">Zapallo</option></select>
      <select id="off" disabled><option>Uno</option></select>
      <input id="a" />`
    uninstall = installOpenSelectOnTab()
    const select = document.getElementById('s') as HTMLSelectElement
    const change = vi.fn()
    select.addEventListener('change', change)
    /** Teclas que llegan al resto de la página (sin contar los Tab de la prueba). */
    const outer = vi.fn()
    document.addEventListener('keydown', (e) => e.key !== 'Tab' && outer(e.key))
    const tab = () => document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', bubbles: true }))
    const focus = (id: string) => document.getElementById(id)!.dispatchEvent(new FocusEvent('focusin', { bubbles: true }))
    const key = (k: string) => select.dispatchEvent(new KeyboardEvent('keydown', { key: k, bubbles: true, cancelable: true }))
    const list = () => document.querySelector<HTMLElement>('[role="listbox"]')
    const active = () => list()?.querySelector('.is-active')?.textContent
    return { select, change, outer, tab, focus, key, list, active }
  }

  it('al llegar con Tab abre la lista con la opción actual marcada', () => {
    const { tab, focus, list, active } = setup()
    tab()
    focus('s')
    expect(list()).toHaveAccessibleName('Categoría')
    expect(active()).toBe('Todas')
  })

  it('con el mouse (sin Tab) no se abre la lista propia', () => {
    const { focus, list } = setup()
    focus('s')
    expect(list()).toBeNull()
  })

  it('las flechas se mueven saltando las deshabilitadas y Enter elige', () => {
    const { select, change, outer, tab, focus, key, list, active } = setup()
    tab()
    focus('s')
    key('ArrowDown')
    expect(active()).toBe('Opción 0')
    key('PageDown')
    expect(active()).toBe('Opción 8')
    key('End')
    expect(active()).toBe('Zapallo')
    key('ArrowUp')
    key('Enter')
    expect(select.value).toBe('v29')
    expect(change).toHaveBeenCalledOnce()
    expect(list()).toBeNull()
    // Enter y las flechas no llegan al resto de la página (no envían formularios ni cierran el diálogo).
    expect(outer).not.toHaveBeenCalled()
  })

  it('escribir salta a la opción que empieza así (sin importar tildes)', () => {
    const { tab, focus, key, active } = setup()
    tab()
    focus('s')
    key('z')
    expect(active()).toBe('Zapallo')
    key('Home')
    key('o')
    key('p')
    expect(active()).toBe('Opción 0')
  })

  it('Tab elige la marcada y sigue; Escape cierra sin cambiar ni cerrar el diálogo', () => {
    const { select, outer, tab, focus, key, list } = setup()
    tab()
    focus('s')
    key('ArrowDown')
    key('Escape')
    expect(list()).toBeNull()
    expect(select.value).toBe('')
    expect(outer).not.toHaveBeenCalled()

    tab()
    focus('s')
    key('ArrowDown')
    key('ArrowDown')
    key('Tab')
    expect(select.value).toBe('v1')
    expect(list()).toBeNull()
  })

  it('una opción se puede tocar con el mouse; salir del desplegable cierra la lista', () => {
    const { select, tab, focus, list } = setup()
    tab()
    focus('s')
    const option = [...list()!.querySelectorAll('[role="option"]')].find((o) => o.textContent === 'Opción 3')!
    option.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true }))
    expect(select.value).toBe('v3')
    expect(list()).toBeNull()

    tab()
    focus('s')
    select.dispatchEvent(new FocusEvent('blur'))
    expect(list()).toBeNull()
  })

  it('no abre desplegables deshabilitados ni otros campos', () => {
    const { tab, focus, list } = setup()
    tab()
    focus('off')
    tab()
    focus('a')
    expect(list()).toBeNull()
  })
})
