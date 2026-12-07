import { createHash } from "node:crypto";
import { applyClassificationAssignments, type ClassificationPlanInput } from "./classification-plan.ts";
import { routeClassification } from "./classification-routing.ts";
import type { ClassificationCatalog } from "./classification-catalog.ts";
import type { ClassificationEvent } from "./classification-approvals.ts";
import { planCustoms } from "./customs-plan.ts";
import { quotePilotShipment, quoteWorldShipment, type WorldQuoteRequest } from "./pilot-quote.ts";
import { reviewImportSettlementPlan, type ImportSettlementPlanInput } from "./import-settlement-plan.ts";
import { minor, money } from "./money.ts";
import { sourceReadiness, type ObservationLedger } from "./source-observations.ts";
import type { Dataset } from "./types.ts";
import type { TariffCatalog } from "./tariffs.ts";

/** Load from an operator's trusted order, not from an unauthenticated browser. */
export interface WorkbenchOrder {
  profile: "pilot" | "worldwide";
  quote: WorldQuoteRequest;
  classification: ClassificationPlanInput;
  sourceReviews: Record<string, string>;
  settlement?: Omit<ImportSettlementPlanInput, "quoteRequest" | "quoteProfile">;
}
export function prepareWorkbench(
  order: WorkbenchOrder,
  data: Dataset,
  tariffs: TariffCatalog,
  catalog: ClassificationCatalog,
  events: readonly ClassificationEvent[],
  observations: ObservationLedger,
  now = new Date(),
) {
  if (
    !order ||
    !["pilot", "worldwide"].includes(order.profile) ||
    !order.quote ||
    !order.sourceReviews ||
    typeof order.sourceReviews !== "object" ||
    Array.isArray(order.sourceReviews)
  )
    throw new Error("INVALID_WORKBENCH_ORDER");
  const assigned = applyClassificationAssignments(
    order.quote.plan,
    order.classification,
    catalog,
    events,
    data,
    now,
  );
  const { shipment } = assigned.plan;
  if (
    !shipment.veygrit ||
    shipment.veygrit.orderId !== order.quote.orderId ||
    shipment.veygrit.merchantId !== order.classification.authenticatedMerchantId ||
    order.classification.context.country !== shipment.destinationCountry ||
    order.classification.context.date !== shipment.importDate ||
    order.classification.context.direction !== "import" ||
    order.classification.bindings.some((b) => b.product.merchantId !== shipment.veygrit!.merchantId) ||
    (order.settlement && order.settlement.merchantId !== shipment.veygrit.merchantId)
  )
    throw new Error("WORKBENCH_ORDER_BINDING_MISMATCH");
  const routing = order.classification.bindings.map((binding) =>
    routeClassification(
      { context: order.classification.context, product: binding.product },
      catalog,
      events,
      data,
      now,
    ),
  );
  const countries = [
    ...new Set([
      shipment.originCountry,
      shipment.destinationCountry,
      order.quote.loadingCountry ?? shipment.loadingCountry ?? shipment.originCountry,
      ...shipment.items.map((i) => i.originCountry),
      ...(shipment.transitRoute?.stops ?? []).map((s) => s.country),
    ]),
  ];
  const freshness = countries.map((country) =>
    sourceReadiness(observations, country, order.sourceReviews[country], now),
  );
  const plan = planCustoms(assigned.plan, data, tariffs, now);
  const request = { ...order.quote, plan: assigned.plan };
  const quote = (order.profile === "worldwide" ? quoteWorldShipment : quotePilotShipment)(
    request,
    data,
    tariffs,
    now,
  );
  const settlement = order.settlement
    ? reviewImportSettlementPlan(
        { ...order.settlement, quoteRequest: request, quoteProfile: order.profile },
        data,
        tariffs,
        now,
      )
    : null;
  const holds: string[] = [];
  if (assigned.status !== "classified") holds.push("CLASSIFICATION_REVIEW_REQUIRED");
  // A commercial invoice can be prepared after checkout. A review of the route or tax basis cannot.
  const unresolved = plan.handoff.missingInputs.filter((code) => code !== "GATHER_CORE_DOCUMENTS");
  if (unresolved.length || ["outside_scope", "domestic_review", "route_review"].includes(plan.handoff.status))
    holds.push(...unresolved, "CUSTOMS_HANDOFF_REVIEW_REQUIRED");
  if (plan.importIntake.some((check) => check.status !== "documents_reported"))
    holds.push("IMPORT_CONTROL_REVIEW_REQUIRED");
  for (const record of freshness)
    if (record.status !== "current") holds.push(record.country + "_" + record.status.toUpperCase());
  if (quote.status !== "estimated") holds.push(...quote.findings.map((f) => f.code), "QUOTE_REVIEW_REQUIRED");
  if (settlement?.status !== "ready")
    holds.push(...(settlement?.findings ?? []), "CARRIER_BILLING_CONFIRMATION_REQUIRED");
  const canDisplay = holds.length === 0;
  const draft = {
    kind: "commercial_invoice_preparation" as const,
    status: "draft" as const,
    orderId: order.quote.orderId,
    orderVersion: shipment.veygrit.cartVersion,
    requestDigest: plan.requestDigest,
    currency: shipment.currency,
    dispatch: shipment.originCountry,
    destination: shipment.destinationCountry,
    terms: shipment.incoterm ?? null,
    importDate: shipment.importDate,
    freight: shipment.freight,
    insurance: shipment.insurance,
    items: shipment.items.map((i, index) => ({
      lineId: i.id,
      description: i.description,
      origin: i.originCountry,
      quantity: i.quantity,
      unitPrice: i.unitValue,
      goodsValue: money(minor(i.unitValue, shipment.currency) * BigInt(i.quantity), shipment.currency),
      confirmedTariffCode:
        assigned.items[index]?.status === "applied"
          ? (assigned.items[index]?.assignment?.nationalCode ?? null)
          : null,
    })),
    requestedDocuments: plan.handoff.documents,
    issuerApprovalRequired: true,
    submittedToCustoms: false,
  };
  const validUntil = canDisplay
    ? new Date(
        Math.min(
          ...[quote.expiresAt, settlement?.expiresAt, ...freshness.map((x) => x.expiresAt)]
            .filter((s): s is string => Boolean(s))
            .map((s) => Date.parse(s)),
        ),
      ).toISOString()
    : null;
  return {
    checkedAt: now.toISOString(),
    id: order.quote.orderId,
    version: shipment.veygrit.cartVersion,
    route: [shipment.originCountry, shipment.destinationCountry],
    classification: routing.map((r) => ({
      sku: r.sku,
      status: r.status,
      hs6: r.assignment.hs6 ?? r.selectedCandidate?.hs6 ?? null,
      confirmed: r.classificationConfirmed,
      questions: r.questions.map((q) => q.question),
      reasons: r.decisionReasons,
      sourceIds: r.selectedCandidate?.sourceIds ?? [],
    })),
    classificationIssues: assigned.issues,
    references: freshness,
    compliance: {
      status: plan.handoff.status,
      tariffCoverage: plan.tariffCoverage.status,
      missing: plan.handoff.missingInputs,
      checks: plan.importIntake.map((c) => ({
        title: c.reference.titleJa,
        condition: c.reference.conditionJa,
        status: c.status,
        sources: c.reference.sources.map((s) => s.url),
      })),
      carrierBilling: settlement?.status ?? "not_supplied",
      shippingAuthorized: false,
    },
    pricing: {
      status: canDisplay ? "estimated" : "review_required",
      currency: shipment.currency,
      expiresAt: validUntil,
      now: canDisplay ? quote.buyerAtCheckout : null,
      arrival: canDisplay ? quote.buyerAtImport : null,
      total: canDisplay ? quote.buyerTotal : null,
      holds: [...new Set(holds)],
      charges: quote.charges.map((c) => ({
        category: c.category,
        status: canDisplay ? c.status : "review_required",
        amount: canDisplay ? c.amount : null,
      })),
    },
    paperwork: {
      draft,
      digest: createHash("sha256").update(JSON.stringify(draft)).digest("hex"),
      handoffStatus: "draft_only",
    },
    checkoutReady: false,
    productionAuthorized: false,
  };
}
