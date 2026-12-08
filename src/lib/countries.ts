// Countries checkout can ship to: ISO 3166-1 alpha-2 codes that Stripe Checkout accepts for
// shipping_address_collection, minus places print-on-demand doesn't deliver (sanctioned or
// uninhabited territories) and retired codes (issue #9). Narrow it per shop with
// settings.shop.shipping[].countries.
export const SHIPPABLE_COUNTRIES: readonly string[] = "AD AE AF AG AI AL AM AO AR AT AU AW AX AZ BA BB BD BE BF BG BH BI BJ BL BM BN BO BQ BR BS BT BW BZ CA CD CF CG CH CI CK CL CM CN CO CR CV CW CY CZ DE DJ DK DM DO DZ EC EE EG EH ER ES ET FI FJ FK FO FR GA GB GD GE GF GG GH GI GL GM GN GP GQ GR GT GU GW GY HK HN HR HT HU ID IE IL IM IN IQ IS IT JE JM JO JP KE KG KH KI KM KN KR KW KY KZ LA LB LC LI LK LR LS LT LU LV LY MA MC MD ME MF MG MK ML MM MN MO MQ MR MS MT MU MV MW MX MY MZ NA NC NE NG NI NL NO NP NR NU NZ OM PA PE PF PG PH PK PL PM PN PR PS PT PY QA RE RO RS RW SA SB SC SE SG SH SI SJ SK SL SM SN SO SR SS ST SV SX SZ TC TD TG TH TJ TK TL TM TN TO TR TT TV TW TZ UA UG US UY UZ VA VC VE VG VN VU WF WS YE YT ZA ZM ZW".split(" ");
const SET = new Set(SHIPPABLE_COUNTRIES);

export function isShippableCountry(code: string): boolean {
  return SET.has(String(code ?? "").toUpperCase());
}
