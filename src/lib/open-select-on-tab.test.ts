import { afterEach, describe, expect, it, vi } from 'vitest'
import { installOpenSelectOnTab } from './open-select-on-tab'

describe('desplegables que se abren con Tab', () => {
  let uninstall = () => {}
  afterEach(() => {
    uninstall()
    document.body.innerHTML = ''
    delete (HTMLSelectElement.prototype as { showPicker?: unknown }).showPicker
  })

  function setup() {
    document.body.innerHTML = `
      <input id="a" />
      <select id="s"><option>Uno</option><option>Dos</option></select>
      <select id="off" disabled><option>Uno</option></select>
      <select id="multi" multiple><option>Uno</option></select>`
    const picker = vi.fn()
    Object.defineProperty(HTMLSelectElement.prototype, 'showPicker', { value: picker, configurable: true, writable: true })
    uninstall = installOpenSelectOnTab()
    const tab = () => document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', bubbles: true }))
    const focus = (id: string) => document.getElementById(id)!.dispatchEvent(new FocusEvent('focusin', { bubbles: true }))
    return { picker, tab, focus }
  }

  it('al llegar con Tab abre la lista de opciones', () => {
    const { picker, tab, focus } = setup()
    tab()
    focus('s')
    expect(picker).toHaveBeenCalledOnce()
  })

  it('con el mouse (sin Tab) no hace nada distinto', () => {
    const { picker, focus } = setup()
    focus('s')
    expect(picker).not.toHaveBeenCalled()
  })

  it('no abre desplegables deshabilitados ni de varias opciones, ni los campos que no son desplegables', () => {
    const { picker, tab, focus } = setup()
    for (const id of ['off', 'multi', 'a']) {
      tab()
      focus(id)
    }
    expect(picker).not.toHaveBeenCalled()
  })

  it('si el navegador no deja abrirla, no rompe nada', () => {
    const { picker, tab, focus } = setup()
    picker.mockImplementation(() => {
      throw new DOMException('Sin gesto del usuario', 'NotAllowedError')
    })
    tab()
    expect(() => focus('s')).not.toThrow()
  })
})
