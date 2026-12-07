import type { Queryable } from '../../core/db'
import { HttpError, conflict, forbidden, notFound } from '../../core/errors'

const rule = (msg: string) => new HttpError(422, 'RULE_VIOLATION', msg)
const qty = (v: unknown) => Number(Number(v).toFixed(4))
import { runList, type ListConfig, type ListQuery } from '../../core/list-query'
import {
  ctrList,
  grList,
  poList,
  prList,
  quoList,
  rfqList,
  type CtrCreate,
  type GrCreate,
  type PoCreate,
  type PrCreate,
  type QuoCreate,
  type RfqCreate,
} from './procurement.schema'

export class ProcurementRepository {
  constructor(private q: Queryable) {}

  /** bpCond: SQL condition for the BP scope; $n is the bp id array (default: the document's own BpId). */
  listDoc(cfg: ListConfig, qs: ListQuery & { status?: string }, bpIds?: number[], bpCond = (n: number) => `"BpId" = ANY($${n}::bigint[])`) {
    const conds = [`NOT "IsDeleted"`]
    const params: unknown[] = []
    if (qs.status) {
      params.push(qs.status)
      conds.push(`"Status"=$${params.length}`)
    }
    if (bpIds) {
      params.push(bpIds)
      conds.push(bpCond(params.length))
    }
    return runList(this.q, cfg, qs, { where: conds, params })
  }

  listPr(qs: ListQuery & { status?: string; purchaseClassCode?: string }) {
    const conds = [`NOT "IsDeleted"`]
    const params: unknown[] = []
    if (qs.status) {
      params.push(qs.status)
      conds.push(`"Status"=$${params.length}`)
    }
    if (qs.purchaseClassCode) {
      params.push(qs.purchaseClassCode)
      conds.push(`"PurchaseClassCode"=$${params.length}`)
    }
    return runList(this.q, prList, qs, { where: conds, params })
  }
  listRfq(qs: ListQuery & { status?: string }, bpIds?: number[]) {
    // BP users only see RFQs they were invited to
    return this.listDoc(rfqList, qs, bpIds, (n) => `"Id" IN (SELECT "RfqId" FROM tr_rfq_participant WHERE "BpId" = ANY($${n}::bigint[]))`)
  }
  listQuo(qs: ListQuery & { status?: string }, bpIds?: number[]) {
    return this.listDoc(quoList, qs, bpIds)
  }
  listCtr(qs: ListQuery & { status?: string }, bpIds?: number[]) {
    return this.listDoc(ctrList, qs, bpIds)
  }
  listPo(qs: ListQuery & { status?: string }, bpIds?: number[]) {
    return this.listDoc(poList, qs, bpIds)
  }
  listGr(qs: ListQuery & { status?: string }, bpIds?: number[]) {
    return this.listDoc(grList, qs, bpIds)
  }

  async resolveBpId(bpPublicId: string) {
    const r = await this.q.query<{ id: number }>(
      `SELECT "Id" AS id FROM mst_business_partner WHERE "PublicId"=$1 AND NOT "IsDeleted"`,
      [bpPublicId]
    )
    if (!r[0]) throw notFound('Vendor / Business Partner')
    return r[0].id
  }

  async insertPr(docId: number, d: PrCreate) {
    await this.q.query(
      `INSERT INTO tr_purchase_request ("DocumentId","RequiredDate","PurchaseClassId","CostCenterId","SourcingMethod","Justification")
       VALUES ($1,$2,$3,$4,$5,$6)`,
      [docId, d.requiredDate, d.purchaseClassId, d.costCenterId ?? null, d.sourcingMethod, d.justification ?? null]
    )
    let total = 0
    for (const [i, l] of d.lines.entries()) {
      const amt = Number(l.quantity) * Number(l.estimatedUnitPrice ?? 0)
      total += amt
      await this.q.query(
        `INSERT INTO tr_purchase_request_line
          ("PurchaseRequestId","LineNum","ItemId","Description","CategoryId","UomId","Quantity","EstimatedUnitPrice","RequiredDate",
           "Detail","Purpose","EtaDate","InventoryQty")
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)`,
        [
          docId,
          i + 1,
          l.itemId ?? null,
          l.description,
          l.categoryId ?? null,
          l.uomId,
          l.quantity,
          l.estimatedUnitPrice ?? 0,
          l.requiredDate ?? d.requiredDate,
          l.detail ?? null,
          l.purpose ?? null,
          l.etaDate ?? null,
          l.inventoryQty ?? null,
        ]
      )
    }
    await this.q.query(`UPDATE tr_document SET "TotalAmount"=$2 WHERE "Id"=$1`, [docId, total.toFixed(2)])
  }

  async prLines(docId: number) {
    return this.q.query(
      `SELECT l."Id" AS id, l."LineNum" AS "lineNum", l."ItemId" AS "itemId", i."Code" AS "itemCode", i."Name" AS "itemName",
              l."Description" AS description, l."UomId" AS "uomId", u."Code" AS "uomCode",
              l."Quantity" AS quantity, l."EstimatedUnitPrice" AS "estimatedUnitPrice",
              round(l."Quantity" * COALESCE(l."EstimatedUnitPrice", 0), 2) AS "lineTotal",
              p."OrderedQty" AS "orderedQty", p."RfqQty" AS "rfqQty", greatest(l."Quantity" - p."OrderedQty", 0) AS "remainingQty",
              l."CategoryId" AS "categoryId", l."Detail" AS detail
         FROM tr_purchase_request_line l
         JOIN vw_pr_line_progress p ON p."Id" = l."Id"
         JOIN mst_uom u ON u."Id" = l."UomId"
         LEFT JOIN mst_item i ON i."Id" = l."ItemId"
        WHERE l."PurchaseRequestId"=$1 ORDER BY l."LineNum"`,
      [docId]
    )
  }

  async insertRfq(docId: number, d: RfqCreate, actorId: number) {
    await this.q.query(
      `INSERT INTO tr_rfq ("DocumentId","SubmissionDeadline","QuoteValidityDays","EvaluationMethod","Terms","PublishedAt")
       VALUES ($1,$2,$3,$4,$5,now())`,
      [docId, new Date(d.submissionDeadline).toISOString(), d.quoteValidityDays, d.evaluationMethod, d.terms ?? null]
    )
    for (const [i, l] of d.lines.entries()) {
      if (l.prLineId) await this.approvedPrLine(l.prLineId)
      await this.q.query(
        `INSERT INTO tr_rfq_line ("RfqId","LineNum","ItemId","Description","CategoryId","UomId","Quantity","Specification","PurchaseRequestLineId")
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
        [docId, i + 1, l.itemId ?? null, l.description, l.categoryId, l.uomId, l.quantity, l.specification ?? null, l.prLineId ?? null]
      )
    }
    for (const vPub of d.vendorIds ?? []) {
      const bpId = await this.resolveBpId(vPub)
      await this.q.query(
        `INSERT INTO tr_rfq_participant ("RfqId","BpId","InvitedBy") VALUES ($1,$2,$3) ON CONFLICT DO NOTHING`,
        [docId, bpId, actorId]
      )
    }
  }

  async rfqLines(docId: number) {
    return this.q.query(
      `SELECT l."Id" AS id, l."LineNum" AS "lineNum", l."Description" AS description,
              c."Name" AS "categoryName", u."Code" AS "uomCode", l."Quantity" AS quantity, l."Specification" AS specification
         FROM tr_rfq_line l
         JOIN mst_category c ON c."Id" = l."CategoryId"
         JOIN mst_uom u ON u."Id" = l."UomId"
        WHERE l."RfqId"=$1 ORDER BY l."LineNum"`,
      [docId]
    )
  }

  async insertQuo(docId: number, bpId: number, d: QuoCreate, actorId: number, invitedOnly = false) {
    const rfqRow = (
      await this.q.query<{ id: number }>(
        `SELECT "Id" AS id FROM tr_document WHERE "PublicId"=$1 AND "DocType"='RFQ' AND NOT "IsDeleted"`,
        [d.rfqId]
      )
    )[0]
    if (!rfqRow) throw notFound('RFQ document')

    let part = (
      await this.q.query<{ id: number }>(
        `SELECT "Id" AS id FROM tr_rfq_participant WHERE "RfqId"=$1 AND "BpId"=$2`,
        [rfqRow.id, bpId]
      )
    )[0]
    if (!part && invitedOnly) throw forbidden('Vendor is not invited to this RFQ')
    if (!part) {
      part = (
        await this.q.query<{ id: number }>(
          `INSERT INTO tr_rfq_participant ("RfqId","BpId","InvitationStatus","InvitedBy","RespondedAt")
           VALUES ($1,$2,'QUOTED',$3,now()) RETURNING "Id" AS id`,
          [rfqRow.id, bpId, actorId]
        )
      )[0]
    }

    const dup = await this.q.query(`SELECT 1 FROM tr_quotation WHERE "RfqParticipantId"=$1`, [part!.id])
    if (dup.length) throw conflict('A quotation for this RFQ already exists for this vendor; open it from the list to edit')

    const rfqLines = await this.q.query<{ id: number }>(
      `SELECT "Id" AS id FROM tr_rfq_line WHERE "RfqId"=$1 ORDER BY "LineNum"`,
      [rfqRow.id]
    )

    await this.q.query(
      `INSERT INTO tr_quotation ("DocumentId","RfqParticipantId","BpReference","ValidUntil","PaymentTermId","DeliveryTerms")
       VALUES ($1,$2,$3,$4,$5,$6)`,
      [docId, part!.id, d.bpReference ?? null, d.validUntil ?? null, d.paymentTermId ?? null, d.deliveryTerms ?? null]
    )

    let total = 0
    for (const [i, l] of d.lines.entries()) {
      const targetRfqLineId = l.rfqLineId ?? rfqLines[i]?.id ?? rfqLines[0]?.id
      if (!targetRfqLineId) throw notFound('RFQ line item')
      const disc = Number(l.discountPercent ?? 0)
      const lineAmt = Number(l.quantity) * Number(l.unitPrice) * (1 - disc / 100)
      total += lineAmt
      await this.q.query(
        `INSERT INTO tr_quotation_line ("QuotationId","RfqLineId","Quantity","UnitPrice","DiscountPercent","LineAmount","LeadTimeDays")
         VALUES ($1,$2,$3,$4,$5,$6,$7)`,
        [docId, targetRfqLineId, l.quantity, l.unitPrice, disc, lineAmt.toFixed(2), l.leadTimeDays ?? null]
      )
    }
    await this.q.query(`UPDATE tr_document SET "TotalAmount"=$2 WHERE "Id"=$1`, [docId, total.toFixed(2)])
  }

  async insertCtr(docId: number, d: CtrCreate) {
    let total = 0
    for (const l of d.lines) {
      const disc = Number(l.discountPercent ?? 0)
      total += Number(l.targetQty) * Number(l.unitPrice) * (1 - disc / 100)
    }
    const targetAmt = d.targetAmount ?? total
    await this.q.query(
      `INSERT INTO tr_purchase_contract
        ("DocumentId","AgreementType","StartDate","EndDate","TargetAmount","PurchaseClassId","PaymentTermId","BpReference","Terms")
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
      [
        docId,
        d.agreementType,
        d.startDate,
        d.endDate,
        Number(targetAmt).toFixed(2),
        d.purchaseClassId,
        d.paymentTermId,
        d.bpReference ?? null,
        d.terms ?? null,
      ]
    )
    for (const [i, l] of d.lines.entries()) {
      await this.q.query(
        `INSERT INTO tr_purchase_contract_line
          ("ContractId","LineNum","ItemId","Description","UomId","TargetQty","UnitPrice","DiscountPercent")
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
        [docId, i + 1, l.itemId ?? null, l.description, l.uomId, l.targetQty, l.unitPrice, l.discountPercent ?? 0]
      )
    }
    await this.q.query(`UPDATE tr_document SET "TotalAmount"=$2 WHERE "Id"=$1`, [docId, Number(targetAmt).toFixed(2)])
  }

  /** PR line of an approved, live PR (sourcing is only allowed from approved requests). */
  private async approvedPrLine(prLineId: number) {
    const r = (await this.q.query<{ quantity: string; orderedQty: string; status: string; docNo: string; lineNum: number }>(
      `SELECT p."Quantity" AS quantity, p."OrderedQty" AS "orderedQty", d."Status" AS status, d."DocNo" AS "docNo", l."LineNum" AS "lineNum"
         FROM vw_pr_line_progress p
         JOIN tr_purchase_request_line l ON l."Id" = p."Id"
         JOIN tr_document d ON d."Id" = p."PurchaseRequestId"
        WHERE p."Id"=$1 AND NOT d."IsDeleted"`, [prLineId]))[0]
    if (!r) throw notFound('Purchase Request line')
    if (r.status !== 'APPROVED') throw rule(`${r.docNo} is ${r.status}: only an approved PR can be sourced.`)
    return r
  }

  /** Source documents of a PO: awarded quotation / approved contract of the same vendor. Returns their internal ids. */
  private async poSources(d: PoCreate, bpId: number) {
    const src = async (publicId: string, docType: string, okStatus: string[], label: string) => {
      const r = (await this.q.query<{ id: number; status: string; bpId: number; docNo: string }>(
        `SELECT "Id" AS id, "Status" AS status, "BpId" AS "bpId", "DocNo" AS "docNo" FROM tr_document
          WHERE "PublicId"=$1 AND "DocType"=$2 AND NOT "IsDeleted"`, [publicId, docType]))[0]
      if (!r) throw notFound(label)
      if (!okStatus.includes(r.status)) throw rule(`${label} ${r.docNo} is ${r.status}: a PO can only be placed on an ${okStatus.join(' / ').toLowerCase()} ${label.toLowerCase()}.`)
      if (r.bpId !== bpId) throw rule(`${label} ${r.docNo} belongs to another vendor.`)
      return r.id
    }
    const quotationId = d.quotationId ? await src(d.quotationId, 'QUO', ['AWARDED'], 'Quotation') : null
    const contractId = d.contractId ? await src(d.contractId, 'CTR', ['APPROVED'], 'Contract') : null
    if (contractId) {
      const c = (await this.q.query<{ ok: boolean }>(`SELECT CURRENT_DATE BETWEEN "StartDate" AND "EndDate" AS ok FROM tr_purchase_contract WHERE "DocumentId"=$1`, [contractId]))[0]
      if (!c?.ok) throw rule('The contract is outside its validity period.')
    }
    // per-line references must point into the named source document, and PR lines must still have quantity left
    const wantPr = new Map<number, number>()
    for (const l of d.lines) {
      if (l.quotationLineId) {
        if (!quotationId) throw rule('A quotation line was given without its quotation.')
        const ok = await this.q.query(`SELECT 1 FROM tr_quotation_line WHERE "Id"=$1 AND "QuotationId"=$2`, [l.quotationLineId, quotationId])
        if (!ok.length) throw rule('A line does not belong to the selected quotation.')
      }
      if (l.contractLineId) {
        if (!contractId) throw rule('A contract line was given without its contract.')
        const ok = await this.q.query(`SELECT 1 FROM tr_purchase_contract_line WHERE "Id"=$1 AND "ContractId"=$2`, [l.contractLineId, contractId])
        if (!ok.length) throw rule('A line does not belong to the selected contract.')
      }
      if (l.prLineId) wantPr.set(l.prLineId, (wantPr.get(l.prLineId) ?? 0) + Number(l.quantity))
    }
    for (const [prLineId, want] of wantPr) {
      const r = await this.approvedPrLine(prLineId)
      const left = qty(Number(r.quantity) - Number(r.orderedQty))
      if (qty(want) > left) throw rule(`${r.docNo} line ${r.lineNum}: only ${left} left to order (asked ${qty(want)}).`)
    }
    return { quotationId, contractId }
  }

  async insertPo(docId: number, d: PoCreate) {
    const bpId = (await this.q.query<{ bpId: number }>(`SELECT "BpId" AS "bpId" FROM tr_document WHERE "Id"=$1`, [docId]))[0]!.bpId
    const { quotationId, contractId } = await this.poSources(d, bpId)
    let subtotal = 0
    const computedLines: { l: PoCreate['lines'][number]; lineAmt: number; vatAmt: number }[] = []
    for (const l of d.lines) {
      const disc = Number(l.discountPercent ?? 0)
      const lineAmt = Number(l.quantity) * Number(l.unitPrice) * (1 - disc / 100)
      const vatAmt = lineAmt * 0.11
      subtotal += lineAmt
      computedLines.push({ l, lineAmt, vatAmt })
    }
    const vatTotal = subtotal * 0.11
    const freight = Number(d.freightAmount ?? 0)
    const grandTotal = subtotal + vatTotal + freight

    await this.q.query(
      `INSERT INTO tr_purchase_order
        ("DocumentId","PurchaseClassId","PaymentTermId","PoType","BpReference","ShippingMethod","DeliveryDate","DeliveryAddress",
         "SubtotalAmount","DiscountAmount","FreightAmount","VatAmount","GrandTotal","QuotationId","ContractId")
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,0,$10,$11,$12,$13,$14)`,
      [
        docId,
        d.purchaseClassId,
        d.paymentTermId,
        d.poType,
        d.bpReference ?? null,
        d.shippingMethod ?? null,
        d.deliveryDate ?? null,
        d.deliveryAddress ?? null,
        subtotal.toFixed(2),
        freight.toFixed(2),
        vatTotal.toFixed(2),
        grandTotal.toFixed(2),
        quotationId,
        contractId,
      ]
    )

    for (const [i, { l, lineAmt, vatAmt }] of computedLines.entries()) {
      await this.q.query(
        `INSERT INTO tr_purchase_order_line
          ("PurchaseOrderId","LineNum","ItemId","Description","UomId","Quantity","UnitPrice","DiscountPercent","LineAmount","VatAmount","DeliveryDate",
           "PurchaseRequestLineId","QuotationLineId","ContractLineId")
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)`,
        [
          docId,
          i + 1,
          l.itemId ?? null,
          l.description,
          l.uomId,
          l.quantity,
          l.unitPrice,
          l.discountPercent ?? 0,
          lineAmt.toFixed(2),
          vatAmt.toFixed(2),
          d.deliveryDate ?? null,
          l.prLineId ?? null,
          l.quotationLineId ?? null,
          l.contractLineId ?? null,
        ]
      )
    }
    await this.q.query(`UPDATE tr_document SET "TotalAmount"=$2 WHERE "Id"=$1`, [docId, grandTotal.toFixed(2)])
  }

  async poLines(docId: number) {
    return this.q.query(
      `SELECT l."Id" AS id, l."LineNum" AS "lineNum", l."ItemId" AS "itemId", i."Code" AS "itemCode",
              l."Description" AS description, u."Code" AS "uomCode", l."Quantity" AS quantity,
              l."UnitPrice" AS "unitPrice", l."DiscountPercent" AS "discountPercent",
              l."LineAmount" AS "lineAmount", l."VatAmount" AS "vatAmount", l."UomId" AS "uomId",
              p."ReceivedQty" AS "receivedQty", p."DraftReceiptQty" AS "draftReceiptQty",
              greatest(l."Quantity" - p."ReceivedQty", 0) AS "remainingQty"
         FROM tr_purchase_order_line l
         JOIN vw_po_line_progress p ON p."Id" = l."Id"
         JOIN mst_uom u ON u."Id" = l."UomId"
         LEFT JOIN mst_item i ON i."Id" = l."ItemId"
        WHERE l."PurchaseOrderId"=$1 ORDER BY l."LineNum"`,
      [docId]
    )
  }

  async insertGr(docId: number, d: GrCreate, actorId: number) {
    const poRow = (
      await this.q.query<{ id: number; bpId: number | null }>(
        `SELECT "Id" AS id, "BpId" AS "bpId" FROM tr_document WHERE "PublicId"=$1 AND "DocType"='PO' AND NOT "IsDeleted"`,
        [d.poId]
      )
    )[0]
    if (!poRow) throw notFound('Purchase Order')
    const poStatus = (await this.q.query<{ status: string; docNo: string }>(`SELECT "Status" AS status, "DocNo" AS "docNo" FROM tr_document WHERE "Id"=$1`, [poRow.id]))[0]!
    if (!['APPROVED', 'ISSUED', 'ACKNOWLEDGED', 'PARTIALLY_RECEIVED', 'RECEIVED'].includes(poStatus.status))
      throw rule(`${poStatus.docNo} is ${poStatus.status}: goods can only be received on an approved PO.`)

    if (poRow.bpId) {
      await this.q.query(`UPDATE tr_document SET "BpId"=$2 WHERE "Id"=$1`, [docId, poRow.bpId])
    }

    await this.q.query(
      `INSERT INTO tr_goods_receipt
        ("DocumentId","ReceiptKind","ReturnReason","PurchaseOrderId","ReceivedDate","ReceivedBy",
         "DeliveryNoteNo","VehiclePlateNo","DriverName","CarrierName","Location")
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`,
      [
        docId,
        d.receiptKind,
        d.returnReason ?? null,
        poRow.id,
        d.receivedDate,
        actorId,
        d.deliveryNoteNo ?? null,
        d.vehiclePlateNo ?? null,
        d.driverName ?? null,
        d.carrierName ?? null,
        d.location ?? null,
      ]
    )

    const poLines = await this.q.query<{ id: number; unitPrice: string; lineNum: number; quantity: string; receivedQty: string; draftQty: string }>(
      `SELECT l."Id" AS id, l."UnitPrice" AS "unitPrice", l."LineNum" AS "lineNum", l."Quantity" AS quantity,
              p."ReceivedQty" AS "receivedQty", p."DraftReceiptQty" AS "draftQty"
         FROM tr_purchase_order_line l JOIN vw_po_line_progress p ON p."Id" = l."Id"
        WHERE l."PurchaseOrderId"=$1 ORDER BY l."LineNum"`,
      [poRow.id]
    )

    let total = 0
    for (const [i, l] of d.lines.entries()) {
      const targetPoLine = l.poLineId ? poLines.find((p) => p.id === l.poLineId) : poLines[i] ?? poLines[0]
      if (!targetPoLine) throw notFound('Purchase Order line item')
      if (qty(Number(l.acceptedQty) + Number(l.rejectedQty ?? 0)) !== qty(l.receivedQty))
        throw rule(`Line ${targetPoLine.lineNum}: accepted + rejected must equal the received quantity.`)
      // this GR's own draft lines were deleted before re-insert on update, so draftQty is other receipts only
      const open = qty(Number(targetPoLine.quantity) - Number(targetPoLine.receivedQty) - Number(targetPoLine.draftQty))
      if (d.receiptKind === 'RECEIPT' && qty(l.acceptedQty) > open)
        throw rule(`PO line ${targetPoLine.lineNum}: only ${open} left to receive (other draft receipts included).`)
      if (d.receiptKind === 'RETURN' && qty(l.acceptedQty) > qty(targetPoLine.receivedQty))
        throw rule(`PO line ${targetPoLine.lineNum}: cannot return more than the ${qty(targetPoLine.receivedQty)} received.`)
      total += Number(l.acceptedQty) * Number(targetPoLine.unitPrice ?? 0)
      await this.q.query(
        `INSERT INTO tr_goods_receipt_line
          ("GoodsReceiptId","LineNum","PurchaseOrderLineId","ReceivedQty","AcceptedQty","RejectedQty","RejectReason")
         VALUES ($1,$2,$3,$4,$5,$6,$7)`,
        [
          docId,
          i + 1,
          targetPoLine.id,
          l.receivedQty,
          l.acceptedQty,
          l.rejectedQty ?? 0,
          l.rejectReason ?? null,
        ]
      )
    }
    await this.q.query(`UPDATE tr_document SET "TotalAmount"=$2 WHERE "Id"=$1`, [docId, total.toFixed(2)])
  }

  /** PO id + receipt state for a GR document. */
  async grPo(grId: number) {
    return (await this.q.query<{ poId: number }>(`SELECT "PurchaseOrderId" AS "poId" FROM tr_goods_receipt WHERE "DocumentId"=$1`, [grId]))[0]?.poId
  }

  /** NONE / PARTIAL / FULL, from posted receipts of every PO line. */
  async poReceiptState(poId: number) {
    const r = (await this.q.query<{ any: boolean; all: boolean }>(
      `SELECT bool_or("ReceivedQty" > 0) AS any, bool_and("ReceivedQty" >= "Quantity") AS all FROM vw_po_line_progress WHERE "PurchaseOrderId"=$1`, [poId]))[0]
    return r?.all ? 'FULL' : r?.any ? 'PARTIAL' : 'NONE'
  }

  /** Approved PRs whose every line is fully on live POs. */
  async fullyOrderedPrs(poId: number) {
    return (await this.q.query<{ id: number }>(
      `SELECT DISTINCT pr."Id" AS id
         FROM tr_purchase_order_line pol
         JOIN tr_purchase_request_line l ON l."Id" = pol."PurchaseRequestLineId"
         JOIN tr_document pr ON pr."Id" = l."PurchaseRequestId"
        WHERE pol."PurchaseOrderId"=$1 AND pr."Status"='APPROVED'
          AND NOT EXISTS (SELECT 1 FROM vw_pr_line_progress p WHERE p."PurchaseRequestId" = pr."Id" AND p."OrderedQty" < p."Quantity")`, [poId])).map((r) => r.id)
  }

  /** Quotations of the same RFQ that are still SUBMITTED, except the given one. */
  async rivalQuotations(quoId: number) {
    return (await this.q.query<{ id: number }>(
      `SELECT o."DocumentId" AS id
         FROM tr_quotation me
         JOIN tr_rfq_participant mp ON mp."Id" = me."RfqParticipantId"
         JOIN tr_rfq_participant op ON op."RfqId" = mp."RfqId"
         JOIN tr_quotation o ON o."RfqParticipantId" = op."Id"
         JOIN tr_document od ON od."Id" = o."DocumentId"
        WHERE me."DocumentId"=$1 AND o."DocumentId" <> $1 AND od."Status"='SUBMITTED' AND NOT od."IsDeleted"`, [quoId])).map((r) => r.id)
  }

  async quotationRfq(quoId: number) {
    return (await this.q.query<{ rfqId: number; rfqStatus: string }>(
      `SELECT p."RfqId" AS "rfqId", d."Status" AS "rfqStatus" FROM tr_quotation q
         JOIN tr_rfq_participant p ON p."Id" = q."RfqParticipantId" JOIN tr_document d ON d."Id" = p."RfqId"
        WHERE q."DocumentId"=$1`, [quoId]))[0]
  }

  /** Quotations received for an RFQ, for side-by-side comparison. */
  async rfqQuotations(rfqId: number) {
    return this.q.query(
      `SELECT d."PublicId" AS id, d."DocNo" AS "docNo", d."Status" AS status, d."TotalAmount" AS "totalAmount", d."CurrencyCode" AS "currencyCode",
              bp."PublicId" AS "bpId", bp."BpCode" AS "bpCode", bp."LegalName" AS "bpName",
              q."ValidUntil" AS "validUntil", q."DeliveryTerms" AS "deliveryTerms", pt."Name" AS "paymentTermName",
              (SELECT max(l."LeadTimeDays") FROM tr_quotation_line l WHERE l."QuotationId" = q."DocumentId") AS "leadTimeDays",
              COALESCE((SELECT json_agg(json_build_object('rfqLineId', l."RfqLineId", 'unitPrice', l."UnitPrice", 'discountPercent', l."DiscountPercent", 'lineTotal', l."LineAmount") ORDER BY l."RfqLineId")
                          FROM tr_quotation_line l WHERE l."QuotationId" = q."DocumentId"), '[]') AS lines
         FROM tr_quotation q
         JOIN tr_rfq_participant p ON p."Id" = q."RfqParticipantId"
         JOIN tr_document d ON d."Id" = q."DocumentId"
         JOIN mst_business_partner bp ON bp."Id" = p."BpId"
         LEFT JOIN mst_payment_term pt ON pt."Id" = q."PaymentTermId"
        WHERE p."RfqId"=$1 AND NOT d."IsDeleted" AND d."Status" <> 'DRAFT'
        ORDER BY d."TotalAmount"`, [rfqId])
  }

  async clearSubtypeForUpdate(docId: number, docType: string) {
    switch (docType) {
      case 'PR':
        await this.q.query(`DELETE FROM tr_purchase_request_line WHERE "PurchaseRequestId"=$1`, [docId])
        await this.q.query(`DELETE FROM tr_purchase_request WHERE "DocumentId"=$1`, [docId])
        break
      case 'RFQ':
        await this.q.query(`DELETE FROM tr_rfq_line WHERE "RfqId"=$1`, [docId])
        await this.q.query(`DELETE FROM tr_rfq_participant WHERE "RfqId"=$1`, [docId])
        await this.q.query(`DELETE FROM tr_rfq WHERE "DocumentId"=$1`, [docId])
        break
      case 'QUO':
        await this.q.query(`DELETE FROM tr_quotation_line WHERE "QuotationId"=$1`, [docId])
        await this.q.query(`DELETE FROM tr_quotation WHERE "DocumentId"=$1`, [docId])
        break
      case 'CTR':
        await this.q.query(`DELETE FROM tr_purchase_contract_line WHERE "ContractId"=$1`, [docId])
        await this.q.query(`DELETE FROM tr_purchase_contract WHERE "DocumentId"=$1`, [docId])
        break
      case 'PO':
        await this.q.query(`DELETE FROM tr_purchase_order_line WHERE "PurchaseOrderId"=$1`, [docId])
        await this.q.query(`DELETE FROM tr_purchase_order WHERE "DocumentId"=$1`, [docId])
        break
      case 'GR':
        await this.q.query(`DELETE FROM tr_goods_receipt_line WHERE "GoodsReceiptId"=$1`, [docId])
        await this.q.query(`DELETE FROM tr_goods_receipt WHERE "DocumentId"=$1`, [docId])
        break
    }
  }
}
