import { useLayoutEffect, useRef, type PointerEvent } from 'react'
import { ViewportPortal, useReactFlow } from '@xyflow/react'
import type { StudioFlowNode, useEditors } from '../lib/editors'
import type { Section } from '../lib/flow'
import { Icon } from './Icon'

type Edit = ReturnType<typeof useEditors>['edit']
export type SectionDraft = { ids: string[]; section?: Section }

export function SectionDialog({ draft, close, save }: {
  draft: SectionDraft; close: () => void; save: (name: string) => void
}) {
  const dialog = useRef<HTMLDialogElement>(null)
  useLayoutEffect(() => {
    const el = dialog.current!
    el.showModal()
    el.querySelector('input')?.select()
    return () => el.close()
  }, [])
  return <dialog ref={dialog} className="resource-dialog" onCancel={close} aria-label="画布分区">
    <form onSubmit={e => {
      e.preventDefault()
      const name = String(new FormData(e.currentTarget).get('name')).trim()
      if (name) save(name)
    }}>
      <section className="field">
        <label htmlFor="section-name">{draft.section ? '重命名分区' : '创建分区'} · {draft.ids.length} 个节点</label>
        <input id="section-name" name="name" required maxLength={48} pattern=".*[^ ]+.*"
          defaultValue={draft.section?.name} placeholder="例如：输入、处理、输出" />
      </section>
      <footer><button className="btn" type="button" onClick={close}>取消</button>
        <button className="btn accent" type="submit">确定</button></footer>
    </form>
  </dialog>
}

export function Sections({ nodes, edit, rename, remove, snap }: {
  nodes: StudioFlowNode[]; edit: Edit; rename: (draft: SectionDraft) => void
  remove: (ids: string[]) => void; snap: boolean
}) {
  const { getZoom } = useReactFlow()
  const drag = useRef<{ token: symbol; x: number; y: number; origins: Map<string, StudioFlowNode['position']> } | null>(null)
  const groups = new Map<string, StudioFlowNode[]>()
  for (const node of nodes) {
    const id = node.data.section?.id
    if (!id) continue
    if (!groups.has(id)) groups.set(id, [])
    groups.get(id)!.push(node)
  }
  function move(e: PointerEvent) {
    const state = drag.current
    if (!state || !e.currentTarget.hasPointerCapture(e.pointerId)) return
    const offset = (n: number) => snap ? Math.round(n / getZoom() / 20) * 20 : n / getZoom()
    const dx = offset(e.clientX - state.x), dy = offset(e.clientY - state.y)
    edit(current => {
      let moved = false
      const nodes = current.nodes.map(node => {
        const at = state.origins.get(node.id)
        if (!at || (node.position.x === at.x + dx && node.position.y === at.y + dy)) return node
        moved = true
        return { ...node, position: { x: at.x + dx, y: at.y + dy } }
      })
      return moved ? { nodes } : {}
    }, state.token)
  }
  return <ViewportPortal>
    {[...groups].map(([id, members]) => {
      const ids = members.map(n => n.id)
      const section = members[0].data.section!
      const left = Math.min(...members.map(n => n.position.x)) - 24
      const top = Math.min(...members.map(n => n.position.y)) - 52
      const width = Math.max(...members.map(n => n.position.x + (n.measured?.width ?? 216))) + 24 - left
      const height = Math.max(...members.map(n => n.position.y + (n.measured?.height ?? 100))) + 24 - top
      return <div key={id} className="flow-section" style={{ left, top, width, height }}>
        <div className="section-head nopan nodrag" onContextMenu={e => { e.preventDefault(); rename({ ids, section }) }}>
          <button type="button" className="section-grip" title={section.name + ' · 拖动分区，双击重命名'}
            onDoubleClick={() => rename({ ids, section })}
            onPointerDown={e => {
              if (e.button !== 0) return
              e.currentTarget.setPointerCapture(e.pointerId)
              drag.current = { token: Symbol(), x: e.clientX, y: e.clientY, origins: new Map(members.map(n => [n.id, n.position])) }
            }} onPointerMove={move} onLostPointerCapture={() => { drag.current = null }}>
            <Icon name="section" size={14} /><span>{section.name}</span><small>{ids.length}</small>
          </button>
          <button className="tool" title="重命名分区" onClick={() => rename({ ids, section })}><Icon name="edit" size={13} /></button>
          <button className="tool" title="解散分区，保留节点" onClick={() => remove(ids)}><Icon name="close" size={14} /></button>
        </div>
      </div>
    })}
  </ViewportPortal>
}
