/**
 * 應用的原生選單模板：托盤與角色右鍵選單共用同一份（總體計畫 §2.3 的四種模式）。
 */

import { Menu, app, type MenuItemConstructorOptions } from 'electron'
import type { BrowserWindow } from 'electron'
import { MODE_LABELS, MODE_ORDER } from '@shared/constants'
import type { Hub } from './hub'

export function buildAppMenu(hub: Hub, win: BrowserWindow): Menu {
  const template: MenuItemConstructorOptions[] = [
    ...MODE_ORDER.map((mode) => ({
      label: MODE_LABELS[mode],
      type: 'radio' as const,
      checked: hub.mode === mode,
      click: () => hub.setMode(mode)
    })),
    { type: 'separator' as const },
    {
      label: win.isVisible() ? '隱藏角色' : '顯示角色',
      click: () => (win.isVisible() ? win.hide() : win.show())
    },
    { type: 'separator' as const },
    { label: '結束', click: () => app.quit() }
  ]
  return Menu.buildFromTemplate(template)
}