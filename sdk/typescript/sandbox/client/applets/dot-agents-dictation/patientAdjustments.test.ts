import { describe, expect, it } from "vitest";
import {
  adjustmentGroup,
  allCriteriaMet,
  applicableDosages,
  appliedToPatient,
  criteriaFit,
  criteriaPenalty,
  describeAdjustment,
  doseRowFit,
  formatEntryCriteria,
  groupsOf,
  hepaticSeverities,
  intervalConstraints,
  NO_PATIENT_FACTORS,
  otherConditions,
  pendingAdjustment,
  toHepaticSeverity,
  toPatientContext,
} from "./patientAdjustments";
import { selectDosage } from "./pososLookup";
import type { PatientContext, PososDosage, PososMonograph } from "./types";

// Shaped like real POSOS entries: ramipril 5 mg, apixaban 5 mg, paracetamol 500 mg.
const daily = { frequency: 1, period: 1, periodUnit: "jour(s)" };
const mg = (value: number) => ({ quantity: { value, unit: "mg" } });
const crit = (type: string, min: number | null, max: number | null, unit: string) => ({
  type,
  min,
  max,
  unit,
});

const STANDARD: PososDosage = { nature: "Initiale", dose: mg(2.5), timing: daily };
const ELDERLY: PososDosage = {
  nature: "Initiale",
  adjustmentType: "Sujet âgé",
  dose: mg(1.25),
  timing: daily,
};
const RENAL: PososDosage = {
  nature: "Initiale",
  adjustmentType: "Insuffisance rénale",
  patient: {
    continuousCriteria: [
      crit("Clairance de la créatinine", 10, 30, "mL/min"),
      crit("Clairance de la créatinine", 0.17, 0.5, "mL/s"),
    ],
  },
  dose: mg(1.25),
  timing: daily,
};
const DIALYSIS: PososDosage = {
  nature: "Initiale",
  conditions: ["hémodialyse"],
  dose: mg(1.25),
  timing: daily,
};
const HEPATIC_CEILING: PososDosage = {
  nature: "Autre",
  conditions: ["insuffisance hépatique"],
  dose: mg(2.5),
};
const RAMIPRIL = [STANDARD, ELDERLY, RENAL, DIALYSIS, HEPATIC_CEILING];

// Apixaban (AF): one "Senior" entry listing all three criteria — conjunctive.
const APIX_STANDARD: PososDosage = { nature: "Standard", dose: mg(5), timing: daily };
const APIX_REDUCED: PososDosage = {
  nature: "Standard",
  patient: {
    ageGroups: ["Senior"],
    continuousCriteria: [
      crit("Âge", 80, null, "ans"),
      crit("Poids", null, 60, "kg"),
      crit("Dosage sanguin de la créatinine", 133, null, "µmol/L"),
      crit("Dosage sanguin de la créatinine", 1.5, null, "mg/dL"),
    ],
  },
  dose: mg(2.5),
  timing: daily,
};
const APIXABAN = [APIX_STANDARD, APIX_REDUCED];

// Paracetamol: regimens split by single-criterion weight bands.
const PARA_50: PososDosage = {
  nature: "Standard",
  patient: { ageGroups: ["Adulte", "Enfant"], continuousCriteria: [crit("Poids", 50, null, "kg")] },
  dose: { quantity: { value: 1, unit: "g" } },
  timing: daily,
};
const PARA_41_50: PososDosage = {
  nature: "Standard",
  patient: { ageGroups: ["Enfant"], continuousCriteria: [crit("Poids", 41, 50, "kg")] },
  dose: mg(500),
  timing: daily,
};
const PARACETAMOL = [PARA_50, PARA_41_50];

// Ceftriaxone (otitis): POSOS gives the adult IM regimen combined age+weight
// criteria, and the renal adjustment as an "Autre" 2 g ceiling with a CrCl
// criterion — never a regimen to auto-pick.
const CEF_ADULT: PososDosage = {
  nature: "Standard",
  pathway: "Voie intramusculaire",
  patient: {
    ageGroups: ["Enfant", "Adulte"],
    continuousCriteria: [crit("Âge", 12, null, "ans"), crit("Poids", 50, null, "kg")],
  },
  dose: { range: { low: { value: 1, unit: "g" }, high: { value: 2, unit: "g" } } },
  timing: daily,
};
const CEF_RENAL_CEILING: PososDosage = {
  nature: "Autre",
  conditions: ["insuffisance rénale"],
  patient: { continuousCriteria: [crit("Clairance de la créatinine", null, 10, "mL/min")] },
  dose: { quantity: { value: 2, unit: "g" } },
};
const CEFTRIAXONE = [CEF_ADULT, CEF_RENAL_CEILING];

const with_ = (over: Partial<PatientContext>): PatientContext => ({
  ...NO_PATIENT_FACTORS,
  ...over,
});
const pick = (patient = NO_PATIENT_FACTORS, all = RAMIPRIL) =>
  selectDosage(applicableDosages(all, patient), (d) => criteriaPenalty(d, patient))?.entry;
const checks = (patient: PatientContext, all = RAMIPRIL, entry = all[0]) =>
  describeAdjustment(all, entry, patient).check.map(({ group, level }) => `${group}:${level}`);

describe("parsing", () => {
  it("reads the agent's patient object defensively", () => {
    expect(toPatientContext(undefined)).toEqual(NO_PATIENT_FACTORS);
    expect(
      toPatientContext({
        age: 78,
        weight: "62",
        crcl: { value: 25, unit: "mL/min" },
        egfr: null,
        creatinine: { value: 1.7, unit: "mg/dL" },
        hepatic: "absent",
        dialysis: "maybe",
      }),
    ).toEqual(
      with_({
        age: 78,
        weight: 62,
        crcl: { value: 25, unit: "mL/min" },
        creatinine: { value: 1.7, unit: "mg/dL" },
        hepatic: "absent",
      }),
    );
  });

  it("never converts: values are compared only with POSOS ranges in the same unit", () => {
    // RENAL lists CrCl in mL/min and mL/s; APIX_REDUCED lists creatinine in µmol/L and mg/dL.
    expect(criteriaFit(RENAL, with_({ crcl: { value: 0.4, unit: "mL/s" } }))).toBe("match");
    expect(criteriaFit(RENAL, with_({ crcl: { value: 0.4, unit: "L/h" } }))).toBe("unknown");
    const mgdl = with_({ creatinine: { value: 1.7, unit: "mg/dL" } });
    expect(checks(mgdl, APIXABAN)).toEqual(["elderly:warn"]);
    const mmol = with_({ creatinine: { value: 0.15, unit: "mmol/L" } });
    expect(checks(mmol, APIXABAN)).toEqual(["elderly:quiet"]);
  });
});

describe("criteriaFit", () => {
  it("matches single-type criteria and treats several types as combined", () => {
    expect(criteriaFit(STANDARD, NO_PATIENT_FACTORS)).toBe("none");
    expect(criteriaFit(RENAL, NO_PATIENT_FACTORS)).toBe("unknown");
    expect(criteriaFit(RENAL, with_({ crcl: { value: 25, unit: "mL/min" } }))).toBe("match");
    expect(criteriaFit(RENAL, with_({ crcl: { value: 60, unit: "mL/min" } }))).toBe("mismatch");
    expect(
      criteriaFit(
        APIX_REDUCED,
        with_({ age: 85, weight: 55, creatinine: { value: 150, unit: "µmol/L" } }),
      ),
    ).toBe("combined");
  });
});

describe("formatEntryCriteria", () => {
  // Dabigatran 75 mg: POSOS repeats the age band in four units.
  const DABI_370: PososDosage = {
    nature: "Standard",
    patient: {
      ageGroups: ["Enfant"],
      continuousCriteria: [
        crit("Âge", 8, 18, "ans"),
        crit("Âge", 96, 216, "mois"),
        crit("Âge", 416, 936, "semaines"),
        crit("Âge", 2922, 6574.5, "j"),
        crit("Poids", 31, 41, "kg"),
      ],
    },
    dose: mg(370),
    timing: daily,
  };

  it("shows the weight band and the age band in years, deduped across units", () => {
    expect(formatEntryCriteria(DABI_370)).toBe("Poids 31–41 kg · Âge 8–18 ans");
  });

  it("keeps POSOS's other unit when no years are given", () => {
    expect(formatEntryCriteria(DABI_370)).not.toContain("mois");
    const moisOnly: PososDosage = {
      ...DABI_370,
      patient: { ageGroups: ["Enfant"], continuousCriteria: [crit("Âge", 96, 216, "mois")] },
    };
    expect(formatEntryCriteria(moisOnly)).toBe("Âge 96–216 mois");
  });

  it("shows open-ended bands as ≥ and ≤", () => {
    expect(formatEntryCriteria(PARA_50)).toBe("Poids ≥ 50 kg");
    expect(formatEntryCriteria(CEF_ADULT)).toBe("Poids ≥ 50 kg · Âge ≥ 12 ans");
  });

  it("shows the kidney bands renal entries dose by, in the note's unit", () => {
    // RENAL lists its band in mL/min and mL/s: POSOS's first unit shows,
    // unless the note states a value in one of them.
    expect(formatEntryCriteria(RENAL)).toBe("CrCl 10–30 mL/min");
    expect(formatEntryCriteria(RENAL, with_({ crcl: { value: 0.4, unit: "mL/s" } }))).toBe(
      "CrCl 0.17–0.5 mL/s",
    );
    expect(formatEntryCriteria(CEF_RENAL_CEILING)).toBe("CrCl ≤ 10 mL/min");
    // APIX_REDUCED's combined criteria all show, creatinine included.
    expect(formatEntryCriteria(APIX_REDUCED)).toBe(
      "Poids ≤ 60 kg · Âge ≥ 80 ans · créatinine ≥ 133 µmol/L",
    );
    expect(
      formatEntryCriteria(APIX_REDUCED, with_({ creatinine: { value: 1.7, unit: "mg/dL" } })),
    ).toBe("Poids ≤ 60 kg · Âge ≥ 80 ans · créatinine ≥ 1.5 mg/dL");
  });

  it("is empty without criteria", () => {
    expect(formatEntryCriteria(STANDARD)).toBe("");
    expect(formatEntryCriteria(DIALYSIS)).toBe("");
  });

  // Ceftriaxone's "15 days to 12 years" window: POSOS states it as TWO
  // one-sided age bands, each repeated in several units.
  const MIXED: PososDosage = {
    nature: "Standard",
    pathway: "Voie intramusculaire",
    patient: {
      ageGroups: ["Nouveau-né", "Nourrisson", "Enfant"],
      continuousCriteria: [
        crit("Âge", 15, null, "j"),
        crit("Âge", 0.49, null, "mois"),
        crit("Âge", 0.041, null, "ans"),
        crit("Âge", 2.14, null, "semaines"),
        crit("Âge", null, 12, "ans"),
        crit("Âge", null, 144, "mois"),
        crit("Âge", null, 624, "semaines"),
        crit("Âge", null, 4383, "j"),
        crit("Poids", null, 50, "kg"),
      ],
    },
    dose: mg(1),
    timing: daily,
  };

  it("shows every band of a window, in the unit POSOS lists first", () => {
    expect(formatEntryCriteria(MIXED)).toBe("Poids ≤ 50 kg · Âge ≥ 15 j · Âge ≤ 12 ans");
  });

  it("matches a window only when every band fits", () => {
    expect(allCriteriaMet(MIXED, with_({ age: 5, weight: 20 }))).toBe(true);
    // Outside the window on either side — previously the 15-day band alone
    // "matched" a 45-year-old.
    expect(allCriteriaMet(MIXED, with_({ age: 45, weight: 80 }))).toBe(false);
    expect(allCriteriaMet(MIXED, with_({ age: 0.01, weight: 3 }))).toBe(false);
    expect(criteriaFit(MIXED, NO_PATIENT_FACTORS)).toBe("combined");
    // The age window alone (single kind): fit is a real match/mismatch.
    const ageOnly: PososDosage = {
      ...MIXED,
      patient: {
        ageGroups: MIXED.patient?.ageGroups,
        continuousCriteria: MIXED.patient?.continuousCriteria?.filter((c) => c.type === "Âge"),
      },
    };
    expect(criteriaFit(ageOnly, with_({ age: 45 }))).toBe("mismatch");
    expect(criteriaFit(ageOnly, with_({ age: 5 }))).toBe("match");
    expect(criteriaFit(ageOnly, NO_PATIENT_FACTORS)).toBe("unknown");
  });

  it("dedupes POSOS's repeated identical ranges into one band", () => {
    const repeated: PososDosage = {
      nature: "Standard",
      patient: {
        continuousCriteria: [
          crit("Clairance de la créatinine", 30, 50, "mL/min"),
          crit("Clairance de la créatinine", 30, 50, "mL/min"),
          crit("Clairance de la créatinine", 0.5, 0.833, "mL/s"),
          crit("Clairance de la créatinine", 0.5, 0.833, "mL/s"),
        ],
      },
      dose: mg(1),
      timing: daily,
    };
    expect(criteriaFit(repeated, with_({ crcl: { value: 40, unit: "mL/min" } }))).toBe("match");
    expect(criteriaFit(repeated, with_({ crcl: { value: 0.6, unit: "mL/s" } }))).toBe("match");
    expect(criteriaFit(repeated, with_({ crcl: { value: 60, unit: "mL/min" } }))).toBe("mismatch");
  });
});

describe("intervalConstraints", () => {
  // Real gabapentine shape: a dose-less entry whose only content is the
  // 12 h spacing rule, attached to the epilepsy indication.
  const GABA_12H: PososDosage = {
    nature: "Autre",
    indications: [{ condition: "crise épileptique partielle" }],
    timing: { boundsDuration: { value: 12, unit: "h" } },
  };
  // Real paracétamol shape: the 8 h rule for renal impairment, with its
  // CrCl band (repeated in mL/min and mL/s).
  const PARA_8H_RENAL: PososDosage = {
    nature: "Autre",
    indications: [{ condition: "état fébrile" }, { condition: "douleur (Léger, Modéré)" }],
    conditions: ["insuffisance rénale"],
    patient: {
      ageGroups: ["Adulte"],
      continuousCriteria: [
        crit("Clairance de la créatinine", null, 10, "mL/min"),
        crit("Clairance de la créatinine", null, 0.16666666666666666, "mL/s"),
      ],
    },
    timing: { boundsDuration: { value: 8, unit: "h" } },
  };
  // Real paracétamol shape: the plain 4 h rule with a weight band.
  const PARA_4H: PososDosage = {
    nature: "Autre",
    indications: [{ condition: "état fébrile" }],
    patient: {
      ageGroups: ["Adulte", "Enfant"],
      continuousCriteria: [crit("Poids", 41, null, "kg")],
    },
    timing: { boundsDuration: { value: 4, unit: "h" } },
  };
  const mono = (dosages: PososDosage[]): PososMonograph => ({
    designation: "Test",
    indications: [],
    dosages,
  });

  it("collects the dose-less spacing rules of the indication", () => {
    expect(
      intervalConstraints(mono([GABA_12H, PARA_4H, ...PARACETAMOL]), "crise épileptique partielle"),
    ).toEqual(["12 h"]);
    expect(intervalConstraints(mono([GABA_12H, PARA_4H]), "état fébrile")).toEqual([
      "4 h (Adulte/Enfant · Poids ≥ 41 kg)",
    ]);
    expect(intervalConstraints(mono([GABA_12H]), "another condition")).toEqual([]);
  });

  it("shows the entry's qualifiers, in the note's unit for the bands", () => {
    expect(intervalConstraints(mono([PARA_8H_RENAL]), "état fébrile")).toEqual([
      "8 h (Adulte · insuffisance rénale · CrCl ≤ 10 mL/min)",
    ]);
    expect(
      intervalConstraints(
        mono([PARA_8H_RENAL]),
        "douleur (Léger, Modéré)",
        with_({ crcl: { value: 0.1, unit: "mL/s" } }),
      ),
    ).toEqual(["8 h (Adulte · insuffisance rénale · CrCl ≤ 0.167 mL/s)"]);
  });

  it("applies indication-less rules to the whole clinical drug, and dedupes", () => {
    // Real ibuprofène shape: the 6 h rule carries no indication at all.
    const IBU_6H: PososDosage = { timing: { boundsDuration: { value: 6, unit: "h" } } };
    expect(intervalConstraints(mono([IBU_6H]), "any condition")).toEqual(["6 h"]);
    expect(
      intervalConstraints(mono([GABA_12H, { ...GABA_12H }]), "crise épileptique partielle"),
    ).toEqual(["12 h"]);
  });

  it("leaves pickable entries and text-only dose-less entries out", () => {
    // A regimen with a treatment duration is a dosage entry, not a rule.
    const AMOX: PososDosage = {
      nature: "Standard",
      dose: mg(500),
      timing: {
        frequency: 1,
        period: 8,
        periodUnit: "h",
        boundsDuration: { value: 10, unit: "jour(s)" },
      },
    };
    // Real paracétamol shape: dose-less but carries instructions, no interval.
    const REDUCE: PososDosage = {
      nature: "Standard",
      indications: [{ condition: "état fébrile" }],
      conditions: ["éthylisme (Chronique)"],
      instructions: ["Réduire la posologie"],
    };
    expect(intervalConstraints(mono([AMOX, REDUCE, ...PARACETAMOL]), "état fébrile")).toEqual([]);
  });
});

describe("dose selection", () => {
  it("keeps the standard adult dose when the note states nothing", () => {
    expect(pick()).toBe(STANDARD);
  });

  it("applies the renal dose for a stated CrCl in range, not for one above it", () => {
    expect(pick(with_({ crcl: { value: 25, unit: "mL/min" } }))).toBe(RENAL);
    expect(pick(with_({ crcl: { value: 80, unit: "mL/min" } }))).toBe(STANDARD);
  });

  it("never uses eGFR to pick a renal dose", () => {
    expect(pick(with_({ egfr: { value: 25, unit: "mL/min/1.73m²" } }))).toBe(STANDARD);
  });

  it("applies the dialysis dose when stated, never a hepatic ceiling", () => {
    expect(pick(with_({ dialysis: "present" }))).toBe(DIALYSIS);
    expect(pick(with_({ hepatic: "present" }))).toBe(STANDARD);
  });

  it("applies a dialysis entry's own renal label, no kidney value needed", () => {
    // Amoxicilline, the dialysed pneumonie case: the hemodialysis entry
    // carries "Insuffisance rénale" alongside "hémodialyse" and a ≥ 40 kg
    // weight band — dialysis IS the renal failure, and the note states
    // the weight, so the rules apply it outright (green, no ranker).
    const AMOX_DIALYSIS: PososDosage = {
      nature: "Standard",
      adjustmentType: "Insuffisance rénale",
      conditions: ["hémodialyse"],
      patient: {
        ageGroups: ["Enfant", "Adulte"],
        continuousCriteria: [crit("Poids", 40, null, "kg")],
      },
      dose: mg(500),
      timing: daily,
    };
    // POSOS also lists a paediatric-only hemodialysis regimen.
    const AMOX_CHILD: PososDosage = {
      ...AMOX_DIALYSIS,
      dose: mg(250),
      patient: { ageGroups: ["Enfant"], continuousCriteria: [crit("Poids", 40, null, "kg")] },
    };
    const AMOX_DEFAULT: PososDosage = {
      nature: "Standard",
      patient: { ageGroups: ["Enfant", "Adulte"] },
      dose: mg(1000),
      timing: daily,
    };
    const AMOX = [AMOX_DIALYSIS, AMOX_CHILD, AMOX_DEFAULT];
    const dialysed = with_({ age: 58, weight: 70, dialysis: "present" });
    expect(pick(dialysed, AMOX)).toBe(AMOX_DIALYSIS);
    expect(appliedToPatient(AMOX_DIALYSIS, dialysed)).toBe(true);
    // The paediatric-only entry never applies to an adult.
    expect(appliedToPatient(AMOX_CHILD, dialysed)).toBe(false);
    // Weight unknown: the entry's band is missing — back to the default.
    expect(pick(with_({ age: 58, dialysis: "present" }), AMOX)).toBe(AMOX_DEFAULT);
    // No dialysis stated: the entry isn't for this patient.
    expect(pick(with_({ age: 58, weight: 70 }), AMOX)).toBe(AMOX_DEFAULT);
  });

  it("applies apixaban's combined-criteria dose only when every criterion is stated", () => {
    const allMet = with_({ age: 85, weight: 55, creatinine: { value: 150, unit: "µmol/L" } });
    // All three of POSOS's criteria stated and met → the reduced dose applies,
    // as a clean adjustment (no check badge — the criteria are conjunctive).
    expect(pick(allMet, APIXABAN)).toBe(APIX_REDUCED);
    expect(describeAdjustment(APIXABAN, APIX_REDUCED, allMet)).toEqual({
      adjustedFor: { en: "Elderly", fr: "Sujet âgé" },
      check: [],
    });
    // Any criterion unknown → back to the standard dose, only flagged.
    expect(pick(with_({ age: 85, weight: 55 }), APIXABAN)).toBe(APIX_STANDARD);
    expect(pick(with_({ age: 85 }), APIXABAN)).toBe(APIX_STANDARD);
  });

  it("picks the paracetamol regimen for the stated weight band", () => {
    expect(pick(with_({ weight: 70 }), PARACETAMOL)).toBe(PARA_50);
    expect(pick(with_({ weight: 45 }), PARACETAMOL)).toBe(PARA_41_50);
  });

  it("falls back to the adult band when the weight isn't stated", () => {
    expect(pick(NO_PATIENT_FACTORS, PARACETAMOL)).toBe(PARA_50);
  });

  it("never auto-picks an unstated renal ceiling over the adult dose", () => {
    // The adult regimen has combined criteria (penalised), the renal ceiling
    // a single unknown one — the ceiling must still never win the ranking.
    expect(pick(NO_PATIENT_FACTORS, CEFTRIAXONE)).toBe(CEF_ADULT);
    // Even a stated CrCl inside the ceiling's range only flags it, because
    // POSOS marks the ceiling "Autre", not a regimen.
    expect(pick(with_({ crcl: { value: 8, unit: "mL/min" } }), CEFTRIAXONE)).toBe(CEF_ADULT);
  });
});

describe("checks", () => {
  it("lists every separate dose quietly when the note says nothing", () => {
    expect(checks(NO_PATIENT_FACTORS)).toEqual([
      "elderly:quiet",
      "renal:quiet",
      "hepatic:quiet",
      "dialysis:quiet",
    ]);
  });

  it("hides what the note rules out and warns for what it states", () => {
    const patient = with_({ renal: "absent", hepatic: "present", dialysis: "absent" });
    expect(checks(patient)).toEqual(["elderly:quiet", "hepatic:warn"]);
  });

  it("hides renal once a CrCl outside every renal range is stated", () => {
    expect(checks(with_({ crcl: { value: 80, unit: "mL/min" } }))).not.toContain("renal:quiet");
  });

  it("warns for the renal dose when dialysis or anuria is stated", () => {
    // Dialysis IS renal failure (renalStated): the badge is red and says so,
    // not amber "not in the note" — the dialysed amoxicilline case.
    expect(checks(with_({ dialysis: "present" }))).toEqual([
      "elderly:quiet",
      "renal:warn",
      "hepatic:quiet",
      "dialysis:warn",
    ]);
    expect(checks(with_({ anuria: "present" })).find((c) => c.startsWith("renal:"))).toBe(
      "renal:warn",
    );
  });

  it("warns that eGFR isn't CrCl", () => {
    const check = describeAdjustment(
      RAMIPRIL,
      STANDARD,
      with_({ egfr: { value: 25, unit: "mL/min/1.73m²" } }),
    ).check;
    expect(check.find((c) => c.group === "renal")).toMatchObject({
      level: "warn",
      hint: {
        en: expect.stringContaining("eGFR stated, POSOS uses CrCl"),
        fr: expect.stringContaining("eGFR indiqué, POSOS utilise la CrCl"),
      },
    });
  });

  it("labels an applied renal dose and leaves it out of the checks", () => {
    const result = describeAdjustment(
      RAMIPRIL,
      RENAL,
      with_({ crcl: { value: 25, unit: "mL/min" } }),
    );
    expect(result.adjustedFor).toEqual({
      en: "Renal · CrCl 25 mL/min",
      fr: "Insuffisance rénale · CrCl 25 mL/min",
    });
    expect(result.check.map((c) => c.group)).toEqual(["elderly", "hepatic", "dialysis"]);
  });

  it("flags apixaban's reduced dose by its own criteria", () => {
    expect(checks(with_({ age: 85 }), APIXABAN)).toEqual(["elderly:warn"]);
    expect(checks(with_({ weight: 55 }), APIXABAN)).toEqual(["elderly:warn"]);
    expect(
      checks(with_({ age: 70, weight: 80, creatinine: { value: 90, unit: "µmol/L" } }), APIXABAN),
    ).toEqual([]);
    expect(checks(NO_PATIENT_FACTORS, APIXABAN)).toEqual(["elderly:quiet"]);
    const hint = describeAdjustment(APIXABAN, APIX_STANDARD, NO_PATIENT_FACTORS).check[0].hint;
    expect(hint.en).toBe(
      "Separate POSOS elderly dose (≥ 80 years, ≤ 60 kg, ≥ 133 µmol/L creatinine) · not in the note",
    );
    // The French wording: same POSOS criteria bands, French connecting words.
    expect(hint.fr).toBe(
      "Posologie POSOS distincte pour sujet âgé (≥ 80 ans, ≤ 60 kg, ≥ 133 µmol/L créatinine) · non précisé dans la note",
    );
  });

  it("warns for a separate elderly dose whenever the note states an age", () => {
    // RAMIPRIL's "Sujet âgé" entry states no age threshold of its own; the
    // stated age is for the clinician to judge — amber, with the age in the hint.
    expect(checks(with_({ age: 78 }))).toEqual([
      "elderly:warn",
      "renal:quiet",
      "hepatic:quiet",
      "dialysis:quiet",
    ]);
    const hint = describeAdjustment(RAMIPRIL, STANDARD, with_({ age: 78 })).check[0].hint;
    expect(hint.en).toBe("Separate POSOS elderly dose · age 78");
    expect(hint.fr).toBe("Posologie POSOS distincte pour sujet âgé · âge 78");
    // Criteria of their own keep deciding: stated but not all met → warn,
    // all stated and failed → hidden, nothing stated → quiet.
    expect(checks(with_({ age: 70 }), APIXABAN)).toEqual(["elderly:warn"]);
    expect(checks(with_({ age: 70, weight: 80 }), APIXABAN)).toEqual(["elderly:warn"]);
    expect(
      checks(with_({ age: 70, weight: 80, creatinine: { value: 90, unit: "µmol/L" } }), APIXABAN),
    ).toEqual([]);
    expect(checks(NO_PATIENT_FACTORS, APIXABAN)).toEqual(["elderly:quiet"]);
  });

  it("flags a weight band the chosen dose assumes when the weight isn't stated", () => {
    expect(describeAdjustment(PARACETAMOL, PARA_50, NO_PATIENT_FACTORS).check).toEqual([
      {
        group: "weight",
        level: "quiet",
        hint: {
          en: "Dose assumes ≥ 50 kg · weight not in the note",
          fr: "La posologie suppose ≥ 50 kg · poids non précisé dans la note",
        },
      },
    ]);
    expect(describeAdjustment(PARACETAMOL, PARA_50, with_({ weight: 70 })).check).toEqual([]);
  });

  it("recognises both POSOS elderly markers", () => {
    expect(adjustmentGroup(ELDERLY)).toBe("elderly");
    expect(adjustmentGroup(APIX_REDUCED)).toBe("elderly");
    expect(adjustmentGroup(HEPATIC_CEILING)).toBe("hepatic");
  });
});

describe("pendingAdjustment", () => {
  // The anurie + dialyse entry of the ramipril-like fixtures needs both groups.
  const ANURIA_DIALYSIS: PososDosage = {
    nature: "Initiale",
    conditions: ["anurie", "dialyse"],
    dose: mg(1.25),
    timing: daily,
  };

  it("marks a multi-criteria entry the note points toward but doesn't complete", () => {
    // Apixaban: ≥ 80 years stated and met, weight and creatinine unknown.
    expect(pendingAdjustment(APIX_REDUCED, with_({ age: 85 }))).toBe(true);
    expect(pendingAdjustment(APIX_REDUCED, with_({ age: 85, weight: 55 }))).toBe(true);
    // A single weight criterion met, age and creatinine unknown.
    expect(pendingAdjustment(APIX_REDUCED, with_({ weight: 55 }))).toBe(true);
  });

  it("is quiet when the entry is ruled out, fully met, or wholly unknown", () => {
    // Age 70 fails the ≥ 80-year criterion: the entry can never apply.
    expect(pendingAdjustment(APIX_REDUCED, with_({ age: 70 }))).toBe(false);
    expect(
      pendingAdjustment(
        APIX_REDUCED,
        with_({ age: 85, weight: 55, creatinine: { value: 150, unit: "µmol/L" } }),
      ),
    ).toBe(false);
    expect(pendingAdjustment(APIX_REDUCED, NO_PATIENT_FACTORS)).toBe(false);
  });

  it("marks a multi-group entry whose groups the note states only partly", () => {
    expect(pendingAdjustment(ANURIA_DIALYSIS, with_({ dialysis: "present" }))).toBe(true);
    expect(pendingAdjustment(ANURIA_DIALYSIS, with_({ anuria: "present" }))).toBe(true);
    // Both stated → applies; one ruled out → can never apply; nothing → default.
    expect(
      pendingAdjustment(ANURIA_DIALYSIS, with_({ dialysis: "present", anuria: "present" })),
    ).toBe(false);
    expect(
      pendingAdjustment(ANURIA_DIALYSIS, with_({ dialysis: "present", anuria: "absent" })),
    ).toBe(false);
    expect(pendingAdjustment(ANURIA_DIALYSIS, NO_PATIENT_FACTORS)).toBe(false);
  });
});

describe("appliedToPatient", () => {
  // The anurie + dialyse entry of the ramipril-like fixtures needs both groups.
  const ANURIA_DIALYSIS: PososDosage = {
    nature: "Initiale",
    conditions: ["anurie", "dialyse"],
    dose: mg(1.25),
    timing: daily,
  };

  it("is true when the note completes every criterion of the entry", () => {
    expect(
      appliedToPatient(
        APIX_REDUCED,
        with_({ age: 85, weight: 55, creatinine: { value: 150, unit: "µmol/L" } }),
      ),
    ).toBe(true);
    // Paracetamol's ≥ 50 kg band with the weight stated.
    expect(appliedToPatient(PARA_50, with_({ weight: 62 }))).toBe(true);
  });

  it("is true when the note states the entry's patient groups", () => {
    expect(
      appliedToPatient(ANURIA_DIALYSIS, with_({ dialysis: "present", anuria: "present" })),
    ).toBe(true);
    expect(appliedToPatient(DIALYSIS, with_({ dialysis: "present" }))).toBe(true);
  });

  it("is false while criteria or groups are incomplete, failed, or unstated", () => {
    // Apixaban: only the age of the three criteria is known.
    expect(appliedToPatient(APIX_REDUCED, with_({ age: 85 }))).toBe(false);
    // Anuria unknown, and a stated failure can never apply.
    expect(appliedToPatient(ANURIA_DIALYSIS, with_({ dialysis: "present" }))).toBe(false);
    expect(
      appliedToPatient(ANURIA_DIALYSIS, with_({ dialysis: "present", anuria: "absent" })),
    ).toBe(false);
    // A plain default entry has nothing the note could complete.
    expect(appliedToPatient(APIX_STANDARD, NO_PATIENT_FACTORS)).toBe(false);
    expect(appliedToPatient(APIX_STANDARD, with_({ age: 85 }))).toBe(false);
  });
});

describe("doseRowFit", () => {
  // Amoxicilline, pneumonia, the rows of the dropdown: a 58-year-old, 70 kg,
  // severe CKD, CrCl 20 mL/min, no dialysis mentioned.
  const patient = with_({
    age: 58,
    weight: 70,
    renal: "present",
    crcl: { value: 20, unit: "mL/min" },
  });
  const egfr = (min: number | null, max: number | null) =>
    crit("Débit de filtration glomérulaire", min, max, "mL/min/1.73m2");
  const row = (
    ageGroups: string[],
    conditions: string[],
    criteria: ReturnType<typeof crit>[],
    nature = "Maximale",
  ): PososDosage => ({
    nature,
    adjustmentType: conditions.length ? "Insuffisance rénale" : undefined,
    conditions,
    dose: mg(500),
    timing: daily,
    patient: { ageGroups, continuousCriteria: criteria },
  });
  const adultWeight = crit("Poids", 40, null, "kg");
  const childWeight = crit("Poids", null, 40, "kg");
  const tone = (d: PososDosage) => doseRowFit(d, patient).tone;

  it("dims rows the note contradicts, whatever their groups", () => {
    // ≤ 40 kg + "Enfant" for a 70 kg 58-year-old — with or without dialysis.
    expect(tone(row(["Enfant"], [], [childWeight, egfr(10, 30)]))).toBe("ruledOut");
    expect(tone(row(["Enfant"], ["hémodialyse"], [childWeight]))).toBe("ruledOut");
    // The age group alone rules a paediatric-only row out.
    expect(tone(row(["Enfant"], ["hémodialyse"], []))).toBe("ruledOut");
    expect(doseRowFit(row(["Enfant"], [], [childWeight]), patient).conflicts).toEqual([
      { en: "Weight 70 kg, POSOS ≤ 40 kg", fr: "Poids 70 kg, POSOS ≤ 40 kg" },
      { en: "Age 58 years, POSOS Enfant", fr: "Âge 58 ans, POSOS Enfant" },
    ]);
  });

  it("marks renal rows amber when only the kidney band is missing", () => {
    // Renal stated, eGFR band not comparable with a CrCl (never converted).
    const fit = doseRowFit(row(["Enfant", "Adulte"], [], [adultWeight, egfr(10, 30)]), patient);
    expect(fit.tone).toBe("pending");
    expect(fit.missing).toEqual([
      { en: "eGFR: not in the note", fr: "eGFR : non précisé dans la note" },
    ]);
  });

  it("leaves dialysis rows neutral when the note doesn't mention dialysis", () => {
    // Renal impairment is implied by dialysis, so it doesn't point to the row,
    // and a met weight band doesn't either while dialysis is unknown.
    expect(tone(row(["Adulte"], ["dialyse péritonéale"], []))).toBe("neutral");
    expect(tone(row(["Enfant", "Adulte"], ["hémodialyse"], [adultWeight], "Standard"))).toBe(
      "neutral",
    );
    // Stated: the entry applies in full.
    expect(
      doseRowFit(row(["Adulte"], ["hémodialyse"], [adultWeight]), {
        ...patient,
        dialysis: "present",
      }).tone,
    ).toBe("neutral");
    // Ruled out by the note.
    expect(
      doseRowFit(row(["Adulte"], ["hémodialyse"], []), { ...patient, dialysis: "absent" }).tone,
    ).toBe("ruledOut");
  });

  it("marks renal rows pending when dialysis is stated without a comparable CrCl", () => {
    // "Sous hémodialyse", no kidney value anywhere: dialysis IS renal
    // impairment (renalStated), so the note points toward the renal row
    // whose CrCl band can't be compared with anything — pending, so the
    // green is withdrawn and the ranker agent is asked. Never applied.
    const dialysed = with_({ age: 58, weight: 70, dialysis: "present" });
    const crclRow = row(
      ["Adulte"],
      ["insuffisance rénale"],
      [crit("Clairance de la créatinine", 10, 30, "mL/min")],
      "Initiale",
    );
    expect(doseRowFit(crclRow, dialysed).tone).toBe("pending");
    expect(doseRowFit(crclRow, dialysed).missing).toEqual([
      { en: "CrCl: not in the note", fr: "CrCl : non précisé dans la note" },
    ]);
    // Anuria implies the same; neither stated leaves the row neutral.
    expect(doseRowFit(crclRow, with_({ anuria: "present" })).tone).toBe("pending");
    expect(doseRowFit(crclRow, with_({ age: 58, weight: 70 })).tone).toBe("neutral");
    // A comparable CrCl still decides on its own: met, or ruled out.
    expect(doseRowFit(crclRow, with_({ crcl: { value: 20, unit: "mL/min" } })).tone).toBe(
      "neutral",
    );
    expect(doseRowFit(crclRow, with_({ crcl: { value: 50, unit: "mL/min" } })).tone).toBe(
      "ruledOut",
    );
  });

  it("keeps default regimens neutral", () => {
    expect(tone(row(["Enfant", "Adulte"], [], [adultWeight], "Standard"))).toBe("neutral");
  });
});

describe("eGFR, anuria, heart failure, hepatic severity, other conditions", () => {
  const EGFR_ENTRY: PososDosage = {
    nature: "Initiale",
    adjustmentType: "Insuffisance rénale",
    patient: {
      continuousCriteria: [crit("Débit de filtration glomérulaire", 15, 29, "mL/min/1.73m2")],
    },
    dose: mg(1),
    timing: daily,
  };
  const ANURIA_DIALYSIS: PososDosage = {
    nature: "Initiale",
    conditions: ["anurie", "dialyse"],
    dose: mg(0.5),
    timing: daily,
  };
  const HEART: PososDosage = {
    nature: "Initiale",
    adjustmentType: "Insuffisance cardiaque",
    dose: mg(1.25),
    timing: daily,
  };
  const HEPATIC_MILD_MOD: PososDosage = {
    nature: "Initiale",
    conditions: ["insuffisance hépatique (Léger, Modéré)"],
    dose: mg(5),
    timing: daily,
  };
  const ALCOHOL: PososDosage = {
    nature: "Standard",
    conditions: ["éthylisme (Chronique)"],
    dose: mg(1),
  };
  const GLUTATHIONE: PososDosage = {
    nature: "Autre",
    conditions: ["déficit en glutathion hépatique"],
    dose: mg(1),
  };

  it("matches a stated eGFR against POSOS eGFR criteria (same unit, ² or 2)", () => {
    const all = [STANDARD, EGFR_ENTRY];
    const egfr = (value: number) => with_({ egfr: { value, unit: "mL/min/1.73m²" } });
    expect(pick(egfr(20), all)).toBe(EGFR_ENTRY);
    expect(pick(egfr(45), all)).toBe(STANDARD);
    expect(describeAdjustment(all, EGFR_ENTRY, egfr(20)).adjustedFor).toEqual({
      en: "Renal · eGFR 20 mL/min/1.73m²",
      fr: "Insuffisance rénale · eGFR 20 mL/min/1.73m²",
    });
  });

  it("applies an anuria + dialysis entry only when the note states both", () => {
    const all = [STANDARD, ANURIA_DIALYSIS];
    expect(groupsOf(ANURIA_DIALYSIS)).toEqual(["dialysis", "anuria"]);
    expect(pick(with_({ dialysis: "present" }), all)).toBe(STANDARD);
    expect(pick(with_({ anuria: "present" }), all)).toBe(STANDARD);
    expect(pick(with_({ dialysis: "present", anuria: "present" }), all)).toBe(ANURIA_DIALYSIS);
    expect(checks(with_({ dialysis: "present" }), all)).toEqual(["dialysis:warn", "anuria:quiet"]);
  });

  it("applies a heart-failure dose when stated, flags it otherwise", () => {
    const all = [STANDARD, HEART];
    expect(pick(with_({ heartFailure: "present" }), all)).toBe(HEART);
    expect(checks(NO_PATIENT_FACTORS, all)).toEqual(["cardiac:quiet"]);
    expect(checks(with_({ heartFailure: "absent" }), all)).toEqual([]);
  });

  it("applies a graded hepatic dose only for a stated matching severity", () => {
    const all = [STANDARD, HEPATIC_MILD_MOD];
    expect(hepaticSeverities(HEPATIC_MILD_MOD)).toEqual(["mild", "moderate"]);
    const hep = (hepaticSeverity: PatientContext["hepaticSeverity"]) =>
      with_({ hepatic: "present", hepaticSeverity });
    expect(pick(hep("moderate"), all)).toBe(HEPATIC_MILD_MOD);
    expect(describeAdjustment(all, HEPATIC_MILD_MOD, hep("moderate")).adjustedFor).toEqual({
      en: "Hepatic · moderate",
      fr: "Insuffisance hépatique · modéré",
    });
    expect(pick(hep("severe"), all)).toBe(STANDARD);
    expect(describeAdjustment(all, STANDARD, hep("severe")).check[0].hint.en).toContain(
      "POSOS hepatic dose is for mild–moderate",
    );
    expect(describeAdjustment(all, STANDARD, hep("severe")).check[0].hint.fr).toContain(
      "La posologie hépatique POSOS couvre léger–modéré",
    );
    expect(pick(hep(null), all)).toBe(STANDARD);
    expect(describeAdjustment(all, STANDARD, hep(null)).check[0].hint.en).toContain(
      "severity not in the note",
    );
    expect(describeAdjustment(all, STANDARD, hep(null)).check[0].hint.fr).toContain(
      "sévérité non précisée dans la note",
    );
  });

  it("reads hepatic severity only from stated words or Child-Pugh", () => {
    expect(toHepaticSeverity("B", null)).toBe("moderate");
    expect(toHepaticSeverity(6, null)).toBe("mild");
    expect(toHepaticSeverity("11", null)).toBe("severe");
    expect(toHepaticSeverity(null, "mild")).toBe("mild");
    expect(toHepaticSeverity(null, "cirrhosis")).toBeNull();
    expect(toHepaticSeverity(3, null)).toBeNull();
  });

  it("flags doses for other conditions in one quiet badge, never applies them", () => {
    const all = [STANDARD, ALCOHOL, GLUTATHIONE];
    expect(groupsOf(GLUTATHIONE)).toEqual([]);
    expect(otherConditions(GLUTATHIONE)).toEqual(["déficit en glutathion hépatique"]);
    expect(pick(NO_PATIENT_FACTORS, all)).toBe(STANDARD);
    expect(describeAdjustment(all, STANDARD, NO_PATIENT_FACTORS).check).toEqual([
      {
        group: "other",
        level: "quiet",
        hint: {
          en: "Separate POSOS dose for: éthylisme (Chronique), déficit en glutathion hépatique",
          fr: "Posologie POSOS distincte pour : éthylisme (Chronique), déficit en glutathion hépatique",
        },
      },
    ]);
  });
});
