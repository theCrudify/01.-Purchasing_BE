-- Procurement flow: quantities that follow a line through PR → RFQ/PO → GR, computed from the live documents
-- (so they are never stale). A document that is cancelled, rejected or deleted no longer counts.

-- PR line: how much is already on a purchase order (any PO still alive, drafts included, so a line is not ordered twice)
-- and how much was sent out for quotation.
CREATE OR REPLACE VIEW vw_pr_line_progress AS
SELECT l."Id",
       l."PurchaseRequestId",
       l."Quantity",
       COALESCE((SELECT sum(pol."Quantity")
                   FROM tr_purchase_order_line pol
                   JOIN tr_document pd ON pd."Id" = pol."PurchaseOrderId"
                  WHERE pol."PurchaseRequestLineId" = l."Id" AND NOT pd."IsDeleted"
                    AND pd."Status" NOT IN ('CANCELLED','REJECTED')), 0) AS "OrderedQty",
       COALESCE((SELECT sum(rl."Quantity")
                   FROM tr_rfq_line rl
                   JOIN tr_document rd ON rd."Id" = rl."RfqId"
                  WHERE rl."PurchaseRequestLineId" = l."Id" AND NOT rd."IsDeleted"
                    AND rd."Status" NOT IN ('CANCELLED','REJECTED')), 0) AS "RfqQty"
  FROM tr_purchase_request_line l;

-- PO line: accepted quantity on posted receipts (returns subtract), plus what draft receipts already claim.
CREATE OR REPLACE VIEW vw_po_line_progress AS
SELECT l."Id",
       l."PurchaseOrderId",
       l."Quantity",
       COALESCE((SELECT sum(CASE WHEN g."ReceiptKind" = 'RETURN' THEN -gl."AcceptedQty" ELSE gl."AcceptedQty" END)
                   FROM tr_goods_receipt_line gl
                   JOIN tr_goods_receipt g ON g."DocumentId" = gl."GoodsReceiptId"
                   JOIN tr_document gd ON gd."Id" = g."DocumentId"
                  WHERE gl."PurchaseOrderLineId" = l."Id" AND NOT gd."IsDeleted" AND gd."Status" = 'POSTED'), 0) AS "ReceivedQty",
       COALESCE((SELECT sum(gl."AcceptedQty")
                   FROM tr_goods_receipt_line gl
                   JOIN tr_goods_receipt g ON g."DocumentId" = gl."GoodsReceiptId"
                   JOIN tr_document gd ON gd."Id" = g."DocumentId"
                  WHERE gl."PurchaseOrderLineId" = l."Id" AND NOT gd."IsDeleted" AND gd."Status" = 'DRAFT'
                    AND g."ReceiptKind" = 'RECEIPT'), 0) AS "DraftReceiptQty"
  FROM tr_purchase_order_line l;

-- PO header: billed amount from AP invoices that reference it.
CREATE OR REPLACE VIEW vw_po_invoiced AS
SELECT po."DocumentId" AS "PurchaseOrderId",
       COALESCE(sum(d."TotalAmount") FILTER (WHERE NOT d."IsDeleted" AND d."Status" NOT IN ('CANCELLED','REJECTED','DRAFT')), 0) AS "InvoicedAmount",
       count(d."Id") FILTER (WHERE NOT d."IsDeleted" AND d."Status" NOT IN ('CANCELLED','REJECTED')) AS "InvoiceCount"
  FROM tr_purchase_order po
  LEFT JOIN tr_ap_invoice i ON i."PurchaseOrderId" = po."DocumentId"
  LEFT JOIN tr_document d ON d."Id" = i."DocumentId"
 GROUP BY po."DocumentId";

-- Purchasing staff run the lifecycle steps (issue / close PO, close RFQ, award quotation, close PR).
INSERT INTO mst_permission ("Code","Name","Module") VALUES
  ('PO.MANAGE','Issue and close purchase orders','PROCUREMENT'),
  ('RFQ.MANAGE','Close RFQs and award quotations','PROCUREMENT'),
  ('PR.MANAGE','Close purchase requests','PROCUREMENT')
ON CONFLICT ("Code") DO NOTHING;

-- Whoever may create the document may run its lifecycle steps.
INSERT INTO mst_role_permission ("RoleId","PermissionId")
SELECT rp."RoleId", np."Id"
  FROM mst_role_permission rp
  JOIN mst_permission op ON op."Id" = rp."PermissionId"
  JOIN mst_permission np ON np."Code" = replace(op."Code", '.CREATE', '.MANAGE')
 WHERE op."Code" IN ('PO.CREATE','RFQ.CREATE','PR.CREATE')
ON CONFLICT DO NOTHING;

-- PO detail carries its source quotation / contract (new columns appended, as CREATE OR REPLACE VIEW requires).
CREATE OR REPLACE VIEW vw_doc_po AS
SELECT d."Id", d."PublicId", d."DocType", d."DocNo", d."DocDate", d."Status", d."Title",
       d."BpId", bp."PublicId" AS "BpPublicId", bp."BpCode", bp."LegalName" AS "BpName",
       po."PurchaseClassId", pc."Name" AS "PurchaseClassName",
       po."PaymentTermId", pt."Name" AS "PaymentTermName",
       po."PoType", po."BpReference", po."ShippingMethod", po."DeliveryDate", po."EtaDate", po."DeliveryAddress",
       po."SubtotalAmount", po."DiscountAmount", po."FreightAmount", po."VatAmount", po."GrandTotal",
       po."IssuedAt", po."AcknowledgedAt",
       d."CurrencyCode", d."TotalAmount", d."TotalAmountBase",
       d."OwnerUserId", ou."DisplayName" AS "OwnerName",
       (SELECT count(*)::int FROM tr_purchase_order_line l WHERE l."PurchaseOrderId" = d."Id") AS "LineCount",
       d."Remarks", d."IsDeleted", d."CreatedAt", d."UpdatedAt",
       qd."PublicId" AS "QuotationPublicId", qd."DocNo" AS "QuotationDocNo",
       cd."PublicId" AS "ContractPublicId", cd."DocNo" AS "ContractDocNo"
FROM tr_purchase_order po
JOIN tr_document d ON d."Id" = po."DocumentId"
JOIN mst_user ou ON ou."Id" = d."OwnerUserId"
LEFT JOIN mst_business_partner bp ON bp."Id" = d."BpId"
LEFT JOIN mst_purchase_class pc ON pc."Id" = po."PurchaseClassId"
LEFT JOIN mst_payment_term pt ON pt."Id" = po."PaymentTermId"
LEFT JOIN tr_document qd ON qd."Id" = po."QuotationId"
LEFT JOIN tr_document cd ON cd."Id" = po."ContractId";
