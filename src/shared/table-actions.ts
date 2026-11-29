export const TABLE_LABELS = {
  copyTable: '复制整个表格',
  cutTable: '剪切整个表格',
  selectTable: '选中整个表格',
  insertRowAbove: '在上方插入行',
  insertRowBelow: '在下方插入行',
  moveRowUp: '上移当前行',
  moveRowDown: '下移当前行',
  deleteRow: '删除当前行',
  insertColumnLeft: '在左侧插入列',
  insertColumnRight: '在右侧插入列',
  moveColumnLeft: '左移当前列',
  moveColumnRight: '右移当前列',
  deleteColumn: '删除当前列',
  moveTableUp: '上移整个表格',
  moveTableDown: '下移整个表格',
  deleteTable: '删除整个表格',
} as const

export type TableCommand = keyof typeof TABLE_LABELS
export type TableAvailability = Record<TableCommand, boolean>

export const TABLE_MENU_GROUPS: { label?: string, actions: TableCommand[] }[] = [
  { actions: ['copyTable', 'cutTable', 'selectTable'] },
  { label: '行操作', actions: ['insertRowAbove', 'insertRowBelow', 'moveRowUp', 'moveRowDown', 'deleteRow'] },
  { label: '列操作', actions: ['insertColumnLeft', 'insertColumnRight', 'moveColumnLeft', 'moveColumnRight', 'deleteColumn'] },
  { actions: ['moveTableUp', 'moveTableDown', 'deleteTable'] },
]

export function tableActionFor(id: string): TableCommand | undefined {
  const name = id.slice('table.'.length)
  if (id.startsWith('table.') && Object.prototype.hasOwnProperty.call(TABLE_LABELS, name))
    return name as TableCommand
  return undefined
}
