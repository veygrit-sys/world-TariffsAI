import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  mkdtempSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { benchmark } from "../scripts/benchmark-customs.ts";

test("same-order benchmark verifies files, keeps six lanes, and excludes test orders from competitive counts", (t) => {
  const folder = mkdtempSync(join(tmpdir(), "benchmark-"));
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  const dir = join(folder, "one");
  mkdirSync(dir);
  const write = (name: string, value: unknown) => {
    const b = Buffer.from(JSON.stringify(value));
    writeFileSync(join(dir, name), b);
    return { file: name, sha256: createHash("sha256").update(b).digest("hex") };
  };
  const sample = JSON.parse(
    readFileSync(
      new URL("../examples/pilot-reconcile-jp-us.json", import.meta.url),
      "utf8",
    ),
  );
  const invoice = sample.invoice,
    estimate = sample.estimate;
  function fixture(mode: "test" | "live") {
    const scenario = write("scenario.json", {
      mode,
      approvedForValidation: true,
      orderId: invoice.orderId,
      dispatch: "JP",
      destination: "US",
      incoterm: "DAP",
      entryDate: estimate.issuedOn,
      currency: invoice.currency,
      product: "Pencils",
      merchandiseOrigin: "JP",
      customsValue: "12",
    });
    const quote = {
      scenarioSha256: scenario.sha256,
      quoteDocument: write("export.json", estimate),
      code: "9609100000",
      estimate,
    };
    write("actual.json", {
      scenarioSha256: scenario.sha256,
      invoice,
      finalCode: "9609100000",
      clearance: write("declaration.json", ["sample"]),
      invoiceDocument: write("bill.json", invoice),
    });
    write("veygrit.json", quote);
    write("avalara.json", quote);
  }
  fixture("test");
  assert.equal(
    benchmark(folder).coverage.every((r) => r.closedOrders === 0),
    true,
  );
  fixture("live");
  const live = benchmark(folder);
  assert.equal(live.coverage.length, 6);
  const lane = live.coverage.find((x) => x.route === "JP-US")!;
  assert.equal(lane.closedOrders, 1);
  assert.equal(lane.comparableAgainstVeygrit.avalara.pairedOrders, 1);
  assert.equal(lane.comparableAgainstVeygrit.descartes.pairedOrders, 0);
  assert.equal(
    lane.comparableAgainstVeygrit.avalara.outcomes.veygrit.finalCodeMatches,
    1,
  );
  write("bill.json", { changed: true });
  assert.throws(() => benchmark(folder), /mismatched evidence/);
});
