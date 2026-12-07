import { loadDataset, todayJst } from "../src/dataset.ts";
import { loadOperationalTariffCatalog } from "../src/tariffs.ts";

const country = process.argv[2] ?? "";
const data = loadDataset();
if (!process.env.VEYGRIT_TARIFF_DIR || country === "KP" ||
    ![...data.countries, ...data.supplementalRegions].some(c => c.inScope && c.code === country))
  throw new Error("SIGNED_COUNTRY_PACK_REQUIRED");
const catalog = loadOperationalTariffCatalog(data);
const pack = catalog.nationalScheduleForOperations(country, todayJst(new Date()));
if (!pack) throw new Error("NO_CURRENT_NATIONAL_SCHEDULE");
process.stdout.write(JSON.stringify(pack));
