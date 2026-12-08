/**
 * Deterministic grade parsing and eligibility matching for courses & students.
 */

export const CANONICAL_GRADE_LEVELS = [
  "Kindergarten",
  "Grade 1",
  "Grade 2",
  "Grade 3",
  "Grade 4",
  "Grade 5",
  "Grade 6",
  "Grade 7",
  "Grade 8",
  "Grade 9",
  "Grade 10",
  "Grade 11",
  "Grade 12",
] as const;

export function parseGradeNumber(rawGrade: unknown): number | null {
  if (rawGrade === null || rawGrade === undefined) return null;
  const s = String(rawGrade).trim().toLowerCase();
  if (!s) return null;
  if (s === "k" || s === "kg" || s.includes("kindergarten")) return 0;

  const numMatch = s.match(/\b(1[0-2]|[1-9])\b/);
  if (numMatch) {
    const n = Number(numMatch[1]);
    if (n >= 1 && n <= 12) return n;
  }
  return null;
}

function expandTokenToGrades(token: string): Set<number> | "ALL" {
  const clean = token.trim().toLowerCase();
  const grades = new Set<number>();
  if (!clean) return grades;

  if (clean === "all" || clean.includes("all grade")) {
    return "ALL";
  }

  // Range syntax like "9-12", "Grade 6-8", "K-5"
  const kRange = clean.match(/\bk\s*[-–to]+\s*(1[0-2]|[1-9])\b/);
  if (kRange) {
    const end = Number(kRange[1]);
    for (let g = 0; g <= end; g++) grades.add(g);
  }
  const numRange = clean.match(/\b(1[0-2]|[1-9])\s*[-–]\s*(1[0-2]|[1-9])\b/);
  if (numRange) {
    const start = Number(numRange[1]);
    const end = Number(numRange[2]);
    if (start <= end) {
      for (let g = start; g <= end; g++) grades.add(g);
    }
  }

  // Named school bands
  if (clean.includes("elementary")) {
    for (let g = 0; g <= 5; g++) grades.add(g);
  }
  if (clean.includes("middle")) {
    for (let g = 6; g <= 8; g++) grades.add(g);
  }
  if (clean.includes("high school") || clean === "high") {
    for (let g = 9; g <= 12; g++) grades.add(g);
  }

  // Single number or K
  if (grades.size === 0) {
    const single = parseGradeNumber(clean);
    if (single !== null) grades.add(single);
  }

  return grades;
}

export function normalizeCourseGradeLevels(
  rawGradeLevels?: unknown,
  fallbackEligibility?: unknown,
  fallbackAgeGroup?: unknown
): string[] {
  const collect = (val: unknown): string[] => {
    if (!val) return [];
    if (Array.isArray(val)) {
      return val.map((v) => String(v || "").trim()).filter(Boolean);
    }
    if (typeof val === "string") {
      const trimmed = val.trim();
      if (!trimmed) return [];
      if (trimmed.startsWith("[")) {
        try {
          const parsed = JSON.parse(trimmed);
          if (Array.isArray(parsed)) {
            return parsed.map((v) => String(v || "").trim()).filter(Boolean);
          }
        } catch {
          // ignore
        }
      }
      return trimmed.split(/[,;]+/).map((s) => s.trim()).filter(Boolean);
    }
    return [];
  };

  const primary = collect(rawGradeLevels);
  const secondary = primary.length > 0 ? primary : collect(fallbackEligibility);
  const items = secondary.length > 0 ? secondary : collect(fallbackAgeGroup);

  const normalized: string[] = [];
  const seen = new Set<string>();
  for (const item of items) {
    const low = item.toLowerCase();
    if (low === "all" || low.includes("all grade")) {
      return ["All Grades"];
    }
    const single = parseGradeNumber(item);
    const label =
      single === 0 && !item.includes("-") && !item.includes("&")
        ? "Kindergarten"
        : single !== null && !item.includes("-") && !item.toLowerCase().includes("school") && !item.includes("&")
        ? `Grade ${single}`
        : item;
    if (!seen.has(label.toLowerCase())) {
      seen.add(label.toLowerCase());
      normalized.push(label);
    }
  }
  return normalized;
}

export function courseMatchesStudentGrade(
  course: {
    grade_levels?: unknown;
    grade_eligibility?: unknown;
    age_group?: unknown;
    course_material?: unknown;
  },
  studentGrade: unknown
): boolean {
  let metaEligibility: unknown;
  if (course.course_material) {
    try {
      const parsed =
        typeof course.course_material === "string"
          ? JSON.parse(course.course_material)
          : (course.course_material as Record<string, unknown>);
      metaEligibility = parsed?.grade_eligibility ?? parsed?.grade_levels;
    } catch {
      // ignore
    }
  }

  const levels = normalizeCourseGradeLevels(
    course.grade_levels ?? course.grade_eligibility ?? metaEligibility,
    metaEligibility ?? course.grade_eligibility,
    course.age_group
  );

  // Courses with NO grade levels explicitly assigned do not match a student unless marked "All Grades".
  if (levels.length === 0) return false;

  const allowedGrades = new Set<number>();
  for (const token of levels) {
    const expanded = expandTokenToGrades(token);
    if (expanded === "ALL") return true;
    for (const g of expanded) allowedGrades.add(g);
  }

  const studentGradeNum = parseGradeNumber(studentGrade);
  if (studentGradeNum === null) {
    // Student profile lacks a parseable grade: only All Grades courses are eligible.
    return false;
  }

  return allowedGrades.has(studentGradeNum);
}
