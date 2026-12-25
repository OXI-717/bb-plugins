import { createRoot } from "react-dom/client";
import { CatalogPage } from "../app";
import { catalogListSchema } from "../src/catalog-types";
import { list } from "./fixtures";

const params = new URLSearchParams(location.search);
const scenario = params.get("scenario") ?? "live";
document.documentElement.classList.add(params.get("theme") === "dark" ? "dark" : "light");
catalogListSchema.parse(list); // A fixture that drifts from the schema fails the run.

function ThrowCanary(): never {
  throw new Error("UI smoke canary");
}

createRoot(document.getElementById("root")!).render(
  scenario.startsWith("__canary_")
    ? <main>
        <h1>Автоматизации</h1>
        {scenario === "__canary_throw" && <ThrowCanary />}
        {scenario === "__canary_overflow" && <div style={{ width: 2000, height: 1 }} />}
      </main>
    : <CatalogPage subPath={params.get("path") ?? ""} />,
);
