import type {
  VeygritPorts,
  GrantDecision,
  OrderSnapshot,
} from "../../src/veygrit.ts";
import { shipment } from "../helpers.ts";

export const input = {
  authenticatedMerchantId: "shop",
  orderId: "order",
  expectedCartVersion: "1",
};
export function ports(change: Partial<GrantDecision> = {}): VeygritPorts {
  const order: OrderSnapshot = {
    merchantId: "shop",
    orderId: "order",
    cartVersion: "1",
    addressTokenRef: "ref",
    addressVersion: "1",
    grantRef: "grant",
    shipment: shipment(),
  };
  return {
    loadOrder: async () => order,
    verifyGrant: async () => ({
      allowed: true,
      revoked: false,
      purpose: "shipment",
      expiresAt: "2026-11-12T00:00:00Z",
      merchantId: "shop",
      orderId: "order",
      addressTokenRef: "ref",
      addressVersion: "1",
      ...change,
    }),
    resolveCustomsScope: async () => ({ country: "GB", zone: "standard" }),
    snapshotIsCurrent: async () => true,
  };
}
