// Shirt sizes and body proportions for the 3D Studio fitting room. Plain data
// and maths (no three.js), so it can be tested and shown anywhere.

/**
 * SAMPLE numbers: typical Philippine adult cotton tees, laid flat. Replace them
 * with measurements of the blanks the shop actually prints on, then set this to
 * false (it hides the "sample chart" note in the fitting room).
 */
export const SIZE_CHART_IS_SAMPLE = true;

export interface ShirtSize {
  label: string;
  /** Armpit to armpit, laid flat. */
  widthCm: number;
  /** Highest point of the shoulder to the hem. */
  lengthCm: number;
}

export const SIZE_CHART: ShirtSize[] = [
  { label: "S", widthCm: 46, lengthCm: 68 },
  { label: "M", widthCm: 49, lengthCm: 70 },
  { label: "L", widthCm: 52, lengthCm: 72 },
  { label: "XL", widthCm: 55, lengthCm: 74 },
  { label: "2XL", widthCm: 58, lengthCm: 76 },
];

export const HEIGHT_RANGE_CM: [number, number] = [140, 200];
export const WEIGHT_RANGE_KG: [number, number] = [35, 130];

/** A flat T-shaped pattern, in metres: what the solver sews into a shirt. */
export interface ShirtCut {
  /** Half the body panel's width (the flat width / 2). */
  half: number;
  /** Half the width across both sleeves, arms out. */
  sleeve: number;
  /** Half the sleeve opening's height. */
  rise: number;
  /** Half the neck opening's width. */
  neck: number;
  /** Depth of the neck opening, front and back. */
  frontNeck: number;
  backNeck: number;
  /** Shoulder to hem. */
  length: number;
}

const SLEEVE_PAST_BODY = 0.08;

export function cutForSize(label: string): ShirtCut {
  const size = SIZE_CHART.find((s) => s.label === label) ?? SIZE_CHART[1];
  const half = size.widthCm / 200;
  return {
    half,
    sleeve: half + SLEEVE_PAST_BODY,
    rise: 0.1,
    neck: 0.075,
    frontNeck: 0.075,
    backNeck: 0.035,
    length: size.lengthCm / 100,
  };
}