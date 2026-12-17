/**
 * 確認氣泡：本機 MCP 工具（例如截圖）與 Hermes 的 `approval.request` 要使用者放行時顯示。
 * 逾時沒回答：MCP 由 Main 自己結算；Hermes 那邊沒有本機計時器，這裡代為回答拒絕。
 */

import { APPROVAL_TIMEOUT_MS } from '@shared/constants'
import type { ApprovalRequest } from '@shared/ipc'

export function installApprovalBubbles(): void {
  const container = document.getElementById('approvals')
  if (!container) throw new Error('缺少 #approvals')

  /** 畫面上的氣泡；呼叫回傳的函式就收掉它。 */
  const open = new Map<string, { source: ApprovalRequest['source']; close: () => void }>()

  const answer = (id: string, approved: boolean): void => {
    open.get(id)?.close()
    void window.hermes.respondApproval(id, approved)
  }

  function button(label: string, className: string, onClick: () => void): HTMLButtonElement {
    const node = document.createElement('button')
    node.type = 'button'
    node.className = className
    node.textContent = label
    node.addEventListener('click', onClick)
    return node
  }

  window.hermes.on('app:approval', (request) => {
    const node = document.createElement('div')
    node.className = 'approval'

    const text = document.createElement('p')
    text.textContent = `${request.title}\n${request.detail}`
    node.append(
      text,
      button('同意', 'allow', () => answer(request.id, true)),
      button('拒絕', 'deny', () => answer(request.id, false))
    )
    node.addEventListener('pointermove', () => {
      void window.hermes.setPassthrough(false)
    })

    const timer = setTimeout(() => {
      if (request.source === 'hermes') answer(request.id, false)
      else open.get(request.id)?.close()
    }, APPROVAL_TIMEOUT_MS)

    open.set(request.id, {
      source: request.source,
      close() {
        clearTimeout(timer)
        open.delete(request.id)
        node.remove()
        // 按鈕消失後游標下面可能是透明區，先交還穿透，移到角色上會再收回。
        void window.hermes.setPassthrough(true)
      }
    })
    container.append(node)
  })

  // 開新一輪或打斷：上一輪的 Hermes 核准已經沒有意義。
  window.hermes.on('chat:clear', () => {
    for (const entry of [...open.values()]) if (entry.source === 'hermes') entry.close()
  })
}
