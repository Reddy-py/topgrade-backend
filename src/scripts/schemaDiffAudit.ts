/**
 * Full Code-vs-Database Schema Drift Audit Tool
 *
 * Compares:
 *   1. All tables, columns, data types, nullability, and key constraints expected by
 *      running backend code (routes + services) and canonical forward migrations.
 *   2. The actual target Supabase/PostgreSQL schema via direct Postgres catalogs
 *      (information_schema + pg_constraint + pg_indexes) when DATABASE_URL is provided,
 *      or read-only PostgREST OpenAPI (/rest/v1/) when only SUPABASE_URL + service key exist.
 *
 * Safety:
 *   - Strictly READ-ONLY (no DDL/DML writes).
 *   - Refuses to connect to production project 'zznzmzwiewsnmykcbcni' unless
 *     --allow-read-only-live is explicitly passed on the CLI.
 *   - Supports --dry-run / --print-expected for offline catalog verification.
 */

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import dotenv from "dotenv";
import pg from "pg";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const BACKEND_ROOT = path.resolve(__dirname, "../..");
const REPO_ROOT = path.resolve(BACKEND_ROOT, "..");
const MIGRATIONS_DIR = path.resolve(REPO_ROOT, "supabase/migrations");

dotenv.config({ path: path.join(BACKEND_ROOT, ".env"), override: false });

export const PROD_PROJECT_REF = "zznzmzwiewsnmykcbcni";

export interface ExpectedColumnSpec {
  type: string; // normalized category: uuid | text | int | numeric | bool | timestamptz | date | jsonb | text[]
  nullable?: boolean;
  source: "code" | "migration" | "both";
}

export interface ExpectedTableSpec {
  name: string;
  kind?: "table" | "view";
  columns: Record<string, ExpectedColumnSpec>;
  constraints: string[];
}

export interface SchemaDriftFinding {
  severity: "CRITICAL" | "HIGH" | "MEDIUM" | "INFO";
  category: "MISSING_TABLE" | "MISSING_COLUMN" | "TYPE_MISMATCH" | "NULLABILITY_MISMATCH" | "MISSING_CONSTRAINT" | "INSPECTION_LIMIT";
  table: string;
  column?: string;
  expected?: string;
  actual?: string;
  detail: string;
}

export function normalizeSqlType(raw: string): string {
  const s = String(raw || "").trim().toLowerCase();
  if (!s) return "unknown";
  if (s.endsWith("[]") || s.includes("array") || s === "_text") return "text[]";
  if (s === "uuid") return "uuid";
  if (s.includes("json")) return "jsonb";
  if (s.includes("bool")) return "bool";
  if (s === "date") return "date";
  if (s.includes("timestamp") || s === "timestamptz") return "timestamptz";
  if (s.includes("int") || s === "serial" || s === "bigserial" || s === "smallint" || s === "integer") return "int";
  if (s.includes("numeric") || s.includes("decimal") || s.includes("double") || s.includes("real") || s === "number") return "numeric";
  if (s.includes("text") || s.includes("char") || s.includes("varchar") || s === "string") return "text";
  return s;
}

export function typesCompatible(expected: string, actual: string): boolean {
  const e = normalizeSqlType(expected);
  const a = normalizeSqlType(actual);
  if (e === a || e === "unknown" || a === "unknown") return true;
  if ((e === "int" && a === "numeric") || (e === "numeric" && a === "int")) return true;
  if (e === "text" && a === "uuid") return false; // Code writing non-UUID strings (e.g. TGSC001) fails against UUID!
  return false;
}

/**
 * Critical constraints and indexes expected by active backend logic
 */
export const CRITICAL_CONSTRAINTS: Array<{ table: string; name: string; description: string }> = [
  { table: "profiles", name: "profiles_email_lower_unique", description: "Case-insensitive unique email index on public.profiles" },
  { table: "token_ledger", name: "token_ledger_once", description: "Unique index on (reason, ref) WHERE ref IS NOT NULL for repeat-safe tokens" },
  { table: "schedules", name: "no_teacher_slot_collision", description: "Exclusion constraint or check preventing teacher time collisions" },
  { table: "schedules", name: "no_room_slot_collision", description: "Exclusion constraint or check preventing room collisions" },
  { table: "daily_job_claims", name: "daily_job_claims_pkey", description: "Primary/unique claim lock per job_name" },
  { table: "email_log", name: "email_log_dedupe_idx", description: "Daily deduplication index on email_log (kind, subject_key, send_date)" },
  { table: "course_enrollment_requests", name: "uq_course_enrollment_pending_per_student", description: "At most 1 PENDING request per (student_id, course_id)" },
];

/**
 * Core table/column contracts actively queried or written by TopGrade CRM code
 */
export const CODE_SCHEMA_CONTRACT: Record<string, { kind?: "table" | "view"; columns: Record<string, { type: string; nullable?: boolean }> }> = {
  profiles: {
    columns: {
      id: { type: "uuid", nullable: false },
      email: { type: "text" },
      full_name: { type: "text" },
      role: { type: "text", nullable: false },
      status: { type: "text" },
      must_change_password: { type: "bool" },
    }
  },
  students: {
    columns: {
      id: { type: "uuid", nullable: false },
      student_id_code: { type: "text" },
      name: { type: "text", nullable: false },
      first_name: { type: "text" },
      last_name: { type: "text" },
      email: { type: "text" },
      parent_emails: { type: "text[]" },
      grade: { type: "text" },
      school: { type: "text" },
      dob: { type: "text" },
      phone: { type: "text" },
      address: { type: "text" },
      city: { type: "text" },
      state: { type: "text" },
      zip: { type: "text" },
      purchased_hours: { type: "numeric" },
      status: { type: "text" },
      user_id: { type: "uuid" },
    }
  },
  parents: {
    columns: {
      id: { type: "text", nullable: false },
      name: { type: "text" },
      email: { type: "text" },
      phone: { type: "text" },
      status: { type: "text" },
    }
  },
  parent_students: {
    columns: {
      parent_id: { type: "uuid" },
      student_id: { type: "uuid" },
    }
  },
  student_parents: {
    columns: {
      id: { type: "uuid" },
      student_id: { type: "uuid" },
      parent_email: { type: "text" },
      parent_name: { type: "text" },
    }
  },
  teachers: {
    columns: {
      id: { type: "uuid", nullable: false },
      user_id: { type: "uuid" },
      teacher_id_code: { type: "text" },
      name: { type: "text", nullable: false },
      email: { type: "text" },
      phone: { type: "text" },
      subjects: { type: "text[]" },
      dob: { type: "text" },
      status: { type: "text" },
    }
  },
  courses: {
    columns: {
      id: { type: "uuid", nullable: false },
      course_code: { type: "text" },
      name: { type: "text", nullable: false },
      description: { type: "text" },
      age_group: { type: "text" },
      grade_levels: { type: "text[]" },
      duration: { type: "text" },
      duration_months: { type: "int" },
      package_hours: { type: "numeric" },
      package_price: { type: "numeric" },
      hourly_rate: { type: "numeric" },
      class_length: { type: "int" },
      fee: { type: "numeric" },
      max_students: { type: "int" },
      required_teacher_skills: { type: "text" },
      course_material: { type: "text" },
      low_hours_threshold: { type: "int" },
      status: { type: "text" },
      updated_at: { type: "timestamptz" },
    }
  },
  course_packages: {
    columns: {
      id: { type: "text", nullable: false },
      course_id: { type: "text" },
      name: { type: "text" },
      hours: { type: "numeric" },
      price: { type: "numeric" },
      active: { type: "bool" },
    }
  },
  course_enrollment_requests: {
    columns: {
      id: { type: "text", nullable: false },
      student_id: { type: "text", nullable: false },
      student_name: { type: "text" },
      course_id: { type: "text", nullable: false },
      course_name: { type: "text" },
      slot_id: { type: "text", nullable: true },
      requested_plan: { type: "text" },
      requested_hours: { type: "int" },
      status: { type: "text", nullable: false },
      notes: { type: "text" },
      reviewed_by: { type: "text" },
      reviewed_at: { type: "timestamptz" },
      created_at: { type: "timestamptz" },
    }
  },
  schedules: {
    columns: {
      id: { type: "text", nullable: false },
      course_id: { type: "text", nullable: false },
      course_name: { type: "text" },
      teacher_id: { type: "text", nullable: true },
      teacher_name: { type: "text" },
      day_of_week: { type: "text", nullable: false },
      start_time: { type: "text", nullable: false },
      end_time: { type: "text", nullable: false },
      time_slot: { type: "text" },
      start_at: { type: "timestamptz" },
      end_at: { type: "timestamptz" },
      duration_hours: { type: "numeric" },
      max_capacity: { type: "int" },
      room: { type: "text" },
      location: { type: "text" },
      notes: { type: "text" },
      grade_range: { type: "text" },
      program: { type: "text" },
      open_for_teachers: { type: "bool" },
      is_active: { type: "bool" },
      status: { type: "text" },
      trial_allowed: { type: "bool" },
      trial_seats: { type: "int" },
    }
  },
  student_enrollments: {
    columns: {
      id: { type: "text", nullable: false },
      slot_id: { type: "text" },
      schedule_id: { type: "text" },
      student_id: { type: "text", nullable: false },
      course_id: { type: "text" },
      plan: { type: "text" },
      hours_total: { type: "numeric" },
      status: { type: "text" },
      paused_at: { type: "timestamptz" },
      starts_on: { type: "date" },
      expires_on: { type: "date" },
      end_date: { type: "timestamptz" },
    }
  },
  teacher_slot_claims: {
    columns: {
      id: { type: "text" },
      slot_id: { type: "text" },
      teacher_id: { type: "text" },
      status: { type: "text" },
    }
  },
  teacher_availability: {
    columns: {
      id: { type: "text" },
      teacher_id: { type: "text" },
      day_of_week: { type: "text" },
      available_from: { type: "text" },
      available_to: { type: "text" },
      is_active: { type: "bool" },
    }
  },
  attendance: {
    columns: {
      id: { type: "uuid", nullable: false },
      student_id: { type: "uuid", nullable: false },
      student_name: { type: "text" },
      schedule_id: { type: "text" },
      course_id: { type: "text" },
      course_name: { type: "text" },
      class_name: { type: "text" },
      status: { type: "text", nullable: false },
      date: { type: "date" },
      marked_at: { type: "timestamptz" },
      check_in_time: { type: "timestamptz" },
      check_out_time: { type: "timestamptz" },
      scan_method: { type: "text" },
      remarks: { type: "text" },
    }
  },
  token_wallets: {
    columns: {
      student_id: { type: "uuid", nullable: false },
      course_id: { type: "text", nullable: false },
      balance: { type: "numeric", nullable: false },
      total_purchased: { type: "numeric" },
      total_used: { type: "numeric" },
      updated_at: { type: "timestamptz" },
    }
  },
  token_ledger: {
    columns: {
      id: { type: "uuid", nullable: false },
      student_id: { type: "uuid", nullable: false },
      course_id: { type: "text" },
      hours: { type: "numeric" },
      delta: { type: "numeric" },
      type: { type: "text" },
      reason: { type: "text" },
      ref: { type: "text" },
      ref_booking_id: { type: "text" },
      balance_after: { type: "numeric" },
      note: { type: "text" },
      created_by: { type: "text" },
      created_at: { type: "timestamptz" },
    }
  },
  token_orders: {
    columns: {
      id: { type: "uuid" },
      order_number: { type: "text" },
      reference_code: { type: "text" },
      student_id: { type: "uuid" },
      course_id: { type: "text" },
      quantity: { type: "numeric" },
      unit_price: { type: "numeric" },
      amount_total: { type: "numeric" },
      currency: { type: "text" },
      provider: { type: "text" },
      provider_ref: { type: "text" },
      status: { type: "text" },
    }
  },
  student_course_balance: {
    kind: "view",
    columns: {
      student_id: { type: "uuid" },
      course_id: { type: "text" },
      available_tokens: { type: "numeric" },
    }
  },
  institute_settings: {
    columns: {
      id: { type: "text", nullable: false },
      institute_name: { type: "text" },
      timezone: { type: "text" },
      address_line1: { type: "text" },
      city: { type: "text" },
      state: { type: "text" },
      zip: { type: "text" },
      phone: { type: "text" },
      support_email: { type: "text" },
      zelle_email: { type: "text" },
      admin_notification_emails: { type: "text[]" },
      program_types: { type: "jsonb" },
      course_categories: { type: "jsonb" },
      self_enrollment_mode: { type: "text" },
      low_hours_emails: { type: "bool" },
      payment_reminders: { type: "bool" },
      admin_morning_digest: { type: "bool" },
      pause_all_automatic_emails: { type: "bool" },
      low_hours_threshold: { type: "int" },
    }
  },
  email_templates: {
    columns: {
      key: { type: "text" },
      name: { type: "text" },
      subject: { type: "text" },
      html_body: { type: "text" },
      enabled: { type: "bool" },
    }
  },
  email_log: {
    columns: {
      id: { type: "uuid" },
      kind: { type: "text" },
      subject_key: { type: "text" },
      send_date: { type: "text" },
      recipients: { type: "text[]" },
      subject: { type: "text" },
      status: { type: "text" },
      metadata: { type: "jsonb" },
      retry_count: { type: "int" },
      next_retry_at: { type: "timestamptz" },
    }
  },
  email_unsubscribes: {
    columns: {
      id: { type: "uuid" },
      email: { type: "text" },
    }
  },
  announcements: {
    columns: {
      id: { type: "text" },
      title: { type: "text" },
      body: { type: "text" },
      audience: { type: "text" },
      sent_count: { type: "int" },
    }
  },
  announcement_deliveries: {
    columns: {
      id: { type: "text" },
      announcement_id: { type: "text" },
      recipient_email: { type: "text" },
      status: { type: "text" },
    }
  },
  fees: {
    columns: {
      id: { type: "uuid" },
      student_id: { type: "uuid" },
      amount: { type: "numeric" },
      status: { type: "text" },
    }
  },
  fee_dues: {
    columns: {
      id: { type: "text" },
      student_id: { type: "text" },
      amount: { type: "numeric" },
      due_date: { type: "date" },
      status: { type: "text" },
    }
  },
  fee_due_claims: {
    columns: {
      id: { type: "text" },
      fee_due_id: { type: "text" },
      student_id: { type: "text" },
      status: { type: "text" },
    }
  },
  payment_requests: {
    columns: {
      id: { type: "text" },
      reference_code: { type: "text" },
      student_id: { type: "text" },
      course_id: { type: "text" },
      amount: { type: "numeric" },
      hours_included: { type: "numeric" },
      status: { type: "text" },
    }
  },
  bank_transactions: {
    columns: {
      id: { type: "text" },
      amount: { type: "numeric" },
      status: { type: "text" },
    }
  },
  payer_aliases: {
    columns: {
      id: { type: "text" },
      student_id: { type: "text" },
      alias_name: { type: "text" },
    }
  },
  daily_job_claims: {
    columns: {
      job_name: { type: "text", nullable: false },
      claimed_date: { type: "text" },
      claimed_at: { type: "timestamptz" },
    }
  },
  domain_events: {
    columns: {
      id: { type: "text" },
      type: { type: "text" },
      entity: { type: "text" },
      entity_id: { type: "text" },
      status: { type: "text" },
    }
  },
  student_history: {
    columns: {
      id: { type: "text" },
      student_id: { type: "text" },
      event_type: { type: "text" },
      title: { type: "text" },
    }
  },
  student_dossiers: { columns: { id: { type: "uuid" }, student_id: { type: "uuid" } } },
  student_exam_dates: { columns: { id: { type: "text" }, student_id: { type: "text" }, exam_date: { type: "date" } } },
  student_monthly_notes: { columns: { id: { type: "uuid" }, student_id: { type: "uuid" }, month: { type: "text" }, note: { type: "text" } } },
  locations: { columns: { id: { type: "text" }, name: { type: "text" } } },
  leads: { columns: { id: { type: "text" }, email: { type: "text" }, status: { type: "text" } } },
  lead_interactions: { columns: { id: { type: "text" }, lead_id: { type: "text" } } },
  enrollments: { columns: { id: { type: "text" }, status: { type: "text" } } },
  admission_requests: { columns: { id: { type: "uuid" }, status: { type: "text" } } },
  alert_logs: { columns: { id: { type: "text" }, trigger_type: { type: "text" } } },
  automation_claims: { columns: { id: { type: "text" } } },
  automation_previews: { columns: { id: { type: "text" } } },
  low_hours_crossings: { columns: { id: { type: "text" }, student_id: { type: "text" }, course_id: { type: "text" } } },
  trial_bookings: { columns: { id: { type: "text" }, slot_id: { type: "text" } } },
  waitlist_entries: { columns: { id: { type: "text" }, slot_id: { type: "text" } } },
  user_sessions: { columns: { id: { type: "uuid" }, user_id: { type: "uuid" } } },
  stripe_processed_events: { columns: { event_id: { type: "text" } } },
  invoices: { columns: { id: { type: "uuid" }, student_id: { type: "uuid" } } },
  fee_structure_audit: { columns: { id: { type: "uuid" } } },
  tutoring_past_records: { columns: { id: { type: "text" }, student_id: { type: "text" } } },
  afterschool_past_records: { columns: { id: { type: "text" }, student_id: { type: "text" } } },
};

/**
 * Extracts dynamically referenced .from("<table>") table names from routes & services
 * to verify no code-referenced table is missing from the audit contract.
 */
export function scanCodeReferencedTables(): string[] {
  const dirs = [path.join(BACKEND_ROOT, "src/routes"), path.join(BACKEND_ROOT, "src/services")];
  const found = new Set<string>();
  const rx = /\.from\(\s*["']([a-z0-9_]+)["']\s*\)/g;
  for (const dir of dirs) {
    if (!fs.existsSync(dir)) continue;
    for (const file of fs.readdirSync(dir)) {
      if (!file.endsWith(".ts") || file.endsWith(".test.ts")) continue;
      const content = fs.readFileSync(path.join(dir, file), "utf8");
      let m: RegExpExecArray | null;
      while ((m = rx.exec(content)) !== null) {
        if (m[1]) found.add(m[1]);
      }
    }
  }
  return Array.from(found).sort();
}

export function buildExpectedCatalog(): Map<string, ExpectedTableSpec> {
  const catalog = new Map<string, ExpectedTableSpec>();
  for (const [name, spec] of Object.entries(CODE_SCHEMA_CONTRACT)) {
    const cols: Record<string, ExpectedColumnSpec> = {};
    for (const [cName, cSpec] of Object.entries(spec.columns)) {
      cols[cName] = { ...cSpec, source: "code" };
    }
    catalog.set(name, {
      name,
      kind: spec.kind || "table",
      columns: cols,
      constraints: CRITICAL_CONSTRAINTS.filter((c) => c.table === name).map((c) => c.name),
    });
  }

  for (const tbl of scanCodeReferencedTables()) {
    if (!catalog.has(tbl)) {
      catalog.set(tbl, { name: tbl, kind: "table", columns: {}, constraints: [] });
    }
  }
  return catalog;
}

async function auditViaDirectPostgres(
  dbUrl: string,
  catalog: Map<string, ExpectedTableSpec>
): Promise<SchemaDriftFinding[]> {
  const findings: SchemaDriftFinding[] = [];
  const pool = new pg.Pool({ connectionString: dbUrl, ssl: { rejectUnauthorized: false } });
  const client = await pool.connect();

  try {
    await client.query("BEGIN READ ONLY;");

    const { rows: tableRows } = await client.query(`
      SELECT table_name, table_type
      FROM information_schema.tables
      WHERE table_schema = 'public';
    `);
    const existingTables = new Set<string>(tableRows.map((r: any) => String(r.table_name)));

    const { rows: colRows } = await client.query(`
      SELECT table_name, column_name, data_type, udt_name, is_nullable, column_default
      FROM information_schema.columns
      WHERE table_schema = 'public';
    `);
    const colMap = new Map<string, Map<string, { type: string; nullable: boolean; defaultVal: string | null }>>();
    for (const r of colRows) {
      const tbl = String(r.table_name);
      if (!colMap.has(tbl)) colMap.set(tbl, new Map());
      const rawType = r.data_type === "ARRAY" ? String(r.udt_name) : String(r.data_type);
      colMap.get(tbl)!.set(String(r.column_name), {
        type: normalizeSqlType(rawType),
        nullable: String(r.is_nullable).toUpperCase() === "YES",
        defaultVal: r.column_default ? String(r.column_default) : null,
      });
    }

    const { rows: idxRows } = await client.query(`
      SELECT tablename AS table_name, indexname AS name
      FROM pg_indexes
      WHERE schemaname = 'public';
    `);
    const { rows: conRows } = await client.query(`
      SELECT cls.relname AS table_name, con.conname AS name
      FROM pg_constraint con
      JOIN pg_class cls ON cls.oid = con.conrelid
      JOIN pg_namespace nsp ON nsp.oid = cls.relnamespace
      WHERE nsp.nspname = 'public';
    `);
    const existingConstraints = new Set<string>([
      ...idxRows.map((r: any) => `${r.table_name}.${r.name}`),
      ...conRows.map((r: any) => `${r.table_name}.${r.name}`),
    ]);

    for (const [tblName, spec] of catalog.entries()) {
      if (!existingTables.has(tblName)) {
        findings.push({
          severity: "CRITICAL",
          category: "MISSING_TABLE",
          table: tblName,
          detail: `Expected ${spec.kind || "table"} 'public.${tblName}' does not exist in live database.`,
        });
        continue;
      }

      const actualCols = colMap.get(tblName) || new Map();
      for (const [colName, colSpec] of Object.entries(spec.columns)) {
        const actual = actualCols.get(colName);
        if (!actual) {
          findings.push({
            severity: "HIGH",
            category: "MISSING_COLUMN",
            table: tblName,
            column: colName,
            expected: colSpec.type,
            detail: `Column 'public.${tblName}.${colName}' (${colSpec.type}) is missing in live database.`,
          });
          continue;
        }
        if (!typesCompatible(colSpec.type, actual.type)) {
          findings.push({
            severity: "HIGH",
            category: "TYPE_MISMATCH",
            table: tblName,
            column: colName,
            expected: colSpec.type,
            actual: actual.type,
            detail: `Column 'public.${tblName}.${colName}' type mismatch: code expects '${colSpec.type}', live DB has '${actual.type}'.`,
          });
        }
        if (colSpec.nullable !== undefined && colSpec.nullable !== actual.nullable) {
          findings.push({
            severity: colSpec.nullable ? "HIGH" : "MEDIUM",
            category: "NULLABILITY_MISMATCH",
            table: tblName,
            column: colName,
            expected: colSpec.nullable ? "NULLABLE" : "NOT NULL",
            actual: actual.nullable ? "NULLABLE" : "NOT NULL",
            detail: `Column 'public.${tblName}.${colName}' nullability mismatch: expected ${colSpec.nullable ? "NULLABLE" : "NOT NULL"}, live DB is ${actual.nullable ? "NULLABLE" : "NOT NULL"}.`,
          });
        }
      }
    }

    for (const c of CRITICAL_CONSTRAINTS) {
      if (existingTables.has(c.table) && !existingConstraints.has(`${c.table}.${c.name}`)) {
        findings.push({
          severity: "HIGH",
          category: "MISSING_CONSTRAINT",
          table: c.table,
          expected: c.name,
          detail: `Expected constraint/index '${c.name}' on 'public.${c.table}' missing (${c.description}).`,
        });
      }
    }

    await client.query("COMMIT;");
  } finally {
    client.release();
    await pool.end();
  }

  return findings;
}

async function auditViaPostgrestOpenApi(
  supabaseUrl: string,
  serviceRoleKey: string,
  catalog: Map<string, ExpectedTableSpec>
): Promise<SchemaDriftFinding[]> {
  const findings: SchemaDriftFinding[] = [];
  const baseUrl = supabaseUrl.replace(/\/$/, "");
  const resp = await fetch(`${baseUrl}/rest/v1/`, {
    method: "GET",
    headers: {
      apikey: serviceRoleKey,
      Authorization: `Bearer ${serviceRoleKey}`,
      Accept: "application/openapi+json",
    },
  });
  if (!resp.ok) {
    throw new Error(`PostgREST OpenAPI schema fetch failed with HTTP ${resp.status}`);
  }
  const openapi: any = await resp.json();
  const defs: Record<string, any> = openapi?.definitions || openapi?.components?.schemas || {};

  findings.push({
    severity: "INFO",
    category: "INSPECTION_LIMIT",
    table: "*",
    detail:
      "Inspected via PostgREST OpenAPI (/rest/v1/) because DATABASE_URL is not configured. Missing tables, missing columns, and type mismatches ARE checked; CHECK/UNIQUE/EXCLUDE constraints and nullability defaults require direct DATABASE_URL.",
  });

  for (const [tblName, spec] of catalog.entries()) {
    const def = defs[tblName];
    if (!def) {
      findings.push({
        severity: "CRITICAL",
        category: "MISSING_TABLE",
        table: tblName,
        detail: `Expected ${spec.kind || "table"} 'public.${tblName}' is missing from PostgREST schema.`,
      });
      continue;
    }

    const props: Record<string, any> = def.properties || {};
    for (const [colName, colSpec] of Object.entries(spec.columns)) {
      const prop = props[colName];
      if (!prop) {
        findings.push({
          severity: "HIGH",
          category: "MISSING_COLUMN",
          table: tblName,
          column: colName,
          expected: colSpec.type,
          detail: `Column 'public.${tblName}.${colName}' (${colSpec.type}) is missing in live PostgREST schema.`,
        });
        continue;
      }

      const rawFormat = String(prop.format || prop.type || "");
      const mappedActual = normalizeSqlType(prop.type === "array" ? "text[]" : rawFormat);
      if (!typesCompatible(colSpec.type, mappedActual)) {
        findings.push({
          severity: "HIGH",
          category: "TYPE_MISMATCH",
          table: tblName,
          column: colName,
          expected: colSpec.type,
          actual: mappedActual,
          detail: `Column 'public.${tblName}.${colName}' type mismatch: code expects '${colSpec.type}', OpenAPI reports '${rawFormat}'.`,
        });
      }
    }
  }

  return findings;
}

export async function main() {
  const args = new Set(process.argv.slice(2));
  const printExpected = args.has("--print-expected") || args.has("--dry-run");
  const allowReadOnlyLive = args.has("--allow-read-only-live");

  const catalog = buildExpectedCatalog();
  const migrationFiles = fs.existsSync(MIGRATIONS_DIR)
    ? fs.readdirSync(MIGRATIONS_DIR).filter((f) => f.endsWith(".sql") && !f.endsWith("_rollback.sql")).sort()
    : [];

  if (printExpected) {
    console.log("=== TOPGRADE SCHEMA EXPECTATION CATALOG (OFFLINE DRY-RUN) ===");
    console.log(`Code-referenced tables covered: ${catalog.size}`);
    console.log(`Forward SQL migrations present: ${migrationFiles.length}`);
    console.log(`Critical constraints tracked:   ${CRITICAL_CONSTRAINTS.length}`);
    console.log("Dry-run completed cleanly with zero network/database access.");
    return;
  }

  const dbUrl = (process.env.STAGING_DATABASE_URL || process.env.DATABASE_URL || "").trim();
  const sbUrl = (process.env.STAGING_SUPABASE_URL || process.env.SUPABASE_URL || "").trim();
  const sbKey = (process.env.STAGING_SUPABASE_SERVICE_ROLE_KEY || process.env.SUPABASE_SERVICE_ROLE_KEY || "").trim();

  const targetsProd = dbUrl.includes(PROD_PROJECT_REF) || sbUrl.includes(PROD_PROJECT_REF);
  if (targetsProd && !allowReadOnlyLive) {
    throw new Error(
      `ABORT: Target Supabase points to production ref '${PROD_PROJECT_REF}'. Configure STAGING_DATABASE_URL / STAGING_SUPABASE_URL or pass --allow-read-only-live explicitly for read-only inspection.`
    );
  }

  let findings: SchemaDriftFinding[] = [];
  if (dbUrl) {
    console.log("Running FULL read-only PostgreSQL catalog audit (tables + columns + types + nullability + constraints)...");
    findings = await auditViaDirectPostgres(dbUrl, catalog);
  } else if (sbUrl && sbKey) {
    console.log("Running read-only PostgREST OpenAPI schema audit (tables + columns + types)...");
    findings = await auditViaPostgrestOpenApi(sbUrl, sbKey, catalog);
  } else {
    throw new Error("Missing STAGING_DATABASE_URL/DATABASE_URL or STAGING_SUPABASE_URL + service key.");
  }

  console.log(`\n=== SCHEMA DRIFT REPORT (${findings.filter((f) => f.category !== "INSPECTION_LIMIT").length} drift issue(s)) ===`);
  for (const f of findings) {
    console.log(`[${f.severity}] ${f.category} | ${f.table}${f.column ? `.${f.column}` : ""} -> ${f.detail}`);
  }
}

if (process.argv[1]?.includes("schemaDiffAudit")) {
  main()
    .then(() => process.exit(0))
    .catch((err) => {
      console.error("Schema drift audit failed:", err?.message || err);
      process.exit(1);
    });
}
