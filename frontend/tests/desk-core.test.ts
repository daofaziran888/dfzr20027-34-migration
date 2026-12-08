/**
 * field-notebook v1→v2 迁移/核验纯内核测试（无浏览器依赖）。
 */
import { describe, expect, it } from 'vitest'
import {
  sourceKeyFor,
  normalizeObservation,
  assessCompleteness,
  mergeSource,
  parseExportBundle,
  decideClaim,
  upsertPatrolTodo,
  pointCodeOf,
  formatCoordinates,
} from '../public/desk/core.js'

const P05_A = {
  id: 'P05-OBS-0001',
  site: 'P05 五号闸口',
  note: '材料一：沙袋齐备',
  point: { lat: 24.31234, lon: 113.51234, accuracy: 8 },
  created: '2026-09-01T08:15:00.000Z',
}
const P05_B = {
  id: 'P05-OBS-0002',
  site: 'P05 五号闸口',
  note: '材料二：水泵试机正常',
  point: { lat: 24.3125, lon: 113.5126, accuracy: 12 },
  created: '2026-09-01T09:42:30.000Z',
}

describe('来源键与身份保持', () => {
  it('同一原 ID 在旧库/导出/旧窗口映射到同一 sourceKey', () => {
    expect(sourceKeyFor('P05-OBS-0001')).toBe('v1-obs:P05-OBS-0001')
    const db = normalizeObservation(P05_A, { origin: 'field-notebook-v1@1' })
    const exp = normalizeObservation(P05_A, { origin: 'field-notebook-v1:export' })
    expect(db.sourceKey).toBe(exp.sourceKey)
  })

  it('规范化后保留原 ID、坐标与原始时间，不被当前时间覆盖', () => {
    const s = normalizeObservation(P05_B, { now: () => '2026-12-08T00:00:00.000Z' })
    expect(s.originalId).toBe('P05-OBS-0002')
    expect(s.originCreated).toBe('2026-09-01T09:42:30.000Z')
    expect(s.point).toEqual({ lat: 24.3125, lon: 113.5126, accuracy: 12 })
    expect(s.complete).toBe(true)
    expect(formatCoordinates(s.point)).toContain('24.31250')
  })

  it('能从 site 文本识别 P05/P06 点位编号', () => {
    expect(pointCodeOf(P05_A)).toBe('P05')
    expect(pointCodeOf({ site: 'P06 六号排洪渠' })).toBe('P06')
    expect(pointCodeOf({ 点位编号: 'PT-XC-05', site: '新城区泵站' })).toBe('PT-XC-05')
  })

  it('兼容顶层经纬度形态的坐标', () => {
    const s = normalizeObservation({ id: 'X1', site: 'P07', lat: 24.1, lon: 113.1, created: '2026-09-01T00:00:00.000Z' })
    expect(s.complete).toBe(true)
    expect(s.point).toMatchObject({ lat: 24.1, lon: 113.1 })
  })

  it('缺 ID/时间/坐标的 P06 未完成草稿判为不完整并列出缺失项', () => {
    const draft = { id: 'P06-DRAFT-1', site: 'P06 六号排洪渠', note: '迟到写入未结束', point: null }
    const s = normalizeObservation(draft)
    expect(s.complete).toBe(false)
    expect(assessCompleteness(s).missing).toEqual(expect.arrayContaining(['原始时间', '坐标']))
  })

  it('合并多通道来源时已有身份字段不被后到载荷改写', () => {
    const first = normalizeObservation(P05_A, { origin: 'field-notebook-v1@1' })
    const later = normalizeObservation(
      { ...P05_A, created: '2026-12-08T10:00:00.000Z', point: { lat: 1, lon: 2 } },
      { origin: 'field-notebook-v1:export' },
    )
    const merged = mergeSource(first, later)
    expect(merged.originCreated).toBe('2026-09-01T08:15:00.000Z')
    expect(merged.point.lat).toBe(24.31234)
    expect(merged.channels).toContain('field-notebook-v1@1')
    expect(merged.channels).toContain('field-notebook-v1:export')
  })
})

describe('导出原件解析', () => {
  it('接受旧版导出的 JSON 数组、包裹对象与单条', () => {
    const a = parseExportBundle(JSON.stringify([P05_A, P05_B]))
    expect(a).toHaveLength(2)
    expect(a[0].origin).toBe('field-notebook-v1:export')
    const b = parseExportBundle({ observations: [P05_A] })
    expect(b).toHaveLength(1)
    const c = parseExportBundle(P05_A)
    expect(c[0].originalId).toBe('P05-OBS-0001')
  })

  it('非法 JSON 给出可读错误', () => {
    expect(() => parseExportBundle('not json')).toThrow(/JSON/)
    expect(() => parseExportBundle({ foo: 1 })).toThrow(/没有可识别/)
  })
})

describe('巡检核验领取幂等', () => {
  const now = () => '2026-12-08T09:00:00.000Z'
  const uid = () => 'abc123def456'

  it('首次领取生成回执、待办与巡检行载荷，时间用原始时间', () => {
    const source = normalizeObservation(P05_A)
    const d = decideClaim({ source, now, uid })
    expect(d.ok).toBe(true)
    expect(d.duplicate).toBe(false)
    expect(d.receipt.acceptance).toBe('已受理')
    expect(d.receipt.originCreated).toBe(P05_A.created)
    expect(d.task.taskKey).toBe('patrol:v1-obs:P05-OBS-0001')
    expect(d.todoRow['点位编号']).toBe('P05')
    expect(d.todoRow['来源键']).toBe('v1-obs:P05-OBS-0001')
    expect(d.todoRow['原始时间']).toBe(P05_A.created)
  })

  it('用同一原 ID 双次领取：第二次返回原回执且不新建', () => {
    const source = normalizeObservation(P05_A)
    const first = decideClaim({ source, now, uid })
    const second = decideClaim({ source, existingReceipt: first.receipt, now, uid })
    expect(second.ok).toBe(true)
    expect(second.duplicate).toBe(true)
    expect(second.receipt.receiptNo).toBe(first.receipt.receiptNo)
  })

  it('不完整观察被拒绝且不产生回执', () => {
    const incomplete = normalizeObservation({ id: 'P06-X', site: 'P06', note: 'x' })
    const d = decideClaim({ source: incomplete, now, uid })
    expect(d.ok).toBe(false)
    expect(d.code).toBe('INCOMPLETE_SOURCE')
    expect(d.error).toContain('不能进入巡检核验')
  })

  it('巡检待办按来源键幂等 upsert，重复提交只产生一行', () => {
    const source = normalizeObservation(P05_A)
    const d1 = decideClaim({ source, now, uid })
    const r1 = upsertPatrolTodo([], d1.todoRow)
    expect(r1.existed).toBe(false)
    expect(r1.row.id).toBe(1)
    const d2 = decideClaim({ source, existingReceipt: d1.receipt, now, uid })
    const r2 = upsertPatrolTodo(r1.rows, d2.todoRow ?? d1.todoRow)
    // duplicate 决策不返回 todoRow，调用方用原回执重建同一行载荷
    const r2b = upsertPatrolTodo(r1.rows, { ...d1.todoRow, 核验时间: now() })
    expect(r2b.existed).toBe(true)
    expect(r2b.rows).toHaveLength(1)
    expect(r2b.row.id).toBe(1)
    // 另一条 P05 材料生成第二行（不同来源），P05 共两条原件各一个待办
    const sourceB = normalizeObservation(P05_B)
    const dB = decideClaim({ source: sourceB, now, uid })
    const r3 = upsertPatrolTodo(r2b.rows, dB.todoRow)
    expect(r3.rows).toHaveLength(2)
    expect(r3.row['来源ID']).toBe('P05-OBS-0002')
  })
})
