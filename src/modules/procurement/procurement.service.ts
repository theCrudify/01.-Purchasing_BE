import type { Db } from '../../core/db'
import type { ListQuery } from '../../core/list-query'
import type { Actor } from '../../core/types'
import { HttpError, forbidden } from '../../core/errors'
import type { Queryable } from '../../core/db'
import { submitForApproval } from '../approval/approval.engine'
import { assignNumber, changeStatus, createDraft, loadDocument, type DocRow, type WfActor } from '../document/document.core'
import { DocumentRepository } from '../document/document.repository'
import { registerDocType } from '../document/document.registry'
import { EDITABLE_STATUSES } from '../document/document.schema'
import { ProcurementRepository } from './procurement.repository'
import type { CtrCreate, GrCreate, PoCreate, PrCreate, QuoCreate, RfqCreate } from './procurement.schema'

const rule = (msg: string) => new HttpError(422, 'RULE_VIOLATION', msg)

/** Move the PO along with its receipts: first receipt issues an approved PO, then PARTIALLY_RECEIVED → RECEIVED. */
async function syncPoReceipt(q: Queryable, actor: WfActor, poId: number) {
  const repo = new ProcurementRepository(q)
  const docRepo = new DocumentRepository(q)
  const state = await repo.poReceiptState(poId)
  const target = state === 'FULL' ? 'RECEIVED' : state === 'PARTIAL' ? 'PARTIALLY_RECEIVED' : null
  if (!target) return
  let po = (await docRepo.byId(poId))!
  if (po.status === 'APPROVED') po = { ...po, ...(await changeStatus(q, actor, poId, 'ISSUED', { remarks: 'Issued with the first goods receipt' })) }
  if (po.status !== target && (await docRepo.transition('PO', po.status, target)))
    await changeStatus(q, actor, poId, target, { remarks: target === 'RECEIVED' ? 'All lines received' : 'Partially received' })
}

registerDocType('GR', {
  afterStatusChange: async (q, e) => {
    if (e.to !== 'POSTED' && !(e.from === 'POSTED' && e.to === 'CANCELLED')) return
    const poId = await new ProcurementRepository(q).grPo(e.documentId)
    if (poId) await syncPoReceipt(q, e.actor, poId)
  },
})

// An approved PO that covers every remaining quantity of a PR closes that PR.
registerDocType('PO', {
  onApprovalFinished: async (q, e) => {
    if (e.outcome !== 'APPROVED') return
    for (const prId of await new ProcurementRepository(q).fullyOrderedPrs(e.documentId))
      await changeStatus(q, e.actor, prId, 'CLOSED', { remarks: 'Fully ordered' })
  },
})

export class ProcurementService {
  constructor(private db: Db, private actor: Actor) {}

  /** QUO vendor: BP users may only quote as one of their own BPs; internal users must name the vendor. */
  private async quoBpId(q: Parameters<Parameters<Db['session']>[1]>[0], given?: string) {
    const repo = new ProcurementRepository(q)
    if (this.actor.userType === 'BP') {
      const own = (await this.bpScope(q)) ?? []
      const id = given ? await repo.resolveBpId(given) : own[0]
      if (!id || !own.includes(id)) throw forbidden('You can only quote for your own company')
      return id
    }
    if (!given) throw new HttpError(422, 'VALIDATION', 'Vendor / Business Partner is required')
    return repo.resolveBpId(given)
  }

  private can(p: string) { return this.actor.permissions.has(p) }

  /** Only drafts / returned documents change, and only by their owner or a <DocType>.MANAGE holder. */
  private assertEditable(d: DocRow) {
    if (!EDITABLE_STATUSES.has(d.status)) throw rule(`${d.docNo ?? d.docType} is ${d.status}: it can no longer be edited.`)
    if (d.ownerUserId !== this.actor.id && !this.can(`${d.docType}.MANAGE`)) throw forbidden('Only the owner can edit this document')
  }

  /** Lifecycle step outside the approval: check type + permission, then move the status. */
  private step(publicId: string, docType: string, perm: string, to: string, remarks: string, extra?: (q: Queryable, d: DocRow) => Promise<void>) {
    return this.db.session(this.actor, async (q) => {
      const d = await loadDocument(q, this.actor, publicId, { lock: true })
      if (d.docType !== docType) throw rule(`Not a ${docType}`)
      if (!this.can(perm) && !(docType === 'PR' && d.ownerUserId === this.actor.id)) throw forbidden(`Requires ${perm}`)
      await changeStatus(q, this.actor, d.id, to, { remarks })
      await extra?.(q, d)
      return { id: d.publicId, status: to }
    })
  }

  issuePo(publicId: string, remarks?: string) {
    return this.step(publicId, 'PO', 'PO.MANAGE', 'ISSUED', remarks || 'Issued to vendor', (q, d) =>
      q.query(`UPDATE tr_purchase_order SET "IssuedAt"=now() WHERE "DocumentId"=$1`, [d.id]).then(() => undefined))
  }
  closePo(publicId: string, remarks?: string) { return this.step(publicId, 'PO', 'PO.MANAGE', 'CLOSED', remarks || 'Closed') }
  closePr(publicId: string, remarks?: string) { return this.step(publicId, 'PR', 'PR.MANAGE', 'CLOSED', remarks || 'Closed by requester') }
  closeRfq(publicId: string, remarks?: string) { return this.step(publicId, 'RFQ', 'RFQ.MANAGE', 'CLOSED', remarks || 'Quotation period closed') }

  /** Award one quotation: the others of the same RFQ become NOT_AWARDED and a still-open RFQ is closed. */
  awardQuo(publicId: string, remarks?: string) {
    return this.step(publicId, 'QUO', 'RFQ.MANAGE', 'AWARDED', remarks || 'Awarded', async (q, d) => {
      const repo = new ProcurementRepository(q)
      for (const id of await repo.rivalQuotations(d.id)) await changeStatus(q, this.actor, id, 'NOT_AWARDED', { remarks: `Another quotation was awarded (${d.docNo})` })
      const rfq = await repo.quotationRfq(d.id)
      if (rfq?.rfqStatus === 'PUBLISHED') await changeStatus(q, this.actor, rfq.rfqId, 'CLOSED', { remarks: `Awarded to ${d.docNo}` })
    })
  }

  rfqQuotations(publicId: string) {
    return this.db.session(this.actor, async (q) => {
      const d = await loadDocument(q, this.actor, publicId)
      if (d.docType !== 'RFQ') throw rule('Not an RFQ')
      return new ProcurementRepository(q).rfqQuotations(d.id)
    })
  }

  private async bpScope(q: Parameters<Parameters<Db['session']>[1]>[0]) {
    if (this.actor.userType !== 'BP') return undefined
    return new DocumentRepository(q).bpIdsOfUser(this.actor.id)
  }

  listPr(qs: ListQuery & { status?: string }) {
    return this.db.session(this.actor, (q) => new ProcurementRepository(q).listPr(qs))
  }
  listRfq(qs: ListQuery & { status?: string }) {
    return this.db.session(this.actor, async (q) => new ProcurementRepository(q).listRfq(qs, await this.bpScope(q)))
  }
  listQuo(qs: ListQuery & { status?: string }) {
    return this.db.session(this.actor, async (q) => new ProcurementRepository(q).listQuo(qs, await this.bpScope(q)))
  }
  listCtr(qs: ListQuery & { status?: string }) {
    return this.db.session(this.actor, async (q) => new ProcurementRepository(q).listCtr(qs, await this.bpScope(q)))
  }
  listPo(qs: ListQuery & { status?: string }) {
    return this.db.session(this.actor, async (q) => new ProcurementRepository(q).listPo(qs, await this.bpScope(q)))
  }
  listGr(qs: ListQuery & { status?: string }) {
    return this.db.session(this.actor, async (q) => new ProcurementRepository(q).listGr(qs, await this.bpScope(q)))
  }

  prLines(publicId: string) {
    return this.db.session(this.actor, async (q) => {
      const d = await loadDocument(q, this.actor, publicId)
      return new ProcurementRepository(q).prLines(d.id)
    })
  }

  rfqLines(publicId: string) {
    return this.db.session(this.actor, async (q) => {
      const d = await loadDocument(q, this.actor, publicId)
      return new ProcurementRepository(q).rfqLines(d.id)
    })
  }

  poLines(publicId: string) {
    return this.db.session(this.actor, async (q) => {
      const d = await loadDocument(q, this.actor, publicId)
      return new ProcurementRepository(q).poLines(d.id)
    })
  }

  createPr(d: PrCreate) {
    return this.db.session(this.actor, async (q) => {
      const repo = new ProcurementRepository(q)
      const doc = await createDraft(q, this.actor, 'PR', {
        title: d.title,
        docDate: d.docDate,
        departmentId: d.departmentId,
        currencyCode: d.currencyCode,
        remarks: d.remarks ?? null,
      })
      await repo.insertPr(doc.id, d)
      const docNo = await assignNumber(q, this.actor, doc.id)
      return { id: doc.publicId, docNo }
    })
  }

  createRfq(d: RfqCreate) {
    return this.db.session(this.actor, async (q) => {
      const repo = new ProcurementRepository(q)
      const doc = await createDraft(q, this.actor, 'RFQ', {
        title: d.title,
        docDate: d.docDate,
        departmentId: d.departmentId ?? null,
        currencyCode: d.currencyCode,
        remarks: d.remarks ?? null,
      })
      await repo.insertRfq(doc.id, d, this.actor.id)
      const docNo = await assignNumber(q, this.actor, doc.id)
      return { id: doc.publicId, docNo }
    })
  }

  createQuo(d: QuoCreate) {
    return this.db.session(this.actor, async (q) => {
      const repo = new ProcurementRepository(q)
      const bpId = await this.quoBpId(q, d.bpId)
      const doc = await createDraft(q, this.actor, 'QUO', {
        title: d.title,
        bpId,
        currencyCode: d.currencyCode,
        remarks: d.remarks ?? null,
      })
      await repo.insertQuo(doc.id, bpId, d, this.actor.id, this.actor.userType === 'BP')
      const docNo = await assignNumber(q, this.actor, doc.id)
      return { id: doc.publicId, docNo }
    })
  }

  createCtr(d: CtrCreate) {
    return this.db.session(this.actor, async (q) => {
      const repo = new ProcurementRepository(q)
      const bpId = await repo.resolveBpId(d.bpId)
      const doc = await createDraft(q, this.actor, 'CTR', {
        title: d.title,
        bpId,
        currencyCode: d.currencyCode,
        remarks: d.remarks ?? null,
      })
      await repo.insertCtr(doc.id, d)
      const docNo = await assignNumber(q, this.actor, doc.id)
      return { id: doc.publicId, docNo }
    })
  }

  createPo(d: PoCreate) {
    return this.db.session(this.actor, async (q) => {
      const repo = new ProcurementRepository(q)
      const bpId = await repo.resolveBpId(d.bpId)
      const doc = await createDraft(q, this.actor, 'PO', {
        title: d.title,
        bpId,
        currencyCode: d.currencyCode,
        remarks: d.remarks ?? null,
      })
      await repo.insertPo(doc.id, d)
      const docNo = await assignNumber(q, this.actor, doc.id)
      return { id: doc.publicId, docNo }
    })
  }

  createGr(d: GrCreate) {
    return this.db.session(this.actor, async (q) => {
      const repo = new ProcurementRepository(q)
      const doc = await createDraft(q, this.actor, 'GR', {
        title: d.title,
        docDate: d.receivedDate,
        currencyCode: 'IDR',
        remarks: d.remarks ?? null,
      })
      await repo.insertGr(doc.id, d, this.actor.id)
      const docNo = await assignNumber(q, this.actor, doc.id)
      return { id: doc.publicId, docNo }
    })
  }

  updatePr(publicId: string, d: PrCreate) {
    return this.db.session(this.actor, async (q) => {
      const curr = await loadDocument(q, this.actor, publicId, { lock: true })
      this.assertEditable(curr)
      const repo = new ProcurementRepository(q)
      await q.query(
        `UPDATE tr_document SET "Title"=$2, "DepartmentId"=$3, "CurrencyCode"=$4, "Remarks"=$5, "UpdatedBy"=$6, "Version"="Version"+1 WHERE "Id"=$1`,
        [curr.id, d.title, d.departmentId, d.currencyCode, d.remarks ?? null, this.actor.id]
      )
      await repo.clearSubtypeForUpdate(curr.id, 'PR')
      await repo.insertPr(curr.id, d)
      return { id: curr.publicId, docNo: curr.docNo }
    })
  }

  updateRfq(publicId: string, d: RfqCreate) {
    return this.db.session(this.actor, async (q) => {
      const curr = await loadDocument(q, this.actor, publicId, { lock: true })
      this.assertEditable(curr)
      const repo = new ProcurementRepository(q)
      await q.query(
        `UPDATE tr_document SET "Title"=$2, "DepartmentId"=$3, "CurrencyCode"=$4, "Remarks"=$5, "UpdatedBy"=$6, "Version"="Version"+1 WHERE "Id"=$1`,
        [curr.id, d.title, d.departmentId ?? null, d.currencyCode, d.remarks ?? null, this.actor.id]
      )
      await repo.clearSubtypeForUpdate(curr.id, 'RFQ')
      await repo.insertRfq(curr.id, d, this.actor.id)
      return { id: curr.publicId, docNo: curr.docNo }
    })
  }

  updateQuo(publicId: string, d: QuoCreate) {
    return this.db.session(this.actor, async (q) => {
      const curr = await loadDocument(q, this.actor, publicId, { lock: true })
      this.assertEditable(curr)
      const repo = new ProcurementRepository(q)
      const bpId = await this.quoBpId(q, d.bpId)
      await q.query(
        `UPDATE tr_document SET "Title"=$2, "BpId"=$3, "CurrencyCode"=$4, "Remarks"=$5, "UpdatedBy"=$6, "Version"="Version"+1 WHERE "Id"=$1`,
        [curr.id, d.title, bpId, d.currencyCode, d.remarks ?? null, this.actor.id]
      )
      await repo.clearSubtypeForUpdate(curr.id, 'QUO')
      await repo.insertQuo(curr.id, bpId, d, this.actor.id, this.actor.userType === 'BP')
      return { id: curr.publicId, docNo: curr.docNo }
    })
  }

  updateCtr(publicId: string, d: CtrCreate) {
    return this.db.session(this.actor, async (q) => {
      const curr = await loadDocument(q, this.actor, publicId, { lock: true })
      this.assertEditable(curr)
      const repo = new ProcurementRepository(q)
      const bpId = await repo.resolveBpId(d.bpId)
      await q.query(
        `UPDATE tr_document SET "Title"=$2, "BpId"=$3, "CurrencyCode"=$4, "Remarks"=$5, "UpdatedBy"=$6, "Version"="Version"+1 WHERE "Id"=$1`,
        [curr.id, d.title, bpId, d.currencyCode, d.remarks ?? null, this.actor.id]
      )
      await repo.clearSubtypeForUpdate(curr.id, 'CTR')
      await repo.insertCtr(curr.id, d)
      return { id: curr.publicId, docNo: curr.docNo }
    })
  }

  updatePo(publicId: string, d: PoCreate) {
    return this.db.session(this.actor, async (q) => {
      const curr = await loadDocument(q, this.actor, publicId, { lock: true })
      this.assertEditable(curr)
      const repo = new ProcurementRepository(q)
      const bpId = await repo.resolveBpId(d.bpId)
      await q.query(
        `UPDATE tr_document SET "Title"=$2, "BpId"=$3, "CurrencyCode"=$4, "Remarks"=$5, "UpdatedBy"=$6, "Version"="Version"+1 WHERE "Id"=$1`,
        [curr.id, d.title, bpId, d.currencyCode, d.remarks ?? null, this.actor.id]
      )
      await repo.clearSubtypeForUpdate(curr.id, 'PO')
      await repo.insertPo(curr.id, d)
      return { id: curr.publicId, docNo: curr.docNo }
    })
  }

  updateGr(publicId: string, d: GrCreate) {
    return this.db.session(this.actor, async (q) => {
      const curr = await loadDocument(q, this.actor, publicId, { lock: true })
      this.assertEditable(curr)
      const repo = new ProcurementRepository(q)
      await q.query(
        `UPDATE tr_document SET "Title"=$2, "DocDate"=$3, "Remarks"=$4, "UpdatedBy"=$5, "Version"="Version"+1 WHERE "Id"=$1`,
        [curr.id, d.title, d.receivedDate, d.remarks ?? null, this.actor.id]
      )
      await repo.clearSubtypeForUpdate(curr.id, 'GR')
      await repo.insertGr(curr.id, d, this.actor.id)
      return { id: curr.publicId, docNo: curr.docNo }
    })
  }

  submit(publicId: string) {
    return this.db.session(this.actor, async (q) => {
      const d = await loadDocument(q, this.actor, publicId, { lock: true })
      const docRepo = new DocumentRepository(q)
      if (await docRepo.transition(d.docType, d.status, 'PENDING_APPROVAL')) {
        return submitForApproval(q, this.actor, d.id)
      }
      // Fallback for doc types whose direct transition is SUBMITTED / PUBLISHED / RECEIVED
      for (const target of ['SUBMITTED', 'PUBLISHED', 'RECEIVED', 'POSTED', 'APPROVED']) {
        const t = await docRepo.transition(d.docType, d.status, target)
        if (t && !t.requiredApproval) {
          await changeStatus(q, this.actor, d.id, target, { remarks: 'Submitted' })
          return { status: target }
        }
      }
      return submitForApproval(q, this.actor, d.id)
    })
  }
}
