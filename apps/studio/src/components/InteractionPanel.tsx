import { useMemo, useState } from 'react'
import type { InteractionField, InteractionSchema } from '@kemo/client'

interface InteractionPanelProps {
  schema: InteractionSchema
  busy?: boolean
  onSubmit: (decision: Record<string, unknown>) => void
  onCancel: () => void
}

function initialValue(field: InteractionField): unknown {
  if (field.default !== undefined) return field.default
  switch (field.type) {
    case 'single_choice':
      return field.options?.[0]?.value ?? ''
    case 'multi_choice':
      return []
    case 'slider':
    case 'number':
      return field.minimum ?? 0
    case 'text':
      return ''
    default:
      return null
  }
}

/**
 * 按注册包提供的 InteractionSchema 渲染人工交互表单。
 * Phase 1 支持 approve_reject / single_choice / text / number / slider；
 * 其余字段类型显示说明文本。
 */
export function InteractionPanel({ schema, busy, onSubmit, onCancel }: InteractionPanelProps) {
  const [values, setValues] = useState<Record<string, unknown>>(() => {
    const init: Record<string, unknown> = {}
    for (const field of schema.fields) init[field.id] = initialValue(field)
    return init
  })
  const [comment, setComment] = useState('')

  const commentEnabled = schema.comment?.enabled === true
  const hasApproveReject = useMemo(
    () => schema.fields.some((field) => field.type === 'approve_reject'),
    [schema.fields],
  )

  const buildDecision = (override?: Record<string, unknown>) => {
    const decision: Record<string, unknown> = { ...values, ...(override ?? {}) }
    if (commentEnabled && comment.trim()) decision.comment = comment.trim()
    return decision
  }

  const submit = (override?: Record<string, unknown>) => {
    if (busy) return
    onSubmit(buildDecision(override))
  }

  return (
    <div className="interaction-overlay" role="dialog" aria-modal="true" aria-label={schema.title}>
      <div className="interaction-modal">
        <div className="interaction-head">
          <span className="panel-title">人工交互 · waiting_interaction</span>
          {schema.allow_cancel !== false ? (
            <button className="btn" onClick={onCancel} disabled={busy}>
              取消运行
            </button>
          ) : null}
        </div>
        <h2 className="interaction-title">{schema.title}</h2>
        {schema.description ? <p className="interaction-desc">{schema.description}</p> : null}

        <div className="interaction-fields">
          {schema.fields.map((field) => {
            if (field.type === 'approve_reject') {
              return (
                <div className="interaction-approve" key={field.id}>
                  <p className="interaction-field-label">{field.label}</p>
                  <div className="interaction-actions">
                    <button className="btn accent" disabled={busy} onClick={() => submit({ [field.id]: true, approved: true })}>
                      {field.approve_label ?? '批准'}
                    </button>
                    <button className="btn danger" disabled={busy} onClick={() => submit({ [field.id]: false, approved: false })}>
                      {field.reject_label ?? '驳回'}
                    </button>
                  </div>
                </div>
              )
            }
            if (field.type === 'single_choice') {
              return (
                <label className="interaction-field" key={field.id}>
                  <span className="interaction-field-label">{field.label}</span>
                  <select
                    value={String(values[field.id] ?? '')}
                    onChange={(event) => setValues((current) => ({ ...current, [field.id]: event.target.value }))}
                  >
                    {(field.options ?? []).map((option) => (
                      <option key={option.value} value={option.value}>
                        {option.label ?? option.value}
                      </option>
                    ))}
                  </select>
                </label>
              )
            }
            if (field.type === 'text') {
              return (
                <label className="interaction-field" key={field.id}>
                  <span className="interaction-field-label">{field.label}</span>
                  {field.multiline ? (
                    <textarea
                      value={String(values[field.id] ?? '')}
                      maxLength={field.max_length}
                      onChange={(event) => setValues((current) => ({ ...current, [field.id]: event.target.value }))}
                    />
                  ) : (
                    <input
                      value={String(values[field.id] ?? '')}
                      maxLength={field.max_length}
                      onChange={(event) => setValues((current) => ({ ...current, [field.id]: event.target.value }))}
                    />
                  )}
                </label>
              )
            }
            if (field.type === 'number' || field.type === 'slider') {
              return (
                <label className="interaction-field" key={field.id}>
                  <span className="interaction-field-label">{field.label}</span>
                  <input
                    type={field.type === 'slider' ? 'range' : 'number'}
                    value={Number(values[field.id] ?? 0)}
                    min={field.minimum}
                    max={field.maximum}
                    step={field.step}
                    onChange={(event) => setValues((current) => ({ ...current, [field.id]: Number(event.target.value) }))}
                  />
                </label>
              )
            }
            return (
              <p className="interaction-unsupported" key={field.id}>
                {field.label}（字段类型 {field.type} 暂未提供内置表单）
              </p>
            )
          })}

          {commentEnabled ? (
            <label className="interaction-field">
              <span className="interaction-field-label">备注</span>
              <textarea
                placeholder={schema.comment?.placeholder ?? '可选备注'}
                value={comment}
                maxLength={schema.comment?.max_length}
                onChange={(event) => setComment(event.target.value)}
              />
            </label>
          ) : null}
        </div>

        <div className="interaction-foot">
          <span className="interaction-hint">决策会通过 runtime event 回填给执行器，运行随后继续。</span>
          {hasApproveReject ? null : (
            <button className="btn accent" disabled={busy} onClick={() => submit()}>
              {schema.submit_label ?? '提交决策'}
            </button>
          )}
        </div>
      </div>
    </div>
  )
}
