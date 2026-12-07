import { beforeAll, describe, expect, it } from 'vitest'
import { DB_URL, client, ensureUser, sql } from './helpers'

const PW = 'Secret-pass-123'
const u = Date.now().toString(36)
// test shortcut: jump a document to a status without running an approval round (owner-only bypass in fn_document_guard)
const force = (publicId: string, status: string) =>
  sql(`SELECT set_config('purchasing.recalc','1',false); UPDATE tr_document SET "Status"='${status}' WHERE "PublicId"='${publicId}'`)
const status = async (publicId: string) => (await sql(`SELECT "Status" FROM tr_document WHERE "PublicId"=$1`, [publicId]))[0].Status

describe.skipIf(!DB_URL)('procurement flow: PR → PO → GR quantities and lifecycle (real Postgres)', () => {
  const c = client()
  let bp = '', other = '', uom = 0, pc = 0, pt = 0, dept = 0, cat = 0

  beforeAll(async () => {
    await ensureUser(`flow-${u}@test.local`, PW, 'ALL')
    expect((await c.login(`flow-${u}@test.local`, PW)).status).toBe(200)
    const mk = async (n: string) => (await sql(`INSERT INTO mst_business_partner ("EntityType","LegalName","BpCode") VALUES ('COMPANY',$1,$1) RETURNING "PublicId"`, [n]))[0].PublicId
    bp = await mk(`V1${u}`); other = await mk(`V2${u}`)
    const id = async (t: string, extra = '', vals = '') => (await sql(`INSERT INTO ${t} ("Code","Name"${extra}) VALUES ($1,$1${vals}) RETURNING "Id"`, [`F${u}`]))[0].Id
    uom = await id('mst_uom'); pc = await id('mst_purchase_class'); pt = await id('mst_payment_term', ',"DueDays"', ',30')
    dept = await id('mst_department'); cat = await id('mst_category')
  })

  const po = (lines: object[], extra: object = {}, vendor = bp) =>
    c.post('/po', { title: 'PO flow', bpId: vendor, purchaseClassId: pc, paymentTermId: pt, lines, ...extra })

  it('orders an approved PR line once, receives within the PO and moves the PO status', async () => {
    const pr = await c.post('/pr', { title: 'PR flow', requiredDate: '2030-01-01', departmentId: dept, purchaseClassId: pc, lines: [{ description: 'Kertas', uomId: uom, quantity: 10, detail: 'A4 80gsm', purpose: 'Kantor' }] })
    expect(pr.status, JSON.stringify(pr.json)).toBe(201)
    const prLine = (await c.get(`/pr/${pr.json.data.id}/lines`)).json.data[0]
    expect(prLine.detail).toBe('A4 80gsm')

    // a draft PR cannot be sourced
    expect((await po([{ description: 'Kertas', uomId: uom, quantity: 4, unitPrice: 1000, prLineId: prLine.id }])).status).toBe(422)
    await force(pr.json.data.id, 'APPROVED')

    const first = await po([{ description: 'Kertas', uomId: uom, quantity: 6, unitPrice: 1000, prLineId: prLine.id }])
    expect(first.status, JSON.stringify(first.json)).toBe(201)
    const over = await po([{ description: 'Kertas', uomId: uom, quantity: 5, unitPrice: 1000, prLineId: prLine.id }])
    expect(over.status).toBe(422)
    expect(over.json.error.message).toContain('only 4 left')
    expect((await c.get(`/pr/${pr.json.data.id}/lines`)).json.data[0].remainingQty).toBe('4.0000')

    // approved POs are frozen
    const poId = first.json.data.id
    await force(poId, 'APPROVED')
    expect((await c.patch(`/po/${poId}`, { title: 'x2', bpId: bp, purchaseClassId: pc, paymentTermId: pt, lines: [{ description: 'k', uomId: uom, quantity: 1, unitPrice: 1 }] })).status).toBe(422)

    const poLine = (await c.get(`/po/${poId}/lines`)).json.data[0]
    const gr = (q: number, acc: number, rej = 0) => c.post('/gr', { title: 'GR flow', poId, receivedDate: '2030-01-02', lines: [{ poLineId: poLine.id, receivedQty: q, acceptedQty: acc, rejectedQty: rej }] })
    expect((await gr(7, 7)).status).toBe(422) // more than ordered
    expect((await gr(4, 3)).status).toBe(422) // accepted + rejected ≠ received
    const g1 = await gr(4, 3, 1)
    expect(g1.status, JSON.stringify(g1.json)).toBe(201)
    expect((await gr(4, 4)).status).toBe(422) // the draft above already claims 3 of 6

    expect((await c.post(`/gr/${g1.json.data.id}/submit`)).json.data.status).toBe('POSTED')
    expect(await status(poId)).toBe('PARTIALLY_RECEIVED') // APPROVED → ISSUED → PARTIALLY_RECEIVED

    const g2 = await gr(3, 3)
    await c.post(`/gr/${g2.json.data.id}/submit`)
    expect(await status(poId)).toBe('RECEIVED')
    expect((await c.post(`/po/${poId}/close`, {})).json.data.status).toBe('CLOSED')

    const rel = (await c.get(`/documents/${poId}/related`)).json.data
    expect(rel.filter((r: any) => r.relation === 'source').map((r: any) => r.docType)).toEqual(['PR'])
    expect(rel.filter((r: any) => r.docType === 'GR')).toHaveLength(2)
  })

  it('a PO on a quotation needs it awarded and from the same vendor', async () => {
    const rfq = await c.post('/rfq', { title: 'RFQ flow', submissionDeadline: '2030-01-01T10:00', vendorIds: [bp, other], lines: [{ description: 'Laptop', categoryId: cat, uomId: uom, quantity: 2 }] })
    expect(rfq.status, JSON.stringify(rfq.json)).toBe(201)
    expect((await c.post(`/rfq/${rfq.json.data.id}/submit`)).status).toBe(200)
    const rfqLine = (await c.get(`/rfq/${rfq.json.data.id}/lines`)).json.data[0]
    const quote = async (vendor: string, price: number) => {
      const q = await c.post('/quotations', { title: 'Quote', rfqId: rfq.json.data.id, bpId: vendor, lines: [{ rfqLineId: rfqLine.id, quantity: 2, unitPrice: price }] })
      expect(q.status, JSON.stringify(q.json)).toBe(201)
      await c.post(`/quotations/${q.json.data.id}/submit`)
      return q.json.data.id as string
    }
    const q1 = await quote(bp, 100), q2 = await quote(other, 90)
    const cmp = (await c.get(`/rfq/${rfq.json.data.id}/quotations`)).json.data
    expect(cmp.map((x: any) => x.id)).toEqual([q2, q1]) // cheapest first

    const quoLineId = (await sql(`SELECT l."Id" FROM tr_quotation_line l JOIN tr_document d ON d."Id"=l."QuotationId" WHERE d."PublicId"=$1`, [q1]))[0].Id
    const line = [{ description: 'Laptop', uomId: uom, quantity: 2, unitPrice: 100, quotationLineId: quoLineId }]
    expect((await po(line, { quotationId: q1 })).status).toBe(422) // not awarded yet

    expect((await c.post(`/quotations/${q1}/award`, {})).json.data.status).toBe('AWARDED')
    expect(await status(q2)).toBe('NOT_AWARDED')
    expect(await status(rfq.json.data.id)).toBe('CLOSED')

    expect((await po(line, { quotationId: q1 }, other)).status).toBe(422) // other vendor
    const ok = await po(line, { quotationId: q1 })
    expect(ok.status, JSON.stringify(ok.json)).toBe(201)
    const rel = (await c.get(`/documents/${q1}/related`)).json.data
    expect(rel.map((r: any) => `${r.docType}:${r.relation}`).sort()).toEqual(['PO:derived', 'RFQ:source'])
  })
})
