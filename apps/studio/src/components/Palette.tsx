import { useMemo, useState } from 'react'
import type { ModuleInfo, PackageInfo } from '@kemo/client'
import { moduleGlyph, moduleKindLabel } from '../lib/flow'

interface PaletteProps {
  packages: PackageInfo[]
  modules: ModuleInfo[]
  loading: boolean
  onAdd: (moduleRef: string) => void
  onReload: () => void
}

export function Palette({ packages, modules, loading, onAdd, onReload }: PaletteProps) {
  const [query, setQuery] = useState('')

  const groups = useMemo(() => {
    const needle = query.trim().toLowerCase()
    const byPackage = new Map<string, { pkg?: PackageInfo; modules: ModuleInfo[] }>()
    for (const pkg of packages) {
      byPackage.set(pkg.id, { pkg, modules: [] })
    }
    for (const module of modules) {
      const display = `${module.display.name} ${module.display.description ?? ''} ${module.ref} ${module.module_type}`.toLowerCase()
      if (needle && !display.includes(needle)) continue
      const group = byPackage.get(module.package) ?? { modules: [] }
      group.modules.push(module)
      byPackage.set(module.package, group)
    }
    return [...byPackage.values()].filter((group) => group.modules.length > 0)
  }, [modules, packages, query])

  return (
    <aside className="palette">
      <div className="panel-head">
        <span className="panel-title">模块调色板</span>
        <button className="icon-btn" title="重新读取注册包" onClick={onReload} disabled={loading}>
          {loading ? '…' : '⟳'}
        </button>
      </div>

      <div className="palette-search">
        <input
          value={query}
          onChange={(event) => setQuery(event.target.value)}
          placeholder="搜索模块 / 包 / 类型"
          aria-label="搜索模块"
        />
      </div>

      <div className="palette-scroll">
        {groups.length === 0 && !loading ? (
          <div className="empty-hint">
            没有可用的注册模块。
            <br />
            在 <code>extensions/</code> 下放置包含 <code>kemo.manifest.json</code> 的包，然后点击右上角 ⟳。
          </div>
        ) : null}

        {groups.map(({ pkg, modules: groupModules }) => (
          <div className="pkg-group" key={pkg?.id ?? groupModules[0]?.package ?? 'unknown'}>
            <div className="pkg-title">
              <span>{pkg?.display.name ?? groupModules[0]?.package}</span>
              <span className={`pkg-badge ${pkg?.source ?? ''}`}>{pkg?.source ?? 'package'}</span>
            </div>
            {groupModules.map((module) => (
              <button
                key={module.ref}
                className="module-item"
                draggable
                onDragStart={(event) => {
                  event.dataTransfer.setData('application/kemo-module', module.ref)
                  event.dataTransfer.effectAllowed = 'copy'
                }}
                onClick={() => onAdd(module.ref)}
                title={`${module.ref} · ${module.display.description ?? ''}`}
              >
                <span className={`module-glyph tone-${module.module_type}`}>{moduleGlyph(module)}</span>
                <span className="module-meta">
                  <span className="module-name">{module.display.name}</span>
                  <span className="module-sub">
                    {moduleKindLabel(module)} · {module.ref.split('/').pop()}
                  </span>
                </span>
              </button>
            ))}
          </div>
        ))}
      </div>
    </aside>
  )
}
