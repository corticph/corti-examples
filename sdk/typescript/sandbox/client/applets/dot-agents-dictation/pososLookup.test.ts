import { describe, expect, it } from "vitest";
import { parseJsonReply } from "./parseJsonReply";
import {
  brandLevelClinicalDrugs,
  buildClinicalDrugQueries,
  collectHints,
  declaredIngredients,
  describeDosage,
  dosagesForCondition,
  doseRange,
  entryConditions,
  entryGender,
  entryNotes,
  formatDose,
  formatDoseFr,
  formatDoseRange,
  formatDoseRangeFr,
  formatDoseRangePosos,
  formatTimesPosos,
  matchConditionByText,
  monographConditions,
  parseBrandedName,
  pickClinicalDrug,
  pickClinicalDrugs,
  routeShortLabel,
  selectDosage,
  shortDoseReason,
  sortDoseOptions,
} from "./pososLookup";
import type { PososAutocompleteResult, PososDosage, PososMonograph } from "./types";

// Shapes below are trimmed copies of real POSOS search_drugs /
// get_drug_monograph responses.

const metforminRound1: PososAutocompleteResult[] = [
  {
    query: "metformine",
    candidates: [
      { id: { code: "109083009" }, name: "metformine", type: "INGREDIENT" },
      {
        id: { code: "109083009" },
        name: "chlorhydrate de metformine",
        type: "INGREDIENT",
      },
      {
        id: { code: "69916198" },
        name: "METFORMINE BGR 850 mg, comprimé pelliculé",
        type: "BRANDED_DRUG",
      },
      {
        id: { code: "61073372" },
        name: "METFORMINE SANDOZ 500 mg, comprimé pelliculé",
        type: "BRANDED_DRUG",
      },
    ],
  },
];

describe("parseBrandedName", () => {
  it("reads strength and form", () => {
    expect(parseBrandedName("RAMIPRIL ALMUS 5 mg, comprimé sécable")).toEqual({
      strength: "5 mg",
      strengthValue: 5,
      form: "comprimé sécable",
    });
  });
  it("normalises grams to mg for sorting", () => {
    expect(parseBrandedName("AMOXICILLINE BGR 1 g, comprimé dispersible").strengthValue).toBe(1000);
  });
  it("reads space-separated thousands strengths as POSOS writes them", () => {
    // Real énoxaparine branded drug: "2 000 UI" was mis-parsed as "000 ui"
    // (value 0), and every query built from that strength matched nothing.
    expect(
      parseBrandedName(
        "ENOXAPARINE BECAT 2 000 UI (20 mg) / 0,2 mL, solution injectable en seringue préremplie",
      ),
    ).toEqual({
      strength: "2 000 ui",
      strengthValue: 2000,
      form: "solution injectable en seringue préremplie",
    });
  });
  it("skips decimal commas when finding the form", () => {
    // Real combination: the decimal comma inside "62,5 mg" used to become
    // the form's leading "5 mg ADULTES".
    expect(
      parseBrandedName(
        "AMOXICILLINE / ACIDE CLAVULANIQUE ALMUS 500 mg / 62,5 mg ADULTES, comprimé pelliculé",
      ).form,
    ).toBe("comprimé pelliculé");
    // No non-decimal comma at all: no form, not a truncated one.
    expect(
      parseBrandedName(
        "Fondaparinux sodique 2,5 mg / 0,5 ml (5 mg / ml) solution injectable en seringue préremplie",
      ).form,
    ).toBeUndefined();
  });
});

describe("clinical-drug resolution", () => {
  it("collects ingredient names and strengths lowest first", () => {
    const hints = collectHints(metforminRound1);
    expect(hints.ingredientNames).toEqual(["metformine", "chlorhydrate de metformine"]);
    expect(hints.strengths).toEqual(["500 mg", "850 mg"]);
    expect(hints.forms).toEqual(["comprimé pelliculé"]);
  });

  it("builds salt-name + strength + form queries and skips tried ones", () => {
    const hints = collectHints(metforminRound1);
    const queries = buildClinicalDrugQueries(hints, new Set(["metformine 500 mg"]));
    expect(queries).not.toContain("metformine 500 mg");
    expect(queries).toContain("chlorhydrate de metformine 500 mg");
    expect(queries).toContain("metformine 500 mg comprimé");
    // POSOS's search_drugs takes at most 20 queries per call.
    expect(queries.length).toBeLessThanOrEqual(20);
  });

  it("never builds more than 20 queries for a combination's hints", () => {
    // A combination like amoxicilline/acide clavulanique collects two
    // ingredient names, three strengths and four forms — 24 candidate
    // queries before the cap. POSOS rejects more than 20 per call.
    const queries = buildClinicalDrugQueries(
      {
        ingredientNames: ["amoxicilline", "acide clavulanique"],
        strengths: ["500 mg", "1 g", "2 g"],
        forms: [
          "comprimé pelliculé",
          "poudre pour solution injectable",
          "poudre pour solution injectable / pour perfusion",
        ],
      },
      new Set(),
    );
    expect(queries.length).toBeLessThanOrEqual(20);
  });

  it("picks a single-ingredient oral clinical drug, lowest strength", () => {
    const results: PososAutocompleteResult[] = [
      {
        query: "amoxicilline 500 mg",
        candidates: [
          {
            id: { code: "MV00002249" },
            name: "Acide clavulanique (sel de K) 62,5 mg + amoxicilline 500 mg comprimé",
            type: "CLINICAL_DRUG",
          },
          {
            id: { code: "MV00002109" },
            name: "Amoxicilline 500 mg / 5 ml (100 mg / ml) poudre pour suspension buvable",
            type: "CLINICAL_DRUG",
          },
          {
            id: { code: "MV00001260" },
            name: "Amoxicilline 1 g comprimé dispersible",
            type: "CLINICAL_DRUG",
          },
          {
            id: { code: "MV00002252" },
            name: "Amoxicilline 500 mg gélule",
            type: "CLINICAL_DRUG",
          },
        ],
      },
    ];
    expect(pickClinicalDrug(results, ["amoxicilline"])?.id.code).toBe("MV00002252");
  });

  it("ignores clinical drugs for a different ingredient", () => {
    const results: PososAutocompleteResult[] = [
      {
        query: "x",
        candidates: [
          {
            id: { code: "MV1" },
            name: "Ramipril 5 mg comprimé",
            type: "CLINICAL_DRUG",
          },
        ],
      },
    ];
    expect(pickClinicalDrug(results, ["atorvastatine"])).toBeUndefined();
  });

  it("reads the ingredients POSOS declares on the matched drugs", () => {
    // Trimmed shape of a real search_drugs answer for a combination DCI:
    // no INGREDIENT candidate — POSOS attaches the ingredients to the
    // branded drugs it matched instead.
    const combo: PososAutocompleteResult[] = [
      {
        query: "amoxicilline/acide clavulanique",
        candidates: [
          {
            id: { code: "60099738" },
            name: "AMOXICILLINE / ACIDE CLAVULANIQUE ALMUS 500 mg / 62,5 mg ADULTES, comprimé pelliculé",
            type: "BRANDED_DRUG",
            ingredients: ["amoxicilline", "acide clavulanique"],
          },
        ],
      },
    ];
    expect(declaredIngredients(combo)).toEqual(["amoxicilline", "acide clavulanique"]);
    expect(declaredIngredients(metforminRound1)).toEqual([]);
  });

  it("picks the combination's clinical drug when both ingredients are wanted", () => {
    // Trimmed shape of real answers: POSOS names the combination's clinical
    // drugs "Acide clavulanique (sel de K) … + amoxicilline …" and declares
    // their ingredients.
    const results: PososAutocompleteResult[] = [
      {
        query: "amoxicilline 500 mg comprimé",
        candidates: [
          {
            id: { code: "MV00002249" },
            name: "Acide clavulanique (sel de K) 62,5 mg + amoxicilline 500 mg comprimé",
            type: "CLINICAL_DRUG",
            ingredients: ["amoxicilline", "acide clavulanique"],
          },
          {
            id: { code: "MV00002252" },
            name: "Amoxicilline 500 mg gélule",
            type: "CLINICAL_DRUG",
            ingredients: ["amoxicilline"],
          },
        ],
      },
    ];
    // The combination covers both wanted ingredients, so it ranks first —
    // the plain drug stays as a fallback.
    expect(
      pickClinicalDrugs(results, ["amoxicilline", "acide clavulanique"]).map((c) => c.id.code),
    ).toEqual(["MV00002249", "MV00002252"]);
    // Searching plain amoxicilline never picks the combination up.
    expect(pickClinicalDrugs(results, ["amoxicilline"]).map((c) => c.id.code)).toEqual([
      "MV00002252",
    ]);
    // A combination POSOS doesn't declare ingredients for is always skipped.
    const opaque: PososAutocompleteResult[] = [
      {
        query: "x",
        candidates: [
          {
            id: { code: "MV9" },
            name: "Sitagliptine 50 mg + metformine 1000 mg comprimé",
            type: "CLINICAL_DRUG",
          },
        ],
      },
    ];
    expect(pickClinicalDrug(opaque, ["metformine", "sitagliptine"])).toBeUndefined();
  });

  it("collects a thousands-separated strength and builds queries POSOS matches", () => {
    // Trimmed real search_drugs answer for "énoxaparine": the strength is
    // "2 000 UI" — buildClinicalDrugQueries must reuse POSOS's own spelling,
    // because "énoxaparine 2000 ui" matches nothing while
    // "énoxaparine 2 000 ui" matches.
    const enoxaparinRound1: PososAutocompleteResult[] = [
      {
        query: "énoxaparine",
        candidates: [
          { id: { code: "108983001" }, name: "énoxaparine", type: "INGREDIENT" },
          { id: { code: "108983001" }, name: "énoxaparine sodique", type: "INGREDIENT" },
          {
            id: { code: "64769036" },
            name: "ENOXAPARINE BECAT 2 000 UI (20 mg) / 0,2 mL, solution injectable en seringue préremplie",
            type: "BRANDED_DRUG",
            ingredients: ["énoxaparine"],
          },
        ],
      },
    ];
    const hints = collectHints(enoxaparinRound1);
    expect(hints.strengths).toEqual(["2 000 ui"]);
    expect(hints.forms).toEqual(["solution injectable en seringue préremplie"]);
    expect(buildClinicalDrugQueries(hints, new Set())).toContain("énoxaparine 2 000 ui");
  });

  it("reports brand-level clinical drugs (NV…) that carry no monograph", () => {
    // Trimmed real search_drugs answer for "énoxaparine 2 000 ui": every
    // clinical drug POSOS returns is a brand mirror with an NV… code, which
    // get_drug_monograph rejects — pickClinicalDrugs keeps them out, and
    // brandLevelClinicalDrugs names them so the failure can say why.
    const brandOnly: PososAutocompleteResult[] = [
      {
        query: "énoxaparine 2 000 ui",
        candidates: [
          {
            id: { code: "NV64769036" },
            name: "ENOXAPARINE BECAT 2 000 UI (20 mg) / 0,2 mL, solution injectable en seringue préremplie",
            type: "CLINICAL_DRUG",
            ingredients: ["énoxaparine"],
          },
        ],
      },
    ];
    expect(pickClinicalDrugs(brandOnly, ["énoxaparine"])).toEqual([]);
    expect(brandLevelClinicalDrugs(brandOnly, ["énoxaparine"]).map((c) => c.id.code)).toEqual([
      "NV64769036",
    ]);
    // MV… codes are monographs, not brand mirrors — never reported here.
    const withMono: PososAutocompleteResult[] = [
      {
        query: "fondaparinux",
        candidates: [
          {
            id: { code: "MV00000348" },
            name: "Fondaparinux sodique 2,5 mg / 0,5 ml (5 mg / ml) solution injectable en seringue préremplie",
            type: "CLINICAL_DRUG",
          },
        ],
      },
    ];
    expect(brandLevelClinicalDrugs(withMono, ["fondaparinux"])).toEqual([]);
  });
});

const ramiprilMono: PososMonograph = {
  designation: "Ramipril 5 mg comprimé",
  indications: [
    { condition: "hypertension artérielle" },
    { condition: "insuffisance cardiaque" },
    { condition: "néphropathie diabétique microalbuminurique" },
  ],
  dosages: [
    {
      nature: "Entretien",
      indications: [{ condition: "hypertension artérielle" }],
      conditions: ["hémodialyse"],
      dose: {
        range: {
          low: { value: 1.25, unit: "mg" },
          high: { value: 5, unit: "mg" },
        },
      },
      timing: { frequency: 1, period: 1, periodUnit: "jour(s)" },
    },
    {
      nature: "Initiale",
      indications: [{ condition: "hypertension artérielle" }],
      dose: {
        range: {
          low: { value: 1.25, unit: "mg" },
          high: { value: 2.5, unit: "mg" },
        },
      },
      timing: { frequency: 1, period: 1, periodUnit: "jour(s)" },
    },
    {
      nature: "Maximale",
      indications: [{ condition: "hypertension artérielle" }],
      dose: { quantity: { value: 10, unit: "mg" } },
    },
    {
      nature: "Initiale",
      indications: [{ condition: "insuffisance cardiaque" }],
      dose: { quantity: { value: 1.25, unit: "mg" } },
      timing: { frequency: 2, period: 1, periodUnit: "jour(s)" },
    },
  ],
};

describe("indication matching", () => {
  const conditions = monographConditions(ramiprilMono);

  it("matches the extracted French term, ignoring accents and case", () => {
    expect(
      matchConditionByText(["Hypertension arterielle", "hypertension"], conditions).condition,
    ).toBe("hypertension artérielle");
  });

  it("does not accept a partial match on a shared word", () => {
    // Real false positive: rate control in AF vs bisoprolol's heart-failure-only
    // monograph — both mention "cardiaque".
    expect(
      matchConditionByText(
        [
          "contrôle de la fréquence cardiaque dans la fibrillation auriculaire",
          "rate control in atrial fibrillation",
        ],
        ["insuffisance cardiaque chronique (Stable) dysfonction ventriculaire gauche"],
      ).condition,
    ).toBeUndefined();
    expect(
      matchConditionByText(["hypertension non contrôlée"], conditions).condition,
    ).toBeUndefined();
  });

  it("prefers the most specific fully-matching condition", () => {
    expect(
      matchConditionByText(
        ["insuffisance cardiaque gauche"],
        ["insuffisance cardiaque", "insuffisance cardiaque gauche"],
      ).condition,
    ).toBe("insuffisance cardiaque gauche");
  });

  it("matches stems across word forms", () => {
    expect(
      matchConditionByText(["angine streptococcique"], ["angine à streptocoque", "cystite (Aigu)"])
        .condition,
    ).toBe("angine à streptocoque");
  });

  it("returns nothing when no condition shares a word", () => {
    expect(matchConditionByText(["migraine"], conditions).condition).toBeUndefined();
  });
});

describe("dose selection", () => {
  it("prefers the plain adult starting dose over adjusted/maximal ones", () => {
    const candidates = dosagesForCondition(ramiprilMono, "hypertension artérielle");
    // The Maximale ceiling is selectable for the clinician; selectDosage
    // still prefers the plain regimen.
    expect(candidates.map((d) => d.nature)).toEqual(["Entretien", "Initiale", "Maximale"]);
    const picked = selectDosage(candidates);
    expect(picked?.entry.nature).toBe("Initiale");
    expect(formatDose(picked?.entry)).toBe("1.25 mg once daily");
  });

  it("ranks an unlisted nature correctly: an Attaque starting dose beats maintenance", () => {
    // Trimmed shape of POSOS's gabapentine monograph: the neuropathic-pain
    // starting dose is nature "Attaque", the maintenance dose "Entretien".
    const attaque: PososDosage = {
      nature: "Attaque",
      dose: {
        range: {
          low: { value: 300, unit: "mg" },
          high: { value: 900, unit: "mg" },
        },
      },
      timing: { frequency: 1, period: 1, periodUnit: "jour(s)" },
    };
    const entretien: PososDosage = {
      nature: "Entretien",
      dose: { quantity: { value: 900, unit: "mg" } },
      timing: { frequency: 1, period: 1, periodUnit: "jour(s)" },
    };
    expect(selectDosage([entretien, attaque])?.entry).toBe(attaque);
  });

  it("lets a range be dosed at an exact value", () => {
    const d: PososDosage = {
      nature: "Initiale",
      dose: {
        range: {
          low: { value: 1.25, unit: "mg" },
          high: { value: 2.5, unit: "mg" },
        },
      },
      timing: { frequency: 1, period: 1, periodUnit: "jour(s)" },
    };
    expect(doseRange(d)).toEqual({ low: 1.25, high: 2.5, unit: "mg" });
    expect(formatDose(d, 2)).toBe("2 mg once daily");
    expect(formatDoseRange(d)).toBe("1.25–2.5 mg once daily");
    expect(shortDoseReason(d, 2)).toBe("Initiale · within range");
    expect(shortDoseReason(d, 2.5)).toMatch(/top of range$/);
    expect(shortDoseReason(d, null)).toBe("Initiale");
    expect(doseRange({ dose: { quantity: { value: 5, unit: "mg" } } })).toBeUndefined();
  });

  it("explains the pick in one short clause", () => {
    expect(
      shortDoseReason({
        nature: "Initiale",
        dose: { quantity: { value: 1, unit: "mg" } },
      }),
    ).toBe("Initiale");
    expect(
      shortDoseReason({
        nature: "Standard",
        adjustmentType: "Insuffisance rénale",
        patient: { ageGroups: ["Enfant"] },
        dose: {
          range: {
            low: { value: 1, unit: "mg" },
            high: { value: 2, unit: "mg" },
          },
        },
      }),
    ).toBe("Standard · Enfant · Insuffisance rénale");
  });

  it("includes the route of administration when POSOS states one", () => {
    // Trimmed shape of an injectable amoxicillin entry (route is only present
    // when POSOS distinguishes one for the entry).
    expect(
      shortDoseReason({
        nature: "Entretien",
        pathway: "Voie intraveineuse",
        dose: { quantity: { value: 1, unit: "g" } },
      }),
    ).toBe("Entretien · Voie intraveineuse");
    expect(
      describeDosage({
        nature: "Entretien",
        pathway: "Voie intramusculaire",
        dose: { quantity: { value: 1, unit: "g" } },
        timing: { frequency: 2, period: 1, periodUnit: "jour(s)" },
      }),
    ).toBe("Entretien: 1 g twice daily (Voie intramusculaire)");
  });

  it("maps POSOS routes to the note's short labels", () => {
    expect(routeShortLabel("Voie intraveineuse")).toBe("IV");
    expect(routeShortLabel("Voie intramusculaire")).toBe("IM");
    expect(routeShortLabel("Voie sous-cutanée")).toBe("SC");
    expect(routeShortLabel("Voie orale")).toBe("PO");
    // Unknown wording passes through as POSOS wrote it; absent → undefined.
    expect(routeShortLabel("Voie intrathécale")).toBe("Voie intrathécale");
    expect(routeShortLabel(null)).toBeUndefined();
    expect(routeShortLabel(undefined)).toBeUndefined();
  });

  it("maps POSOS routes to the note's short French labels", () => {
    expect(routeShortLabel("Voie intraveineuse", "fr")).toBe("IV");
    expect(routeShortLabel("Voie orale", "fr")).toBe("per os");
    expect(routeShortLabel("Voie cutanée", "fr")).toBe("cutanée");
    expect(routeShortLabel("Voie sous-cutanée", "fr")).toBe("SC");
    // Unknown wording passes through as POSOS wrote it, French or English.
    expect(routeShortLabel("Voie intrathécale", "fr")).toBe("Voie intrathécale");
    expect(routeShortLabel(null, "fr")).toBeUndefined();
  });

  it("explains the pick in one short French clause", () => {
    const d: PososDosage = {
      nature: "Initiale",
      dose: {
        range: {
          low: { value: 1, unit: "mg" },
          high: { value: 2, unit: "mg" },
        },
      },
    };
    expect(shortDoseReason(d, 1, "fr")).toBe("Initiale · bas de la fourchette");
    expect(shortDoseReason(d, 2, "fr")).toBe("Initiale · haut de la fourchette");
    expect(shortDoseReason(d, 1.5, "fr")).toBe("Initiale · dans la fourchette");
    // POSOS's own terms stay as POSOS wrote them either way.
    expect(
      shortDoseReason(
        {
          nature: "Standard",
          adjustmentType: "Insuffisance rénale",
          dose: { quantity: { value: 1, unit: "mg" } },
        },
        null,
        "fr",
      ),
    ).toBe("Standard · Insuffisance rénale");
  });

  it("formats the dose in French for the note's Final line", () => {
    // 1 fois par jour — the same numbers and units as the English wording.
    expect(
      formatDoseFr({
        dose: { quantity: { value: 1.25, unit: "mg" } },
        timing: { frequency: 1, period: 1, periodUnit: "jour(s)" },
      }),
    ).toBe("1.25 mg 1 fois par jour");
    // Real amoxicillin entry: "toutes les 8 heures", 10-day duration.
    expect(
      formatDoseFr({
        dose: { quantity: { value: 500, unit: "mg" } },
        timing: {
          frequency: 1,
          period: 8,
          periodUnit: "h",
          boundsDuration: { value: 10, unit: "jour(s)" },
        },
      }),
    ).toBe("500 mg toutes les 8 heures pendant 10 jours");
    // 2 fois par jour, and a once-weekly dose.
    expect(
      formatDoseFr({
        dose: { quantity: { value: 70, unit: "mg" } },
        timing: { frequency: 1, period: 1, periodUnit: "semaine(s)" },
      }),
    ).toBe("70 mg 1 fois par semaine");
    expect(
      formatDoseFr({
        dose: { quantity: { value: 20, unit: "mg" } },
        timing: { frequency: 2, period: 1, periodUnit: "jour(s)" },
      }),
    ).toBe("20 mg 2 fois par jour");
  });

  it("formats a dose range in French, dosed at an exact value when given", () => {
    const d: PososDosage = {
      nature: "Initiale",
      dose: {
        range: {
          low: { value: 1.25, unit: "mg" },
          high: { value: 2.5, unit: "mg" },
        },
      },
      timing: { frequency: 1, period: 1, periodUnit: "jour(s)" },
    };
    expect(formatDoseRangeFr(d)).toBe("1.25–2.5 mg 1 fois par jour");
    expect(formatDoseFr(d, 2)).toBe("2 mg 1 fois par jour");
    // A single-value entry: no range either way.
    expect(
      formatDoseRangeFr({
        dose: { quantity: { value: 5, unit: "mg" } },
      }),
    ).toBe("5 mg");
  });

  it("formats frequencies", () => {
    const d: PososDosage = {
      dose: { quantity: { value: 500, unit: "mg" } },
      timing: { frequency: 2, period: 1, periodUnit: "jour(s)" },
    };
    expect(formatDose(d)).toBe("500 mg twice daily");
    expect(
      formatDose({
        dose: { quantity: { value: 70, unit: "mg" } },
        timing: { frequency: 1, period: 1, periodUnit: "semaine(s)" },
      }),
    ).toBe("70 mg once per week");
    // Real amoxicillin entry: POSOS uses "h" for hours ("Tous les 8 h").
    expect(
      formatDose({
        dose: { quantity: { value: 500, unit: "mg" } },
        timing: {
          frequency: 1,
          period: 8,
          periodUnit: "h",
          boundsDuration: { value: 10, unit: "jour(s)" },
        },
      }),
    ).toBe("500 mg every 8 hours for 10 days");
  });

  it("formats the timing with POSOS's own wording for the dose box", () => {
    expect(
      formatDoseRangePosos({
        dose: { quantity: { value: 20, unit: "mg" } },
        timing: { frequency: 1, period: 1, periodUnit: "jour(s)" },
      }),
    ).toBe("20 mg 1 fois par jour(s)");
    expect(
      formatDoseRangePosos({
        dose: {
          range: {
            low: { value: 1, unit: "g" },
            high: { value: 2, unit: "g" },
          },
        },
        timing: { frequency: 2, period: 1, periodUnit: "jour(s)" },
      }),
    ).toBe("1–2 g 2 fois par jour(s)");
    // Real amoxicillin entry: "Tous les 8 h" with its 10-day duration.
    expect(
      formatDoseRangePosos({
        dose: { quantity: { value: 500, unit: "mg" } },
        timing: {
          frequency: 1,
          period: 8,
          periodUnit: "h",
          boundsDuration: { value: 10, unit: "jour(s)" },
        },
      }),
    ).toBe("500 mg Tous les 8 h 10 jour(s)");
    // A ceiling entry with no timing: just the dose.
    expect(formatDoseRangePosos({ dose: { quantity: { value: 2, unit: "g" } } })).toBe("2 g");
  });

  it("appends POSOS's administration times to the dose box wording", () => {
    // Real simvastatine entry: every entry carries "à prendre le soir".
    expect(
      formatDoseRangePosos({
        dose: { quantity: { value: 80, unit: "mg" } },
        timing: { frequency: 1, period: 1, periodUnit: "jour(s)", times: ["à prendre le soir"] },
      }),
    ).toBe("80 mg 1 fois par jour(s), le soir");
    // Real alendronate entry: POSOS's "[offset]" placeholder is trimmed,
    // several times are joined with " · ".
    expect(
      formatDoseRangePosos({
        dose: { quantity: { value: 1, unit: "comprimé(s)" } },
        timing: {
          frequency: 1,
          period: 1,
          periodUnit: "semaine(s)",
          times: [
            "à prendre [offset] avant le petit-déjeuner",
            "à prendre [offset] après le réveil",
          ],
        },
      }),
    ).toBe("1 comprimé(s) 1 fois par semaine(s), avant le petit-déjeuner · après le réveil");
    // Unknown wording passes through as POSOS wrote it; duplicates drop.
    expect(formatTimesPosos({ times: ["au réveil", "au réveil"] })).toBe("au réveil");
    expect(formatTimesPosos({})).toBe("");
  });

  it("shows the gender all of the entry's indications state", () => {
    // Real clomifène shape: POSOS carries gender per indication.
    expect(
      entryGender({
        nature: "Standard",
        indications: [
          { condition: "stérilité féminine anovulation", patient: { gender: "Femme" } },
          { condition: "stérilité féminine dysovulation", patient: { gender: "Femme" } },
        ],
        dose: { quantity: { value: 50, unit: "mg" } },
      }),
    ).toBe("Femme");
    expect(entryGender({ nature: "Standard", dose: { quantity: { value: 5, unit: "mg" } } })).toBe(
      undefined,
    );
    // Conflicting genders don't collapse into one label.
    expect(
      entryGender({
        indications: [{ condition: "a", patient: { gender: "Femme" } }],
        nature: "Standard",
        dose: { quantity: { value: 1, unit: "mg" } },
      }),
    ).toBe("Femme");
    expect(
      entryGender({
        indications: [
          { condition: "a", patient: { gender: "Femme" } },
          { condition: "b", patient: { gender: "Homme" } },
        ],
        nature: "Standard",
        dose: { quantity: { value: 1, unit: "mg" } },
      }),
    ).toBe(undefined);
  });

  it("merges adjustmentType, modifiers and conditions into one deduped list", () => {
    // Real gabapentine renal entry: POSOS repeats the adjustmentType
    // verbatim as a condition — it shows once.
    expect(
      entryConditions({
        nature: "Standard",
        adjustmentType: "Insuffisance rénale",
        conditions: ["insuffisance rénale"],
        dose: { quantity: { value: 300, unit: "mg" } },
      }),
    ).toEqual(["Insuffisance rénale"]);
    // Real gabapentine dialysis entry: complementary labels all show.
    expect(
      entryConditions({
        nature: "Standard",
        adjustmentType: "Insuffisance rénale",
        conditions: ["hémodialyse"],
        dose: { quantity: { value: 150, unit: "mg" } },
      }),
    ).toEqual(["Insuffisance rénale", "hémodialyse"]);
    // Real simvastatine entry: a severity modifier alone.
    expect(entryConditions({ nature: "Initiale", modifiers: ["Sévère"] })).toEqual(["Sévère"]);
    // The more specific wording wins when one label contains another.
    expect(
      entryConditions({
        nature: "Autre",
        adjustmentType: "Insuffisance hépatique",
        conditions: ["insuffisance hépatique (Léger, Modéré)"],
      }),
    ).toEqual(["insuffisance hépatique (Léger, Modéré)"]);
    expect(entryConditions({ nature: "Standard" })).toEqual([]);
  });

  it("joins an entry's instructions and comment into one note line", () => {
    // Real gabapentine entry.
    expect(
      entryNotes({
        nature: "Standard",
        instructions: ["Avaler entier", "Adapter progressivement la posologie"],
        comment: "Augmentation par paliers de 300mg/jour tous les 2-3 jours",
      }),
    ).toBe(
      "Avaler entier · Adapter progressivement la posologie — Augmentation par paliers de 300mg/jour tous les 2-3 jours",
    );
    expect(entryNotes({ nature: "Standard", comment: null })).toBe("");
    expect(
      entryNotes({
        nature: "Standard",
        instructions: ["Avaler entier"],
        comment: "Après chaque hémodialyse de 4h",
      }),
    ).toBe("Avaler entier — Après chaque hémodialyse de 4h");
  });
});

describe("parseJsonReply", () => {
  it("parses fenced and bare JSON", () => {
    expect(parseJsonReply('```json\n{"a":1}\n```')).toEqual({ a: 1 });
    expect(parseJsonReply('Here: {"index": 2, "reason": "x"}')).toEqual({
      index: 2,
      reason: "x",
    });
    expect(parseJsonReply("no json")).toBeUndefined();
  });
});

describe("sortDoseOptions (dose dropdown order)", () => {
  const mg = (value: number) => ({ quantity: { value, unit: "mg" } });
  const withAge = (ageGroups?: string[]) => ({
    patient: ageGroups ? { ageGroups } : undefined,
  });

  it("puts plain entries before patient-specific ones, sorted the same way within", () => {
    const plain: PososDosage = { nature: "Standard", ...withAge(), dose: mg(1) };
    const renalSenior: PososDosage = {
      nature: "Standard",
      adjustmentType: "Insuffisance rénale",
      ...withAge(["Senior"]),
      dose: mg(2),
    };
    const dialysisAdult: PososDosage = {
      nature: "Standard",
      conditions: ["hémodialyse"],
      dose: mg(3),
    };
    // Plain first, then the adult patient-specific entry before the senior one.
    expect(sortDoseOptions([renalSenior, dialysisAdult, plain])).toEqual([
      plain,
      dialysisAdult,
      renalSenior,
    ]);
  });

  it("sorts by age: adult (no band counts as adult) → senior → adolescent → child → infant → newborn", () => {
    const adult = { nature: "Standard", ...withAge(), dose: mg(1) } as PososDosage;
    const explicitAdult = {
      nature: "Standard",
      ...withAge(["Adulte"]),
      dose: mg(2),
    } as PososDosage;
    const senior = { nature: "Standard", ...withAge(["Senior"]), dose: mg(3) } as PososDosage;
    const adolescent = {
      nature: "Standard",
      ...withAge(["Adolescent"]),
      dose: mg(4),
    } as PososDosage;
    const child = { nature: "Standard", ...withAge(["Enfant"]), dose: mg(5) } as PososDosage;
    const infant = { nature: "Standard", ...withAge(["Nourrisson"]), dose: mg(6) } as PososDosage;
    const neonate = { nature: "Standard", ...withAge(["Nouveau-né"]), dose: mg(7) } as PososDosage;
    expect(
      sortDoseOptions([neonate, child, senior, adult, infant, adolescent, explicitAdult]),
    ).toEqual([adult, explicitAdult, senior, adolescent, child, infant, neonate]);
  });

  it("ranks a mixed age band by its most-adult member", () => {
    const childAdult = {
      nature: "Standard",
      ...withAge(["Enfant", "Adulte"]),
      dose: mg(1),
    } as PososDosage;
    const pedBand = {
      nature: "Standard",
      ...withAge(["Nouveau-né", "Nourrisson", "Enfant"]),
      dose: mg(2),
    } as PososDosage;
    const neonate = { nature: "Standard", ...withAge(["Nouveau-né"]), dose: mg(3) } as PososDosage;
    const senior = { nature: "Standard", ...withAge(["Senior"]), dose: mg(4) } as PososDosage;
    const child = { nature: "Standard", ...withAge(["Enfant"]), dose: mg(5) } as PososDosage;
    // "Enfant/Adulte" sits with the adults, the pediatric band with the
    // children; POSOS's own order breaks the tie between it and the pure-child
    // entry added after it.
    expect(sortDoseOptions([pedBand, neonate, childAdult, senior, child])).toEqual([
      childAdult,
      senior,
      pedBand,
      child,
      neonate,
    ]);
  });

  it("sorts by nature: initiale/attaque → standard → entretien → titration → maximale → autre, missing last", () => {
    const mk = (nature?: string): PososDosage => ({ nature, ...withAge(), dose: mg(1) });
    const entretien = mk("Entretien");
    const standard = mk("Standard");
    const initiale = mk("Initiale");
    const titration = mk("Titration");
    const autre = mk("Autre");
    const maximale = mk("Maximale");
    const attaque = mk("Attaque");
    const missing = mk();
    expect(
      sortDoseOptions([
        entretien,
        standard,
        initiale,
        titration,
        autre,
        maximale,
        attaque,
        missing,
      ]),
    ).toEqual([initiale, attaque, standard, entretien, titration, maximale, autre, missing]);
  });

  it("returns a new array without reordering the input", () => {
    const a: PososDosage = { nature: "Standard", ...withAge(), dose: mg(1) };
    const b: PososDosage = { nature: "Initiale", ...withAge(), dose: mg(2) };
    const input = [a, b];
    expect(sortDoseOptions(input)).toEqual([b, a]);
    expect(input).toEqual([a, b]);
  });
});
