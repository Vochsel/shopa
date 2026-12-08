// Size guides on products, and variants that only ship to some countries (e.g. an AU-printed classic tee).
import assert from "node:assert/strict";
import { afterEach, beforeEach, test } from "node:test";
import type { Env } from "../src/store/env.ts";
import { admin, fakeInternet, makeEnv, STORE } from "./helpers.ts";

let env: Env;
let net: ReturnType<typeof fakeInternet>;
beforeEach(() => {
  env = makeEnv();
  net = fakeInternet(env, () => undefined);
});
afterEach(() => net.restore());

const pod = { pod_provider: "printful", pod_files: [{ type: "front", url: "https://img.test/design.png" }] };
async function seedTwoFits() {
  return admin("POST", "/products", {
    handle: "tee",
    title: "Tee",
    options: ["Fit", "Colour", "Size"],
    status: "active",
    size_guide: [
      { title: "Classic", match: "Classic", sizes: ["S", "M"], rows: [{ label: "Chest", cm: ["49", "52"], in: ["19.3", "20.5"] }] },
      { title: "Heavyweight", match: "Heavyweight", sizes: ["S", "M"], rows: [{ label: "Chest <b>", cm: ["51", "55"], in: ["20", "21.5"] }] },
      { title: "junk" },
    ],
    variants: [
      { option1: "Classic", option2: "Black", option3: "M", price: 4900, pod_variant_id: "1", ship_countries: ["au", "NZ", "XX"], ...pod },
      { option1: "Heavyweight", option2: "Black", option3: "M", price: 5900, pod_variant_id: "2", ...pod },
    ],
  });
}

test("size guides are cleaned, stored and rendered with both units", async () => {
  const p = await seedTwoFits();
  assert.equal(p.size_guide.length, 2, "a table with no sizes or text is dropped");
  assert.deepEqual(p.variants.find((v: any) => v.option1 === "Classic").ship_countries, ["AU", "NZ"]);
  assert.equal(p.variants.find((v: any) => v.option1 === "Heavyweight").ship_countries, null);

  const html = await (await fetch(`${STORE}/products/tee`)).text();
  assert.match(html, /data-sizeguide/);
  assert.match(html, /data-u="cm">55<\/span><span data-u="in">21.5</);
  assert.match(html, /Chest &lt;b&gt;/, "labels are escaped");
  assert.match(html, /"ships":\{"[^"]+":"Australia and New Zealand"\}/);

  const bad = await admin("POST", "/products", { id: p.id, variants: [{ id: p.variants[0].id, price: 4900, ship_countries: ["XX"] }] });
  assert.match(bad.error, /ship_countries/);
  const cleared = await admin("POST", "/products", { id: p.id, size_guide: null });
  assert.equal(cleared.size_guide, null);
});

test("checkout refuses a variant outside its countries, and allows the rest", async () => {
  const p = await seedTwoFits();
  const classic = p.variants.find((v: any) => v.option1 === "Classic").id;
  const heavy = p.variants.find((v: any) => v.option1 === "Heavyweight").id;
  const go = async (variant: string, country: string) => (await fetch(`${STORE}/api/checkout`, { method: "POST", body: JSON.stringify({ items: [{ variant_id: variant, quantity: 1 }], country }) })).json() as Promise<any>;
  assert.match((await go(classic, "US")).error, /Tee \(Classic \/ Black \/ M\) only ships to AU, NZ/);
  assert.equal((await go(heavy, "US")).error, undefined);
  assert.equal((await go(classic, "NZ")).error, undefined);
});
