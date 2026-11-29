import type { TableContext } from './table-commands'
import { TABLE_LABELS, TABLE_MENU_GROUPS, type TableCommand } from '../../../shared/table-actions'

// Simple line icons match the 1.75px Lucide strokes of the workbench menus.
const paths = {
  table: 'M3.5 4.5h17v15h-17z M3.5 10h17 M9 4.5v15',
  copy: 'M9 8h11v13H9z M16 5V3H4v14h2',
  cut: 'M20 4 8 16 M14 14l6 6 M8 8l3.5 3.5 M9 6a3 3 0 1 1-6 0 3 3 0 1 1 6 0z M9 18a3 3 0 1 1-6 0 3 3 0 1 1 6 0z',
  rows: 'M3.5 4.5h17v15h-17z M3.5 9.5h17 M3.5 14.5h17',
  columns: 'M3.5 4.5h17v15h-17z M9 4.5v15 M15 4.5v15',
  up: 'M12 20V4 M6 10l6-6 6 6',
  down: 'M12 4v16 M6 14l6 6 6-6',
  left: 'M20 12H4 M10 6l-6 6 6 6',
  right: 'M4 12h16 M14 6l6 6-6 6',
  add: 'M12 5v14 M5 12h14',
  remove: 'M4 6h16 M9 6V3.5h6V6 M7 6l1 14.5h8L17 6 M10.5 10v7 M13.5 10v7',
  chevron: 'm9 6 6 6-6 6',
}

function icon(name: keyof typeof paths): SVGElement {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg')
  svg.setAttribute('viewBox', '0 0 24 24')
  svg.setAttribute('aria-hidden', 'true')
  svg.setAttribute('focusable', 'false')
  const path = document.createElementNS(svg.namespaceURI, 'path')
  path.setAttribute('d', paths[name])
  svg.append(path)
  return svg
}

export function tableHandleIcon(): SVGElement {
  return icon('table')
}

const actionIcons: Partial<Record<TableCommand, keyof typeof paths>> = {
  copyTable: 'copy', cutTable: 'cut', moveTableUp: 'up', moveTableDown: 'down',
  moveRowUp: 'up', moveRowDown: 'down', moveColumnLeft: 'left', moveColumnRight: 'right',
  deleteTable: 'remove', deleteRow: 'remove', deleteColumn: 'remove',
}

/** The editor retains focus on a pointer open, so Delete and clipboard keys still
 * target the whole selected table. A keyboard open focuses the first menu item. */
export function openTableMenu(
  anchor: HTMLButtonElement,
  context: TableContext,
  keyboard: boolean,
  choose: (action: TableCommand, inCell: boolean) => void,
  refocus: () => void,
  closed: () => void,
): () => void {
  const menu = document.createElement('div')
  menu.className = 'cm-lp-table-corner-menu'
  menu.setAttribute('role', 'menu')
  menu.setAttribute('aria-label', '表格操作')
  const mac = /Mac/i.test(navigator.platform)
  const shortcuts: Partial<Record<TableCommand, string>> = { copyTable: mac ? '⌘C' : 'Ctrl+C', cutTable: mac ? '⌘X' : 'Ctrl+X', deleteTable: mac ? '⌫' : 'Del' }
  const listeners = new AbortController()
  const options = { capture: true, signal: listeners.signal }
  const viewport = anchor.closest('.cm-scroller')

  function dismiss() {
    listeners.abort()
    menu.remove()
    anchor.setAttribute('aria-expanded', 'false')
    closed()
  }

  function position() {
    const gap = 5
    const rect = anchor.getBoundingClientRect()
    const below = window.innerHeight - rect.bottom - gap - 8
    const above = rect.top - gap - 8
    const upwards = menu.scrollHeight > below && above > below
    menu.style.maxHeight = `${Math.max(1, upwards ? above : below)}px`
    menu.style.left = `${Math.max(8, Math.min(rect.left, window.innerWidth - menu.offsetWidth - 8))}px`
    menu.style.top = `${upwards ? Math.max(8, rect.top - gap - menu.offsetHeight) : rect.bottom + gap}px`
  }

  for (const group of TABLE_MENU_GROUPS) {
    const section = document.createElement(group.label ? 'details' : 'div')
    section.className = group.label ? 'cm-lp-table-menu-axis' : 'cm-lp-table-menu-group'
    section.setAttribute('role', 'group')
    if (group.label) {
      const row = group.label === '行操作'
      const title = document.createElement('summary')
      title.className = 'cm-lp-table-corner-label'
      title.setAttribute('role', 'menuitem')
      title.setAttribute('aria-expanded', 'false')
      title.tabIndex = -1
      title.append(icon(row ? 'rows' : 'columns'), row ? `第 ${context.row + 1} 行` : `第 ${context.column + 1} 列`, icon('chevron'))
      section.append(title)
      section.addEventListener('toggle', () => {
        const open = section.hasAttribute('open')
        title.setAttribute('aria-expanded', String(open))
        if (open) {
          for (const other of menu.querySelectorAll('details[open]'))
            if (other !== section) other.removeAttribute('open')
        }
        if (menu.isConnected) position()
      })
    }
    for (const action of group.actions) {
      if (action === 'selectTable') continue
      const item = document.createElement('button')
      item.type = 'button'
      item.tabIndex = -1
      item.className = 'cm-lp-table-corner-item'
      item.dataset.action = action
      item.setAttribute('role', 'menuitem')
      item.setAttribute('aria-label', TABLE_LABELS[action])
      item.disabled = !context.can[action]
      item.append(icon(actionIcons[action] ?? 'add'), TABLE_LABELS[action])
      const shortcut = shortcuts[action]
      if (shortcut) {
        const hint = document.createElement('kbd')
        hint.setAttribute('aria-hidden', 'true')
        hint.textContent = shortcut
        item.append(hint)
      }
      item.addEventListener('mousedown', event => event.preventDefault())
      item.addEventListener('click', () => {
        dismiss()
        refocus()
        choose(action, !!group.label)
      })
      section.append(item)
    }
    menu.append(section)
  }

  const visibleItems = (): HTMLElement[] => [...menu.querySelectorAll<HTMLElement>('[role="menuitem"]:not(:disabled)')]
    .filter(item => item.tagName === 'SUMMARY' || !item.closest('details:not([open])'))
  function keydown(event: KeyboardEvent) {
    const target = event.target as HTMLElement
    const inside = menu.contains(target)
    if (event.key === 'Escape' || (inside && event.key === 'Tab')) {
      event.preventDefault()
      event.stopPropagation()
      dismiss()
      refocus()
      return
    }
    const axis = inside ? target.closest('details') : null
    if (axis && (event.key === 'ArrowLeft' || event.key === 'ArrowRight')) {
      event.preventDefault()
      event.stopPropagation()
      axis.open = event.key === 'ArrowRight'
      const item = axis.open ? axis.querySelector<HTMLButtonElement>('button:enabled') : axis.querySelector('summary')
      item?.focus({ preventScroll: true })
      return
    }
    if (['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key) && !event.metaKey && !event.ctrlKey) {
      const items = visibleItems()
      const index = items.indexOf(target)
      let next = 0
      if (event.key === 'End') next = items.length - 1
      if (event.key === 'ArrowDown') next = (index + 1) % items.length
      if (event.key === 'ArrowUp') next = (Math.max(index, 0) + items.length - 1) % items.length
      event.preventDefault()
      event.stopPropagation()
      items[next]?.focus({ preventScroll: true })
      items[next]?.scrollIntoView({ block: 'nearest' })
      return
    }
    if (inside) {
      const key = event.key.toLowerCase()
      let action: TableCommand | undefined
      if (!event.altKey && !event.shiftKey && (mac ? event.metaKey : event.ctrlKey)) {
        if (key === 'c') action = 'copyTable'
        if (key === 'x') action = 'cutTable'
      }
      if (key === 'delete' || key === 'backspace') action = 'deleteTable'
      if (action) {
        event.preventDefault()
        event.stopPropagation()
        menu.querySelector<HTMLButtonElement>(`[data-action="${action}"]`)?.click()
      }
    }
    else {
      dismiss()
    }
  }

  document.body.append(menu)
  anchor.setAttribute('aria-expanded', 'true')
  position()
  window.addEventListener('mousedown', (event) => {
    if (!menu.contains(event.target as Node) && !anchor.contains(event.target as Node)) dismiss()
  }, options)
  window.addEventListener('focusin', (event) => {
    if (!menu.contains(event.target as Node) && !anchor.contains(event.target as Node)) dismiss()
  }, options)
  window.addEventListener('scroll', (event) => {
    if (menu.contains(event.target as Node)) return
    // Selecting a table can finish a pending scroll on the next frame.
    // Keep the menu attached while its corner is still visible.
    const rect = anchor.getBoundingClientRect()
    const bounds = viewport?.getBoundingClientRect()
    if (bounds && (rect.bottom <= bounds.top || rect.top >= bounds.bottom || rect.right <= bounds.left || rect.left >= bounds.right)) dismiss()
    else position()
  }, options)
  window.addEventListener('keydown', keydown, options)
  window.addEventListener('resize', dismiss, options)
  window.addEventListener('blur', dismiss, { signal: listeners.signal })
  if (keyboard) visibleItems()[0]?.focus({ preventScroll: true })
  return dismiss
}
