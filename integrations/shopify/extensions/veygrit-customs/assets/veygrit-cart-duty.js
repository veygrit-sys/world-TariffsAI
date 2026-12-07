document.addEventListener("click", async (event) => {
  const button = event.target.closest?.("[data-estimate]");
  const block = button?.closest(".veygrit-cart-duty");
  if (!block) return;
  const status = block.querySelector("[data-result]");
  button.disabled = true;
  try {
    const root = window.Shopify?.routes?.root || "/";
    const cartResponse = await fetch(root + "cart.js", { cache: "no-store" });
    if (!cartResponse.ok) throw Error();
    const cart = await cartResponse.json();
    const destination = block
      .querySelector("[data-destination]")
      .value.trim()
      .toUpperCase();
    const query = new URLSearchParams({
      destination,
      currency: cart.currency,
      variants: cart.items
        .map((line) => String(line.variant_id) + ":" + line.quantity)
        .join(","),
    });
    const response = await fetch(block.dataset.proxy + "?" + query, {
      cache: "no-store",
    });
    if (!response.ok) throw Error();
    const result = await response.json();
    if (!result.indicativeBaseDutyMinor) throw Error();
    const fmt = new Intl.NumberFormat(document.documentElement.lang || "ja", {
      style: "currency",
      currency: result.currency,
    });
    const scale = 10 ** fmt.resolvedOptions().maximumFractionDigits;
    const [lo, hi] = result.indicativeBaseDutyMinor.map((n) =>
      fmt.format(n / scale),
    );
    status.textContent =
      "通常関税の目安 " +
      lo +
      (lo === hi ? "" : " ～ " + hi) +
      "。輸入税・追加関税・手数料は別途確認します。";
  } catch {
    status.textContent = "このカートの関税は確認が必要です。";
  } finally {
    button.disabled = false;
  }
});
